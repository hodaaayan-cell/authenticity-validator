import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, audit } from './db.js';
import { hashPassword } from './auth.js';
import { addEntry, findByHash, sha256 } from './ledger.js';
import { buildPdf } from './minipdf.js';

export const DEMO = {
  student: { email: 'student@demo.edu', name: 'Sam Student', password: 'Student#2026', role: 'student' },
  reviewer: { email: 'reviewer@demo.edu', name: 'Rhea Reviewer', password: 'Review#2026', role: 'reviewer' },
  registrar: { email: 'registrar@demo.edu', name: 'Reg Registrar', password: 'Registrar#2026', role: 'institution', institution: 'Demo University' },
  admin: { email: 'admin@demo.edu', name: 'Avery Administrator', password: 'Admin#2026', role: 'institution' },
};

export const CORPUS = [
  {
    label: 'Introductory biology notes: photosynthesis',
    text: `Photosynthesis is the process by which green plants, algae and some bacteria convert light energy into chemical energy stored in glucose. Inside the chloroplast, chlorophyll absorbs light mostly in the blue and red parts of the spectrum, and the captured energy drives the splitting of water molecules, releasing oxygen as a by-product. The light-dependent reactions produce ATP and NADPH, which then power the Calvin cycle, where carbon dioxide from the air is fixed into sugar. The rate of photosynthesis depends on light intensity, carbon dioxide concentration and temperature, and it is limited by whichever of these factors is in shortest supply.`,
  },
  {
    label: 'Environmental science reader: urban heat islands',
    text: `Cities are often several degrees warmer than the surrounding countryside because dark pavements and roofs absorb solar radiation while buildings trap heat and block the wind. This urban heat island effect increases energy demand for cooling, worsens air quality and raises the risk of heat-related illness, especially among elderly residents. Planting street trees, installing reflective roofing and restoring wetlands within city limits can lower local temperatures, and planners increasingly treat these measures as basic public health infrastructure rather than decoration.`,
  },
];

const ESSAY = `The Quiet Engine of the Planet

Photosynthesis is the process by which green plants, algae and some bacteria convert light energy into chemical energy stored in glucose. Inside the chloroplast, chlorophyll absorbs light mostly in the blue and red parts of the spectrum, and the captured energy drives the splitting of water molecules, releasing oxygen as a by-product. I find it remarkable that a leaf can do this silently, all day, without any moving parts.

Moreover, it is important to note that farmers have long relied on this process without understanding it. Furthermore, modern greenhouses leverage artificial light to extend growing seasons. In conclusion, photosynthesis plays a crucial role in feeding the world.

References

Smith, J. (2019). Light harvesting in plants. Journal of Plant Biology, 12(3), 45-60. https://doi.org/10.9999/fake.2019.00123
Okafor, N. and Lindqvist, H. (2031). Chlorophyll and the future of crops. Annals of Botany Futures, 4, 1-20.
Nobody, A. (2020). A paper that does not exist. International Journal of Imaginary Results, 8(2), 100-120.`;

export function seed(db, { samplesDir = null } = {}) {
  const have = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  // Add the demo administrator to existing databases too; never reset existing data.
  let admin = db.prepare('SELECT id FROM users WHERE email = ?').get(DEMO.admin.email);
  if (!admin) {
    const info = db.prepare('INSERT INTO users (email,name,role,institution,pass_hash,created_at) VALUES (?,?,?,?,?,?)')
      .run(DEMO.admin.email, DEMO.admin.name, 'institution', null, hashPassword(DEMO.admin.password), new Date().toISOString());
    admin = { id: Number(info.lastInsertRowid) };
  }
  db.prepare('INSERT INTO admin_access(user_id,is_active) VALUES (?,1) ON CONFLICT(user_id) DO UPDATE SET is_active=1').run(admin.id);
  if (have) return { skipped: true, adminAdded: true };

  const ids = {};
  for (const [key, u] of Object.entries(DEMO).filter(([key]) => key !== 'admin')) {
    const info = db.prepare('INSERT INTO users (email, name, role, institution, pass_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(u.email, u.name, u.role, u.institution || null, hashPassword(u.password), new Date().toISOString());
    ids[key] = Number(info.lastInsertRowid);
  }
  for (const c of CORPUS) db.prepare('INSERT INTO corpus (label, text) VALUES (?, ?)').run(c.label, c.text);

  const genuine = buildPdf({
    lines: ['Demo University', 'Certificate of Completion', 'Awarded to Ada Lovelace', 'Bachelor of Science, Computer Science', 'Issued 2026-06-30'],
    info: { Title: 'Certificate of Completion', Producer: 'Demo University Records System', CreationDate: 'D:20260630090000Z', ModDate: 'D:20260630090000Z' },
    compress: true,
  });
  const tampered = buildPdf({
    lines: ['Demo University', 'Certificate of Completion', 'Awarded to Ada Lovelace', 'Bachelor of Science, Computer Science (First Class Honours)', 'Issued 2026-06-30'],
    info: { Title: 'Certificate of Completion', Producer: 'Demo University Records System', CreationDate: 'D:20260630090000Z', ModDate: 'D:20260630090000Z' },
    update: { info: { Title: 'Certificate of Completion', Producer: 'Sejda PDF Editor', CreationDate: 'D:20260630090000Z', ModDate: 'D:20261101120000Z' } },
  });

  if (!findByHash(db, sha256(genuine))) {
    addEntry(db, { doc_ref: 'DU-2026-DEMO01', holder: 'Ada Lovelace', title: 'Certificate of Completion, BSc Computer Science', issuer: 'Demo University', issued_on: '2026-06-30', sha256: sha256(genuine) }, ids.registrar);
  }
  audit(db, admin.id, 'seed', 'demo data created; administrator provisioned');

  if (samplesDir) {
    fs.mkdirSync(samplesDir, { recursive: true });
    fs.writeFileSync(path.join(samplesDir, 'certificate-genuine.pdf'), genuine);
    fs.writeFileSync(path.join(samplesDir, 'certificate-edited.pdf'), tampered);
    fs.writeFileSync(path.join(samplesDir, 'essay-flagged.txt'), ESSAY);
  }
  return { skipped: false, ids };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = seed(openDb(), { samplesDir: path.join(root, 'samples') });
  if (result.skipped) console.log('Database already has users, nothing seeded.');
  else {
    console.log('Seeded demo data and wrote files to ./samples\n');
    for (const [key, u] of Object.entries(DEMO)) console.log(`  ${(key === 'admin' ? 'admin' : u.role).padEnd(12)} ${u.email}  /  ${u.password}`);
    console.log('\nRegistered demo reference: DU-2026-DEMO01');
  }
}
