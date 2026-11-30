const view = document.getElementById('view');
const nav = document.getElementById('nav');
const who = document.getElementById('who');
let user = null;

/* ---------- helpers ---------- */
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
};

const svg = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids);
  return el;
};

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method, credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'av' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
  return data;
}

const toBase64 = (file) => new Promise((resolve, reject) => {
  if (file.size > 10 * 1024 * 1024) return reject(new Error('That file is over the 10 MB limit.'));
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1]);
  r.onerror = () => reject(new Error('Could not read that file.'));
  r.readAsDataURL(file);
});

const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function rosette(size = 100) {
  const g = svg('g', { transform: 'translate(60 60)' });
  g.append(svg('circle', { r: 56, class: 'ring' }));
  for (let i = 0; i < 12; i++) g.append(svg('ellipse', { rx: 50, ry: 19, class: 'weave', transform: `rotate(${i * 15})` }));
  g.append(svg('circle', { r: 37, class: 'face' }));
  const root = svg('svg', { viewBox: '0 0 120 120', role: 'img' });
  root.append(g);
  return root;
}

function seal(word, sub, tone) {
  const s = h('div', { class: `seal stamp tone-${tone}` });
  const root = rosette();
  root.setAttribute('aria-label', word);
  const t1 = svg('text', { x: 60, y: sub ? 62 : 65, class: 'word' }); t1.textContent = word;
  root.append(t1);
  if (sub) { const t2 = svg('text', { x: 60, y: 75, class: 'sub' }); t2.textContent = sub; root.append(t2); }
  s.append(root);
  return s;
}

const pill = (text, tone) => h('span', { class: `pill ${tone}` }, text);
const errorBox = () => h('p', { class: 'error', role: 'alert' });
const empty = (msg) => h('div', { class: 'empty' }, msg);

async function submitWith(form, button, errEl, work) {
  errEl.textContent = '';
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Working…';
  try { await work(); } catch (e) { errEl.textContent = e.message; } finally { button.disabled = false; button.textContent = label; }
}

/* ---------- navigation ---------- */
const NAV = {
  public: [['verify', 'Check a document'], ['lookup', 'Look up a reference']],
  student: [['submit', 'Check my work'], ['mine', 'My submissions']],
  reviewer: [['queue', 'Review queue'], ['audit', 'Audit log']],
  institution: [['registry', 'Registry'], ['audit', 'Audit log']],
  admin: [['admin', 'Overview'], ['admin-users', 'User management'], ['admin-submissions', 'All submissions'], ['admin-registry', 'Document registry'], ['admin-audit', 'Audit log']],
};

function renderChrome(current) {
  const items = [...NAV.public, ...(user ? [['account', 'Account settings'], ...NAV[user.role]] : [])];
  nav.replaceChildren(...items.map(([id, label]) => h('a', { href: `#${id}`, 'aria-current': id === current ? 'page' : null }, label)));
  who.replaceChildren(...(user
    ? [h('span', {}, `${user.name} (${user.role})`), h('button', { class: 'quiet', onclick: signOut }, 'Sign out')]
    : [h('a', { href: '#signin' }, 'Sign in')]));
}

async function signOut() {
  await api('/auth/logout', { method: 'POST' });
  user = null;
  location.hash = '#verify';
  route();
}

const home = () => (user ? NAV[user.role][0][0] : 'verify');

async function route() {
  const [name, arg] = (location.hash.slice(1) || home()).split('/');
  const views = { verify, lookup, signin, account: accountSettings, submit, mine, queue, audit, registry, report, admin, 'admin-users': adminUsers, 'admin-submissions': adminSubmissions, 'admin-registry': adminRegistry, 'admin-audit': adminAudit };
  const needs = { submit: 'student', mine: 'student', queue: 'reviewer', registry: 'institution', admin: 'admin', 'admin-users': 'admin', 'admin-submissions': 'admin', 'admin-registry': 'admin', 'admin-audit': 'admin' };
  let target = views[name] ? name : home();
  if (needs[target] && user?.role !== needs[target]) target = user ? home() : 'signin';
  if ((target === 'audit' || target === 'report' || target === 'account') && !user) target = 'signin';
  renderChrome(target === 'report' ? (user?.role === 'student' ? 'mine' : 'queue') : target);
  view.replaceChildren();
  try { await views[target](arg); } catch (e) { view.append(h('p', { class: 'error', role: 'alert' }, e.message)); }
  view.focus({ preventScroll: true });
}

