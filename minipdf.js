import zlib from 'node:zlib';

const esc = (s) => s.replace(/[\\()]/g, '\\$&');
const infoDict = (info) => '<< ' + Object.entries(info).map(([k, v]) => `/${k} (${esc(String(v))})`).join(' ') + ' >>';
const pad = (n) => String(n).padStart(10, '0');

// Builds a small one-page PDF. `update` appends an incremental update that rewrites the Info dictionary,
// which is how many editors leave a trace when they re-save a file.
export function buildPdf({ lines = [], info = {}, compress = false, update = null } = {}) {
  let body = Buffer.from(`BT /F1 12 Tf 72 740 Td 16 TL\n${lines.map((l) => `(${esc(l)}) Tj T*`).join('\n')}\nET`, 'latin1');
  let filter = '';
  if (compress) { body = zlib.deflateSync(body); filter = ' /Filter /FlateDecode'; }

  const parts = [];
  const offsets = [];
  let pos = 0;
  const push = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); parts.push(buf); pos += buf.length; };
  const obj = (n, payload) => { offsets[n] = pos; push(`${n} 0 obj\n${payload}\nendobj\n`); };

  push('%PDF-1.4\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>');
  obj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  offsets[5] = pos;
  push(`5 0 obj\n<< /Length ${body.length}${filter} >>\nstream\n`);
  push(body);
  push('\nendstream\nendobj\n');
  obj(6, infoDict(info));

  const xrefPos = pos;
  let xref = `xref\n0 7\n${pad(0)} 65535 f \n`;
  for (let n = 1; n <= 6; n++) xref += `${pad(offsets[n])} 00000 n \n`;
  push(`${xref}trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  if (update) {
    const off = pos;
    push(`6 0 obj\n${infoDict(update.info)}\nendobj\n`);
    const xp = pos;
    push(`xref\n6 1\n${pad(off)} 00000 n \ntrailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R /Prev ${xrefPos} >>\nstartxref\n${xp}\n%%EOF\n`);
  }
  return Buffer.concat(parts);
}
