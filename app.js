/* REM Audit Tablet - offline audit checklist for the REM Electromechanical Audit app.
   Works with files made by the Access app ("Send to tablet") and returns a result file
   that the Access app reads with "Import from tablet". All data stays on this device. */
'use strict';
const APP_VERSION = '1.3';
const FILE_TAG = 'REM-TABLET-1';
const RESULT_TAG = 'REM-TABLET-RESULT-1';
const RISKY = ['Partially Compliant', 'Non-Compliant'];
const SHORT = { 'Compliant': 'Compliant', 'Partially Compliant': 'Partial', 'Non-Compliant': 'Non-compl.', 'N/A': 'N/A' };
const SCLASS = { 'Compliant': 'c', 'Partially Compliant': 'pc', 'Non-Compliant': 'nc', 'N/A': 'na' };
const STEP_STATUS = ['Not started', 'In progress', 'Done', 'N/A'];
const PHOTO_MAX = 1600, PHOTO_Q = 0.8;

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');

/* ---------------- storage (IndexedDB) ---------------- */
let dbp;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('rem-audit-tablet', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('audits', { keyPath: 'key' });
      const p = d.createObjectStore('photos', { keyPath: 'id' });
      p.createIndex('akey', 'akey');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then(v => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Storage aborted (device storage may be full).'));
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const getAllAudits = () => tx('audits', 'readonly', s => req(s.getAll()));
const putAudit = a => tx('audits', 'readwrite', s => { s.put(a); });
const delAuditRow = k => tx('audits', 'readwrite', s => { s.delete(k); });
const getPhotos = akey => tx('photos', 'readonly', s => req(s.index('akey').getAll(akey)));
const putPhoto = p => tx('photos', 'readwrite', s => { s.put(p); });
const delPhoto = id => tx('photos', 'readwrite', s => { s.delete(id); });
async function delPhotosOf(akey) {
  const ps = await getPhotos(akey);
  await tx('photos', 'readwrite', s => { ps.forEach(p => s.delete(p.id)); });
}

/* ---------------- state ---------------- */
let cur = null;          // the open audit record
let curPhotos = [];      // photos of the open audit
let view = { tab: 'check', sys: '', q: '', only: '' };
const urls = new Map();  // photo id -> object URL
let saveTimer = null;

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.h);
  toast.h = setTimeout(() => t.classList.remove('show'), ms);
}
function modal(html, buttons) {
  return new Promise(res => {
    const m = document.createElement('div');
    m.className = 'modal';
    m.innerHTML = `<div class="box">${html}<div class="row">${buttons.map((b, i) =>
      `<button class="btn ${b.cls || ''}" data-i="${i}">${esc(b.label)}</button>`).join('')}</div></div>`;
    m.addEventListener('click', e => {
      const b = e.target.closest('button[data-i]');
      if (b) { m.remove(); res(buttons[+b.dataset.i].value); }
    });
    document.body.appendChild(m);
  });
}
const confirmBox = (title, text, yes = 'Yes', cls = '') =>
  modal(`<h3>${esc(title)}</h3><div>${text}</div>`, [{ label: 'Cancel', value: false, cls: 'sec' }, { label: yes, value: true, cls }]);

function fmtDate(s) {
  if (!s) return '';
  const d = new Date(s.length === 10 ? s + 'T00:00:00' : s);
  if (isNaN(d)) return s;
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) +
    (s.length > 10 ? ' ' + d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');
}
const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const blank = v => v == null || String(v).trim() === '';

/* ---------------- loading an audit file ---------------- */
$('#filePick').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    let txt = await f.text();
    txt = txt.replace(/^﻿/, '');
    let data;
    try { data = JSON.parse(txt); } catch { throw new Error('This file is not an audit file from the REM Electromechanical Audit app.'); }
    if (data.tag === RESULT_TAG) throw new Error('This is a RESULT file (made by this tablet). Import it in the Access app on the laptop instead.');
    if (data.tag !== FILE_TAG || !Array.isArray(data.items)) throw new Error('This file is not an audit file from the REM Electromechanical Audit app ("Send to tablet").');
    await loadAuditFile(data);
  } catch (err) {
    modal(`<h3>Could not open the file</h3><p>${esc(err.message)}</p>`, [{ label: 'OK', value: 1 }]);
  }
});