/* ---------- views: public ---------- */
const VERDICTS = {
  authentic: ['Authentic', 'in the registry', 'good'],
  revoked: ['Revoked', 'withdrawn', 'bad'],
  altered: ['Altered', 'not the original', 'bad'],
  suspicious: ['Suspicious', 'signs of edits', 'warn'],
  unverified: ['Unverified', 'not registered', 'muted'],
};

function signalList(signals) {
  if (!signals?.length) return null;
  return h('ul', { class: 'signals' }, signals.map((s) => h('li', { class: `lvl-${s.level}` }, s.text)));
}

function recordFacts(r) {
  return h('dl', { class: 'facts' },
    h('dt', {}, 'Reference'), h('dd', { class: 'mono' }, r.doc_ref),
    h('dt', {}, 'Holder'), h('dd', {}, r.holder),
    h('dt', {}, 'Document'), h('dd', {}, r.title),
    h('dt', {}, 'Issued by'), h('dd', {}, r.issuer),
    h('dt', {}, 'Issue date'), h('dd', {}, fmtDate(r.issued_on)),
    h('dt', {}, 'Registered'), h('dd', {}, fmtDate(r.registered_at)),
    r.revoked_at ? [h('dt', {}, 'Revoked'), h('dd', {}, fmtDate(r.revoked_at))] : null);
}

async function verify() {
  const out = h('div', { 'aria-live': 'polite' });
  const err = errorBox();
  const file = h('input', { type: 'file', id: 'f', required: true });
  const ref = h('input', { type: 'text', maxlength: 60, autocomplete: 'off' });
  const btn = h('button', { type: 'submit' }, 'Check document');
  const form = h('form', { class: 'plate', onsubmit: (e) => {
    e.preventDefault();
    submitWith(form, btn, err, async () => {
      if (!file.files[0]) throw new Error('Choose a file to check.');
      const r = await api('/verify/document', { method: 'POST', body: { filename: file.files[0].name, data: await toBase64(file.files[0]), ref: ref.value } });
      const [word, sub, tone] = VERDICTS[r.verdict];
      out.replaceChildren(h('div', { class: 'verdict' }, seal(word, sub, tone), h('div', {},
        h('h3', {}, r.headline),
        h('p', { class: 'hint' }, `File ${r.filename || '(unnamed)'} · fingerprint `, h('span', { class: 'mono' }, r.sha256.slice(0, 20) + '…')),
        r.record ? recordFacts(r.record) : null,
        signalList(r.signals),
        r.pdf?.pages ? h('p', { class: 'hint' }, `PDF details: ${r.pdf.pages} page${r.pdf.pages > 1 ? 's' : ''}, made with ${r.pdf.producer || r.pdf.creator || 'unknown software'}, created ${fmtDate(r.pdf.created)}, modified ${fmtDate(r.pdf.modified)}.`) : null)));
    });
  } },
    h('label', { for: 'f' }, 'Document to check', h('small', {}, 'PDF, image or any file up to 10 MB'), file),
    h('label', {}, 'Reference code (optional)', h('small', {}, 'Printed on the document. It lets us tell you if the file was altered.'), ref),
    h('div', { class: 'actions' }, btn), err);
  view.append(h('h2', {}, 'Check a document'),
    h('p', { class: 'lede' }, 'Upload a certificate, transcript or letter. We compare its fingerprint with what the issuing institution registered and look for signs of editing.'),
    form, out);
}

