import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { addEntry, verifyChain, sha256 } from '../src/ledger.js';
import { analyzePdf } from '../src/pdf.js';
import { buildPdf } from '../src/minipdf.js';
import { similarity, stylometry, checkCitations, analyzeSubmission } from '../src/analyze.js';
import { hashPassword, checkPassword, signToken, readToken } from '../src/auth.js';

const user = (db) => Number(db.prepare("INSERT INTO users (email,name,role,institution,pass_hash,created_at) VALUES ('a@b.c','A','institution','U','x','now')").run().lastInsertRowid);
const entry = (n) => ({ doc_ref: `R-${n}`, holder: 'H', title: 'T', issuer: 'U', issued_on: '2026-01-01', sha256: sha256(`file-${n}`) });

test('passwords and tokens', () => {
  const stored = hashPassword('correct horse battery');
  assert.ok(checkPassword('correct horse battery', stored));
  assert.ok(!checkPassword('wrong', stored));
  const token = signToken({ uid: 7 }, 's3cret');
  assert.equal(readToken(token, 's3cret').uid, 7);
  assert.equal(readToken(token, 'other'), null);
  assert.equal(readToken(token.slice(0, -2) + 'xx', 's3cret'), null);
  assert.equal(readToken(signToken({ uid: 1 }, 's3cret', -10), 's3cret'), null);
});

test('registry chain detects tampering', () => {
  const db = openDb(':memory:');
  const uid = user(db);
  for (let i = 1; i <= 3; i++) addEntry(db, entry(i), uid);
  assert.deepEqual(verifyChain(db).ok, true);
  db.prepare("UPDATE registry SET holder = 'Mallory' WHERE id = 2").run();
  const result = verifyChain(db);
  assert.equal(result.ok, false);
  assert.equal(result.brokenAt, 2);
});

test('pdf: reads text from plain and compressed streams', () => {
  for (const compress of [false, true]) {
    const pdf = analyzePdf(buildPdf({ lines: ['Awarded to Ada (Lovelace)', 'Computer Science'], compress, info: { Producer: 'Records System' } }));
    assert.ok(pdf.isPdf);
    assert.match(pdf.text, /Awarded to Ada \(Lovelace\)/);
    assert.match(pdf.text, /Computer Science/);
    assert.equal(pdf.summary.incrementalUpdates, 0);
  }
});

test('pdf: flags edited files', () => {
  const clean = analyzePdf(buildPdf({ lines: ['x'], info: { Producer: 'Records System', CreationDate: 'D:20260101000000Z', ModDate: 'D:20260101000000Z' } }));
  assert.equal(clean.signals.filter((s) => s.level !== 'info').length, 0);

  const edited = analyzePdf(buildPdf({
    lines: ['x'],
    info: { Producer: 'Records System', CreationDate: 'D:20260101000000Z', ModDate: 'D:20260101000000Z' },
    update: { info: { Producer: 'Sejda PDF Editor', CreationDate: 'D:20260101000000Z', ModDate: 'D:20260601000000Z' } },
  }));
  assert.equal(edited.summary.incrementalUpdates, 1);
  assert.ok(edited.signals.filter((s) => s.level === 'warn').length >= 3);

  const future = analyzePdf(buildPdf({ lines: ['x'], info: { CreationDate: 'D:20990101000000Z' } }), new Date('2026-11-27'));
  assert.ok(future.signals.some((s) => s.level === 'alert'));
});

test('pdf: non-PDF input is handled', () => {
  assert.equal(analyzePdf(Buffer.from('hello')).isPdf, false);
});

const SOURCE = 'Cities are often several degrees warmer than the surrounding countryside because dark pavements and roofs absorb solar radiation while buildings trap heat and block the wind.';

test('similarity finds copied passages and ignores unrelated text', () => {
  const copied = `My own opening thoughts about summers in large towns go here. ${SOURCE} And then I add a few closing words of my own to finish.`;
  const hit = similarity(copied, [{ id: 1, label: 'Reader', kind: 'source', text: SOURCE }]);
  assert.ok(hit.overall > 0.5, `overall was ${hit.overall}`);
  assert.match(hit.matches[0].passages[0], /dark pavements and roofs absorb solar radiation/);

  const clean = similarity('Completely different content about medieval trade routes and the spice markets of the eastern Mediterranean coast.', [{ id: 1, label: 'Reader', kind: 'source', text: SOURCE }]);
  assert.equal(clean.matches.length, 0);
});

test('stylometry separates uniform stock-phrase prose from varied prose', () => {
  const robotic = Array.from({ length: 12 }, (_, i) => `Moreover, it is important to note that topic ${i} plays a crucial role in the modern landscape.`).join(' ');
  const human = 'I did not expect the lab to smell like that. Honestly, it took three weeks before anyone told me why, and by then I had already ruined two samples, which my supervisor found hilarious. We changed the protocol. Results improved. Still, I keep wondering how many earlier students quietly gave up on the same problem before somebody finally bothered to ask. The answer, apparently, was a cheaper filter and a longer wait. Nobody wrote it down until I did, late one evening, annoyed.';
  assert.ok(stylometry(robotic).aiScore > 60);
  assert.ok(stylometry(human).aiScore < 35);
  assert.equal(stylometry('Too short.').enough, false);
});

test('citations: structure checks and mocked Crossref', async () => {
  const text = `Body text.\n\nReferences\n\nGood, A. (2020). Solar heat in cities. Journal of Cities, 1, 1-9. https://doi.org/10.1000/good\nFake, B. (2020). Invented findings about trees. Journal of Nothing, 2, 1-9. https://doi.org/10.1000/missing\nWrong, C. (2019). Trees and shade. Forest Review, 3, 1-9. https://doi.org/10.1000/other\nFuture, D. (2099). Tomorrow's paper. Journal of Later, 4, 1-9.\nNo year here at all, just a long enough line of text`;
  const fetchDoi = async (doi) => ({
    'good': { status: 'ok', title: 'Solar heat in cities' },
    'missing': { status: 'notfound' },
    'other': { status: 'ok', title: 'Quantum gravity of black holes' },
  }[doi.split('/')[1]]);
  const r = await checkCitations(text, { fetchDoi, year: 2026 });
  assert.equal(r.total, 5);
  assert.equal(r.verified, 1);
  assert.equal(r.suspect, 4);
  assert.match(r.entries[1].note, /does not exist/);
  assert.match(r.entries[2].note, /different work/);

  assert.equal((await checkCitations('No list here at all.')).found, false);
});

test('risk score combines factors and pins duplicates high', async () => {
  const text = `${SOURCE} I would add that the same pattern appears in many coastal towns where the sea breeze is blocked by tall buildings along the shore.`;
  const plagiarised = await analyzeSubmission(text, { sources: [{ id: 1, label: 'Reader', kind: 'source', text: SOURCE }] });
  assert.ok(plagiarised.factors.find((f) => f.id === 'similarity').points > 20);
  assert.notEqual(plagiarised.level, 'low');

  const dupe = await analyzeSubmission(text, { duplicateOf: { id: 9, label: 'Submission #9' } });
  assert.ok(dupe.score >= 90);
  assert.equal(dupe.level, 'high');

  const fine = await analyzeSubmission('Short original remark about something nobody else has written down anywhere before today.', {});
  assert.equal(fine.level, 'low');
});