async function loadAuditFile(data) {
  const key = data.ref + '|' + data.auditId;
  const all = await getAllAudits();
  const old = all.find(a => a.key === key);
  if (old) {
    const changed = countChanges(old);
    const photos = (await getPhotos(key)).length;
    const ans = await modal(`<h3>Audit ${esc(data.ref)} is already on this tablet</h3>
      <p>The tablet copy has <b>${changed}</b> changed item(s) and <b>${photos}</b> photo(s).</p>
      <p><b>Replace</b> throws the tablet work away and starts again from the new file.<br>
      <b>Keep tablet work</b> leaves the tablet copy as it is.</p>
      ${changed + photos > 0 ? '<div class="warn">Send the tablet work back to the laptop first if you have not done that yet.</div>' : ''}`,
      [{ label: 'Keep tablet work', value: 'keep', cls: 'sec' }, { label: 'Replace', value: 'replace', cls: 'red' }]);
    if (ans !== 'replace') { openAudit(key); return; }
    await delPhotosOf(key);
  }
  const rec = { key, data, vals: {}, steps: {}, seq: {}, loadedOn: new Date().toISOString(), updatedOn: null, sentOn: null };
  data.items.forEach(it => { rec.vals[it.rid] = Object.assign({}, it.v); });
  (data.steps || []).forEach(s => { rec.steps[s.sid] = Object.assign({}, s.v); });
  await putAudit(rec);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  toast(`Audit ${data.ref} loaded: ${data.items.length} check items`);
  openAudit(key);
}

/* ---------------- changes / progress ---------------- */
const FIELDS = ['serial', 'status', 'risk', 'obs', 'rec', 'photo'];
function itemChanged(rec, it) {
  const v = rec.vals[it.rid] || {};
  return FIELDS.some(f => (v[f] || '') !== (it.v[f] || ''));
}
function countChanges(rec) {
  let n = rec.data.items.filter(it => itemChanged(rec, it)).length;
  (rec.data.steps || []).forEach(s => {
    const v = rec.steps[s.sid] || {};
    if (['status', 'doneOn', 'notes'].some(f => (v[f] || '') !== (s.v[f] || ''))) n++;
  });
  return n;
}
function progress(rec) {
  const items = rec.data.items;
  const st = { total: items.length, checked: 0, c: 0, pc: 0, nc: 0, na: 0, high: 0 };
  items.forEach(it => {
    const v = rec.vals[it.rid] || {};
    if (v.status) { st.checked++; st[SCLASS[v.status]]++; }
    if (RISKY.includes(v.status) && v.risk === 'High') st.high++;
  });
  const base = st.c + st.pc + st.nc;
  st.pct = base ? Math.round((st.c + 0.5 * st.pc) / base * 100) : null;
  return st;
}

/* ---------------- home: list of audits ---------------- */
async function showHome() {
  cur = null;
  urls.forEach(u => URL.revokeObjectURL(u)); urls.clear();
  $('#backBtn').hidden = true;
  $('#title').innerHTML = 'REM Audit Tablet';
  const all = (await getAllAudits()).sort((a, b) => (b.updatedOn || b.loadedOn).localeCompare(a.updatedOn || a.loadedOn));
  let h = `<div class="row" style="margin:4px 0 14px">
    <button class="btn" id="openFile">Open audit file</button>
    <span class="muted small">Pick the "… tablet.txt" file made with <b>Send to tablet</b> in the laptop app. Save it first with the <b>OneDrive app</b> (&#8942; &rsaquo; Save), then pick it from <b>Downloads</b>.</span></div>`;
  if (!all.length) {
    h += `<div class="card empty"><div class="big">No audits on this tablet yet</div>
      On the laptop, open the audit and click <b>Send to tablet</b>.<br>In the <b>OneDrive app</b> open Desktop &rsaquo; Audit Plan &rsaquo; Audit Database &rsaquo; Reports &rsaquo; Tablet, tap <b>&#8942;</b> next to the file and choose <b>Save</b>.<br>Then tap <b>Open audit file</b> here, tap <b>&#9776;</b> (top left), choose <b>Downloads</b> and tap the file.</div>`;
  }
  for (const a of all) {
    const p = progress(a), d = a.data, nph = (await getPhotos(a.key)).length, ch = countChanges(a);
    const unsent = ch + nph > 0 && (!a.sentOn || (a.updatedOn && a.updatedOn > a.sentOn));
    h += `<div class="card auditcard">
      <div class="row" style="justify-content:space-between;align-items:flex-start">
        <div><h2>${esc(d.ref)}</h2>
          <div>${esc(d.site)}${d.building ? ' &middot; ' + esc(d.buildingCode ? d.buildingCode + ' ' : '') + esc(d.building) : ''}</div>
          <div class="muted small">Audit date ${fmtDate(d.date)} &middot; ${esc(d.auditor || '')}</div></div>
        <div style="text-align:right">${unsent ? '<span class="tag" style="background:#fff0d6;color:#8a5200">Not sent back yet</span>' :
          (a.sentOn ? '<span class="tag" style="background:#d9f0dc;color:#1b5e20">Sent back ' + fmtDate(a.sentOn) + '</span>' : '')}</div>
      </div>
      <div class="bar"><i style="width:${p.total ? Math.round(p.checked / p.total * 100) : 0}%"></i></div>
      <div class="muted small">${p.checked} of ${p.total} items checked &middot; ${nph} photo(s) &middot; ${p.high} high-risk finding(s)${p.pct != null ? ' &middot; compliance ' + p.pct + '%' : ''}</div>
      <div class="row" style="margin-top:12px">
        <button class="btn" data-open="${esc(a.key)}">Continue audit</button>
        <button class="btn teal" data-send="${esc(a.key)}">Send back to laptop</button>
        <button class="btn red" data-del="${esc(a.key)}">Remove</button>
      </div></div>`;
  }
  if (all.length) {
    h += `<div class="row" style="justify-content:center;margin-top:20px">
      <button class="btn red" id="clearAll">Clear all audits from this tablet</button></div>`;
  }
  h += `<p class="muted small" style="text-align:center;margin-top:24px">REM Audit Tablet v${APP_VERSION} &middot; works offline &middot; your data stays on this tablet until you send it back.</p>`;
  app.innerHTML = h;
  window.scrollTo(0, 0);
}