async function lookup() {
  const out = h('div', { 'aria-live': 'polite' });
  const err = errorBox();
  const input = h('input', { type: 'text', required: true, placeholder: 'DU-2026-DEMO01', autocomplete: 'off' });
  const btn = h('button', { type: 'submit' }, 'Look up');
  const form = h('form', { class: 'plate', onsubmit: (e) => {
    e.preventDefault();
    submitWith(form, btn, err, async () => {
      out.replaceChildren();
      const { record } = await api('/verify/ref/' + encodeURIComponent(input.value.trim()));
      const [word, sub, tone] = record.revoked_at ? VERDICTS.revoked : ['Registered', 'on record', 'good'];
      out.append(h('div', { class: 'verdict' }, seal(word, sub, tone), h('div', {}, h('h3', {}, `${record.issuer} registered this document`), recordFacts(record),
        h('p', { class: 'hint' }, 'A reference alone cannot show that your copy is unchanged. Upload the file under "Check a document" to confirm that.'))));
    });
  } },
    h('label', {}, 'Reference code', input), h('div', { class: 'actions' }, btn), err);
  view.append(h('h2', {}, 'Look up a reference'),
    h('p', { class: 'lede' }, 'Enter the reference code printed on a document to see what the issuer registered.'), form, out);
}

async function signin() {
  if (user) { location.hash = '#' + home(); return; }
  let selectedRole = null;
  let mode = 'login';
  const box = h('div', { class: 'signin-flow' });
  const roles = [
    ['student', 'Student', 'Check your assignments and view your reports', 'graduation-cap'],
    ['reviewer', 'Reviewer', 'Review submissions flagged for further checking', 'clipboard-check'],
    ['institution', 'Institution', 'Register and manage official documents', 'building-2'],
    ['admin', 'Administrator', 'Manage users and monitor the platform', 'shield-check'],
  ];
  const draw = () => {
    box.replaceChildren();
    if (!selectedRole) {
      box.append(h('h3', {}, 'Who is signing in?'),
        h('p', { class: 'hint' }, 'Choose your role first. You will enter your email and password on the next screen.'),
        h('div', { class: 'role-picker' }, ...roles.map(([role, title, description]) =>
          h('button', { type: 'button', class: 'role-choice', onclick: () => { selectedRole = role; draw(); } },
            h('span', { class: 'role-icon', 'aria-hidden': 'true' }, role === 'student' ? '🎓' : role === 'reviewer' ? '📝' : role === 'institution' ? '🏛️' : '🛡️'),
            h('span', { class: 'role-copy' }, h('strong', {}, title), h('small', {}, description)),
            h('span', { class: 'role-arrow', 'aria-hidden': 'true' }, '›')))));
      return;
    }
    const err = errorBox();
    const email = h('input', { type: 'email', required: true, autocomplete: 'email', placeholder: 'name@example.com' });
    const pass = h('input', { type: 'password', required: true, autocomplete: mode === 'login' ? 'current-password' : 'new-password', minlength: mode === 'login' ? null : 10 });
    const name = h('input', { type: 'text', required: true, autocomplete: 'name' });
    const roleTitle = roles.find(([role]) => role === selectedRole)[1];
    const btn = h('button', { type: 'submit' }, mode === 'login' ? 'Sign in' : 'Create student account');
    const form = h('form', { class: 'plate', onsubmit: (e) => {
      e.preventDefault();
      submitWith(form, btn, err, async () => {
        if (mode === 'register' && selectedRole !== 'student') throw new Error('Only students can create an account here. Contact your administrator for other roles.');
        const body = mode === 'login' ? { email: email.value, password: pass.value } : { email: email.value, password: pass.value, name: name.value };
        user = (await api(mode === 'login' ? '/auth/login' : '/auth/register', { method: 'POST', body })).user;
        if (user.role !== selectedRole) {
          const actualRole = user.role;
          await api('/auth/logout', { method: 'POST' });
          user = null;
          throw new Error(`This account is registered as ${userRoleLabel(actualRole)}. Please choose the correct role and try again.`);
        }
        location.hash = '#' + home();
        route();
      });
    } },
      mode === 'register' ? h('label', {}, 'Full name', name) : null,
      h('label', {}, 'Email address', email),
      h('label', {}, 'Password', mode === 'login' ? pass : h('span', {}, h('small', {}, 'At least 10 characters'), pass)),
      h('div', { class: 'actions' }, btn), err);
    box.append(h('div', { class: 'selected-role' }, h('span', {}, selectedRole === 'student' ? '🎓' : selectedRole === 'reviewer' ? '📝' : selectedRole === 'institution' ? '🏛️' : '🛡️'),
      h('strong', {}, `${roleTitle} sign in`), h('button', { type: 'button', class: 'linkish', onclick: () => { selectedRole = null; mode = 'login'; draw(); } }, 'Change role')),
      form,
      selectedRole === 'student' ? h('button', { type: 'button', class: 'linkish register-toggle', onclick: () => { mode = mode === 'login' ? 'register' : 'login'; draw(); } }, mode === 'login' ? 'New student? Create an account' : 'Already registered? Sign in') :
      h('p', { class: 'hint' }, 'Accounts for this role are provided by your institution administrator.'));
  };
  draw();
  view.append(h('h2', {}, 'Welcome to Authenticity Validator'),
    h('p', { class: 'lede' }, 'Select your account type to continue securely.'), box);
}

