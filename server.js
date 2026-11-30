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
ALTER TABLE coins ADD COLUMN IF NOT EXISTS pk NUMERIC(40,10);
ALTER TABLE coins ADD COLUMN IF NOT EXISTS pc NUMERIC(40,12);
ALTER TABLE coins ADD COLUMN IF NOT EXISTS base NUMERIC(24,10);
ALTER TABLE coins ADD COLUMN IF NOT EXISTS sent DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE coins ADD COLUMN IF NOT EXISTS vol DOUBLE PRECISION NOT NULL DEFAULT 1;
ALTER TABLE coins ADD COLUMN IF NOT EXISTS upd BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS market_state(id INT PRIMARY KEY, mood DOUBLE PRECISION NOT NULL, ts BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS news(id SERIAL PRIMARY KEY, sym TEXT NOT NULL, ts BIGINT NOT NULL, headline TEXT NOT NULL, impact DOUBLE PRECISION NOT NULL);
CREATE INDEX IF NOT EXISTS news_ts ON news(ts DESC); CREATE INDEX IF NOT EXISTS news_s ON news(sym, ts DESC);
CREATE TABLE IF NOT EXISTS coin_prices(sym TEXT NOT NULL, ts BIGINT NOT NULL, price NUMERIC(24,10) NOT NULL, PRIMARY KEY(sym, ts));
CREATE TABLE IF NOT EXISTS holdings(user_id INT NOT NULL, sym TEXT NOT NULL, units NUMERIC(30,12) NOT NULL CHECK (units >= 0), cost NUMERIC(30,10) NOT NULL DEFAULT 0, PRIMARY KEY(user_id, sym));`;

// ---- Market simulation ----
// Each coin is a liquidity pool (pk KOINS, pc coins, price = pk/pc): buys raise the price, sells lower it, 1% fee stays in the pool.
// Between trades the price evolves in 5-minute steps (caught up lazily): market mood + the coin's sentiment + random news
// + a slow pull toward a fair value (more value held lifts it, more coins held lowers it) + noise with volatility clustering.
const STEP = 3e5, FEE = 0.99;
const EV = [ // [weight, sign, min, max, kind, headline A, headline B]
  [4, 1, .05, .20, 'partnership', '{s} announces a partnership with a major platform', 'A new investor backs {s}'],
  [3, 1, .03, .15, 'listing', '{s} gets listed on a popular trading app', 'Trading volume for {s} surges'],
  [3, 1, .02, .10, 'buzz', '{s} trends across social media', 'A well-known creator praises {s}'],
  [2, 1, .08, .30, 'whale', 'A whale accumulates {s}', 'Large buy orders appear for {s}'],
  [2, -1, .08, .30, 'dump', 'A whale dumps {s}', 'Large sell orders hit {s}'],
  [2, -1, .05, .25, 'hack', 'Security breach reported at {s}', '{s} users report stolen funds'],
  [3, -1, .03, .12, 'rumor', 'Rumors of trouble swirl around {s}', 'Analysts turn cautious on {s}'],
  [2, -1, .05, .20, 'regulation', 'Regulators scrutinise {s}', 'A ban on {s} is proposed'],
];
const COLL = [.6, -1, .7, .9, 'collapse', '{s} collapses as confidence vanishes', 'Panic selling crushes {s}']; // thin coins only
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const pick = l => { let x = Math.random() * l.reduce((s, e) => s + e[0], 0); for (const e of l) if ((x -= e[0]) < 0) return e; return l[0]; };
const moodLabel = m => m > .25 ? 'Bullish' : m < -.25 ? 'Bearish' : 'Neutral';

async function advance(cl, sym, now, dense) { // locks the coin row, simulates the time since it was last updated
  const c = (await cl.query('SELECT * FROM coins WHERE sym=$1 FOR UPDATE', [sym])).rows[0];
  if (!c) return null;
  const steps = Math.min(288, Math.floor((now - c.upd) / STEP));
  if (steps < 1) return c;
  const m = (await cl.query('SELECT mood FROM market_state WHERE id=1')).rows[0].mood;
  const N = (await cl.query('SELECT COALESCE(SUM(units),0)::float8 AS n FROM holdings WHERE sym=$1', [sym])).rows[0].n;
  const f = k => { const x = Math.sin(c.seed * 12.9898 + k * 78.233) * 43758.5453; return x - Math.floor(x); }; // coin "personality" from its seed
  const sigma = .003 + .012 * f(1), sens = .5 + 1.5 * f(2), beta = .5 + f(3), trend = (f(4) - .5) * 4e-5;
  const pc = +c.pc, base = +c.base, thin = +c.pk < 80, t0 = +c.upd, ts = [], ps = [], news = [];
  let price = c.pk / pc, sent = c.sent, vol = c.vol;
  for (let i = 1; i <= steps; i++) {
    const anchor = base * (1 + Math.log1p(N * price / 100)) / (1 + N / pc);
    let r = trend + beta * m * 5e-4 + sent * 1.5e-3 + 3e-4 * Math.log(anchor / price) + sigma * vol * gauss();
    if (Math.random() < 4e-4) { // a news event
      const e = pick(thin ? [...EV, COLL] : EV), imp = clamp(e[1] * (e[2] + Math.random() * (e[3] - e[2])) * (e[4] === 'collapse' ? 1 : sens), -.95, 1.5);
      r += Math.log(1 + imp); sent = clamp(sent + Math.sign(imp) * Math.min(1, Math.abs(imp) * 3), -1, 1); vol = Math.min(4, vol + Math.abs(imp) * 4);
      news.push([t0 + i * STEP, e[5 + (Math.random() < .5 ? 0 : 1)].replace('{s}', sym), imp]);
    }
    r = clamp(r, -.9, .7); price = Math.max(1e-8, price * Math.exp(r));
    sent = clamp(sent * .97 + gauss() * .02, -1, 1);
    vol = Math.min(4, 1 + (vol - 1) * .93 + 8 * Math.max(0, Math.abs(r) - 2 * sigma));
    if (dense && i % 3 === 0) { ts.push(t0 + i * STEP); ps.push(price); }
  }
  const end = (now - t0) / STEP > 288 ? now : t0 + steps * STEP;
  ts.push(end); ps.push(price);
  await cl.query('UPDATE coins SET pk=$2::numeric, price=round($3::numeric,10), sent=$4, vol=$5, upd=$6 WHERE sym=$1', [sym, price * pc, price, sent, vol, end]);
  await cl.query('INSERT INTO coin_prices SELECT $1::text, unnest($2::bigint[]), unnest($3::numeric[]) ON CONFLICT DO NOTHING', [sym, ts, ps]);
  for (const n of news) await cl.query('INSERT INTO news(sym,ts,headline,impact) VALUES($1,$2,$3,$4)', [sym, n[0], n[1], n[2]]);
  return c;
}

let ticking = false;
async function tick() { // every 5 min: move the market mood, then update held coins plus a rotating batch of others
  if (ticking) return; ticking = true;
  try {
    const now = Date.now(), ms = await one('SELECT mood FROM market_state WHERE id=1');
    let mood = clamp(ms.mood * .995 + gauss() * .03, -1, 1);
    if (Math.random() < .004) mood = clamp(mood + (Math.random() < .5 ? -1 : 1) * (.3 + Math.random() * .4), -1, 1); // regime shift
    await pool.query('UPDATE market_state SET mood=$1, ts=$2 WHERE id=1', [mood, now]);
    const held = (await pool.query('SELECT DISTINCT sym FROM holdings')).rows.map(x => x.sym);
    const rest = (await pool.query('SELECT sym FROM coins WHERE sym<>ALL($1::text[]) ORDER BY upd LIMIT 500', [held])).rows.map(x => x.sym);
    for (const [l, d] of [[held, true], [rest, false]]) for (const s of l) await withTx(cl => advance(cl, s, now, d)).catch(e => console.error('advance', e.message));
  } finally { ticking = false; }
}
async function seedCoins() {
  await pool.query(`INSERT INTO coins(sym,name,price,seed)
    SELECT s, s||' Coin', round((0.0001+random()*0.0009)::numeric,10), random()
    FROM (SELECT chr(65+a)||chr(65+b)||chr(65+c) AS s FROM generate_series(0,25) a, generate_series(0,25) b, generate_series(0,25) c) z
    ON CONFLICT DO NOTHING`);
  // build each coin's pool from its current price; depth 20-500 KOINS from its seed (thin coins = jumpy)
  await pool.query(`UPDATE coins c SET base=c.price, upd=$1::bigint, pk=round(b.d::numeric,10), pc=round((b.d/c.price::float8)::numeric,12)
    FROM (SELECT sym, 20+480*power(x-floor(x),2) AS d FROM (SELECT sym, sin(seed*12.9898+391.165)*43758.5453 AS x FROM coins WHERE pk IS NULL) a) b WHERE c.sym=b.sym`, [Date.now()]);
  await pool.query('INSERT INTO market_state VALUES(1,0,$1::bigint) ON CONFLICT DO NOTHING', [Date.now()]);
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
app.get('/api/market', auth, h(async (q, r) => { // totals, the coins you own, market mood and news
  const x = await pool.query(`SELECT c.sym, c.name, round(c.price,7)::text AS price, hd.units::text AS units,
      round(hd.units*c.price,7)::text AS value, round(hd.units*c.price - hd.cost,7)::text AS pl
    FROM holdings hd JOIN coins c ON c.sym=hd.sym WHERE hd.user_id=$1 ORDER BY hd.units*c.price DESC`, [q.u.id]);
  const t = await one(`SELECT round(COALESCE(SUM(h.units*c.price),0),7)::text AS value, round(COALESCE(SUM(h.units*c.price-h.cost),0),7)::text AS pl
    FROM holdings h JOIN coins c ON c.sym=h.sym WHERE h.user_id=$1`, [q.u.id]);
  const n = await pool.query(`SELECT sym, ts, headline, impact FROM news n WHERE ts>$2
    ORDER BY EXISTS(SELECT 1 FROM holdings h WHERE h.user_id=$1 AND h.sym=n.sym) DESC, ts DESC LIMIT 8`, [q.u.id, Date.now() - 3 * 864e5]);
  r.json({ value: t.value, pl: t.pl, coins: x.rows, news: n.rows, mood: moodLabel((await one('SELECT mood FROM market_state WHERE id=1')).mood) });
}));

app.get('/api/coins', auth, h(async (q, r) => { // search + sort + paging over all 17,576 coins
  const s = String(q.query.q || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3), off = Math.max(0, Math.min(+q.query.offset || 0, 20000));
  const k = String(q.query.sort), own = k === 'coins' || k === 'value';
  const order = { gain: 'change DESC', lose: 'change ASC', coins: 'un DESC', value: 'vn DESC' }[k] || 'sym';
  const x = await pool.query(`SELECT * FROM (
      SELECT c.sym, c.name, round(c.price,7)::text AS price, COALESCE(h.units,0)::text AS units,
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
  await withTx(cl => advance(cl, sym, Date.now(), true)); // bring this coin's price up to date
  const c = await one(`SELECT c.sym, c.name, round(c.price,7)::text AS price, c.sent, COALESCE(h.units,0)::text AS units,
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
  const news = (await pool.query('SELECT sym, ts, headline, impact FROM news WHERE sym=$1 ORDER BY ts DESC LIMIT 5', [sym])).rows;
  const { sent, ...rest } = c;
  r.json({ ...rest, history, news, mood: moodLabel(sent), change: f ? (l - f) / f * 100 : 0 });
}));

app.get('/api/quote', auth, h(async (q, r) => { // preview of a trade: coins, fee, price impact
  const sym = String(q.query.sym || ''), sell = q.query.side === 'sell', all = sell && q.query.amount === 'all', a = parseFloat(q.query.amount);
  const c = await one('SELECT pk::float8 AS pk, pc::float8 AS pc FROM coins WHERE sym=$1', [sym]);
  if (!c || (!all && !(a > 0))) return r.json({});
  let units, koins;
  if (!sell) { koins = a; units = c.pc - c.pk * c.pc / (c.pk + a * FEE); }
  else if (all) {
    const hd = await one('SELECT units::float8 AS u FROM holdings WHERE user_id=$1 AND sym=$2', [q.u.id, sym]);
    units = hd ? hd.u : 0; koins = (c.pk - c.pk * c.pc / (c.pc + units)) * FEE;
  } else { if (a / FEE >= c.pk) return r.json({}); koins = a; units = c.pk * c.pc / (c.pk - a / FEE) - c.pc; }
  const pk = sell ? c.pk - koins : c.pk + koins, pcc = sell ? c.pc + units : c.pc - units;
  r.json({ units, koins, fee: sell ? koins / FEE * (1 - FEE) : koins * (1 - FEE), impact: (pk / pcc / (c.pk / c.pc) - 1) * 100 });
}));

app.post('/api/trade', auth, h(async (q, r) => {
  const { sym, side } = q.body, amount = String(q.body.amount ?? '').trim().toLowerCase();
  if (side !== 'buy' && side !== 'sell') return err(r, 'Invalid trade');
  const all = side === 'sell' && amount === 'all';
  if (!all && !/^\d{1,9}(\.\d{1,2})?$/.test(amount)) return err(r, 'Enter a valid amount, e.g. 2.00');
  const c = all ? 0 : Math.round(parseFloat(amount) * 100);
  if (!all && c < 1) return err(r, 'Amount too small');
  const k = 't' + q.u.id; if (count(k, 6e4) >= 30) return err(r, 'Slow down a little', 429); hit(k);
  const S = String(sym);
  const bad = await withTx(async cl => {
    await cl.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [q.u.id]);
    if (!await advance(cl, S, Date.now(), true)) return 'Unknown coin';
    if (side === 'buy') {
      const d = await cl.query('UPDATE users SET balance=balance-$1 WHERE id=$2 AND balance>=$1', [c, q.u.id]);
      if (!d.rowCount) return 'Not enough KOINS';
      const t = (await cl.query('SELECT pk::float8 AS pkf, (pc - pk*pc/(pk + $1::numeric/100*0.99))::text AS u FROM coins WHERE sym=$2', [c, S])).rows[0];
      await cl.query(`INSERT INTO holdings(user_id,sym,units,cost) VALUES($1,$2,$3::numeric,$4::numeric/100)
        ON CONFLICT(user_id,sym) DO UPDATE SET units=holdings.units+EXCLUDED.units, cost=holdings.cost+EXCLUDED.cost`, [q.u.id, S, t.u, c]);
      await cl.query(`UPDATE coins SET pk=pk+$2::numeric/100, pc=pc-$3::numeric, price=round((pk+$2::numeric/100)/(pc-$3::numeric),10),
        sent=GREATEST(-1,LEAST(1,sent+$4::float8)) WHERE sym=$1`, [S, c, t.u, Math.min(.3, c / 100 / t.pkf * 2)]); // heavy buying builds FOMO
    } else {
      const hd = (await cl.query('SELECT units::text AS units FROM holdings WHERE user_id=$1 AND sym=$2 FOR UPDATE', [q.u.id, S])).rows[0];
      if (!hd) return 'You do not own this coin';
      const t = (await cl.query(`SELECT u::text AS u, pkf, floor((pk - pk*pc/(pc+u))*0.99*100)::bigint AS cents, (u > $4::numeric) AS over FROM (
          SELECT pk, pc, pk::float8 AS pkf, CASE WHEN $3::boolean THEN $4::numeric ELSE pk*pc/(pk-$1::numeric/100/0.99) - pc END AS u
          FROM coins WHERE sym=$2 AND ($3::boolean OR pk > $1::numeric/100/0.99)) x`, [c, S, all, hd.units])).rows[0];
      if (!t) return 'That is more than this coin can pay out right now';
      if (t.over) return 'You do not own that much';
      const pay = all ? t.cents : c;
      await cl.query('UPDATE users SET balance=balance+$1 WHERE id=$2', [pay, q.u.id]);
      await cl.query(`UPDATE coins SET pk=pk-$2::numeric/100, pc=pc+$3::numeric, price=round((pk-$2::numeric/100)/(pc+$3::numeric),10),
        sent=GREATEST(-1,LEAST(1,sent-$4::float8)) WHERE sym=$1`, [S, pay, t.u, Math.min(.3, pay / 100 / t.pkf * 2)]); // heavy selling builds panic
      await cl.query('UPDATE holdings SET cost=cost*(1-$3::numeric/units), units=units-$3::numeric WHERE user_id=$1 AND sym=$2', [q.u.id, S, t.u]);
      await cl.query('DELETE FROM holdings WHERE user_id=$1 AND sym=$2 AND units<=0', [q.u.id, S]);
    }
    await cl.query('INSERT INTO coin_prices SELECT sym, $2::bigint, price FROM coins WHERE sym=$1 ON CONFLICT (sym,ts) DO UPDATE SET price=EXCLUDED.price', [S, Date.now()]);
    return null;
  });
  bad ? err(r, bad) : r.json({ ok: true });
}));

pool.query(SCHEMA).then(seedCoins)
  .then(() => {
    setInterval(() => tick().catch(e => console.error('tick', e.message)), STEP).unref();
    setTimeout(() => tick().catch(e => console.error('tick', e.message)), 3000).unref();
    setInterval(() => { pool.query('DELETE FROM coin_prices WHERE ts<$1', [Date.now() - 14 * 864e5]).catch(() => {}); pool.query('DELETE FROM news WHERE ts<$1', [Date.now() - 14 * 864e5]).catch(() => {}); }, 36e5).unref();
  })
  .then(() => app.listen(process.env.PORT || 3000, () => console.log('KOIN running')))
  .catch(e => { console.error('Database error:', e.message); process.exit(1); });