app.addEventListener('click', async e => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.id === 'openFile') return $('#filePick').click();
  if (t.id === 'clearAll') return clearAll();
  if (t.dataset.open) return openAudit(t.dataset.open);
  if (t.dataset.send) return sendBack(t.dataset.send);
  if (t.dataset.del) {
    const all = await getAllAudits(), a = all.find(x => x.key === t.dataset.del);
    const ch = countChanges(a), nph = (await getPhotos(a.key)).length;
    const ok = await confirmBox(`Remove audit ${a.data.ref} from this tablet?`,
      `<p>This deletes the tablet copy: <b>${ch}</b> changed item(s) and <b>${nph}</b> photo(s).</p>
       <p>Only do this after you have sent it back and imported it on the laptop.</p>`, 'Remove', 'red');
    if (!ok) return;
    await delPhotosOf(a.key); await delAuditRow(a.key);
    toast('Removed'); showHome();
  }
});

async function clearAll() {
  const all = await getAllAudits();
  if (!all.length) return showHome();
  let photos = 0;
  const unsent = [];
  for (const a of all) {
    const nph = (await getPhotos(a.key)).length, ch = countChanges(a);
    photos += nph;
    if (ch + nph > 0 && (!a.sentOn || (a.updatedOn && a.updatedOn > a.sentOn))) unsent.push(a.data.ref);
  }
  const ok = await confirmBox('Clear all audits from this tablet?',
    `<p>This deletes <b>${all.length}</b> audit(s) and <b>${photos}</b> photo(s) from this tablet.</p>
     <p>The laptop database is not changed.</p>
     ${unsent.length ? `<div class="warn">Not sent back yet: <b>${unsent.map(esc).join(', ')}</b>. This work will be lost.</div>` : ''}`,
    'Clear all', 'red');
  if (!ok) return;
  const sure = await confirmBox('Are you sure?',
    `<p>Everything in this app will be deleted. This cannot be undone.</p>`, 'Yes, delete everything', 'red');
  if (!sure) return;
  await tx('photos', 'readwrite', s => { s.clear(); });
  await tx('audits', 'readwrite', s => { s.clear(); });
  toast('All audits cleared from this tablet');
  showHome();
}

/* ---------------- audit screen ---------------- */
async function openAudit(key) {
  const all = await getAllAudits();
  cur = all.find(a => a.key === key);
  if (!cur) return showHome();
  curPhotos = await getPhotos(key);
  view = { tab: 'check', sys: '', q: '', only: '' };
  $('#backBtn').hidden = false;
  renderAudit();
  window.scrollTo(0, 0);
}

function systemsOf(rec) {
  const m = new Map();
  rec.data.items.forEach(it => { if (!m.has(it.sys)) m.set(it.sys, { name: it.sys, sort: it.sort, n: 0, done: 0 }); const s = m.get(it.sys); s.n++; if ((rec.vals[it.rid] || {}).status) s.done++; });
  return [...m.values()].sort((a, b) => a.sort - b.sort);
}