function userRoleLabel(role) {
  return ({ student: 'Student', reviewer: 'Reviewer', institution: 'Institution', admin: 'Administrator' })[role] || 'another role';
}

/* ---------- account settings: available to every signed-in role ---------- */
async function accountSettings() {
  if (!user) { location.hash = '#signin'; return; }

  const name = h('input', { type: 'text', required: true, maxlength: 80, autocomplete: 'name', value: user.name });
  const email = h('input', { type: 'email', required: true, maxlength: 120, autocomplete: 'email', value: user.email });
  const currentPassword = h('input', { type: 'password', required: true, autocomplete: 'current-password', placeholder: 'Enter your current password' });
  const newPassword = h('input', { type: 'password', minlength: 10, autocomplete: 'new-password', placeholder: 'Leave blank to keep your current password' });
  const confirmPassword = h('input', { type: 'password', minlength: 10, autocomplete: 'new-password', placeholder: 'Re-enter your new password' });
  const err = errorBox();
  const success = h('p', { class: 'account-success', role: 'status' });
  const btn = h('button', { type: 'submit' }, 'Save changes');

  const form = h('form', { class: 'plate account-form', onsubmit: (e) => {
    e.preventDefault();
    submitWith(form, btn, err, async () => {
      success.textContent = '';
      if (newPassword.value !== confirmPassword.value) throw new Error('New passwords do not match.');
      if (newPassword.value && newPassword.value.length < 10) throw new Error('New password must contain at least 10 characters.');
      const result = await api('/account/update', { method: 'POST', body: {
        name: name.value, email: email.value, currentPassword: currentPassword.value,
        newPassword: newPassword.value || undefined
      }});
      user = result.user;
      currentPassword.value = '';
      newPassword.value = '';
      confirmPassword.value = '';
      success.textContent = 'Your account details have been updated successfully.';
      renderChrome('account');
    });
  } },
    h('h3', {}, 'Personal information'),
    h('label', {}, 'Full name', name),
    h('label', {}, 'Email address', email),
    h('h3', {}, 'Change password'),
    h('p', { class: 'hint' }, 'To keep your current password, leave both new password fields blank.'),
    h('label', {}, 'Current password (required to save)', currentPassword),
    h('label', {}, 'New password', newPassword),
    h('label', {}, 'Confirm new password', confirmPassword),
    h('div', { class: 'actions' }, btn), err, success
  );

  view.append(
    h('h2', {}, 'Account settings'),
    h('p', { class: 'lede' }, `Update the name, email address and password for your ${user.role} account.`),
    form
  );
}

/* ---------- views: students ---------- */
function factorBar(f) {
  const pct = f.max ? Math.round((f.points / f.max) * 100) : 0;
  const bar = h('div', { class: `bar tone-${pct >= 60 ? 'bad' : pct >= 25 ? 'warn' : 'good'}` }, h('i'));
  bar.firstChild.style.setProperty('--pct', pct);
  return h('div', { class: 'factor' }, h('header', {}, h('span', {}, f.label), h('span', {}, `${f.points} / ${f.max}`)), bar, h('p', { class: 'hint' }, f.detail));
}

const LEVELS = { low: ['Low risk', 'looks fine', 'good'], medium: ['Review', 'some signals', 'warn'], high: ['High risk', 'needs review', 'bad'] };

