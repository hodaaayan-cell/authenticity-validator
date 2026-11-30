# Authenticity Validator for Academia

A Node.js platform that verifies academic documents and flags suspicious submissions.
It has **no npm dependencies**: it uses only Node's built-in modules (`http`, `crypto`, `zlib`, `node:sqlite`, `node:test`), so it runs with a single command. Requires **Node 22.5 or newer**.

## Run it

```bash
npm run seed     # creates demo accounts, a reference corpus, and sample files in ./samples
npm start        # http://localhost:3000
npm test         # 15 tests: unit + end-to-end API
```

Demo accounts (created by the seed):

| Role | Email | Password |
|---|---|---|
| Student | student@demo.edu | Student#2026 |
| Reviewer | reviewer@demo.edu | Review#2026 |
| Institution | registrar@demo.edu | Registrar#2026 |

Demo script (5 minutes):
1. **Check a document** (no sign-in): upload `samples/certificate-genuine.pdf`, which comes back *Authentic*. Upload `samples/certificate-edited.pdf` with reference `DU-2026-DEMO01`, which comes back *Altered*, with edit signals.
2. **Student**: sign in, "Check my work", upload `samples/essay-flagged.txt`. It is flagged for copied text, stock phrases and a future-dated reference.
3. **Reviewer**: open the queue, read the explained score, confirm or dismiss with a note.
4. **Institution**: register a new document, check it from the public page, revoke it, and watch the verdict change.

## What it checks

| Pillar | How |
|---|---|
| Document authenticity | SHA-256 fingerprint compared with an institution **registry**. Each registry entry is hash-chained to the previous one (`GET /api/ledger/status` re-verifies the chain). PDF forensics: incremental saves after creation, editing-tool producers, date inconsistencies, future dates. |
| Content originality | 5-word shingles, containment and Jaccard similarity against a reference corpus and other students' submissions. Matching passages are highlighted. Exact duplicates are detected by text hash. |
| Writing style | Sentence-length variety, stock transition phrases, repeated trigrams, repeated sentence openings. Presented as a weak signal only. |
| References | Finds the reference list, checks years, and verifies DOIs against the **Crossref API** (title must match). Set `OFFLINE=1` to skip the network call. |
| Risk score | 0-100 from three weighted factors, always shown with its breakdown so a reviewer can see why. |

## Design decisions

- **Roles**: students see only their own reports (other students' identities are hidden in matches); reviewers see everything; institutions manage the registry. Reviewer and institution sign-up needs `INVITE_CODE`.
- **Security**: scrypt password hashing, HMAC-signed `HttpOnly` `SameSite=Strict` session cookie, a required custom header on every state-changing request (CSRF), rate limiting, strict Content-Security-Policy, 10 MB upload cap, path-traversal-safe static serving, audit log of every action.
- **Privacy**: the registry stores fingerprints, not files.
- **Human in the loop**: the system never convicts. Flagged work goes to a reviewer who must write a note.

## Configuration

| Variable | Purpose |
|---|---|
| `PORT` | default 3000 |
| `DB_FILE` | SQLite path, default `data/validator.db` |
| `INVITE_CODE` | enables reviewer/institution self-registration |
| `AV_SECRET` | session signing key (otherwise generated in `data/.secret`) |
| `COOKIE_SECURE=1` | set when serving over HTTPS |
| `OFFLINE=1` | skip Crossref lookups |

## Layout

```
server.js          HTTP server, routes, security headers
src/db.js          SQLite schema + audit helper
src/auth.js        passwords, tokens, rate limiter
src/ledger.js      hash-chained registry
src/pdf.js         PDF metadata + text extraction (no libraries)
src/analyze.js     similarity, style, citations, risk score
src/minipdf.js     tiny PDF writer used by the seed and tests
src/seed.js        demo data
public/            single-page interface (vanilla JS)
test/              node:test suites
```

## Known limits (good to state in your report)

- PDF text extraction handles standard text streams. Fonts with custom encodings and scanned pages return no text (the app asks for pasted text instead). Adding OCR (Tesseract.js) is the natural next step.
- Similarity only sees the sources on file. A production system would index a much larger corpus (e.g. SimHash/MinHash with an inverted index).
- Style signals are heuristics and will produce false positives and negatives.
- Revocation is a flag outside the hash chain. Registration order and content are tamper-evident, revocation state is not.

## Upgrade path

Express/NestJS for routing, PostgreSQL + Prisma, BullMQ workers for analysis jobs, S3 storage, digital signatures from issuers (so the registry proves *who* registered a file), React frontend.

## Administrator panel (added)

The platform includes a protected administrator workspace with overview statistics, user management, all-submission monitoring, read-only registry oversight, and platform audit history. Admin access is provisioned separately from public registration through the `admin_access` table; public registration cannot request the admin role.

For a local demo database, run `npm run seed`. The demo administrator is:

- Email: `admin@demo.edu`
- Password: `Admin#2026`

Change this demo password before using the project outside a local classroom/demo environment. The seed command adds the administrator to an existing database without resetting existing users or submissions.
