const express = require('express'), crypto = require('crypto'), { Pool, types } = require('pg');
types.setTypeParser(20, Number); // Postgres BIGINT -> JS number
const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set the DATABASE_URL environment variable'); process.exit(1); }
const pool = new Pool({
  connectionString: DB_URL, max: 5, connectionTimeoutMillis: 15000,
  ssl: /sslmode=|localhost|127\.0\.0\.1/.test(DB_URL) ? undefined : { rejectUnauthorized: false }
});
pool.on('error', e => console.error('idle db error', e.message)); // don't crash when the DB drops an idle connection

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY, username TEXT NOT NULL, pid TEXT UNIQUE NOT NULL, hash TEXT NOT NULL, salt TEXT NOT NULL,
  balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0), last_earn TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS users_name ON users(lower(username));
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INT NOT NULL, expires BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS ses_u ON sessions(user_id);
CREATE TABLE IF NOT EXISTS tx(id SERIAL PRIMARY KEY, sender INT NOT NULL, receiver INT NOT NULL, amount BIGINT NOT NULL, ts BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS tx_s ON tx(sender); CREATE INDEX IF NOT EXISTS tx_r ON tx(receiver);
CREATE TABLE IF NOT EXISTS coins(sym TEXT PRIMARY KEY, name TEXT NOT NULL, price NUMERIC(24,10) NOT NULL CHECK (price > 0), seed DOUBLE PRECISION NOT NULL DEFAULT random());
ALTER TABLE coins ADD COLUMN IF NOT EXISTS seed DOUBLE PRECISION NOT NULL DEFAULT random();
CREATE TABLE IF NOT EXISTS coin_prices(sym TEXT NOT NULL, ts BIGINT NOT NULL, price NUMERIC(24,10) NOT NULL, PRIMARY KEY(sym, ts));
CREATE TABLE IF NOT EXISTS holdings(user_id INT NOT NULL, sym TEXT NOT NULL, units NUMERIC(30,12) NOT NULL CHECK (units >= 0), cost NUMERIC(30,10) NOT NULL DEFAULT 0, PRIMARY KEY(user_id, sym));`;

// ---- Market rules ----
// Coins AAA..ZZZ. Start price random 0.0001-0.001. Every purchase cuts the price by 10-50% of the KOINS invested.
// Every tick, coins that someone holds grow by: seed * GROWTH * (V/(1+V)) / (1+N/NREF)
//   V = total value held (more value -> more growth), N = total coins held (more coins -> less growth), seed = coin's own random 0-1.
const MIN_P = 0.0001, GROWTH = 0.01, NREF = 1000; // price floor, max growth per tick (1%), coin count that halves growth
const TICK_MS = +(process.env.TICK_MS || 60000);
async function tick() {
  const x = await pool.query(`WITH t AS (SELECT sym, SUM(units) AS n FROM holdings GROUP BY sym)
    UPDATE coins c SET price = LEAST(1e12, c.price * (1 + c.seed::numeric * $1::numeric * (t.n*c.price/(1 + t.n*c.price)) / (1 + t.n/$2::numeric)))
    FROM t WHERE t.sym=c.sym RETURNING c.sym`, [GROWTH, NREF]);
  if (x.rowCount) await pool.query('INSERT INTO coin_prices SELECT sym, $1::bigint, price FROM coins WHERE sym = ANY($2::text[]) ON CONFLICT DO NOTHING', [Date.now(), x.rows.map(r => r.sym)]);
}
async function seedCoins() {
  await pool.query(`INSERT INTO coins(sym,name,price,seed)
    SELECT s, s||' Coin', round((0.0001+random()*0.0009)::numeric,10), random()
    FROM (SELECT chr(65+a)||chr(65+b)||chr(65+c) AS s FROM generate_series(0,25) a, generate_series(0,25) b, generate_series(0,25) c) z
    ON CONFLICT DO NOTHING`);
  await pool.query('INSERT INTO coin_prices SELECT sym, $1::bigint, price FROM coins c WHERE NOT EXISTS (SELECT 1 FROM coin_prices p WHERE p.sym=c.sym)', [Date.now()]);
}

// Balances are stored as integer hundredths (2.50 KOINS = 250): no float errors.
const TZ = +(process.env.TZ_OFFSET_MIN || 330); // daily reset at local midnight (330 = India)
const today = () => new Date(Date.now() + TZ * 6e4).toISOString().slice(0, 10);
const rid = n => crypto.randomBytes(n).toString('base64url');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hashPw = (p, s) => crypto.scryptSync(p, s, 32);
const checkPw = (u, p) => crypto.timingSafeEqual(hashPw(String(p || ''), u.salt), Buffer.from(u.hash, 'hex'));
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const err = (r, m, c = 400) => r.status(c).json({ error: m });
const h = f => (q, r, n) => Promise.resolve(f(q, r, n)).catch(e => { console.error(e); if (!r.headersSent) err(r, 'Server error, please try again', 500); });
const USER = /^[a-z0-9._]{3,20}$/i, PWOK = p => typeof p === 'string' && p.length >= 6 && p.length <= 100;

async function withTx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

const hits = new Map(); // tiny in-memory rate limiter
const count = (k, ms) => (hits.get(k) || []).filter(t => Date.now() - t < ms).length;
const hit = k => hits.set(k, [...(hits.get(k) || []), Date.now()].slice(-50));
setInterval(() => hits.clear(), 36e5).unref();
setInterval(() => pool.query('DELETE FROM sessions WHERE expires<$1', [Date.now()]).catch(() => {}), 36e5).unref();

async function session(uid, remember) {
  const t = rid(32);
  await pool.query('INSERT INTO sessions VALUES($1,$2,$3)', [sha(t), uid, Date.now() + (remember ? 90 : 1) * 864e5]);
  return t;
}
const auth = h(async (q, r, n) => {
  const t = (q.headers.authorization || '').slice(7);
  const u = t && await one('SELECT u.*, s.token AS st FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=$1 AND s.expires>$2', [sha(t), Date.now()]);
  if (!u) return err(r, 'Session expired', 401);
  q.u = u; n();
});
function pwOk(q, r, p) { // checks the user's password; locks out repeated failures
  const k = 'p' + q.u.id;
  if (count(k, 9e5) >= 8) { err(r, 'Too many wrong passwords, try again later', 429); return false; }
  if (checkPw(q.u, p)) return true;
  hit(k); err(r, 'Wrong password'); return false;
}

const app = express();
app.disable('x-powered-by'); app.set('trust proxy', 1);
app.use((q, r, n) => { r.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); n(); });
app.use(express.json({ limit: '2kb' }));
app.use(express.static('public'));
app.get('/healthz', (q, r) => r.send('ok'));

app.post('/api/signup', h(async (q, r) => {
  const k = 's' + q.ip; if (count(k, 36e5) >= 10) return err(r, 'Too many sign-ups, try later', 429);
  const { username, password, remember } = q.body;
  if (!USER.test(username || '')) return err(r, 'Username: 3-20 letters, numbers, . or _');
  if (!PWOK(password)) return err(r, 'Password must be 6-100 characters');
  const salt = rid(16);
  try {
    const x = await one('INSERT INTO users(username,pid,hash,salt) VALUES($1,$2,$3,$4) RETURNING id', [username, rid(9), hashPw(password, salt).toString('hex'), salt]);
    hit(k); r.json({ token: await session(x.id, remember) });
  } catch (e) { if (e.code === '23505') return err(r, 'Username already taken'); throw e; }
}));

app.post('/api/login', h(async (q, r) => {
  const k = 'l' + q.ip; if (count(k, 9e5) >= 15) return err(r, 'Too many attempts, try later', 429);
  const { username, password, remember } = q.body;
  const u = await one('SELECT * FROM users WHERE lower(username)=lower($1)', [String(username || '')]);
  if (!u || !checkPw(u, password)) { hit(k); return err(r, 'Wrong username or password'); }
  r.json({ token: await session(u.id, remember) });
}));

app.post('/api/logout', auth, h(async (q, r) => { await pool.query('DELETE FROM sessions WHERE token=$1', [q.u.st]); r.json({ ok: true }); }));

app.get('/api/me', auth, (q, r) => r.json({ username: q.u.username, pid: q.u.pid, balance: q.u.balance, earned: q.u.last_earn === today() }));

app.post('/api/earn', auth, h(async (q, r) => {
  const c = crypto.randomInt(100, 1001); // 1.00 - 10.00
  // one atomic statement: can only succeed once per day, even with double-taps
  const x = await pool.query('UPDATE users SET balance=balance+$1, last_earn=$2 WHERE id=$3 AND last_earn IS DISTINCT FROM $2', [c, today(), q.u.id]);
  x.rowCount ? r.json({ reward: c }) : err(r, 'Already earned today, come back tomorrow');
}));

app.get('/api/lookup', auth, h(async (q, r) => {
  const u = await one('SELECT username FROM users WHERE pid=$1', [String(q.query.pid || '')]);
  u ? r.json(u) : err(r, 'Unknown KOIN code', 404);
}));

app.post('/api/send', auth, h(async (q, r) => {
  const { pid, amount, password } = q.body;
  if (!pwOk(q, r, password)) return;
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(String(amount))) return err(r, 'Enter a valid amount, e.g. 2.00');
  const c = Math.round(parseFloat(amount) * 100);
  if (c < 1) return err(r, 'Amount too small');
  const to = await one('SELECT id FROM users WHERE pid=$1', [String(pid)]);
  if (!to) return err(r, 'Unknown receiver');
  if (to.id === q.u.id) return err(r, "You can't send KOINS to yourself");
  const ok = await withTx(async cl => {
    await cl.query('SELECT id FROM users WHERE id IN ($1,$2) ORDER BY id FOR UPDATE', [q.u.id, to.id]); // fixed lock order = no deadlocks
    const d = await cl.query('UPDATE users SET balance=balance-$1 WHERE id=$2 AND balance>=$1', [c, q.u.id]);
    if (!d.rowCount) return false;
    await cl.query('UPDATE users SET balance=balance+$1 WHERE id=$2', [c, to.id]);
    await cl.query('INSERT INTO tx(sender,receiver,amount,ts) VALUES($1,$2,$3,$4)', [q.u.id, to.id, c, Date.now()]);
    return true;
  });
  ok ? r.json({ ok: true }) : err(r, 'Not enough KOINS');
}));

app.get('/api/history', auth, h(async (q, r) => {
  const x = await pool.query(`
    SELECT t.amount, t.ts AS "at", (t.sender=$1) AS sent, u.username AS who FROM tx t
    JOIN users u ON u.id = CASE WHEN t.sender=$1 THEN t.receiver ELSE t.sender END
    WHERE t.sender=$1 OR t.receiver=$1 ORDER BY t.ts DESC, t.id DESC LIMIT 200`, [q.u.id]);
  r.json(x.rows);
}));

app.post('/api/username', auth, h(async (q, r) => {
  if (!pwOk(q, r, q.body.password)) return;
  if (!USER.test(q.body.username || '')) return err(r, 'Username: 3-20 letters, numbers, . or _');
  try { await pool.query('UPDATE users SET username=$1 WHERE id=$2', [q.body.username, q.u.id]); r.json({ ok: true }); }
  catch (e) { if (e.code === '23505') return err(r, 'Username already taken'); throw e; }
}));

app.post('/api/password', auth, h(async (q, r) => {
  if (!pwOk(q, r, q.body.password)) return;
  if (!PWOK(q.body.newPassword)) return err(r, 'Password must be 6-100 characters');
  const salt = rid(16);
  await pool.query('UPDATE users SET hash=$1, salt=$2 WHERE id=$3', [hashPw(q.body.newPassword, salt).toString('hex'), salt, q.u.id]);
  await pool.query('DELETE FROM sessions WHERE user_id=$1 AND token<>$2', [q.u.id, q.u.st]); // log out other devices
  r.json({ ok: true });
}));

// ---- Market API (all values in KOINS; NUMERIC comes back as strings so no precision is lost) ----
app.get('/api/market', auth, h(async (q, r) => { // totals + the coins you own
  const x = await pool.query(`SELECT c.sym, c.name, round(c.price,4)::text AS price, hd.units::text AS units,
      round(hd.units*c.price,7)::text AS value, round(hd.units*c.price - hd.cost,7)::text AS pl
    FROM holdings hd JOIN coins c ON c.sym=hd.sym WHERE hd.user_id=$1 ORDER BY hd.units*c.price DESC`, [q.u.id]);
  const t = await one(`SELECT round(COALESCE(SUM(h.units*c.price),0),7)::text AS value, round(COALESCE(SUM(h.units*c.price-h.cost),0),7)::text AS pl
    FROM holdings h JOIN coins c ON c.sym=h.sym WHERE h.user_id=$1`, [q.u.id]);
  r.json({ value: t.value, pl: t.pl, coins: x.rows });
}));

app.get('/api/coins', auth, h(async (q, r) => { // search + sort + paging over all 17,576 coins
  const s = String(q.query.q || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3), off = Math.max(0, Math.min(+q.query.offset || 0, 20000));
  const k = String(q.query.sort), own = k === 'coins' || k === 'value';
  const order = { gain: 'change DESC', lose: 'change ASC', coins: 'un DESC', value: 'vn DESC' }[k] || 'sym';
  const x = await pool.query(`SELECT * FROM (
      SELECT c.sym, c.name, round(c.price,4)::text AS price, COALESCE(h.units,0)::text AS units,
        round(COALESCE(h.units,0)*c.price,7)::text AS value, round(COALESCE(h.units,0)*c.price - COALESCE(h.cost,0),7)::text AS pl,
        COALESCE(h.units,0) AS un, COALESCE(h.units,0)*c.price AS vn,
        (CASE WHEN p.p24>0 THEN (c.price-p.p24)/p.p24*100 ELSE 0 END)::float8 AS change
      FROM coins c LEFT JOIN holdings h ON h.sym=c.sym AND h.user_id=$1
      LEFT JOIN LATERAL (SELECT COALESCE((SELECT price FROM coin_prices WHERE sym=c.sym AND ts<=$2 ORDER BY ts DESC LIMIT 1),
                                         (SELECT price FROM coin_prices WHERE sym=c.sym ORDER BY ts LIMIT 1)) AS p24) p ON true
      WHERE ($3::text='' OR c.sym LIKE '%'||$3::text||'%') AND (NOT $4::boolean OR h.units>0)
    ) t ORDER BY ${order}, sym LIMIT 51 OFFSET $5`, [q.u.id, Date.now() - 864e5, s, own, off]);
  r.json({ more: x.rows.length > 50, coins: x.rows.slice(0, 50).map(({ un, vn, ...c }) => c) });
}));

app.get('/api/coin', auth, h(async (q, r) => {
  const sym = String(q.query.sym || '');
  const c = await one(`SELECT c.sym, c.name, round(c.price,4)::text AS price, COALESCE(h.units,0)::text AS units,
      round(COALESCE(h.units,0)*c.price,7)::text AS value, round(COALESCE(h.units,0)*c.price - COALESCE(h.cost,0),7)::text AS pl
    FROM coins c LEFT JOIN holdings h ON h.sym=c.sym AND h.user_id=$2 WHERE c.sym=$1`, [sym, q.u.id]);
  if (!c) return err(r, 'Unknown coin', 404);
  const R = { '1H': 36e5, '1D': 864e5, '1W': 6048e5, '1M': 2592e6 }, now = Date.now();
  let since = R[q.query.range] ? now - R[q.query.range] : 0;
  if (!since) since = (await one('SELECT MIN(ts) AS m FROM coin_prices WHERE sym=$1', [sym])).m || now - 1;
  const b = Math.max(1, Math.ceil((now - since) / 150)); // ~150 points per chart
  const rows = (await pool.query(`SELECT (ts/$3::bigint)*$3::bigint AS ts, (array_agg(price ORDER BY ts DESC))[1]::float8 AS price
    FROM coin_prices WHERE sym=$1 AND ts>=$2 GROUP BY 1 ORDER BY 1`, [sym, since, b])).rows;
  const history = rows.map(x => [x.ts, x.price]);
  const f = history.length ? history[0][1] : 0, l = history.length ? history[history.length - 1][1] : 0;
  r.json({ ...c, history, change: f ? (l - f) / f * 100 : 0 });
}));

app.post('/api/trade', auth, h(async (q, r) => {
  const { sym, side } = q.body, amount = String(q.body.amount ?? '').trim().toLowerCase();
  if (side !== 'buy' && side !== 'sell') return err(r, 'Invalid trade');
  const all = side === 'sell' && amount === 'all';
  if (!all && !/^\d{1,9}(\.\d{1,2})?$/.test(amount)) return err(r, 'Enter a valid amount, e.g. 2.00');
  const c = all ? 0 : Math.round(parseFloat(amount) * 100);
  if (!all && c < 1) return err(r, 'Amount too small');
  const k = 't' + q.u.id; if (count(k, 6e4) >= 30) return err(r, 'Slow down a little', 429); hit(k);
  const bad = await withTx(async cl => {
    await cl.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [q.u.id]);
    const coin = (await cl.query('SELECT price::text AS price FROM coins WHERE sym=$1 FOR UPDATE', [String(sym)])).rows[0];
    if (!coin) return 'Unknown coin';
    if (side === 'buy') {
      const d = await cl.query('UPDATE users SET balance=balance-$1 WHERE id=$2 AND balance>=$1', [c, q.u.id]);
      if (!d.rowCount) return 'Not enough KOINS';
      await cl.query(`INSERT INTO holdings(user_id,sym,units,cost) VALUES($1,$2,$3::numeric/100/$4::numeric,$3::numeric/100)
        ON CONFLICT(user_id,sym) DO UPDATE SET units=holdings.units+EXCLUDED.units, cost=holdings.cost+EXCLUDED.cost`, [q.u.id, sym, c, coin.price]);
      const cut = ((0.1 + crypto.randomInt(0, 4001) / 1e4) * c / 100).toFixed(10); // price falls by 10-50% of the KOINS invested
      await cl.query('UPDATE coins SET price=GREATEST($2::numeric, price-$3::numeric) WHERE sym=$1', [sym, MIN_P, cut]);
      await cl.query('INSERT INTO coin_prices SELECT sym, $2::bigint, price FROM coins WHERE sym=$1 ON CONFLICT (sym,ts) DO UPDATE SET price=EXCLUDED.price', [sym, Date.now()]);
      return null;
    }
    const hd = (await cl.query('SELECT units::text AS units FROM holdings WHERE user_id=$1 AND sym=$2 FOR UPDATE', [q.u.id, sym])).rows[0];
    if (!hd) return 'You do not own this coin';
    const t = (await cl.query(`SELECT u::text AS u, (u > $3::numeric) AS over, floor(u*$2::numeric*100)::bigint AS cents
      FROM (SELECT CASE WHEN $4::boolean THEN $3::numeric ELSE $1::numeric/100/$2::numeric END AS u) x`, [c, coin.price, hd.units, all])).rows[0];
    if (t.over) return 'You do not own that much';
    await cl.query('UPDATE users SET balance=balance+$1 WHERE id=$2', [all ? t.cents : c, q.u.id]);
    await cl.query('UPDATE holdings SET cost=cost*(1-$3::numeric/units), units=units-$3::numeric WHERE user_id=$1 AND sym=$2', [q.u.id, sym, t.u]);
    await cl.query('DELETE FROM holdings WHERE user_id=$1 AND sym=$2 AND units<=0', [q.u.id, sym]);
    return null;
  });
  bad ? err(r, bad) : r.json({ ok: true });
}));

pool.query(SCHEMA).then(seedCoins)
  .then(() => {
    setInterval(() => tick().catch(e => console.error('tick', e.message)), TICK_MS).unref();
    setInterval(() => pool.query('DELETE FROM coin_prices WHERE ts<$1', [Date.now() - 60 * 864e5]).catch(() => {}), 36e5).unref();
  })
  .then(() => app.listen(process.env.PORT || 3000, () => console.log('KOIN running')))
  .catch(e => { console.error('Database error:', e.message); process.exit(1); });
