import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(file = process.env.DB_FILE || 'data/validator.db') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id          INTEGER PRIMARY KEY,
      email       TEXT UNIQUE NOT NULL,
      name        TEXT NOT NULL,
      role        TEXT NOT NULL CHECK (role IN ('student','reviewer','institution')),
      institution TEXT,
      pass_hash   TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );

    -- Hash-chained registry of documents issued by institutions.
    CREATE TABLE IF NOT EXISTS registry (
      id          INTEGER PRIMARY KEY,
      doc_ref     TEXT UNIQUE NOT NULL,
      holder      TEXT NOT NULL,
      title       TEXT NOT NULL,
      issuer      TEXT NOT NULL,
      issued_on   TEXT,
      sha256      TEXT UNIQUE NOT NULL,
      prev_hash   TEXT NOT NULL,
      entry_hash  TEXT NOT NULL,
      created_by  INTEGER NOT NULL REFERENCES users(id),
      created_at  TEXT NOT NULL,
      revoked_at  TEXT
    );

    -- Reference texts that submissions are compared against.
    CREATE TABLE IF NOT EXISTS corpus (
      id    INTEGER PRIMARY KEY,
      label TEXT NOT NULL,
      text  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS submissions (
      id            INTEGER PRIMARY KEY,
      user_id       INTEGER NOT NULL REFERENCES users(id),
      title         TEXT NOT NULL,
      text          TEXT NOT NULL,
      text_hash     TEXT NOT NULL,
      risk_score    INTEGER NOT NULL,
      risk_level    TEXT NOT NULL,
      report        TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'flagged'
                    CHECK (status IN ('flagged','cleared','confirmed')),
      reviewer_id   INTEGER REFERENCES users(id),
      reviewer_note TEXT,
      reviewed_at   TEXT,
      created_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_submissions_hash ON submissions(text_hash);

    CREATE TABLE IF NOT EXISTS audit (
      id      INTEGER PRIMARY KEY,
      ts      TEXT NOT NULL,
      user_id INTEGER,
      action  TEXT NOT NULL,
      detail  TEXT
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_access (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
    );
  `);
  return db;
}

export function audit(db, userId, action, detail = '') {
  db.prepare('INSERT INTO audit (ts, user_id, action, detail) VALUES (?, ?, ?, ?)')
    .run(new Date().toISOString(), userId ?? null, action, String(detail).slice(0, 300));
}
