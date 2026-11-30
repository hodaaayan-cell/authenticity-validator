import crypto from 'node:crypto';

export const GENESIS = '0'.repeat(64);

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

export function entryHash(e) {
  return sha256([e.prev_hash, e.doc_ref, e.holder, e.title, e.issuer, e.issued_on || '', e.sha256, e.created_at].join('|'));
}

export function findByHash(db, hash) {
  return db.prepare('SELECT * FROM registry WHERE sha256 = ?').get(hash);
}

export function findByRef(db, ref) {
  return db.prepare('SELECT * FROM registry WHERE doc_ref = ?').get(ref);
}

// Appends an entry whose hash covers the previous entry, so editing history breaks the chain.
export function addEntry(db, data, userId) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const last = db.prepare('SELECT entry_hash FROM registry ORDER BY id DESC LIMIT 1').get();
    const entry = {
      ...data,
      issued_on: data.issued_on || null,
      prev_hash: last ? last.entry_hash : GENESIS,
      created_at: new Date().toISOString(),
    };
    entry.entry_hash = entryHash(entry);
    const info = db.prepare(`
      INSERT INTO registry (doc_ref, holder, title, issuer, issued_on, sha256, prev_hash, entry_hash, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(entry.doc_ref, entry.holder, entry.title, entry.issuer, entry.issued_on, entry.sha256,
        entry.prev_hash, entry.entry_hash, userId, entry.created_at);
    db.exec('COMMIT');
    return { id: Number(info.lastInsertRowid), ...entry };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function verifyChain(db) {
  const rows = db.prepare('SELECT * FROM registry ORDER BY id').all();
  let prev = GENESIS;
  for (const row of rows) {
    if (row.prev_hash !== prev || entryHash(row) !== row.entry_hash) {
      return { ok: false, length: rows.length, brokenAt: row.id };
    }
    prev = row.entry_hash;
  }
  return { ok: true, length: rows.length, head: prev };
}

export function publicRecord(row) {
  return {
    doc_ref: row.doc_ref,
    holder: row.holder,
    title: row.title,
    issuer: row.issuer,
    issued_on: row.issued_on,
    registered_at: row.created_at,
    revoked_at: row.revoked_at,
  };
}
