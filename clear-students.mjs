
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const dbPath = process.env.DB_FILE || 'data/validator.db';

if (!fs.existsSync(dbPath)) {
  console.log('Database file not found:', dbPath);
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys = ON');

const students = db.prepare(
  "SELECT id, email FROM users WHERE role = 'student'"
).all();

console.log('Database:', dbPath);
console.log('Student accounts found:', students.length);

if (students.length === 0) {
  console.log('No student accounts found. Check database path.');
  db.close();
  process.exit(0);
}

try {
  db.exec('BEGIN');

  const ids = students.map(s => s.id);
  const placeholders = ids.map(() => '?').join(',');

  // Preserve registry records; stop if a student created one.
  const registry = db.prepare(
    `SELECT COUNT(*) AS n FROM registry
     WHERE created_by IN (${placeholders})`
  ).get(...ids);

  if (registry.n > 0) {
    throw new Error(
      'Some students created registry records. Review those records first.'
    );
  }

  // Remove submissions made by these students.
  db.prepare(
    `DELETE FROM submissions
     WHERE user_id IN (${placeholders})`
  ).run(...ids);

  // Remove reviewer references if any.
  db.prepare(
    `UPDATE submissions SET reviewer_id = NULL
     WHERE reviewer_id IN (${placeholders})`
  ).run(...ids);

  // Remove student accounts.
  db.prepare(
    `DELETE FROM users
     WHERE role = 'student'`
  ).run();

  db.exec('COMMIT');

  console.log('Successfully deleted all student accounts.');
  console.log('Deleted accounts:', students.length);
  console.log('Other roles were preserved.');

} catch (error) {
  db.exec('ROLLBACK');
  console.log('Deletion failed:', error.message);
} finally {
  db.close();
}