function renderAudit() {
  const d = cur.data, p = progress(cur);
  $('#title').innerHTML = `${esc(d.ref)} <span class="sub">&middot; ${esc(d.site)}${d.building ? ' / ' + esc(d.building) : ''}</span>`;
  let h = `<div class="tabs">
    <button data-tab="check" class="${view.tab === 'check' ? 'on' : ''}">Checklist</button>
    ${(d.steps || []).length ? `<button data-tab="plan" class="${view.tab === 'plan' ? 'on' : ''}">Work plan</button>` : ''}
    <button data-tab="info" class="${view.tab === 'info' ? 'on' : ''}">Audit details</button></div>`;
  if (view.tab === 'check') {
    h += `<div class="stats" id="stats">${statsHtml(p)}</div>
    <div class="toolbar">
      <div class="chips" id="sysChips">${chipsHtml()}</div>
      <div class="row" style="flex-wrap:nowrap">
        <input class="search" id="q" placeholder="Search check items, area, serial…" value="${esc(view.q)}">
        <select class="search" id="only" style="width:auto;flex:none">
          <option value="">All items</option>
          <option value="todo" ${view.only === 'todo' ? 'selected' : ''}>Not checked</option>
          <option value="find" ${view.only === 'find' ? 'selected' : ''}>Findings only</option>
          <option value="ph" ${view.only === 'ph' ? 'selected' : ''}>With photos</option>
        </select>
      </div></div>
    <div id="items"></div>`;
  } else if (view.tab === 'plan') {
    h += planHtml();
  } else {
    h += infoHtml();
  }
  h += `<div class="fab"><button class="btn teal" data-send="${esc(cur.key)}">Send back to laptop</button></div>`;
  app.innerHTML = h;
  if (view.tab === 'check') renderItems();
}

function statsHtml(p) {
  return `<div class="stat"><b>${p.checked}/${p.total}</b><span>checked</span></div>
    <div class="stat"><b style="color:var(--ok)">${p.c}</b><span>Compliant</span></div>
    <div class="stat"><b style="color:var(--pc)">${p.pc}</b><span>Partial</span></div>
    <div class="stat"><b style="color:var(--nc)">${p.nc}</b><span>Non-compliant</span></div>
    <div class="stat"><b style="color:var(--na)">${p.na}</b><span>N/A</span></div>
    <div class="stat"><b style="color:var(--hi)">${p.high}</b><span>High risk</span></div>
    <div class="stat"><b>${p.pct == null ? '–' : p.pct + '%'}</b><span>Compliance</span></div>`;
}
function chipsHtml() {
  const sys = systemsOf(cur);
  return `<button class="chip ${view.sys === '' ? 'on' : ''}" data-sys="">All<span class="n">${cur.data.items.length}</span></button>` +
    sys.map(s => `<button class="chip ${view.sys === s.name ? 'on' : ''}" data-sys="${esc(s.name)}">${esc(s.name)}<span class="n">${s.done}/${s.n}</span></button>`).join('');
}

