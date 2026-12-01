import express from 'express'; import cors from 'cors'; import pg from 'pg';
import bcrypt from 'bcryptjs'; import jwt from 'jsonwebtoken'; import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const SECRET = process.env.JWT_SECRET, V = '/api/v1';
const STAGES = ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'];
const NEXT = { lead: ['qualified', 'lost'], qualified: ['proposal', 'lost'], proposal: ['negotiation', 'lost'], negotiation: ['won', 'lost'], won: [], lost: [] };
const app = express(); app.use(cors()); app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => { req.id = crypto.randomUUID(); res.setHeader('x-request-id', req.id);
  console.log(JSON.stringify({ rid: req.id, method: req.method, path: req.url })); next(); });
const wrap = f => (q, s, n) => f(q, s, n).catch(n);
const auth = roles => (q, s, n) => { try {
  q.user = jwt.verify((q.headers.authorization || '').slice(7), SECRET);
  if (roles && !roles.includes(q.user.role)) return s.status(403).json({ error: 'forbidden' }); n();
} catch { s.status(401).json({ error: 'unauthorized' }); } };
const sign = u => jwt.sign({ id: u.id, role: u.role, email: u.email, team: u.team_id }, SECRET, { expiresIn: '2h' });
const rows = async (sql, p = [], c = pool) => (await c.query(sql, p)).rows;
const audit = (uid, action, entity, id, detail, c = pool) => c.query('INSERT INTO audit_log(user_id,action,entity,entity_id,detail) VALUES($1,$2,$3,$4,$5)', [uid, action, entity, id, detail]);

// ---- Team visibility rules (enforced in SQL). Params: $1 role, $2 user id, $3 team id ----
const VIS_OPP = `($1='admin' OR o.owner_id=$2 OR EXISTS(SELECT 1 FROM opportunity_team t WHERE t.opportunity_id=o.id AND t.user_id=$2)
  OR ($1='manager' AND EXISTS(SELECT 1 FROM users u WHERE u.id=o.owner_id AND u.team_id=$3)))`;
const VIS_CON = `($1='admin' OR c.owner_id=$2 OR ($1='manager' AND EXISTS(SELECT 1 FROM users u WHERE u.id=c.owner_id AND u.team_id=$3)))`;
const me = u => [u.role, u.id, u.team ?? 0];
const getOpp = async (u, id, c = pool, lock = '') => (await rows(`SELECT o.* FROM opportunities o WHERE o.id=$4 AND ${VIS_OPP} ${lock}`, [...me(u), id], c))[0];
const getCon = async (u, id) => (await rows(`SELECT c.* FROM contacts c WHERE c.id=$4 AND ${VIS_CON}`, [...me(u), id]))[0];
const shape = (u, o) => (u.role === 'support' ? { ...o, amount_cents: null } : o);   // field restriction
const page = q => [Math.min(+q.query.limit || 50, 200), +q.query.offset || 0];
app.get('/health', wrap(async (_q, s) => { await pool.query('SELECT 1'); s.json({ ok: true }); }));

// ---- Auth + admin ----
const limiter = rateLimit({ windowMs: 60000, limit: 40 });
app.post(`${V}/auth/register`, limiter, wrap(async (q, s) => {
  const { email, password, role, teamId } = q.body;
  if (!/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 8) return s.status(400).json({ error: 'Valid email and 8+ char password required' });
  const r = email === process.env.ADMIN_EMAIL ? 'admin' : ['marketing', 'support'].includes(role) ? role : 'rep';   // manager only via admin
  try { const u = (await rows('INSERT INTO users(email,password_hash,role,team_id) VALUES($1,$2,$3,$4) RETURNING id,email,role,team_id', [email, await bcrypt.hash(password, 10), r, [1, 2].includes(teamId) ? teamId : 1]))[0];
    s.status(201).json({ token: sign(u), user: u });
  } catch (e) { if (e.code === '23505') return s.status(409).json({ error: 'Email already registered' }); throw e; }
}));
app.post(`${V}/auth/login`, limiter, wrap(async (q, s) => {
  const u = (await rows('SELECT * FROM users WHERE email=$1', [q.body.email]))[0];
  if (!u || !(await bcrypt.compare(q.body.password || '', u.password_hash))) return s.status(401).json({ error: 'Wrong email or password' });
  s.json({ token: sign(u), user: { id: u.id, email: u.email, role: u.role, team_id: u.team_id } });
}));
app.get(`${V}/users`, auth(), wrap(async (_q, s) => s.json(await rows('SELECT id,email,role,team_id FROM users ORDER BY id'))));
app.patch(`${V}/users/:id/role`, auth(['admin']), wrap(async (q, s) => {
  if (!['rep', 'manager', 'marketing', 'support'].includes(q.body.role)) return s.status(400).json({ error: 'bad role' });
  await pool.query('UPDATE users SET role=$1 WHERE id=$2', [q.body.role, q.params.id]); await audit(q.user.id, 'role_change', 'user', +q.params.id, q.body.role); s.json({ ok: true });
}));
app.get(`${V}/audit`, auth(['admin']), wrap(async (_q, s) => s.json(await rows('SELECT * FROM audit_log ORDER BY id DESC LIMIT 100'))));

