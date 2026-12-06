// One serverless function for the whole live test. DB: Turso (free). No SMS/OTP needed.
const crypto = require('crypto');
const SECRET = process.env.LIVE_SECRET || 'missing';
let _db;
const getDb = () => {            // created lazily so a config mistake shows a message instead of a crash
  if (!_db) { const { createClient } = require('@libsql/client/web'); _db = createClient({ url: (process.env.TURSO_URL || '').trim(), authToken: (process.env.TURSO_TOKEN || '').trim() }); }
  return _db;
};
const db = { execute: (x) => getDb().execute(x), batch: (a, m) => getDb().batch(a, m) };
const h = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const sign = (p) => { const b = Buffer.from(JSON.stringify(p)).toString('base64url'); return b + '.' + h(b); };
const verify = (t) => { const [b, s] = (t || '').split('.'); if (!b || s !== h(b)) return null; const p = JSON.parse(Buffer.from(b, 'base64url')); return p.exp > Date.now() ? p : null; };
const q = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const latest = async () => (await q('select * from tests where published=1 order by starts_at desc limit 1'))[0];
const SCHEMA = [
 'create table if not exists tests(id text primary key,title text,starts_at text,ends_at text,duration_min int,neg_mark real,published int default 1)',
 'create table if not exists questions(id integer primary key autoincrement,test_id text,pos int,q_en text,q_hi text,options text,answer int,explanation text)',
 'create table if not exists players(phone text primary key,name text,created_at int)',
 'create table if not exists attempts(test_id text,phone text,started_at int,primary key(test_id,phone))',
 'create table if not exists results(test_id text,phone text,name text,score real,correct int,wrong int,time_sec int,submitted_at int,primary key(test_id,phone))'];