function visibleItems() {
  const q = view.q.trim().toLowerCase();
  return cur.data.items.filter(it => {
    const v = cur.vals[it.rid] || {};
    if (view.sys && it.sys !== view.sys) return false;
    if (view.only === 'todo' && v.status) return false;
    if (view.only === 'find' && !RISKY.includes(v.status)) return false;
    if (view.only === 'ph' && !curPhotos.some(p => p.rid === it.rid)) return false;
    if (q && ![it.item, it.area, it.crit, it.sys, it.staff, v.serial, v.obs, String(it.no)].join(' ').toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => a.sort - b.sort || (a.ss || 0) - (b.ss || 0) || a.no - b.no);
}

// Staff interviews: each staff member has their own set of questions (ss = staff number, staff = name text)
function staffLabel(it) {
  return it.staff ? it.staff : `Staff member ${it.ss} (name not entered on the PC)`;
}

function renderItems() {
  const list = visibleItems();
  let h = '', last = null, lastStaff = null;
  if (!list.length) h = '<div class="card empty">No check items match.</div>';
  list.forEach(it => {
    if (it.sys !== last) { h += `<div class="sysh">${esc(it.sys)}</div>`; last = it.sys; lastStaff = null; }
    if (it.ss > 0 && it.ss !== lastStaff) { h += `<div class="stfh"><small>Staff interviewed</small>${esc(staffLabel(it))}</div>`; lastStaff = it.ss; }
    h += `<div class="card item" id="it${it.rid}">${itemInner(it)}</div>`;
  });
  $('#items').innerHTML = h;
  hookPhotos();
}

function itemClass(it) {
  const s = (cur.vals[it.rid] || {}).status;
  return 'card item' + (s ? ' s-' + SCLASS[s] : '');
}

function itemInner(it) {
  const v = cur.vals[it.rid] || {};
  const phs = curPhotos.filter(p => p.rid === it.rid).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const open = it._open || RISKY.includes(v.status) || !blank(v.obs) || !blank(v.rec) || phs.length || (it.us && !blank(v.serial));
  const statuses = (cur.data.statuses || []).map(s => s.name);
  let h = `<div class="ihead"><div class="ino">${it.no}</div><div class="itext">
      <div class="area">${esc(it.area || '')}${it.method ? ' &middot; ' + esc(it.method) : ''}</div>
      <div class="ci">${esc(it.item)}</div>
      ${it.crit ? `<div class="crit">${esc(it.crit)}</div>` : ''}</div></div>
    <div class="seg">${statuses.map(s => `<button class="${SCLASS[s] || ''} ${v.status === s ? 'on' : ''}" data-st="${esc(s)}" data-rid="${it.rid}">${esc(SHORT[s] || s)}</button>`).join('')}</div>`;
  if (RISKY.includes(v.status)) {
    h += `<div class="risk"><span class="lbl">Risk</span>${(cur.data.risks || []).map(r =>
      `<button class="${esc(r.name)} ${v.risk === r.name ? 'on' : ''}" data-rk="${esc(r.name)}" data-rid="${it.rid}">${esc(r.name)}</button>`).join('')}</div>`;
  }
  if (open) {
    h += `<div class="more">`;
    if ((it.sf || []).length) {
      h += `<div><label>Standard finding (fills status, risk, observation and recommendation)</label>
        <select data-sf="${it.rid}"><option value="">Pick a common finding…</option>
        ${it.sf.map((f, i) => `<option value="${i}">${esc(f.code ? f.code + ' – ' : '')}${esc(f.text)}</option>`).join('')}</select></div>`;
    }
    h += `<div class="two"><div><label>Observations / evidence</label><textarea data-f="obs" data-rid="${it.rid}">${esc(v.obs)}</textarea></div>
      <div><label>Recommendation</label><textarea data-f="rec" data-rid="${it.rid}">${esc(v.rec)}</textarea></div></div>
      <div class="two">
        ${it.us ? `<div><label>Serial No.</label><input data-f="serial" data-rid="${it.rid}" value="${esc(v.serial)}" autocomplete="off"></div>` : ''}
        <div><label>Photo / doc ref.</label><input data-f="photo" data-rid="${it.rid}" value="${esc(v.photo)}" autocomplete="off"></div></div>
      <div><label>Photos</label><div class="photos">
        ${phs.map(p => `<div class="ph"><img data-pid="${esc(p.id)}" alt=""><span class="nm">${esc(p.name)}</span><button data-delph="${esc(p.id)}" aria-label="Delete photo">&times;</button></div>`).join('')}
        <button class="addph" data-cam="${it.rid}">&#128247;<br>Take photo</button>
        <button class="addph" data-gal="${it.rid}" style="border-style:dotted">&#128444;<br>From gallery</button>
      </div></div></div>`;
  } else {
    h += `<button class="toggle" data-openit="${it.rid}">+ Notes, serial no. and photos</button>`;
  }
  return h;
}

function refreshItem(rid, keepFocus) {
  const it = cur.data.items.find(x => x.rid === rid);
  const el = document.getElementById('it' + rid);
  if (!it || !el) return;
  el.className = itemClass(it);
  if (!keepFocus) { el.innerHTML = itemInner(it); hookPhotos(el); }
  const st = $('#stats'); if (st) st.innerHTML = statsHtml(progress(cur));
  const ch = $('#sysChips'); if (ch) { const sl = ch.scrollLeft; ch.innerHTML = chipsHtml(); ch.scrollLeft = sl; }
}

function hookPhotos(root = document) {
  root.querySelectorAll('img[data-pid]').forEach(img => {
    const p = curPhotos.find(x => x.id === img.dataset.pid);
    if (!p) return;
    if (!urls.has(p.id)) urls.set(p.id, URL.createObjectURL(p.blob));
    img.src = urls.get(p.id);
  });
}

function setVal(rid, f, val) {
  const v = cur.vals[rid] || (cur.vals[rid] = {});
  v[f] = val;
  cur.updatedOn = new Date().toISOString();
  scheduleSave();
}
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}
async function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!cur) return;
  try { await putAudit(cur); } catch (e) { toast('Could not save on this tablet: ' + e.message, 6000); }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && saveTimer) saveNow(); });
window.addEventListener('pagehide', () => { if (saveTimer) saveNow(); });