function renderReport(r) {
  const [word, sub, tone] = LEVELS[r.level];
  const wrap = h('div');
  wrap.append(h('div', { class: 'verdict' }, seal(word, sub, tone), h('div', {},
    h('h3', {}, r.headline), h('p', { class: 'hint' }, `Risk score ${r.score} out of 100 · ${r.words.toLocaleString()} words checked`))));

  wrap.append(h('h3', {}, 'How the score was reached'), ...r.factors.map(factorBar));

  const sim = r.similarity;
  wrap.append(h('h3', {}, 'Matching passages'));
  if (r.duplicateOf) wrap.append(h('p', { class: 'error' }, `This text is identical to ${r.duplicateOf.label}.`));
  if (!sim.matches.length) wrap.append(empty('No overlap with the sources on file.'));
  for (const m of sim.matches) {
    wrap.append(h('p', {}, h('strong', {}, m.source.label), ` · ${Math.round(m.containment * 100)}% of your text appears here`));
    for (const p of m.passages) wrap.append(h('blockquote', {}, p));
  }

  wrap.append(h('h3', {}, 'Writing style'));
  if (!r.style.enough) wrap.append(h('p', { class: 'hint' }, r.style.note));
  else wrap.append(h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Signal'), h('th', {}, 'Reading'), h('th', {}, 'What it means'))),
    h('tbody', {}, r.style.signals.map((s) => h('tr', {}, h('td', {}, s.label), h('td', { class: 'mono' }, s.value), h('td', {}, s.detail)))))),
    h('p', { class: 'hint' }, 'Style signals are weak evidence. Careful human writing can look uniform, and many honest writers use formal transitions.'));

  wrap.append(h('h3', {}, 'References'));
  if (!r.citations.found) wrap.append(h('p', { class: 'hint' }, 'No reference list was found. Add a heading called "References" above your list to have it checked.'));
  else wrap.append(h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Reference'), h('th', {}, 'Result'), h('th', {}, 'Note'))),
    h('tbody', {}, r.citations.entries.map((c) => h('tr', {}, h('td', {}, c.text),
      h('td', {}, pill(c.status, c.status === 'verified' ? 'good' : c.status === 'suspect' ? 'bad' : 'muted')), h('td', {}, c.note)))))));
  return wrap;
}

async function submit() {
  const out = h('div', { 'aria-live': 'polite' });
  const err = errorBox();
  const title = h('input', { type: 'text', required: true, maxlength: 160 });
  const text = h('textarea', { placeholder: 'Paste your text here, including a "References" heading and list if you have one.' });
  const file = h('input', { type: 'file', accept: '.txt,.md,.pdf' });
  const btn = h('button', { type: 'submit' }, 'Run checks');
  const form = h('form', { class: 'plate', onsubmit: (e) => {
    e.preventDefault();
    submitWith(form, btn, err, async () => {
      const f = file.files[0];
      const body = { title: title.value, ...(f ? { filename: f.name, data: await toBase64(f) } : { text: text.value }) };
      const res = await api('/submissions', { method: 'POST', body });
      out.replaceChildren(h('p', { class: 'hint' }, `Saved as submission #${res.id}.`), renderReport(res.report));
      out.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  } },
    h('label', {}, 'Title', title),
    h('label', {}, 'Text', text),
    h('label', {}, 'Or upload a file', h('small', {}, 'Text or PDF. If you choose a file, it is used instead of the pasted text.'), file),
    h('div', { class: 'actions' }, btn), err);
  view.append(h('h2', {}, 'Check my work'),
    h('p', { class: 'lede' }, 'We compare your text with sources on file, look at its writing style, and check that your references exist.'), form, out);
}

const STATUS = { flagged: ['Awaiting review', 'warn'], cleared: ['Cleared', 'good'], confirmed: ['Concern confirmed', 'bad'] };

function submissionsTable(rows, reviewer) {
  if (!rows.length) return empty(reviewer ? 'Nothing here. Flagged submissions show up in this queue.' : 'You have not checked anything yet. Use "Check my work" to start.');
  return h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Title'), reviewer ? h('th', {}, 'Student') : null, h('th', {}, 'Score'), h('th', {}, 'Status'), h('th', {}, 'Checked'))),
    h('tbody', {}, rows.map((s) => h('tr', {},
      h('td', {}, h('a', { href: `#report/${s.id}` }, s.title)),
      reviewer ? h('td', {}, s.author) : null,
      h('td', {}, `${s.risk_score} (${s.risk_level})`),
      h('td', {}, pill(...STATUS[s.status])),
      h('td', {}, fmtDate(s.created_at)))))));
}