module.exports = async (req, res) => {
  if (req.method === 'GET') {       // open /api/live in the browser to check setup
    const e = process.env, ok = (v) => (v ? 'OK' : 'MISSING');
    let pkg = 'OK'; try { require.resolve('@libsql/client/web'); } catch (x) { pkg = 'NOT INSTALLED - check package.json'; }
    return res.status(200).json({ TURSO_URL: ok(e.TURSO_URL) + (e.TURSO_URL && !/^https?:\/\//.test(e.TURSO_URL.trim()) ? ' - must start with https://' : ''), TURSO_TOKEN: ok(e.TURSO_TOKEN), LIVE_SECRET: ok(e.LIVE_SECRET), ADMIN_KEY: ok(e.ADMIN_KEY), libsql_package: pkg });
  }
  try {
    const b = req.body || {}, a = b.action;
    const user = verify((req.headers.authorization || '').replace('Bearer ', ''));
    if (a === 'setup' || a === 'create_test') {
      if (!process.env.ADMIN_KEY || b.admin_key !== process.env.ADMIN_KEY) return res.status(401).json({ error: 'Wrong admin key' });
      if (a === 'setup') { await db.batch(SCHEMA, 'write'); return res.json({ ok: true }); }
      let qs0 = b.questions; if (qs0 && !Array.isArray(qs0) && Array.isArray(qs0.questions)) qs0 = qs0.questions;
      if (!Array.isArray(qs0) || !qs0.length) return res.status(400).json({ error: 'Questions must be a list: [ {...}, {...} ]. Paste only the list of questions, starting with [ and ending with ].' });
      const badQ = qs0.findIndex((x) => !x || !x.q_en || !Array.isArray(x.options) || typeof x.answer !== 'number');
      if (badQ >= 0) return res.status(400).json({ error: 'Question ' + (badQ + 1) + ' needs q_en, options (a list) and answer (a number, first option = 0).' });
      b.questions = qs0;
      const id = crypto.randomUUID(), t = b.test, st = [{ sql: 'insert into tests(id,title,starts_at,ends_at,duration_min,neg_mark) values(?,?,?,?,?,?)', args: [id, t.title, t.starts_at, t.ends_at, t.duration_min, t.neg_mark] }];
      b.questions.forEach((x, i) => st.push({ sql: 'insert into questions(test_id,pos,q_en,q_hi,options,answer,explanation) values(?,?,?,?,?,?,?)', args: [id, i, x.q_en, x.q_hi || '', JSON.stringify(x.options), x.answer, x.explanation || ''] }));
      await db.batch(st, 'write'); return res.json({ ok: true, id, questions: b.questions.length });
    }
    if (a === 'current') { const t = await latest(); return res.json({ test: t && { id: t.id, title: t.title, starts_at: t.starts_at, ends_at: t.ends_at, duration_min: t.duration_min }, now: Date.now() }); }
    if (a === 'board') {
      const r = await q('select name,score,correct,wrong,time_sec from results where test_id=? order by score desc,time_sec asc limit 50', [b.test_id]);
      let rk = 0; r.forEach((x, i) => { if (i === 0 || x.score !== r[i - 1].score || x.time_sec !== r[i - 1].time_sec) rk = i + 1; x.rank = rk; });
      return res.json({ rows: r });
    }
    if (a === 'login') {
      const name = String(b.name || '').trim().slice(0, 30), phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
      if (name.length < 2 || phone.length !== 10) return res.status(400).json({ error: 'Enter your name and 10-digit mobile number' });
      await q('insert into players(phone,name,created_at) values(?,?,?) on conflict(phone) do update set name=excluded.name', [phone, name, Date.now()]);
      return res.json({ token: sign({ phone, name, exp: Date.now() + 30 * 864e5 }), name });
    }
    if (!user) return res.status(401).json({ error: 'Please login again' });
    const t = (await q('select * from tests where id=?', [b.test_id]))[0], now = Date.now();
    if (!t) return res.status(404).json({ error: 'Test not found' });
    if (a === 'start') {
      if (now < +new Date(t.starts_at)) return res.status(403).json({ error: 'Test has not started yet' });
      if ((await q('select 1 from results where test_id=? and phone=?', [t.id, user.phone])).length) return res.status(409).json({ error: 'You have already submitted this test' });
      let at = (await q('select started_at from attempts where test_id=? and phone=?', [t.id, user.phone]))[0];
      if (!at) { if (now > +new Date(t.ends_at)) return res.status(403).json({ error: 'Entry is closed' }); await q('insert into attempts values(?,?,?)', [t.id, user.phone, now]); at = { started_at: now }; }
      const qs = (await q('select id,q_en,q_hi,options from questions where test_id=? order by pos', [t.id])).map((x) => ({ ...x, options: JSON.parse(x.options) }));
      return res.json({ seconds_left: Math.max(0, t.duration_min * 60 - Math.floor((now - at.started_at) / 1000)), questions: qs });
    }
    if (a === 'submit') {
      const at = (await q('select started_at from attempts where test_id=? and phone=?', [t.id, user.phone]))[0];
      if (!at) return res.status(403).json({ error: 'No attempt found' });
      const used = Math.floor((now - at.started_at) / 1000);
      if (used > t.duration_min * 60 + 20) return res.status(403).json({ error: 'Time is over' });
      const key = await q('select id,answer,explanation from questions where test_id=?', [t.id]), ans = b.answers || {};
      let c = 0, w = 0; key.forEach((k) => { const g = ans[k.id]; if (g == null) return; g === k.answer ? c++ : w++; });
      const score = +(c - w * t.neg_mark).toFixed(2), ts = Math.min(used, t.duration_min * 60);
      try { await q('insert into results values(?,?,?,?,?,?,?,?)', [t.id, user.phone, user.name, score, c, w, ts, now]); } catch (e) { return res.status(409).json({ error: 'Already submitted' }); }
      const rank = +(await q('select count(*)+1 as r from results where test_id=? and (score>? or (score=? and time_sec<?))', [t.id, score, score, ts]))[0].r;
      return res.json({ score, correct: c, wrong: w, total: key.length, rank, key });
    }
    res.status(400).json({ error: 'Unknown action' });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Server error: ' + String(e.message || e).slice(0, 200) }); }
};