app.addEventListener('click', async e => {
  if (!cur) return;
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.tab) { await saveNow(); view.tab = t.dataset.tab; renderAudit(); return; }
  if (t.dataset.sys !== undefined && t.classList.contains('chip')) { view.sys = t.dataset.sys; renderAudit(); return; }
  const rid = t.dataset.rid ? +t.dataset.rid : null;
  if (t.dataset.st) {
    const v = cur.vals[rid] || {};
    const ns = v.status === t.dataset.st ? '' : t.dataset.st;   // tap again to clear
    setVal(rid, 'status', ns);
    if (!RISKY.includes(ns)) setVal(rid, 'risk', '');
    refreshItem(rid);
    return;
  }
  if (t.dataset.rk) {
    const v = cur.vals[rid] || {};
    setVal(rid, 'risk', v.risk === t.dataset.rk ? '' : t.dataset.rk);
    refreshItem(rid);
    return;
  }
  if (t.dataset.openit) { const it = cur.data.items.find(x => x.rid === +t.dataset.openit); it._open = true; refreshItem(it.rid); return; }
  if (t.dataset.cam) { pendingRid = +t.dataset.cam; $('#camPick').click(); return; }
  if (t.dataset.gal) { pendingRid = +t.dataset.gal; $('#galPick').click(); return; }
  if (t.dataset.delph) {
    const p = curPhotos.find(x => x.id === t.dataset.delph);
    if (!p || !(await confirmBox('Delete this photo?', `<p>Photo ${esc(p.name)} will be removed from this tablet.</p>`, 'Delete', 'red'))) return;
    await delPhoto(p.id);
    curPhotos = curPhotos.filter(x => x.id !== p.id);
    if (urls.has(p.id)) { URL.revokeObjectURL(urls.get(p.id)); urls.delete(p.id); }
    cur.updatedOn = new Date().toISOString(); scheduleSave();
    refreshItem(p.rid);
    return;
  }
});

app.addEventListener('input', e => {
  if (!cur) return;
  const t = e.target;
  if (t.id === 'q') { view.q = t.value; renderItems(); return; }
  if (t.dataset.f) { setVal(+t.dataset.rid, t.dataset.f, t.value); return; }
  if (t.dataset.step) { setStep(+t.dataset.step, t.dataset.sf2, t.value); return; }
  if (t.id === 'auditNotes') { /* read-only in v1 */ }
});

app.addEventListener('change', async e => {
  if (!cur) return;
  const t = e.target;
  if (t.id === 'only') { view.only = t.value; renderItems(); return; }
  if (t.dataset.sf !== undefined && t.value !== '') {
    const rid = +t.dataset.sf, it = cur.data.items.find(x => x.rid === rid), f = it.sf[+t.value], v = cur.vals[rid] || {};
    if ((!blank(v.obs) || !blank(v.rec)) && !(await confirmBox('Replace the text?', '<p>This item already has an observation or recommendation. Replace it with the standard finding?</p>', 'Replace'))) { t.value = ''; return; }
    if (f.status) setVal(rid, 'status', f.status);
    setVal(rid, 'risk', RISKY.includes(f.status || v.status) ? (f.risk || '') : '');
    setVal(rid, 'obs', f.text || '');
    setVal(rid, 'rec', f.rec || '');
    refreshItem(rid);
    toast('Standard finding applied – you can edit the text');
    return;
  }
  if (t.dataset.step) { setStep(+t.dataset.step, t.dataset.sf2, t.value); if (t.dataset.sf2 === 'status') renderAudit(); }
});

/* ---------------- photos ---------------- */
let pendingRid = null;
['camPick', 'galPick'].forEach(id => $('#' + id).addEventListener('change', async e => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length || pendingRid == null || !cur) return;
  const rid = pendingRid;
  const it = cur.data.items.find(x => x.rid === rid);
  for (const f of files) {
    try {
      const blob = await shrink(f);
      const n = (cur.seq[rid] || 0) + 1;
      cur.seq[rid] = n;
      // staff interview photos get the staff number too, so two people's photos never share a name
      const name = `${it.sort}.${String(it.no).padStart(2, '0')}${it.ss > 0 ? '-S' + it.ss : ''}-${n}`;
      const p = { id: cur.key + '#' + rid + '#' + n + '#' + Date.now(), akey: cur.key, rid, name, blob, taken: new Date().toISOString() };
      await putPhoto(p);
      curPhotos.push(p);
    } catch (err) {
      toast('Could not add the photo: ' + err.message, 5000);
    }
  }
  cur.updatedOn = new Date().toISOString();
  await saveNow();
  it._open = true;
  refreshItem(rid);
  toast(files.length > 1 ? files.length + ' photos added' : 'Photo added');
}));

async function shrink(file) {
  const bmp = await createImageBitmap(file);
  const sc = Math.min(1, PHOTO_MAX / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('image could not be read')), 'image/jpeg', PHOTO_Q));
}

