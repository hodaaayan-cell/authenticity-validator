import zlib from 'node:zlib';

const EDITORS = /(photoshop|gimp|canva|sejda|ilovepdf|smallpdf|pdfescape|pdf24|pdfcandy|nitro|foxit|wps|paint|pixlr|online2pdf|pdf ?editor)/i;
const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };

const unescapePdf = (s) =>
  s.replace(/\\(?:([nrtbf()\\])|([0-7]{1,3})|\r?\n)/g, (_, c, oct) =>
    c !== undefined ? ESCAPES[c] : oct !== undefined ? String.fromCharCode(parseInt(oct, 8)) : '');

export function parsePdfDate(value) {
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(value || '');
  if (!m) return null;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', s = '00'] = m;
  const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
  return Number.isNaN(date.getTime()) ? null : date;
}

function extractText(content) {
  const out = [];
  const re = /\[((?:\\.|[^\]\\])*)\]\s*TJ|\(((?:\\.|[^\\()])*)\)\s*(?:Tj|'|")|(T\*|Td|TD|Tm|ET)\b/g;
  let m;
  while ((m = re.exec(content))) {
    if (m[1] !== undefined) {
      const part = /\(((?:\\.|[^\\()])*)\)|(-?\d+(?:\.\d+)?)/g;
      let p;
      while ((p = part.exec(m[1]))) {
        if (p[1] !== undefined) out.push(unescapePdf(p[1]));
        else if (parseFloat(p[2]) < -200) out.push(' ');
      }
    } else if (m[2] !== undefined) out.push(unescapePdf(m[2]));
    else out.push('\n');
  }
  return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
}

function readStreams(buf, s) {
  const texts = [];
  let idx = 0;
  while ((idx = s.indexOf('stream', idx)) !== -1) {
    if (s.slice(idx - 3, idx) === 'end') { idx += 6; continue; }
    let start = idx + 6;
    if (s[start] === '\r') start++;
    if (s[start] === '\n') start++;
    const end = s.indexOf('endstream', start);
    if (end === -1) break;
    const dict = s.slice(s.lastIndexOf('obj', idx), idx);
    let content = null;
    try {
      if (/FlateDecode/.test(dict)) {
        let raw = buf.subarray(start, end);
        while (raw.length && (raw[raw.length - 1] === 10 || raw[raw.length - 1] === 13)) raw = raw.subarray(0, -1);
        content = zlib.inflateSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('latin1');
      } else if (!/\/Subtype\s*\/Image/.test(dict)) {
        content = s.slice(start, end);
      }
    } catch { /* unreadable stream: skip it */ }
    if (content && /\bBT\b/.test(content) && /T[jJ]/.test(content)) texts.push(extractText(content));
    idx = end + 9;
  }
  return texts.join('\n').trim();
}

export function analyzePdf(buf, now = new Date()) {
  const s = buf.toString('latin1');
  if (!s.startsWith('%PDF-')) {
    return {
      isPdf: false, text: '', summary: {},
      signals: [{ level: 'info', text: 'This is not a PDF, so only its file fingerprint could be checked.' }],
    };
  }

  const info = {};
  for (const m of s.matchAll(/\/(Title|Author|Creator|Producer|CreationDate|ModDate)\s*\(((?:\\.|[^\\()])*)\)/g)) {
    info[m[1]] = unescapePdf(m[2]); // later definitions (incremental updates) win
  }
  const xmp = (tag) => new RegExp(`<xmp:${tag}>([^<]+)</xmp:${tag}>`).exec(s)?.[1];
  const created = parsePdfDate(info.CreationDate) || (xmp('CreateDate') ? new Date(xmp('CreateDate')) : null);
  const modified = parsePdfDate(info.ModDate) || (xmp('ModifyDate') ? new Date(xmp('ModifyDate')) : null);
  const tool = [info.Producer, info.Creator, xmp('CreatorTool')].filter(Boolean).join(' / ');

  const linearized = /\/Linearized/.test(s) ? 1 : 0;
  const incrementalUpdates = Math.max(0, (s.match(/%%EOF/g) || []).length - 1 - linearized);
  const text = readStreams(buf, s);
  const images = (s.match(/\/Subtype\s*\/Image/g) || []).length;

  const signals = [];
  if (incrementalUpdates > 0) {
    signals.push({ level: 'warn', text: `The file was saved ${incrementalUpdates} more time${incrementalUpdates > 1 ? 's' : ''} after it was first created. Edited documents often look like this.` });
  }
  if (EDITORS.test(tool)) {
    signals.push({ level: 'warn', text: `The file was last handled by "${tool}", an editing or conversion tool. That can be innocent, but issuers normally generate documents from their records system.` });
  }
  if (created && modified) {
    const days = (modified - created) / 86400000;
    if (days > 1) signals.push({ level: 'warn', text: `The modified date is ${Math.round(days)} days after the creation date.` });
    if (days < -0.01) signals.push({ level: 'warn', text: 'The modified date is earlier than the creation date, which should not happen.' });
  }
  for (const [name, date] of [['creation', created], ['modified', modified]]) {
    if (date && date > new Date(now.getTime() + 86400000)) {
      signals.push({ level: 'alert', text: `The ${name} date is in the future.` });
    }
  }
  if (!created && !modified && !tool) {
    signals.push({ level: 'info', text: 'The file has no metadata. Some issuers strip it, so this alone proves nothing.' });
  }
  if (!text && images > 0) {
    signals.push({ level: 'info', text: 'The pages look like scanned images, so no text could be read.' });
  }

  return {
    isPdf: true,
    text,
    signals,
    summary: {
      producer: info.Producer || null,
      creator: info.Creator || null,
      created: created?.toISOString() || null,
      modified: modified?.toISOString() || null,
      pages: (s.match(/\/Type\s*\/Page\b/g) || []).length,
      hasText: text.length > 0,
      incrementalUpdates,
    },
  };
}
