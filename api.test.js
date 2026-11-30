import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createServer } from '../server.js';
import { seed, DEMO } from '../src/seed.js';
import { buildPdf } from '../src/minipdf.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let server, base, samples;

before(async () => {
  const db = openDb(':memory:');
  samples = fs.mkdtempSync(path.join(os.tmpdir(), 'av-'));
  seed(db, { samplesDir: samples });
  server = createServer(db, { secret: 'test-secret', inviteCode: 'invite-me', fetchDoi: async () => ({ status: 'notfound' }), authLimit: 100, heavyLimit: 100 });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

async function call(method, url, body, cookie) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'av', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
}
const login = async (u) => (await call('POST', '/api/auth/login', { email: u.email, password: u.password })).cookie;
const file = (name) => fs.readFileSync(path.join(samples, name)).toString('base64');

test('static page and security headers', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(base + '/../server.js')).status, 404);
});

test('document verification: genuine, edited and altered-by-reference', async () => {
  const genuine = await call('POST', '/api/verify/document', { filename: 'c.pdf', data: file('certificate-genuine.pdf') });
  assert.equal(genuine.data.verdict, 'authentic');
  assert.equal(genuine.data.record.doc_ref, 'DU-2026-DEMO01');

  const edited = await call('POST', '/api/verify/document', { filename: 'c.pdf', data: file('certificate-edited.pdf'), ref: 'DU-2026-DEMO01' });
  assert.equal(edited.data.verdict, 'altered');
  assert.ok(edited.data.signals.some((s) => /Sejda/.test(s.text)));

  const noRef = await call('POST', '/api/verify/document', { filename: 'c.pdf', data: file('certificate-edited.pdf') });
  assert.equal(noRef.data.verdict, 'suspicious');

  const plain = await call('POST', '/api/verify/document', { filename: 'n.pdf', data: buildPdf({ lines: ['hello'] }).toString('base64') });
  assert.equal(plain.data.verdict, 'unverified');

  assert.equal((await call('POST', '/api/verify/document', {})).status, 400);
});

test('reference lookup', async () => {
  assert.equal((await call('GET', '/api/verify/ref/DU-2026-DEMO01')).data.record.holder, 'Ada Lovelace');
  assert.equal((await call('GET', '/api/verify/ref/NOPE')).status, 404);
});

test('auth rules: login, wrong password, csrf header, roles, invite codes', async () => {
  assert.equal((await call('POST', '/api/auth/login', { email: DEMO.student.email, password: 'nope-nope-nope' })).status, 401);
  const noHeader = await fetch(base + '/api/auth/login', { method: 'POST', body: '{}' });
  assert.equal(noHeader.status, 403);

  assert.equal((await call('POST', '/api/registry', {})).status, 401);
  const studentCookie = await login(DEMO.student);
  assert.equal((await call('POST', '/api/registry', {}, studentCookie)).status, 403);
  assert.equal((await call('GET', '/api/audit', null, studentCookie)).status, 403);

  const bad = await call('POST', '/api/auth/register', { email: 'r@x.edu', name: 'R', password: 'longenough1', role: 'reviewer', inviteCode: 'wrong' });
  assert.equal(bad.status, 403);
  const good = await call('POST', '/api/auth/register', { email: 'r2@x.edu', name: 'R', password: 'longenough1', role: 'reviewer', inviteCode: 'invite-me' });
  assert.equal(good.status, 201);
  assert.equal((await call('POST', '/api/auth/register', { email: 'r2@x.edu', name: 'R', password: 'longenough1' })).status, 409);
  assert.equal((await call('POST', '/api/auth/register', { email: 's@x.edu', name: 'S', password: 'short' })).status, 400);
});

test('institution registers and revokes a document', async () => {
  const cookie = await login(DEMO.registrar);
  const bytes = buildPdf({ lines: ['Diploma for Grace Hopper'], info: { Producer: 'Records System' } });
  const created = await call('POST', '/api/registry', { holder: 'Grace Hopper', title: 'Diploma', issued_on: '2026-07-01', filename: 'd.pdf', data: bytes.toString('base64') }, cookie);
  assert.equal(created.status, 201);
  assert.equal(created.data.chain.ok, true);
  const ref = created.data.record.doc_ref;
  assert.match(ref, /^DU-2026-[0-9A-F]{6}$/);

  assert.equal((await call('POST', '/api/registry', { holder: 'x', title: 'y', data: bytes.toString('base64') }, cookie)).status, 409);
  assert.equal((await call('POST', '/api/verify/document', { data: bytes.toString('base64') })).data.verdict, 'authentic');

  const list = await call('GET', '/api/registry', null, cookie);
  const id = list.data.entries.find((e) => e.doc_ref === ref).id;
  assert.equal((await call('POST', `/api/registry/${id}/revoke`, {}, cookie)).status, 200);
  assert.equal((await call('POST', '/api/verify/document', { data: bytes.toString('base64') })).data.verdict, 'revoked');
  assert.equal((await call('GET', '/api/ledger/status')).data.ok, true);
});

test('submission flow: flagged essay, peer privacy, duplicate, reviewer decision', async () => {
  const student = await login(DEMO.student);
  const reviewer = await login(DEMO.reviewer);
  const essay = fs.readFileSync(path.join(samples, 'essay-flagged.txt'), 'utf8');

  assert.equal((await call('POST', '/api/submissions', { title: 'Short', text: 'too short' }, student)).status, 422);

  const first = await call('POST', '/api/submissions', { title: 'The Quiet Engine', text: essay }, student);
  assert.equal(first.status, 201);
  assert.equal(first.data.status, 'flagged');
  assert.ok(first.data.report.similarity.overall > 0.2);
  assert.ok(first.data.report.citations.suspect >= 2);
  assert.equal(first.data.report.similarity.matches[0].source.kind, 'source');

  // A second student submitting the same text sees a duplicate, with the peer's identity hidden.
  const other = await call('POST', '/api/auth/register', { email: 'peer@x.edu', name: 'Peer', password: 'longenough1' });
  const second = await call('POST', '/api/submissions', { title: 'Same essay', text: essay }, other.cookie);
  assert.equal(second.data.report.level, 'high');
  assert.equal(second.data.report.duplicateOf.label, 'Another student’s submission');
  assert.equal(second.data.report.duplicateOf.id, undefined);

  // Students cannot read each other's reports; reviewers can, with full source labels.
  assert.equal((await call('GET', `/api/submissions/${first.data.id}`, null, other.cookie)).status, 404);
  const asReviewer = await call('GET', `/api/submissions/${second.data.id}`, null, reviewer);
  assert.match(asReviewer.data.report.duplicateOf.label, /Submission #/);

  const queue = await call('GET', '/api/submissions', null, reviewer);
  assert.ok(queue.data.submissions.length >= 2);

  assert.equal((await call('POST', `/api/submissions/${first.data.id}/review`, { decision: 'confirmed' }, reviewer)).status, 400);
  const decided = await call('POST', `/api/submissions/${first.data.id}/review`, { decision: 'confirmed', note: 'Copied paragraph and invented references.' }, reviewer);
  assert.equal(decided.status, 200);
  assert.equal((await call('POST', `/api/submissions/${first.data.id}/review`, { decision: 'dismissed', note: 'again' }, reviewer)).status, 409);
  assert.equal((await call('GET', `/api/submissions/${first.data.id}`, null, student)).data.status, 'confirmed');

  const audit = await call('GET', '/api/audit', null, reviewer);
  assert.ok(audit.data.events.some((e) => e.action === 'review_confirmed'));
});