/* ---------------- work plan & details ---------------- */
function planHtml() {
  const steps = cur.data.steps || [];
  let h = '', last = null;
  steps.forEach(s => {
    const v = cur.steps[s.sid] || {};
    if (s.phase !== last) { h += `<div class="phase">${esc(s.phase)}</div>`; last = s.phase; }
    h += `<div class="card"><div class="step"><div><b>${esc(s.no)}. ${esc(s.name)}</b>
        ${s.guide ? `<div class="muted small" style="margin-top:4px;white-space:pre-line">${esc(s.guide)}</div>` : ''}</div>
      <div><select data-step="${s.sid}" data-sf2="status">${STEP_STATUS.map(o => `<option ${(v.status || 'Not started') === o ? 'selected' : ''}>${o}</option>`).join('')}</select>
        ${['Done', 'N/A'].includes(v.status) ? `<input type="date" data-step="${s.sid}" data-sf2="doneOn" value="${esc(v.doneOn || '')}">` : ''}</div></div>
      <textarea data-step="${s.sid}" data-sf2="notes" placeholder="Notes / evidence ref." style="width:100%;margin-top:8px;border:1.5px solid var(--line);border-radius:10px;padding:9px 11px;min-height:46px">${esc(v.notes)}</textarea></div>`;
  });
  return h || '<div class="card empty">No work plan steps in this file.</div>';
}
function setStep(sid, f, val) {
  const v = cur.steps[sid] || (cur.steps[sid] = {});
  v[f] = val;
  if (f === 'status') v.doneOn = ['Done', 'N/A'].includes(val) ? (v.doneOn || today()) : '';
  cur.updatedOn = new Date().toISOString();
  scheduleSave();
}
function infoHtml() {
  const d = cur.data;
  const row = (k, v) => v ? `<tr><td class="muted" style="padding:6px 14px 6px 0;vertical-align:top">${k}</td><td style="padding:6px 0">${esc(v)}</td></tr>` : '';
  return `<div class="card"><table style="border-collapse:collapse">
    ${row('Audit ref.', d.ref)}${row('Site', d.site)}${row('Building code', d.buildingCode)}${row('Building / Warehouse', d.building)}
    ${row('Location', d.location)}${row('Audit date', fmtDate(d.date))}${row('Auditor', d.auditor)}${row('Audit status', d.status)}
    ${row('Notes / scope', d.notes)}${row('File made', fmtDate(d.exportedOn) + (d.exportedBy ? ' by ' + d.exportedBy : ''))}
    ${row('Loaded on tablet', fmtDate(cur.loadedOn))}${row('Last change', fmtDate(cur.updatedOn))}${row('Last sent back', fmtDate(cur.sentOn))}
  </table></div>
  <div class="info">Audit details, sites, buildings and check items are set up on the laptop. Change them there, then use <b>Send to tablet</b> again.</div>`;
}

/* ---------------- send back ---------------- */
const blobToB64 = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = () => rej(r.error); r.readAsDataURL(b); });

function photoRefWith(text, names) {
  if (!names.length) return text || '';
  let base = (text || '').trim(), have = [];
  const m = base.match(/(?:^|\s*\|\s*)Photos:\s*([^|]*)$/);
  if (m) { have = m[1].split(',').map(s => s.trim()).filter(Boolean); base = base.slice(0, m.index).trim(); }
  names.forEach(n => { if (!have.includes(n)) have.push(n); });
  have.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  let out = (base ? base + ' | ' : '') + 'Photos: ' + have.join(', ');
  if (out.length > 150) out = out.slice(0, 147) + '...';
  return out;
}

async function buildResult(key) {
  await saveNow();
  const rec = cur && cur.key === key ? cur : (await getAllAudits()).find(a => a.key === key);
  const photos = await getPhotos(key);
  const d = rec.data;
  const items = [];
  d.items.forEach(it => {
    const v = Object.assign({}, rec.vals[it.rid] || {});
    const names = photos.filter(p => p.rid === it.rid).map(p => p.name);
    v.photo = photoRefWith(v.photo, names);
    if (!RISKY.includes(v.status)) v.risk = '';
    const n = {}; FIELDS.forEach(f => n[f] = (v[f] || '').trim());
    const o = {}; FIELDS.forEach(f => o[f] = (it.v[f] || '').trim());
    if (FIELDS.some(f => n[f] !== o[f])) items.push({ rid: it.rid, iid: it.iid, o, n });
  });
  const steps = [];
  (d.steps || []).forEach(s => {
    const v = rec.steps[s.sid] || {};
    const n = { status: v.status || 'Not started', doneOn: v.doneOn || '', notes: (v.notes || '').trim() };
    const o = { status: s.v.status || 'Not started', doneOn: s.v.doneOn || '', notes: (s.v.notes || '').trim() };
    if (n.status !== o.status || n.doneOn !== o.doneOn || n.notes !== o.notes) steps.push({ sid: s.sid, o, n });
  });
  if (!items.length && !steps.length && !photos.length) return { rec, empty: true };
  const ph = [];
  for (const p of photos) ph.push({ rid: p.rid, name: p.name, taken: p.taken, data: await blobToB64(p.blob) });
  const out = { tag: RESULT_TAG, appVersion: APP_VERSION, auditId: d.auditId, ref: d.ref, exportedOn: d.exportedOn, savedOn: new Date().toISOString(), items, steps, photos: ph };
  return { rec, out, items, steps, ph };
}