// ---- Companies (org-wide) ----
const WRITERS = ['rep', 'manager', 'marketing', 'admin'];
app.post(`${V}/companies`, auth(WRITERS), wrap(async (q, s) => {
  if (!q.body.name?.trim()) return s.status(400).json({ error: 'name required' });
  const r = await rows('INSERT INTO companies(name,industry,created_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING *', [q.body.name.trim(), q.body.industry || null, q.user.id]);
  r.length ? s.status(201).json(r[0]) : s.status(409).json({ error: 'duplicate_company' });
}));
app.get(`${V}/companies`, auth(), wrap(async (q, s) => { const [l, o] = page(q);
  s.json(await rows(`SELECT * FROM companies WHERE ($1::text IS NULL OR name ILIKE '%'||$1||'%') ORDER BY id DESC LIMIT $2 OFFSET $3`, [q.query.q || null, l, o])); }));

// ---- Contacts (private to owner / their manager) + dedupe + many-to-many ----
app.post(`${V}/contacts`, auth(WRITERS), wrap(async (q, s) => {
  const { name, email, phone } = q.body;
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '')) return s.status(400).json({ error: 'name and valid email required' });
  const r = await rows('INSERT INTO contacts(name,email,phone,owner_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *', [name.trim(), email.trim().toLowerCase(), phone || null, q.user.id]);
  r.length ? s.status(201).json(r[0]) : s.status(409).json({ error: 'duplicate_contact' });
}));
app.get(`${V}/contacts`, auth(), wrap(async (q, s) => { const [l, o] = page(q);
  s.json(await rows(`SELECT c.id,c.name,c.email,c.phone,
    (SELECT coalesce(json_agg(json_build_object('id',co.id,'name',co.name)),'[]') FROM contact_companies cc JOIN companies co ON co.id=cc.company_id WHERE cc.contact_id=c.id) AS companies
    FROM contacts c WHERE ${VIS_CON} ORDER BY c.id DESC LIMIT $4 OFFSET $5`, [...me(q.user), l, o])); }));
