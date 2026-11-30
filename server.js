import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, audit } from './src/db.js';
import { hashPassword, checkPassword, signToken, readToken, loadSecret, parseCookies, limiter } from './src/auth.js';
import { addEntry, findByHash, findByRef, verifyChain, publicRecord, sha256 } from './src/ledger.js';
import { analyzePdf } from './src/pdf.js';
import { analyzeSubmission, crossrefLookup, tokenize } from './src/analyze.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_FILE = 10 * 1024 * 1024;
const MAX_BODY = Math.ceil(MAX_FILE * 1.4);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function createServer(db, opts = {}) {
  const cfg = {
    secret: opts.secret || loadSecret(),
    inviteCode: opts.inviteCode ?? process.env.INVITE_CODE ?? '',
    secureCookie: opts.secureCookie ?? process.env.COOKIE_SECURE === '1',
    fetchDoi: opts.fetchDoi !== undefined ? opts.fetchDoi : (process.env.OFFLINE === '1' ? null : crossrefLookup()),
  };
  const authLimit = limiter(opts.authLimit ?? 10, 60_000);
  const heavyLimit = limiter(opts.heavyLimit ?? 40, 60_000);

  const routes = [];
  const route = (method, pattern, opt, handler) => {
    routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), opt, handler });
  };

  // ---------- helpers ----------
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) tooBig = true; else chunks.push(c); });
    req.on('error', reject);
    req.on('end', () => {
      if (tooBig) return reject(new HttpError(413, 'That file is too large. The limit is 10 MB.'));
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'The request body is not valid JSON.')); }
    });
  });

  const decodeFile = (data) => {
    if (typeof data !== 'string' || !data) throw new HttpError(400, 'Choose a file to upload.');
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) throw new HttpError(400, 'The uploaded file is empty.');
    if (buf.length > MAX_FILE) throw new HttpError(413, 'That file is too large. The limit is 10 MB.');
    return buf;
  };

  const str = (v, name, max = 200) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s) throw new HttpError(400, `${name} is required.`);
    if (s.length > max) throw new HttpError(400, `${name} is too long (maximum ${max} characters).`);
    return s;
  };

  const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: db.prepare('SELECT 1 FROM admin_access WHERE user_id = ? AND is_active = 1').get(u.id) ? 'admin' : u.role, institution: u.institution });

  const newDocRef = (issuer) => {
    const prefix = issuer.split(/\s+/).map((w) => w[0]).join('').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 4) || 'DOC';
    return `${prefix}-${new Date().getFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  };

  // ---------- auth ----------
  const sessionCookie = (token, maxAge) =>
    `av_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${cfg.secureCookie ? '; Secure' : ''}`;

  route('POST', '/api/auth/register', { limit: 'auth' }, async (ctx) => {
    const b = await ctx.body();
    const email = str(b.email, 'Email', 120).toLowerCase();
    const name = str(b.name, 'Name', 80);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
    if (typeof b.password !== 'string' || b.password.length < 10) throw new HttpError(400, 'Use a password of at least 10 characters.');
    const role = b.role || 'student';
    if (!['student', 'reviewer', 'institution'].includes(role)) throw new HttpError(400, 'Unknown role.');
    let institution = null;
    if (role !== 'student') {
      if (!cfg.inviteCode || b.inviteCode !== cfg.inviteCode) throw new HttpError(403, 'Reviewer and institution accounts need a valid invite code.');
      if (role === 'institution') institution = str(b.institution, 'Institution name', 120);
    }
    try {
      const info = db.prepare('INSERT INTO users (email, name, role, institution, pass_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(email, name, role, institution, hashPassword(b.password), new Date().toISOString());
      audit(db, Number(info.lastInsertRowid), 'register', role);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
      ctx.setCookie(sessionCookie(signToken({ uid: user.id }, cfg.secret), 8 * 3600));
      return [201, { user: publicUser(user) }];
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'An account with that email already exists.');
      throw e;
    }
  });

  route('POST', '/api/auth/login', { limit: 'auth' }, async (ctx) => {
    const b = await ctx.body();
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(b.email || '').toLowerCase());
    const ok = user ? checkPassword(String(b.password || ''), user.pass_hash) : (checkPassword('x', hashPassword('y')), false);
    if (!ok) { audit(db, null, 'login_failed', String(b.email || '').slice(0, 80)); throw new HttpError(401, 'Email or password is incorrect.'); }
    audit(db, user.id, 'login');
    ctx.setCookie(sessionCookie(signToken({ uid: user.id }, cfg.secret), 8 * 3600));
    return { user: publicUser(user) };
  });

  route('POST', '/api/auth/logout', {}, async (ctx) => {
    ctx.setCookie(sessionCookie('', 0));
    return { ok: true };
  });

  route('GET', '/api/me', {}, async (ctx) => ({ user: ctx.user ? publicUser(ctx.user) : null }));

  route('POST', '/api/account/update', {}, async (ctx) => {
    if (!ctx.user) throw new HttpError(401, 'Sign in to update your account.');
    const b = await ctx.body();
    const current = db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.user.id);
    if (!current || !checkPassword(String(b.currentPassword || ''), current.pass_hash)) {
      throw new HttpError(401, 'Your current password is incorrect.');
    }

    const name = str(b.name, 'Full name', 80);
    const email = str(b.email, 'Email address', 120).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new HttpError(400, 'Enter a valid email address.');
    }
    if (b.newPassword !== undefined && b.newPassword !== '' &&
        (typeof b.newPassword !== 'string' || b.newPassword.length < 10)) {
      throw new HttpError(400, 'New password must contain at least 10 characters.');
    }
    const duplicate = db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, current.id);
    if (duplicate) throw new HttpError(409, 'That email address is already used by another account.');

    if (b.newPassword) {
      db.prepare('UPDATE users SET name = ?, email = ?, pass_hash = ? WHERE id = ?')
        .run(name, email, hashPassword(b.newPassword), current.id);
    } else {
      db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?')
        .run(name, email, current.id);
    }
    audit(db, current.id, 'account_updated', 'Name/email/password settings updated');
    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(current.id);
    return { user: publicUser(updated), message: 'Account updated successfully.' };
  });

  // ---------- public: document verification ----------
  route('POST', '/api/verify/document', { limit: 'heavy' }, async (ctx) => {
    const b = await ctx.body();
    const buf = decodeFile(b.data);
    const sha = sha256(buf);
    const pdf = analyzePdf(buf);
    const signals = [...pdf.signals];
    const ref = typeof b.ref === 'string' ? b.ref.trim().slice(0, 60) : '';

    let verdict;
    let headline;
    let record = null;
    const hit = findByHash(db, sha);
    if (hit) {
      record = publicRecord(hit);
      if (hit.revoked_at) { verdict = 'revoked'; headline = 'This file matches a registered document, but the issuer has revoked it.'; }
      else { verdict = 'authentic'; headline = `This file is identical to the document ${hit.issuer} registered.`; }
    } else {
      const byRef = ref ? findByRef(db, ref) : null;
      if (byRef) {
        record = publicRecord(byRef);
        verdict = 'altered';
        headline = 'The issuer registered a document under this reference, but this file is different from it.';
      } else if (signals.some((s) => s.level === 'alert') || signals.filter((s) => s.level === 'warn').length >= 2) {
        verdict = 'suspicious';
        headline = 'No issuer has registered this file, and it shows signs of editing.';
      } else {
        verdict = 'unverified';
        headline = 'No issuer has registered this file, so its authenticity cannot be confirmed.';
      }
    }
    audit(db, ctx.user?.id, 'verify_document', `${verdict} ${sha.slice(0, 12)}`);
    return { verdict, headline, sha256: sha, filename: String(b.filename || '').slice(0, 120), record, signals, pdf: pdf.summary };
  });

  route('GET', '/api/verify/ref/:ref', { limit: 'heavy' }, async (ctx) => {
    const row = findByRef(db, decodeURIComponent(ctx.params.ref).trim());
    if (!row) throw new HttpError(404, 'No document is registered under that reference.');
    audit(db, ctx.user?.id, 'lookup_ref', row.doc_ref);
    return { record: publicRecord(row) };
  });

  route('GET', '/api/ledger/status', {}, async () => verifyChain(db));

  // ---------- institution: registry ----------
  route('POST', '/api/registry', { roles: ['institution'], limit: 'heavy' }, async (ctx) => {
    const b = await ctx.body();
    const buf = decodeFile(b.data);
    const sha = sha256(buf);
    const existing = findByHash(db, sha);
    if (existing) throw new HttpError(409, `This exact file is already registered as ${existing.doc_ref}.`);
    const issuer = ctx.user.institution;
    const issuedOn = b.issued_on ? str(b.issued_on, 'Issue date', 10) : null;
    if (issuedOn && !/^\d{4}-\d{2}-\d{2}$/.test(issuedOn)) throw new HttpError(400, 'Use the date format YYYY-MM-DD.');
    const entry = addEntry(db, {
      doc_ref: b.doc_ref ? str(b.doc_ref, 'Reference', 40) : newDocRef(issuer),
      holder: str(b.holder, 'Holder name', 120),
      title: str(b.title, 'Document title', 160),
      issuer, issued_on: issuedOn, sha256: sha,
    }, ctx.user.id);
    audit(db, ctx.user.id, 'registry_add', entry.doc_ref);
    return [201, { record: publicRecord({ ...entry }), sha256: sha, chain: verifyChain(db) }];
  });

  route('GET', '/api/registry', { roles: ['institution'] }, async (ctx) => ({
    entries: db.prepare('SELECT id, doc_ref, holder, title, issued_on, created_at, revoked_at, substr(sha256,1,16) AS sha_short FROM registry WHERE issuer = ? ORDER BY id DESC LIMIT 200')
      .all(ctx.user.institution),
    chain: verifyChain(db),
  }));

  route('POST', '/api/registry/:id/revoke', { roles: ['institution'] }, async (ctx) => {
    const row = db.prepare('SELECT * FROM registry WHERE id = ?').get(ctx.params.id);
    if (!row || row.issuer !== ctx.user.institution) throw new HttpError(404, 'Document not found.');
    if (row.revoked_at) throw new HttpError(409, 'This document is already revoked.');
    db.prepare('UPDATE registry SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    audit(db, ctx.user.id, 'registry_revoke', row.doc_ref);
    return { ok: true };
  });

  // ---------- submissions ----------
  const forViewer = (report, role) => {
    if (role === 'reviewer') return report;
    const copy = structuredClone(report);
    for (const m of copy.similarity.matches) {
      if (m.source.kind === 'peer') m.source = { label: 'Another student’s submission', kind: 'peer' };
    }
    if (copy.duplicateOf) copy.duplicateOf = { label: 'Another student’s submission' };
    return copy;
  };

  route('POST', '/api/submissions', { roles: ['student'], limit: 'heavy' }, async (ctx) => {
    const b = await ctx.body();
    const title = str(b.title, 'Title', 160);
    let text = typeof b.text === 'string' ? b.text : '';
    if (b.data) {
      const buf = decodeFile(b.data);
      if (/\.pdf$/i.test(String(b.filename))) {
        text = analyzePdf(buf).text;
        if (text.length < 200) throw new HttpError(422, 'We could not read enough text from that PDF. Paste the text instead.');
      } else text = buf.toString('utf8');
    }
    text = text.replace(/\r\n/g, '\n').trim();
    if (text.length < 200) throw new HttpError(422, 'Add at least 200 characters of text so the checks have something to work with.');
    if (text.length > 200_000) throw new HttpError(413, 'That text is too long. The limit is 200,000 characters.');

    const textHash = sha256(tokenize(text).map((t) => t.word).join(' '));
    const dupe = db.prepare('SELECT id FROM submissions WHERE text_hash = ? AND user_id != ? LIMIT 1').get(textHash, ctx.user.id);
    const sources = [
      ...db.prepare('SELECT id, label, text FROM corpus').all().map((r) => ({ ...r, kind: 'source' })),
      ...db.prepare('SELECT id, title, text FROM submissions WHERE user_id != ? ORDER BY id DESC LIMIT 300').all(ctx.user.id)
        .map((r) => ({ id: r.id, label: `Submission #${r.id} (${r.title})`, kind: 'peer', text: r.text })),
    ];
    const report = await analyzeSubmission(text, {
      sources, fetchDoi: cfg.fetchDoi,
      duplicateOf: dupe ? { id: dupe.id, label: `Submission #${dupe.id}` } : null,
    });
    const status = report.level === 'low' ? 'cleared' : 'flagged';
    const info = db.prepare(`INSERT INTO submissions (user_id, title, text, text_hash, risk_score, risk_level, report, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(ctx.user.id, title, text, textHash, report.score, report.level, JSON.stringify(report), status, new Date().toISOString());
    const id = Number(info.lastInsertRowid);
    audit(db, ctx.user.id, 'submission_checked', `#${id} ${report.level} (${report.score})`);
    return [201, { id, status, report: forViewer(report, 'student') }];
  });

  route('GET', '/api/submissions', { roles: ['student', 'reviewer'] }, async (ctx) => {
    const cols = 's.id, s.title, s.risk_score, s.risk_level, s.status, s.created_at, u.name AS author';
    const rows = ctx.user.role === 'student'
      ? db.prepare(`SELECT ${cols} FROM submissions s JOIN users u ON u.id = s.user_id WHERE s.user_id = ? ORDER BY s.id DESC LIMIT 200`).all(ctx.user.id)
      : db.prepare(`SELECT ${cols} FROM submissions s JOIN users u ON u.id = s.user_id
          WHERE (? = 'all' OR s.status = ?) ORDER BY s.risk_score DESC, s.id DESC LIMIT 200`)
          .all(ctx.query.get('status') || 'flagged', ctx.query.get('status') || 'flagged');
    return { submissions: rows };
  });

  route('GET', '/api/submissions/:id', { roles: ['student', 'reviewer'] }, async (ctx) => {
    const row = db.prepare('SELECT s.*, u.name AS author FROM submissions s JOIN users u ON u.id = s.user_id WHERE s.id = ?').get(ctx.params.id);
    if (!row || (ctx.user.role === 'student' && row.user_id !== ctx.user.id)) throw new HttpError(404, 'Submission not found.');
    audit(db, ctx.user.id, 'submission_viewed', `#${row.id}`);
    return {
      id: row.id, title: row.title, author: ctx.user.role === 'reviewer' ? row.author : undefined,
      status: row.status, reviewer_note: row.reviewer_note, reviewed_at: row.reviewed_at, created_at: row.created_at,
      report: forViewer(JSON.parse(row.report), ctx.user.role),
    };
  });

  route('POST', '/api/submissions/:id/review', { roles: ['reviewer'] }, async (ctx) => {
    const b = await ctx.body();
    if (!['confirmed', 'dismissed'].includes(b.decision)) throw new HttpError(400, 'Choose confirm or dismiss.');
    const row = db.prepare('SELECT id, status FROM submissions WHERE id = ?').get(ctx.params.id);
    if (!row) throw new HttpError(404, 'Submission not found.');
    if (row.status !== 'flagged') throw new HttpError(409, 'Only flagged submissions can be reviewed.');
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, 1000) : '';
    if (!note) throw new HttpError(400, 'Add a short note explaining your decision.');
    db.prepare('UPDATE submissions SET status = ?, reviewer_id = ?, reviewer_note = ?, reviewed_at = ? WHERE id = ?')
      .run(b.decision === 'confirmed' ? 'confirmed' : 'cleared', ctx.user.id, note, new Date().toISOString(), row.id);
    audit(db, ctx.user.id, `review_${b.decision}`, `#${row.id}`);
    return { ok: true };
  });

  route('GET', '/api/audit', { roles: ['reviewer', 'institution'] }, async () => ({
    events: db.prepare(`SELECT a.ts, a.action, a.detail, u.name AS who FROM audit a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 100`).all(),
  }));

  // ---------- administrator: platform overview and management ----------
  route('GET', '/api/admin/overview', { roles: ['admin'] }, async () => ({
    users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    students: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'student'").get().n,
    reviewers: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'reviewer'").get().n,
    institutions: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'institution' AND id NOT IN (SELECT user_id FROM admin_access WHERE is_active = 1)").get().n,
    submissions: db.prepare('SELECT COUNT(*) AS n FROM submissions').get().n,
    pending: db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE status = 'flagged'").get().n,
    confirmed: db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE status = 'confirmed'").get().n,
    registry: db.prepare('SELECT COUNT(*) AS n FROM registry').get().n,
    chain: verifyChain(db),
    recent: db.prepare(`SELECT s.id,s.title,s.risk_score,s.risk_level,s.status,s.created_at,u.name AS author FROM submissions s JOIN users u ON u.id=s.user_id ORDER BY s.id DESC LIMIT 8`).all(),
  }));

  route('GET', '/api/admin/users', { roles: ['admin'] }, async () => ({
    users: db.prepare(`SELECT u.id,u.name,u.email,u.role,u.institution,u.created_at,
      CASE WHEN aa.is_active = 1 THEN 1 ELSE 0 END AS is_admin
      FROM users u LEFT JOIN admin_access aa ON aa.user_id=u.id ORDER BY u.id DESC LIMIT 500`).all(),
  }));

  route('POST', '/api/admin/users', { roles: ['admin'] }, async (ctx) => {
    const b = await ctx.body();
    const email = str(b.email, 'Email', 120).toLowerCase();
    const name = str(b.name, 'Name', 80);
    const role = b.role;
    if (!['student','reviewer','institution'].includes(role)) throw new HttpError(400, 'Choose student, reviewer or institution.');
    if (typeof b.password !== 'string' || b.password.length < 10) throw new HttpError(400, 'Use a password of at least 10 characters.');
    const institution = role === 'institution' ? str(b.institution, 'Institution name', 120) : null;
    try {
      const info = db.prepare('INSERT INTO users (email,name,role,institution,pass_hash,created_at) VALUES (?,?,?,?,?,?)')
        .run(email,name,role,institution,hashPassword(b.password),new Date().toISOString());
      audit(db, ctx.user.id, 'admin_user_created', `${role} ${email}`);
      return [201, { id: Number(info.lastInsertRowid) }];
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'An account with that email already exists.');
      throw e;
    }
  });

  route('POST', '/api/admin/users/:id/admin-access', { roles: ['admin'] }, async (ctx) => {
    const b = await ctx.body();
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(ctx.params.id);
    if (!target) throw new HttpError(404, 'User not found.');
    if (target.id === ctx.user.id) throw new HttpError(400, 'You cannot change your own administrator access.');
    if (b.enabled === true) db.prepare('INSERT INTO admin_access(user_id,is_active) VALUES (?,1) ON CONFLICT(user_id) DO UPDATE SET is_active=1').run(target.id);
    else db.prepare('DELETE FROM admin_access WHERE user_id = ?').run(target.id);
    audit(db, ctx.user.id, 'admin_access_changed', `${target.id} ${b.enabled ? 'enabled' : 'removed'}`);
    return { ok: true };
  });

  route('GET', '/api/admin/submissions', { roles: ['admin'] }, async () => ({
    submissions: db.prepare(`SELECT s.id,s.title,s.risk_score,s.risk_level,s.status,s.created_at,u.name AS author,u.email
      FROM submissions s JOIN users u ON u.id=s.user_id ORDER BY s.id DESC LIMIT 500`).all(),
  }));

  route('GET', '/api/admin/registry', { roles: ['admin'] }, async () => ({
    entries: db.prepare(`SELECT id,doc_ref,holder,title,issuer,issued_on,created_at,revoked_at,substr(sha256,1,16) AS sha_short FROM registry ORDER BY id DESC LIMIT 500`).all(),
    chain: verifyChain(db),
  }));

  route('GET', '/api/admin/audit', { roles: ['admin'] }, async () => ({
    events: db.prepare(`SELECT a.ts,a.action,a.detail,u.name AS who,u.email FROM audit a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 300`).all(),
  }));

  // ---------- request pipeline ----------
  async function api(req, res, url) {
    const match = routes.map((r) => r.method === req.method && { r, m: r.re.exec(url.pathname) }).find((x) => x && x.m);
    if (!match) throw new HttpError(404, 'Unknown endpoint.');
    const { r, m } = match;

    if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'av') throw new HttpError(403, 'Missing request header.');

    const cookies = parseCookies(req.headers.cookie);
    const session = readToken(cookies.av_session, cfg.secret);
    const rawUser = session ? db.prepare('SELECT * FROM users WHERE id = ?').get(session.uid) : null;
    const user = rawUser ? { ...rawUser, role: db.prepare('SELECT 1 FROM admin_access WHERE user_id = ? AND is_active = 1').get(rawUser.id) ? 'admin' : rawUser.role } : null;
    const key = user ? `u${user.id}` : req.socket.remoteAddress;
    if (r.opt.limit === 'auth' && !authLimit(key)) throw new HttpError(429, 'Too many attempts. Wait a minute and try again.');
    if (r.opt.limit === 'heavy' && !heavyLimit(key)) throw new HttpError(429, 'Too many requests. Wait a minute and try again.');
    if (r.opt.roles) {
      if (!user) throw new HttpError(401, 'Sign in to continue.');
      if (!r.opt.roles.includes(user.role)) throw new HttpError(403, 'Your account cannot do this.');
    }

    let cookie = null;
    let parsed = null;
    const ctx = {
      user, params: m.groups || {}, query: url.searchParams,
      body: async () => (parsed ??= await readBody(req)),
      setCookie: (c) => { cookie = c; },
    };
    const result = await r.handler(ctx);
    const [status, payload] = Array.isArray(result) ? result : [200, result];
    if (cookie) res.setHeader('Set-Cookie', cookie);
    send(res, status, payload);
  }

  function send(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Page not found.');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }

  return http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else serveStatic(req, res, url);
    } catch (e) {
      if (!e.status) console.error(e);
      if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong on our side.' });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const db = openDb();
  const port = Number(process.env.PORT) || 3000;
  createServer(db).listen(port, () => console.log(`Authenticity Validator running at http://localhost:${port}`));
}