async function mine() {
  const { submissions } = await api('/submissions');
  view.append(h('h2', {}, 'My submissions'), h('p', { class: 'lede' }, 'Past checks and any reviewer decisions.'), submissionsTable(submissions, false));
}

/* ---------- views: reviewers ---------- */
async function queue() {
  const holder = h('div');
  const select = h('select', { id: 'status', onchange: load },
    ...[['flagged', 'Awaiting review'], ['confirmed', 'Concern confirmed'], ['cleared', 'Cleared'], ['all', 'Everything']].map(([v, l]) => h('option', { value: v }, l)));
  async function load() {
    const { submissions } = await api('/submissions?status=' + select.value);
    holder.replaceChildren(submissionsTable(submissions, true));
  }
  view.append(h('h2', {}, 'Review queue'), h('p', { class: 'lede' }, 'Highest risk first. Open a submission to see why it was flagged.'),
    h('label', { for: 'status' }, 'Show', select), holder);
  await load();
}

async function report(id) {
  const s = await api('/submissions/' + encodeURIComponent(id));
  view.append(h('h2', {}, s.title),
    h('p', { class: 'hint' }, [s.author ? `${s.author} · ` : '', `checked ${fmtTime(s.created_at)} · `], pill(...STATUS[s.status])));
  if (s.reviewer_note) view.append(h('div', { class: 'plate' }, h('strong', {}, 'Reviewer note'), h('p', {}, s.reviewer_note)));
  if (user.role === 'reviewer' && s.status === 'flagged') {
    const err = errorBox();
    const note = h('textarea', { required: true, maxlength: 1000, placeholder: 'What did you check, and why do you agree or disagree with the flags?' });
    const mk = (decision, label, cls) => h('button', { type: 'button', class: cls, onclick: (e) => submitWith(null, e.target, err, async () => {
      if (!note.value.trim()) throw new Error('Add a short note explaining your decision.');
      await api(`/submissions/${s.id}/review`, { method: 'POST', body: { decision, note: note.value } });
      location.hash = '#queue';
    }) }, label);
    view.append(h('form', { class: 'plate', onsubmit: (e) => e.preventDefault() },
      h('label', {}, 'Your decision', note), h('div', { class: 'actions' }, mk('confirmed', 'Confirm the concern', 'danger'), mk('dismissed', 'Dismiss the flags', 'quiet')), err));
  }
  view.append(renderReport(s.report));
}

async function audit() {
  const { events } = await api('/audit');
  view.append(h('h2', {}, 'Audit log'), h('p', { class: 'lede' }, 'The latest 100 actions on the platform.'),
    h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Who'), h('th', {}, 'Action'), h('th', {}, 'Detail'))),
      h('tbody', {}, events.map((e) => h('tr', {}, h('td', {}, fmtTime(e.ts)), h('td', {}, e.who || 'Visitor'), h('td', {}, e.action.replaceAll('_', ' ')), h('td', { class: 'mono' }, e.detail)))))));
}