app.get(`${V}/contacts/:id`, auth(), wrap(async (q, s) => {
  const c = await getCon(q.user, q.params.id); if (!c) return s.status(404).json({ error: 'Not found' });
  await audit(q.user.id, 'view_contact', 'contact', c.id, null);   // sensitive-data access audit
  c.companies = await rows('SELECT co.id,co.name FROM contact_companies cc JOIN companies co ON co.id=cc.company_id WHERE cc.contact_id=$1', [c.id]); s.json(c);
}));
app.post(`${V}/contacts/:id/companies`, auth(WRITERS), wrap(async (q, s) => {
  if (!(await getCon(q.user, q.params.id))) return s.status(404).json({ error: 'Not found' });
  if (!(await rows('SELECT 1 FROM companies WHERE id=$1', [q.body.companyId])).length) return s.status(404).json({ error: 'Company not found' });
  await pool.query('INSERT INTO contact_companies VALUES($1,$2) ON CONFLICT DO NOTHING', [q.params.id, q.body.companyId]); s.status(201).json({ linked: true });
}));
app.delete(`${V}/contacts/:id/companies/:cid`, auth(WRITERS), wrap(async (q, s) => {
  if (!(await getCon(q.user, q.params.id))) return s.status(404).json({ error: 'Not found' });
  await pool.query('DELETE FROM contact_companies WHERE contact_id=$1 AND company_id=$2', [q.params.id, q.params.cid]); s.json({ unlinked: true });
}));
app.get(`${V}/contacts/:id/score`, auth(), wrap(async (q, s) => {   // explainable lead score from FastAPI
  const c = await getCon(q.user, q.params.id); if (!c) return s.status(404).json({ error: 'Not found' });
  const n = (await rows('SELECT count(*)::int n FROM contact_companies WHERE contact_id=$1', [c.id]))[0].n;
  const body = { has_phone: !!c.phone, company_count: n, business_email: !/@(gmail|yahoo|hotmail|outlook)\./i.test(c.email), open_opps: 0, activities: 0 };
  try { s.json(await (await fetch(`${process.env.AI_URL}/score`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(2000) })).json()); }
  catch { s.json({ degraded: true, score: null, note: 'Scoring service unavailable' }); }
}));
app.post(`${V}/import/contacts`, auth(WRITERS), wrap(async (q, s) => {   // idempotent CSV-style import
  const list = q.body.rows; if (!Array.isArray(list) || list.length > 500) return s.status(400).json({ error: 'rows[] required (max 500)' });
  const out = { created: 0, duplicates: 0, invalid: [] };
  for (const [i, r] of list.entries()) {
    if (!r.name?.trim() || !/^\S+@\S+\.\S+$/.test(r.email || '')) { out.invalid.push({ row: i + 1, reason: 'name/email invalid' }); continue; }
    const x = await pool.query('INSERT INTO contacts(name,email,phone,owner_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [r.name.trim(), r.email.trim().toLowerCase(), r.phone || null, q.user.id]);
    x.rowCount ? out.created++ : out.duplicates++;
  }
  await audit(q.user.id, 'import', 'contact', null, JSON.stringify(out)); s.json(out);
}));

// ---- Opportunities: explicit transitions, optimistic locking, collaborators ----
app.post(`${V}/opportunities`, auth(['rep', 'manager', 'admin']), wrap(async (q, s) => {
  const { title, amount, companyId } = q.body;
  if (!title?.trim() || !(amount >= 0)) return s.status(400).json({ error: 'title and amount>=0 required' });
  s.status(201).json((await rows('INSERT INTO opportunities(title,amount_cents,owner_id,company_id) VALUES($1,$2,$3,$4) RETURNING *', [title.trim(), Math.round(amount * 100), q.user.id, companyId || null]))[0]);
}));
app.get(`${V}/opportunities`, auth(), wrap(async (q, s) => s.json((await rows(
  `SELECT o.*,c.name AS company,ow.email AS owner_email,(SELECT count(*)::int FROM opportunity_team t WHERE t.opportunity_id=o.id) AS collaborators
   FROM opportunities o LEFT JOIN companies c ON c.id=o.company_id JOIN users ow ON ow.id=o.owner_id WHERE ${VIS_OPP} ORDER BY o.id DESC LIMIT 200`, me(q.user))).map(o => shape(q.user, o)))));
app.get(`${V}/opportunities/:id`, auth(), wrap(async (q, s) => {
  const o = await getOpp(q.user, q.params.id); if (!o) return s.status(404).json({ error: 'Not found' });
  const team = await rows('SELECT u.id,u.email FROM opportunity_team t JOIN users u ON u.id=t.user_id WHERE t.opportunity_id=$1', [o.id]);
  const acts = await rows('SELECT a.kind,a.note,a.created_at,u.email FROM activities a JOIN users u ON u.id=a.user_id WHERE a.opportunity_id=$1 ORDER BY a.id DESC', [o.id]);
  s.json({ ...shape(q.user, o), team, activities: acts });
}));
app.post(`${V}/opportunities/:id/team`, auth(['rep', 'manager', 'admin']), wrap(async (q, s) => {
  const o = await getOpp(q.user, q.params.id); if (!o) return s.status(404).json({ error: 'Not found' });
  const owner = (await rows('SELECT team_id FROM users WHERE id=$1', [o.owner_id]))[0];
  const allowed = q.user.role === 'admin' || o.owner_id === q.user.id || (q.user.role === 'manager' && owner.team_id === q.user.team);
  if (!allowed) return s.status(403).json({ error: 'Only the owner or a manager can add collaborators' });
  if (!(await rows('SELECT 1 FROM users WHERE id=$1', [q.body.userId])).length) return s.status(404).json({ error: 'User not found' });
  await pool.query('INSERT INTO opportunity_team VALUES($1,$2) ON CONFLICT DO NOTHING', [o.id, q.body.userId]);
  await audit(q.user.id, 'add_collaborator', 'opportunity', o.id, String(q.body.userId)); s.status(201).json({ added: true });
}));
app.post(`${V}/opportunities/:id/activities`, auth(), wrap(async (q, s) => {
  const o = await getOpp(q.user, q.params.id); if (!o) return s.status(404).json({ error: 'Not found' });
  if (!['call', 'email', 'meeting', 'note'].includes(q.body.kind) || !q.body.note?.trim()) return s.status(400).json({ error: 'kind and note required' });
  s.status(201).json((await rows('INSERT INTO activities(opportunity_id,user_id,kind,note) VALUES($1,$2,$3,$4) RETURNING *', [o.id, q.user.id, q.body.kind, q.body.note.trim()]))[0]);
}));
app.patch(`${V}/opportunities/:id/stage`, auth(['rep', 'manager', 'admin']), wrap(async (q, s) => {
  const { stage, version } = q.body;
  if (!STAGES.includes(stage) || !Number.isInteger(version)) return s.status(400).json({ error: 'stage and version required' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const o = await getOpp(q.user, q.params.id, c, 'FOR UPDATE OF o');
    if (!o) { await c.query('ROLLBACK'); return s.status(404).json({ error: 'Not found' }); }
    if (o.version !== version) { await c.query('ROLLBACK'); return s.status(409).json({ error: 'stale_version', current: o.version }); }
    if (!NEXT[o.stage].includes(stage)) { await c.query('ROLLBACK'); return s.status(409).json({ error: 'invalid_transition', from: o.stage, to: stage }); }
    const u = (await rows('UPDATE opportunities SET stage=$1,version=version+1 WHERE id=$2 RETURNING *', [stage, o.id], c))[0];
    await audit(q.user.id, 'stage_change', 'opportunity', o.id, `${o.stage}->${stage}`, c);
    for (const r of await rows('SELECT * FROM automation_rules WHERE trigger_stage=$1', [stage], c)) {   // automation: only creates tasks => no loops; once per rule+opp
      const run = await c.query('INSERT INTO automation_runs(rule_id,opportunity_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [r.id, o.id]);
      if (run.rowCount) await c.query('INSERT INTO tasks(user_id,opportunity_id,title) VALUES($1,$2,$3)', [o.owner_id, o.id, r.task_title]);
    }
    await c.query('COMMIT'); s.json(u);
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}));

// ---- Tasks, automation rules, forecast ----
app.get(`${V}/tasks`, auth(), wrap(async (q, s) => s.json(await rows('SELECT * FROM tasks WHERE user_id=$1 ORDER BY id DESC', [q.user.id]))));
app.get(`${V}/automation/rules`, auth(['manager', 'admin']), wrap(async (_q, s) => s.json(await rows('SELECT * FROM automation_rules'))));
app.post(`${V}/automation/rules`, auth(['manager', 'admin']), wrap(async (q, s) => {
  if (!STAGES.includes(q.body.triggerStage) || !q.body.taskTitle?.trim()) return s.status(400).json({ error: 'triggerStage and taskTitle required' });
  s.status(201).json((await rows('INSERT INTO automation_rules(trigger_stage,task_title) VALUES($1,$2) RETURNING *', [q.body.triggerStage, q.body.taskTitle]))[0]);
}));
app.post(`${V}/tasks`, auth(), wrap(async(q,s)=>{if(typeof q.body.title!=='string'||!q.body.title.trim()||q.body.title.length>300)return s.status(400).json({error:'Valid task title required'});s.status(201).json((await rows('INSERT INTO tasks(user_id,title) VALUES($1,$2) RETURNING *',[q.user.id,q.body.title.trim()]))[0]);}));
app.patch(`${V}/tasks/:id`, auth(), wrap(async(q,s)=>{if(typeof q.body.done!=='boolean')return s.status(400).json({error:'done must be boolean'});const t=(await rows('UPDATE tasks SET done=$1 WHERE id=$2 AND user_id=$3 RETURNING *',[q.body.done,q.params.id,q.user.id]))[0];if(!t)return s.status(404).json({error:'Not found'});s.json(t);}));
app.get(`${V}/activities`, auth(), wrap(async(q,s)=>s.json(await rows(`SELECT a.*,o.title,u.email FROM activities a JOIN opportunities o ON o.id=a.opportunity_id JOIN users u ON u.id=a.user_id WHERE ${VIS_OPP} ORDER BY a.id DESC LIMIT 200`,me(q.user)))));
app.get(`${V}/automation/runs`, auth(['manager','admin']), wrap(async(q,s)=>s.json(await rows(`SELECT r.*,o.title,ar.task_title FROM automation_runs r JOIN opportunities o ON o.id=r.opportunity_id JOIN automation_rules ar ON ar.id=r.rule_id WHERE ${VIS_OPP} ORDER BY r.ran_at DESC LIMIT 200`,me(q.user)))));
app.get(`${V}/forecast`, auth(['rep', 'marketing', 'manager', 'admin']), wrap(async (q, s) => {
  const opps = (await rows(`SELECT o.stage,o.amount_cents FROM opportunities o WHERE ${VIS_OPP}`, me(q.user)));
  try { const response = await fetch(`${process.env.AI_URL}/forecast`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ opportunities: opps.map(o=>({...o,amount_cents:Number(o.amount_cents)})) }), signal: AbortSignal.timeout(2000) }); if(!response.ok) throw new Error("Forecast unavailable"); s.json(await response.json()); }
  catch { s.json({ degraded: true, total_pipeline_cents: opps.filter(o=>!['won','lost'].includes(o.stage)).reduce((a, b) => a + +b.amount_cents, 0), note: 'Forecast service unavailable; showing unweighted total' }); }
}));

// Persistent additions, safe on existing database volumes.
await pool.query(`CREATE TABLE IF NOT EXISTS leads(id SERIAL PRIMARY KEY, owner_id INT NOT NULL REFERENCES users(id), name TEXT NOT NULL, email TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', consent BOOLEAN NOT NULL DEFAULT false, UNIQUE(owner_id,email)); CREATE TABLE IF NOT EXISTS integration_events(id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, detail TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'sandbox_recorded', created_at TIMESTAMPTZ DEFAULT now());`);
app.get(`${V}/leads`, auth(), wrap(async(q,s)=>s.json(await rows('SELECT * FROM leads WHERE owner_id=$1 OR $2=\'admin\' ORDER BY id DESC',[q.user.id,q.user.role]))));
app.post(`${V}/leads`, auth(WRITERS), wrap(async(q,s)=>{const {name,email,consent}=q.body;if(typeof name!=='string'||!name.trim()||typeof email!=='string'||!/^\S+@\S+\.\S+$/.test(email.trim())||typeof consent!=='boolean')return s.status(400).json({error:'Name, email and consent flag required'});const r=await rows('INSERT INTO leads(owner_id,name,email,consent) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *',[q.user.id,name.trim(),email.trim().toLowerCase(),consent]);return r.length?s.status(201).json(r[0]):s.status(409).json({error:'duplicate_lead'});}));
app.patch(`${V}/leads/:id`,auth(WRITERS),wrap(async(q,s)=>{if(!['new','contacted','qualified','disqualified'].includes(q.body.status))return s.status(400).json({error:'Invalid status'});const r=await rows("UPDATE leads SET status=$1 WHERE id=$2 AND (owner_id=$3 OR $4='admin') RETURNING *",[q.body.status,q.params.id,q.user.id,q.user.role]);return r.length?s.json(r[0]):s.status(404).json({error:'Not found'});}));
app.get(`${V}/integrations`,auth(),wrap(async(q,s)=>s.json(await rows('SELECT * FROM integration_events WHERE user_id=$1 ORDER BY id DESC LIMIT 100',[q.user.id]))));
app.post(`${V}/integrations`,auth(WRITERS),wrap(async(q,s)=>{const {kind,detail}=q.body;if(!['email','calendar','telephony'].includes(kind)||typeof detail!=='string'||!detail.trim()||detail.length>1000)return s.status(400).json({error:'Valid sandbox kind and detail required'});s.status(201).json((await rows('INSERT INTO integration_events(user_id,kind,detail) VALUES($1,$2,$3) RETURNING *',[q.user.id,kind,detail.trim()]))[0]);}));
app.get(`${V}/analytics`,auth(['rep','manager','admin','marketing']),wrap(async(q,s)=>{const data=await rows(`SELECT o.stage,o.amount_cents,EXTRACT(EPOCH FROM (now()-o.created_at))/86400 AS age_days FROM opportunities o WHERE ${VIS_OPP}`,me(q.user));const r=await fetch(`${process.env.AI_URL}/analytics`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({opportunities:data.map(o=>({...o,amount_cents:Number(o.amount_cents),age_days:Number(o.age_days)}))}),signal:AbortSignal.timeout(3000)});if(!r.ok)return s.status(502).json({error:'Analytics unavailable'});s.json(await r.json());}));
app.use((err, req, res, _n) => { console.error(JSON.stringify({ rid: req.id, err: err.message })); res.status(500).json({ error: 'Internal error', requestId: req.id }); });
const server = app.listen(process.env.PORT || 7101, () => console.log('API up'));
process.on('SIGTERM', () => server.close(() => pool.end()));