async function sendBack(key) {
  toast('Preparing the file…', 8000);
  const r = await buildResult(key);
  if (r.empty) {
    return modal('<h3>Nothing to send yet</h3><p>No check items, work plan steps or photos were changed on this tablet.</p>', [{ label: 'OK', value: 1 }]);
  }
  const { rec, out, items, steps, ph } = r, d = rec.data;
  const fname = `${d.ref} tablet result.txt`;
  const file = new File([JSON.stringify(out)], fname, { type: 'text/plain' });
  const mb = (file.size / 1048576).toFixed(1);
  const canShare = navigator.canShare && navigator.canShare({ files: [file] });
  const ans = await modal(`<h3>Send audit ${esc(d.ref)} back to the laptop</h3>
    <p><b>${items.length}</b> check item(s), <b>${steps.length}</b> work plan step(s) and <b>${ph.length}</b> photo(s) &middot; file ${mb} MB</p>
    <ol class="help">
      ${canShare ? '<li>Tap <b>Share to OneDrive</b> and choose <b>OneDrive</b>. <b>Before tapping Upload</b>, open <b>Desktop &rsaquo; Audit Plan &rsaquo; Audit Database &rsaquo; Reports &rsaquo; Tablet</b>, then tap Upload <b>once</b>.</li>'
      : '<li>Tap <b>Save file</b>. It goes to the tablet\'s <b>Downloads</b>; then upload it with the OneDrive app to <b>Desktop &rsaquo; Audit Plan &rsaquo; Audit Database &rsaquo; Reports &rsaquo; Tablet</b>.</li>'}
      <li>On the laptop, open audit <b>${esc(d.ref)}</b> and click <b>Import from tablet</b>.</li></ol>
    <p class="muted small">The tablet copy is kept. You can carry on and send again later; the laptop only takes what changed.</p>`,
    [{ label: 'Cancel', value: '', cls: 'sec' }, { label: 'Save file', value: 'save', cls: canShare ? 'sec' : '' }].concat(canShare ? [{ label: 'Share to OneDrive', value: 'share', cls: 'teal' }] : []));
  if (!ans) return;
  try {
    if (ans === 'share') {
      await navigator.share({ files: [file], title: fname });
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file); a.download = fname;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 20000);
    }
    rec.sentOn = new Date().toISOString();
    await putAudit(rec);
    if (cur && cur.key === rec.key) cur.sentOn = rec.sentOn;
    toast(ans === 'share' ? 'Shared – finish saving it in OneDrive' : 'Saved to Downloads', 4000);
    if (!cur) showHome();
  } catch (err) {
    if (err && err.name === 'AbortError') return toast('Not sent');
    modal(`<h3>Could not send the file</h3><p>${esc(err.message)}</p><p>Try <b>Save file</b> instead.</p>`, [{ label: 'OK', value: 1 }]);
  }
}

/* ---------------- header, help, start ---------------- */
$('#backBtn').addEventListener('click', async () => { await saveNow(); showHome(); });
$('#helpBtn').addEventListener('click', () => modal(`<h3>How to use REM Audit Tablet</h3>
  <ol class="help">
    <li><b>Laptop:</b> open the audit in REM Electromechanical Audit and click <b>Send to tablet</b>. The file is saved in OneDrive (Reports &rsaquo; Tablet).</li>
    <li><b>Tablet</b> (needs internet): in the <b>OneDrive app</b> open Reports &rsaquo; Tablet, tap <b>&#8942;</b> next to "<i>ref</i> tablet.txt" and choose <b>Save</b>. Then tap <b>Open audit file</b> here, tap <b>&#9776;</b> (top left), choose <b>Downloads</b> and pick the file.</li>
    <li><b>On site</b> (no internet needed): tap a status for each check item. For Partial / Non-compliant pick the risk, add observations, a standard finding and photos. Everything is saved on the tablet as you go.</li>
    <li><b>Send back to laptop</b> &rarr; Share to OneDrive &rarr; open the same Reports &rsaquo; Tablet folder &rarr; tap Upload <b>once</b>.</li>
    <li><b>Laptop:</b> open the same audit, click <b>Import from tablet</b> and pick "<i>ref</i> tablet result.txt". Photos go to Reports &rsaquo; Photos &rsaquo; <i>ref</i>.</li>
  </ol>
  <div class="info">Tip: tap a status again to clear it. Install this app with Chrome's menu &rsaquo; <b>Add to Home screen</b> so it opens like an app and works offline.</div>`,
  [{ label: 'Close', value: 1 }]));

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
window.REM = { loadAuditFile, buildResult, getAllAudits, getPhotos, putPhoto, openAudit, get cur() { return cur; } };   // used by tests
showHome();