/* ---------- views: institutions ---------- */
async function registry() {
  const out = h('div', { 'aria-live': 'polite' });
  const list = h('div');
  const chain = h('p', { class: 'chain' });
  const err = errorBox();
  const holder = h('input', { type: 'text', required: true, maxlength: 120 });
  const title = h('input', { type: 'text', required: true, maxlength: 160 });
  const issued = h('input', { type: 'date' });
  const file = h('input', { type: 'file', required: true });
  const btn = h('button', { type: 'submit' }, 'Register document');

  async function load() {
    const { entries, chain: c } = await api('/registry');
    chain.replaceChildren(pill(c.ok ? 'Chain intact' : `Chain broken at entry ${c.brokenAt}`, c.ok ? 'good' : 'bad'), h('span', { class: 'hint' }, `${c.length} entries in the shared registry`));
    list.replaceChildren(entries.length ? h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Reference'), h('th', {}, 'Holder'), h('th', {}, 'Document'), h('th', {}, 'Fingerprint'), h('th', {}, 'Status'))),
      h('tbody', {}, entries.map((e) => h('tr', {}, h('td', { class: 'mono' }, e.doc_ref), h('td', {}, e.holder), h('td', {}, e.title), h('td', { class: 'mono' }, e.sha_short + '…'),
        h('td', {}, e.revoked_at ? pill('Revoked', 'bad') : h('button', { class: 'danger', onclick: async (ev) => {
          if (!confirm(`Revoke ${e.doc_ref}? Anyone checking this file will be told it was withdrawn.`)) return;
          await submitWith(null, ev.target, err, async () => { await api(`/registry/${e.id}/revoke`, { method: 'POST' }); await load(); });
        } }, 'Revoke'))))))) : empty('No documents registered yet. Register the first one above.'));
  }

  const form = h('form', { class: 'plate', onsubmit: (e) => {
    e.preventDefault();
    submitWith(form, btn, err, async () => {
      const f = file.files[0];
      const r = await api('/registry', { method: 'POST', body: { holder: holder.value, title: title.value, issued_on: issued.value || null, filename: f.name, data: await toBase64(f) } });
      out.replaceChildren(h('div', { class: 'plate' }, h('strong', {}, 'Registered.'), h('p', {}, 'Print this reference on the document so people can look it up:'), h('p', { class: 'mono' }, r.record.doc_ref)));
      form.reset();
      await load();
    });
  } },
    h('div', { class: 'row' }, h('label', {}, 'Holder name', holder), h('label', {}, 'Document title', title), h('label', {}, 'Issue date', issued)),
    h('label', {}, 'Final document file', h('small', {}, 'Register the exact file you issue. Any later change, even one pixel, will fail verification.'), file),
    h('div', { class: 'actions' }, btn), err);

  view.append(h('h2', {}, 'Registry'),
    h('p', { class: 'lede' }, 'Register each document you issue. We store its fingerprint, not the file, and chain each entry to the one before it.'),
    form, out, h('h3', {}, 'Documents you have registered'), chain, list);
  await load();
}

/* ---------- views: administrator ---------- */
async function admin() {
  const d = await api('/admin/overview');
  const metric = (label, value, icon, tone='') => h('div', { class: 'plate admin-metric' },
    h('span', { class: 'admin-icon ' + tone }, icon), h('p', { class: 'hint' }, label), h('strong', { class: 'admin-number' }, value));
  view.append(h('div', { class: 'admin-heading' }, h('div', {}, h('p', { class: 'admin-eyebrow' }, 'PLATFORM CONTROL CENTRE'), h('h2', {}, 'Administrator overview'), h('p', { class: 'lede' }, 'Monitor users, academic submissions, institutions and platform activity.'))),
    h('div', { class: 'admin-grid' },
      metric('Total users', d.users, '♙', 'lavender'), metric('Students', d.students, '▤', 'rose'),
      metric('Reviewers', d.reviewers, '✓', 'blue'), metric('Institutions', d.institutions, '⌂', 'gold'),
      metric('Submissions', d.submissions, '▣', 'lavender'), metric('Pending reviews', d.pending, '◷', 'rose'),
      metric('Confirmed concerns', d.confirmed, '!', 'gold'), metric('Registry records', d.registry, '◇', 'blue')),
    h('section', { class: 'plate admin-section' }, h('div', { class: 'admin-section-title' }, h('h3', {}, 'Registry integrity'), pill(d.chain.ok ? 'Hash chain intact' : 'Integrity issue detected', d.chain.ok ? 'good' : 'bad')), h('p', { class: 'hint' }, `${d.chain.length} records in the document registry.`)),
    h('h3', {}, 'Recent submissions'), adminSubmissionTable(d.recent));
}

function adminSubmissionTable(rows) {
  if (!rows?.length) return empty('No submissions have been made yet.');
  return h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, ...['ID','Title','Student','Risk score','Status','Submitted'].map(x => h('th', {}, x)))),
    h('tbody', {}, rows.map(s => h('tr', {}, h('td', {}, `#${s.id}`), h('td', {}, s.title), h('td', {}, s.author || s.name || '—'), h('td', {}, `${s.risk_score}/100`), h('td', {}, pill(...STATUS[s.status])), h('td', {}, fmtDate(s.created_at)))))));
}

async function adminUsers() {
  const { users } = await api('/admin/users');
  const name = h('input', { type: 'text', required: true, maxlength: 80, placeholder: 'Full name' });
  const email = h('input', { type: 'email', required: true, placeholder: 'name@college.edu' });
  const password = h('input', { type: 'password', required: true, minlength: 10, placeholder: 'At least 10 characters' });
  const role = h('select', {}, ...[['student','Student'],['reviewer','Reviewer'],['institution','Institution']].map(([v,l]) => h('option',{value:v},l)));
  const institution = h('input', { type: 'text', placeholder: 'Institution name' });
  const err = errorBox();
  const btn = h('button', { type: 'submit' }, 'Create account');
  const form = h('form', { class: 'plate admin-create-form', onsubmit: e => { e.preventDefault(); submitWith(form, btn, err, async () => { await api('/admin/users', { method:'POST', body:{name:name.value,email:email.value,password:password.value,role:role.value,institution:institution.value} }); location.hash='#admin-users'; route(); }); } },
    h('h3', {}, 'Create a managed account'), h('div', { class: 'row' }, h('label', {}, 'Full name', name), h('label', {}, 'Email', email), h('label', {}, 'Temporary password', password), h('label', {}, 'Role', role), h('label', {}, 'Institution (for institution role)', institution)), h('div',{class:'actions'},btn), err);
  const table = h('div', { class:'scroll' }, h('table', {}, h('thead',{},h('tr',{},...['Name','Email','Role','Institution','Created','Admin access'].map(x=>h('th',{},x)))), h('tbody',{},users.map(u=>h('tr',{},h('td',{},u.name),h('td',{},u.email),h('td',{},u.is_admin ? pill('Admin','good') : u.role),h('td',{},u.institution||'—'),h('td',{},fmtDate(u.created_at)),h('td',{},u.is_admin ? 'Protected' : h('button',{class:'quiet',onclick:async()=>{if(!confirm(`Grant administrator access to ${u.name}?`))return;await api(`/admin/users/${u.id}/admin-access`,{method:'POST',body:{enabled:true}});location.hash='#admin-users';route();}},'Grant admin')))))));
  view.append(h('h2',{},'User management'),h('p',{class:'lede'},'Create student, reviewer and institution accounts. Administrator access is granted separately and never through public registration.'),form,h('h3',{},`Registered accounts (${users.length})`),table);
}

async function adminSubmissions() {
  const { submissions } = await api('/admin/submissions');
  view.append(h('h2',{},'All submissions'),h('p',{class:'lede'},'Platform-wide submission monitoring. Open a record from the reviewer queue for detailed human review.'),adminSubmissionTable(submissions));
}

async function adminRegistry() {
  const { entries, chain } = await api('/admin/registry');
  view.append(h('h2',{},'Document registry'),h('p',{class:'lede'},'Read-only oversight of institution-issued records.'),h('p',{class:'chain'},pill(chain.ok?'Hash chain intact':'Chain integrity issue',chain.ok?'good':'bad'),h('span',{class:'hint'},`${chain.length} registry entries`)),
    entries.length ? h('div',{class:'scroll'},h('table',{},h('thead',{},h('tr',{},...['Reference','Holder','Document','Issuer','Fingerprint','Status'].map(x=>h('th',{},x)))),h('tbody',{},entries.map(e=>h('tr',{},h('td',{class:'mono'},e.doc_ref),h('td',{},e.holder),h('td',{},e.title),h('td',{},e.issuer),h('td',{class:'mono'},e.sha_short+'…'),h('td',{},e.revoked_at?pill('Revoked','bad'):pill('Active','good'))))))) : empty('No registry records yet.'));
}

async function adminAudit() {
  const { events } = await api('/admin/audit');
  view.append(h('h2',{},'Platform audit log'),h('p',{class:'lede'},'Recent account, document and review activity across the platform.'),h('div',{class:'scroll'},h('table',{},h('thead',{},h('tr',{},...['When','User','Email','Action','Details'].map(x=>h('th',{},x)))),h('tbody',{},events.map(e=>h('tr',{},h('td',{},fmtTime(e.ts)),h('td',{},e.who||'System'),h('td',{},e.email||'—'),h('td',{},e.action.replaceAll('_',' ')),h('td',{class:'mono'},e.detail||'—')))))));
}

/* ---------- boot ---------- */
(async function boot() {
  const logo = document.getElementById('logo');
  const r = rosette();
  logo.append(r);
  try { user = (await api('/me')).user; } catch { user = null; }
  window.addEventListener('hashchange', route);
  route();
})();
