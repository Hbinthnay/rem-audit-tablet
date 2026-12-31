/* REM Audit Tablet - offline audit checklist for the REM Electromechanical Audit app.
   Works with files made by the Access app ("Send to tablet") and returns a result file
   that the Access app reads with "Import from tablet". All data stays on this device. */
'use strict';
const APP_VERSION = '1.7';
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
    if (data.tag === WR_TAG && Array.isArray(data.requests)) return await loadWrFile(data);
    if (data.tag === RESULT_TAG || data.tag === WR_RESULT_TAG) throw new Error('This is a RESULT file (made by this tablet). Import it in the Access app on the laptop instead.');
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
  const every = await getAllAudits(), wrRec = every.find(a => a.kind === 'wr'), wrPh = wrRec ? await getPhotos(WR_KEY) : [];
  wr = null; wrOpen = null; wrPhotos = [];
  const all = every.filter(a => a.kind !== 'wr').sort((a, b) => (b.updatedOn || b.loadedOn).localeCompare(a.updatedOn || a.loadedOn));
  let h = `<div class="row" style="margin:4px 0 14px">
    <button class="btn" id="openFile">Open file</button>
    <span class="muted small">Pick the "… tablet.txt" file made with <b>Send to tablet</b> in the laptop app. Save it first with the <b>OneDrive app</b> (&#8942; &rsaquo; Save), then pick it from <b>Downloads</b>.</span></div>`;
  if (wrRec) h += wrCard(wrRec, wrPh);
  if (!all.length && !wrRec) {
    h += `<div class="card empty"><div class="big">Nothing on this tablet yet</div>
      On the laptop, open the audit (or <b>Work requests</b>) and click <b>Send to tablet</b>.<br>In the <b>OneDrive app</b> open Desktop &rsaquo; Audit Plan &rsaquo; Audit Database &rsaquo; Reports &rsaquo; Tablet, tap <b>&#8942;</b> next to the file and choose <b>Save</b>.<br>Then tap <b>Open file</b> here, tap <b>&#9776;</b> (top left), choose <b>Downloads</b> and tap the file.</div>`;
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
  if (every.length) {
    h += `<div class="row" style="justify-content:center;margin-top:20px">
      <button class="btn red" id="clearAll">Clear everything from this tablet</button></div>`;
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
    const nph = (await getPhotos(a.key)).length, ch = a.kind === 'wr' ? 0 : countChanges(a);
    photos += nph;
    if (a.kind === 'wr') { if (wrUnsent(a, await getPhotos(a.key))) unsent.push('Work requests'); continue; }
    if (ch + nph > 0 && (!a.sentOn || (a.updatedOn && a.updatedOn > a.sentOn))) unsent.push(a.data.ref);
  }
  const ok = await confirmBox('Clear everything from this tablet?',
    `<p>This deletes <b>${all.filter(a => a.kind !== 'wr').length}</b> audit(s)${all.some(a => a.kind === 'wr') ? ', the <b>work requests</b>' : ''} and <b>${photos}</b> photo(s) from this tablet.</p>
     <p>The laptop database is not changed.</p>
     ${unsent.length ? `<div class="warn">Not sent back yet: <b>${unsent.map(esc).join(', ')}</b>. This work will be lost.</div>` : ''}`,
    'Clear all', 'red');
  if (!ok) return;
  const sure = await confirmBox('Are you sure?',
    `<p>Everything in this app will be deleted. This cannot be undone.</p>`, 'Yes, delete everything', 'red');
  if (!sure) return;
  await tx('photos', 'readwrite', s => { s.clear(); });
  await tx('audits', 'readwrite', s => { s.clear(); });
  toast('Everything cleared from this tablet');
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
  if (t.dataset.cam) { wrPend = null; pendingRid = +t.dataset.cam; $('#camPick').click(); return; }
  if (t.dataset.gal) { wrPend = null; pendingRid = +t.dataset.gal; $('#galPick').click(); return; }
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
  const files = [...e.target.files], cam = id === 'camPick';
  e.target.value = '';
  if (wrPend != null) return wrAddPhotos(files, cam);
  if (!files.length || pendingRid == null || !cur) return;
  const rid = pendingRid;
  const it = cur.data.items.find(x => x.rid === rid);
  for (const f of files) {
    try {
      const taken = photoTime(f, cam), blob = await shrink(f, cam ? taken : null);
      const n = (cur.seq[rid] || 0) + 1;
      cur.seq[rid] = n;
      // staff interview photos get the staff number too, so two people's photos never share a name
      const name = `${it.sort}.${String(it.no).padStart(2, '0')}${it.ss > 0 ? '-S' + it.ss : ''}-${n}`;
      const p = { id: cur.key + '#' + rid + '#' + n + '#' + Date.now(), akey: cur.key, rid, name, blob, taken: taken.toISOString() };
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

// When a camera photo was taken: the camera file's own time if it is believable, otherwise now.
function photoTime(file, cam) {
  const now = Date.now(), m = file.lastModified;
  return new Date(cam && m <= now && now - m < 30 * 60000 ? m : now);
}
// Prints "31 Dec 2026  14:05" on the bottom right corner of the picture (tablet clock, 24-hour).
function stampDate(g, w, h, d) {
  const z = x => String(x).padStart(2, '0');
  const text = `${d.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]} ${d.getFullYear()}  ${z(d.getHours())}:${z(d.getMinutes())}`;
  const fs = Math.max(14, Math.round(Math.max(w, h) * 0.028)), pad = Math.round(fs * 0.5);
  g.font = `bold ${fs}px Arial, Roboto, sans-serif`;
  g.textAlign = 'right'; g.textBaseline = 'middle';
  const bw = Math.ceil(g.measureText(text).width) + pad * 2, bh = fs + pad * 2;
  g.fillStyle = 'rgba(0,0,0,.6)'; g.fillRect(w - bw, h - bh, bw, bh);
  g.fillStyle = '#fff'; g.fillText(text, w - pad, h - bh / 2);
}
// stamp = date to print on the picture, or null (gallery pictures: their real date is not known)
async function shrink(file, stamp) {
  const bmp = await createImageBitmap(file);
  const sc = Math.min(1, PHOTO_MAX / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
  const g = c.getContext('2d');
  g.drawImage(bmp, 0, 0, c.width, c.height);
  if (stamp) stampDate(g, c.width, c.height, stamp);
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

/* ---------------- work requests (added in v1.4) ----------------
   One list at a time, key 'WR' in the same stores. Photos sent from the laptop have orig:true and are
   only for viewing; photos taken here are sent back. */
const WR_TAG = 'REM-TABLET-WR-1', WR_RESULT_TAG = 'REM-TABLET-WR-RESULT-1', WR_KEY = 'WR';
const WR_STATUS = ['Pending processing', 'To be scheduled', 'To be done', 'In progress', 'Completed', 'Cancelled'];
const WR_DONE = ['Completed', 'Cancelled'];
let wr = null, wrPhotos = [], wrOpen = null, wrPend = null, wrTimer = null;
let wrView = { q: '', status: '', disc: '', pr: '', only: '', scroll: 0 };

// priority and target date come from the laptop and are only shown here (files made before v1.5 do not have them)
const wrLate = (r, v) => !!r.target && r.target < today() && !WR_DONE.includes(v.status);
const wrPrTag = r => r.pr ? `<span class="tag" style="${{ 1: 'background:#fbdcdc;color:#8e1414', 2: 'background:#fff0d6;color:#8a5200' }[r.pr] || ''}">Priority ${esc(r.pr)}</span> ` : '';
const wrTarget = (r, v) => r.target ? `target ${fmtDate(r.target)}${wrLate(r, v) ? ' <b style="color:var(--hi)">LATE</b>' : ''}` : '';
const wrGet = async () => (await getAllAudits()).find(a => a.key === WR_KEY) || null;
const wrVal = (rec, r) => rec.vals[r.id] || (rec.vals[r.id] = { status: r.v.status || '', next: r.v.next || '', closedOn: '', notes: [], draft: '' });
function wrChanged(rec, r) {
  const v = rec.vals[r.id];
  return !!v && ((v.status || '') !== (r.v.status || '') || (v.next || '') !== (r.v.next || '') || v.notes.length > 0 || !blank(v.draft));
}
const wrNew = (rec, photos) => {
  const ph = photos.filter(p => !p.orig);
  return { photos: ph.length, req: rec.data.requests.filter(r => wrChanged(rec, r) || ph.some(p => p.rid === r.id)).length };
};
const wrUnsent = (rec, photos) => wrNew(rec, photos).req > 0 && (!rec.sentOn || (rec.updatedOn && rec.updatedOn > rec.sentOn));

function b64ToBlob(b64) {
  const s = atob(b64), n = s.length, u = new Uint8Array(n);
  for (let i = 0; i < n; i++) u[i] = s.charCodeAt(i);
  return new Blob([u], { type: 'image/jpeg' });
}

async function loadWrFile(data) {
  const old = await wrGet();
  if (old) {
    const ph = await getPhotos(WR_KEY), c = wrNew(old, ph);
    const ans = await modal(`<h3>There are already work requests on this tablet</h3>
      <p>You have updated <b>${c.req}</b> request(s) and taken <b>${c.photos}</b> photo(s) here.</p>
      <p><b>Replace</b> throws that away and loads the new file.<br><b>Keep tablet work</b> leaves the tablet as it is.</p>
      ${wrUnsent(old, ph) ? '<div class="warn">This work is not sent back yet. Send it back to the laptop first.</div>' : ''}`,
      [{ label: 'Keep tablet work', value: 'keep', cls: 'sec' }, { label: 'Replace', value: 'replace', cls: 'red' }]);
    if (ans !== 'replace') return openWr();
  }
  toast('Loading the work requests…', 20000);
  const photos = [];
  data.requests.forEach(r => {
    (r.photos || []).forEach((p, i) => photos.push({ id: WR_KEY + '#' + r.id + '#o' + i, akey: WR_KEY, rid: r.id, name: p.name, blob: b64ToBlob(p.data), orig: true, ord: i }));
    delete r.photos;
  });
  await delPhotosOf(WR_KEY); await delAuditRow(WR_KEY);
  try {
    await tx('photos', 'readwrite', s => { photos.forEach(p => s.put(p)); });
    await putAudit({ key: WR_KEY, kind: 'wr', data, vals: {}, loadedOn: new Date().toISOString(), updatedOn: null, sentOn: null });
  } catch (e) {
    await delPhotosOf(WR_KEY).catch(() => {});
    throw new Error('The tablet could not store the file (' + e.message + '). Free some space, or send fewer requests.');
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  toast(`${data.requests.length} work requests loaded`);
  wrView = { q: '', status: '', disc: '', pr: '', only: '', scroll: 0 };
  return openWr();
}

function wrCard(rec, photos) {
  const d = rec.data, c = wrNew(rec, photos), unsent = wrUnsent(rec, photos);
  return `<div class="card auditcard"><div class="row" style="justify-content:space-between;align-items:flex-start">
      <div><h2>Work requests</h2><div>${d.requests.length} request(s) from the laptop</div>
        <div class="muted small">File made ${fmtDate(d.exportedOn)}</div></div>
      <div>${unsent ? '<span class="tag" style="background:#fff0d6;color:#8a5200">Not sent back yet</span>'
        : (rec.sentOn ? '<span class="tag" style="background:#d9f0dc;color:#1b5e20">Sent back ' + fmtDate(rec.sentOn) + '</span>' : '')}</div></div>
    <div class="muted small" style="margin-top:8px">${c.req} updated on this tablet &middot; ${c.photos} new photo(s)</div>
    <div class="row" style="margin-top:12px"><button class="btn" data-w="open">Open work requests</button>
      <button class="btn teal" data-w="send">Send back to laptop</button><button class="btn red" data-w="remove">Remove</button></div></div>`;
}

async function openWr() {
  cur = null;
  wr = await wrGet();
  if (!wr) return showHome();
  wrPhotos = await getPhotos(WR_KEY);
  showWrList();
}

function showWrList() {
  wrOpen = null;
  $('#backBtn').hidden = false;
  $('#title').innerHTML = `Work requests <span class="sub">&middot; ${wr.data.requests.length} on this tablet</span>`;
  const discs = [...new Set(wr.data.requests.map(r => r.disc).filter(Boolean))].sort();
  const opt = (v, t, s) => `<option value="${esc(v)}" ${s === v ? 'selected' : ''}>${esc(t)}</option>`;
  app.innerHTML = `<div class="toolbar">
      <input class="search" id="wq" placeholder="Search numbers, locations, text (comma between several)" value="${esc(wrView.q)}">
      <div class="row" style="flex-wrap:nowrap;margin-top:6px">
        <select class="search" id="wst">${opt('', 'All statuses', wrView.status)}${WR_STATUS.map(s => opt(s, s, wrView.status)).join('')}</select>
        <select class="search" id="wdi">${opt('', 'All disciplines', wrView.disc)}${discs.map(s => opt(s, s, wrView.disc)).join('')}</select>
        ${wr.data.requests.some(r => r.pr) ? `<select class="search" id="wpr">${opt('', 'All priorities', wrView.pr)}${['1', '2', '3'].map(s => opt(s, 'Priority ' + s, wrView.pr)).join('')}</select>` : ''}
        <select class="search" id="won">${opt('', 'All requests', wrView.only)}${opt('todo', 'Not updated yet', wrView.only)}${opt('done', 'Updated here', wrView.only)}</select>
      </div></div><div id="wlist"></div>
    <div class="fab"><button class="btn teal" data-w="send">Send back to laptop</button></div>`;
  renderWrList();
  window.scrollTo(0, wrView.scroll);
}

// "73186, 73185, plant room 01": a comma (or ;) means any of these; words between commas are one phrase.
// Request numbers may also be separated by spaces only. Same rule as WRMatch in the laptop app.
function wrTerms(text) {
  const out = [];
  text.toLowerCase().split(/[,;\r\n\t]+/).map(p => p.trim()).filter(Boolean).forEach(p => {
    out.push(p);
    const w = p.split(/\s+/);
    if (w.length > 1 && w.every(x => /^\d{4,}$/.test(x))) out.push(...w);
  });
  return out;
}
function renderWrList() {
  const terms = wrTerms(wrView.q);
  const list = wr.data.requests.filter(r => {
    const v = wrVal(wr, r), upd = wrChanged(wr, r) || wrPhotos.some(p => p.rid === r.id && !p.orig);
    if (wrView.status && v.status !== wrView.status) return false;
    if (wrView.disc && r.disc !== wrView.disc) return false;
    if (wrView.pr && String(r.pr || '') !== wrView.pr) return false;
    if (wrView.only === 'todo' && upd) return false;
    if (wrView.only === 'done' && !upd) return false;
    if (!terms.length) return true;
    const hay = [r.no, r.wo, r.loc, r.desc, r.by, r.notes, v.notes.map(n => n.text).join(' ')].join(' ').toLowerCase();
    return terms.some(t => hay.includes(t));
  });
  $('#wlist').innerHTML = `<div class="muted small" style="margin:6px 4px 10px">${list.length} shown</div>` +
    (list.length ? list.map(r => {
      const v = wrVal(wr, r), mine = wrPhotos.filter(p => p.rid === r.id && !p.orig).length, upd = wrChanged(wr, r) || mine;
      return `<div class="card item ${WR_DONE.includes(v.status) ? 's-c' : upd ? 's-pc' : ''}" data-wo="${r.id}" style="cursor:pointer">
        <div class="row" style="justify-content:space-between"><b>${esc(r.no)}</b><span>${upd ? '<span class="tag" style="background:#d9f0dc;color:#1b5e20">Updated</span> ' : ''}${wrPrTag(r)}<span class="tag">${esc(v.status)}</span></span></div>
        <div style="font-weight:600;margin-top:4px">${esc(r.loc)}</div>
        <div class="muted small" style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${esc(r.desc)}</div>
        <div class="muted small" style="margin-top:4px">${esc(r.disc)} &middot; ${fmtDate(r.date)}${r.target ? ' &middot; ' + wrTarget(r, v) : ''}${v.next ? ' &middot; follow-up ' + fmtDate(v.next) + (v.next <= today() ? ' <b style="color:var(--hi)">DUE</b>' : '') : ''}</div></div>`;
    }).join('') : '<div class="card empty">No work requests match.</div>');
}

function showWrOne(id) {
  const r = wr.data.requests.find(x => x.id === id);
  if (!r) return showWrList();
  wrOpen = id;
  const v = wrVal(wr, r), F = 'width:100%;border:1.5px solid var(--line);border-radius:10px;padding:9px 11px;background:#fbfcfd;min-height:46px';
  $('#title').innerHTML = `Work request ${esc(r.no)}`;
  const pic = p => `<div class="ph" style="width:150px;height:150px"><img data-wpid="${esc(p.id)}" alt="Photo of request ${esc(r.no)}">${p.orig ? '' : `<button data-wdel="${esc(p.id)}" aria-label="Delete photo">&times;</button>`}</div>`;
  const mine = wrPhotos.filter(p => p.rid === id && !p.orig), orig = wrPhotos.filter(p => p.rid === id && p.orig).sort((a, b) => a.ord - b.ord);
  const lab = t => `<div class="muted small" style="font-weight:650;margin:12px 0 4px">${t}</div>`;
  app.innerHTML = `<div class="card">
      <div style="font-weight:700;font-size:17px">${esc(r.loc)}</div>
      <div class="muted small">${esc(r.audit)} &middot; ${esc(r.disc)} &middot; requested ${fmtDate(r.date)} by ${esc(r.by)}${r.wo ? ' &middot; work order ' + esc(r.wo) : ''}</div>
      ${r.pr || r.target ? `<div style="margin-top:8px">${wrPrTag(r)}${wrTarget(r, v)}</div>` : ''}
      ${lab('Description of the work')}<div style="white-space:pre-line">${esc(r.desc)}</div>
      ${r.pending ? lab('Summary of pending') + `<div>${esc(r.pending)}</div>` : ''}
      ${lab(orig.length ? 'Photos of the request (tap to see it bigger)' : 'This request has no photos')}<div class="photos">${orig.map(pic).join('')}</div></div>
    <div class="card"><div style="font-weight:700;color:var(--navy);font-size:17px">Your update</div>
      ${lab('Status')}<div class="seg" style="grid-template-columns:repeat(3,1fr);margin-top:0">${WR_STATUS.map(s =>
        `<button class="${s === 'Completed' ? 'c' : s === 'Cancelled' ? 'na' : 'pc'} ${v.status === s ? 'on' : ''}" data-wst="${esc(s)}">${esc(s)}</button>`).join('')}</div>
      ${WR_DONE.includes(v.status) ? '' : lab('Next follow-up date') + `<div class="row" style="flex-wrap:nowrap"><input type="date" id="wnext" value="${esc(v.next)}" style="${F}"><button class="btn sec" data-w="nodate">Clear</button></div>`}
      ${lab('New note')}<textarea id="wdraft" placeholder="What happened?" style="${F};min-height:80px">${esc(v.draft)}</textarea>
      <div class="row"><button class="btn sec" data-w="addnote">Add note</button></div>
      ${v.notes.map((n, i) => `<div class="info" style="margin-top:8px;display:flex;gap:10px"><div style="flex:1;white-space:pre-line"><b>${fmtDate(n.on)}</b> (this tablet)<br>${esc(n.text)}</div><button class="btn red" data-wnd="${i}" aria-label="Delete note">&times;</button></div>`).reverse().join('')}
      ${r.notes ? lab('Notes from the laptop') + `<div class="small" style="white-space:pre-line">${esc(r.notes)}</div>` : ''}
      ${lab('New photos')}<div class="photos">${mine.map(pic).join('')}
        <button class="addph" data-w="cam">&#128247;<br>Take photo</button><button class="addph" data-w="gal" style="border-style:dotted">&#128444;<br>From gallery</button></div></div>
    <div class="row" style="justify-content:center"><button class="btn" data-w="list">Done, back to the list</button></div>`;
  app.querySelectorAll('img[data-wpid]').forEach(img => { img.src = wrUrl(img.dataset.wpid); });
}
function wrUrl(id) {
  if (!urls.has(id)) urls.set(id, URL.createObjectURL(wrPhotos.find(p => p.id === id).blob));
  return urls.get(id);
}

function wrTouch() { wr.updatedOn = new Date().toISOString(); clearTimeout(wrTimer); wrTimer = setTimeout(wrSave, 400); }
async function wrSave() {
  clearTimeout(wrTimer); wrTimer = null;
  if (!wr) return;
  try { await putAudit(wr); } catch (e) { toast('Could not save on this tablet: ' + e.message, 6000); }
}
// text typed but not added yet still counts as a note
function wrFlushDrafts(rec) {
  Object.values(rec.vals).forEach(v => { if (!blank(v.draft)) { v.notes.push({ on: today(), text: v.draft.trim() }); v.draft = ''; } });
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && wrTimer) wrSave(); });
window.addEventListener('pagehide', () => { if (wrTimer) wrSave(); });

app.addEventListener('input', e => {
  if (e.target.id === 'wq') { wrView.q = e.target.value; renderWrList(); return; }
  if (!wr || wrOpen == null) return;
  const v = wrVal(wr, wr.data.requests.find(x => x.id === wrOpen));
  if (e.target.id === 'wdraft') { v.draft = e.target.value; wrTouch(); }
  if (e.target.id === 'wnext') { v.next = e.target.value; wrTouch(); }
});
app.addEventListener('change', e => {
  const k = { wst: 'status', wdi: 'disc', wpr: 'pr', won: 'only' }[e.target.id];
  if (k) { wrView[k] = e.target.value; renderWrList(); }
});
app.addEventListener('click', async e => {
  const c = e.target.closest('[data-wo]');
  if (c) { wrView.scroll = window.scrollY; showWrOne(+c.dataset.wo); window.scrollTo(0, 0); return; }
  const im = e.target.closest('img[data-wpid]');
  if (im) {
    const m = document.createElement('div');
    m.className = 'modal'; m.innerHTML = `<img src="${im.src}" alt="" style="max-width:100%;max-height:92vh;border-radius:10px">`;
    m.addEventListener('click', () => m.remove()); document.body.appendChild(m); return;
  }
  const t = e.target.closest('button');
  if (!t) return;
  const w = t.dataset.w;
  if (w === 'open') return openWr();
  if (w === 'send') return sendWr();
  if (w === 'remove') return removeWr();
  if (w === 'list') { await wrSave(); return showWrList(); }
  if (!wr || wrOpen == null) return;
  const r = wr.data.requests.find(x => x.id === wrOpen), v = wrVal(wr, r), y = window.scrollY;
  const again = () => { wrTouch(); showWrOne(r.id); window.scrollTo(0, y); };
  if (t.dataset.wst) {
    v.status = t.dataset.wst;
    if (WR_DONE.includes(v.status)) { v.next = ''; v.closedOn = v.status === r.v.status ? '' : today(); }
    else { v.closedOn = ''; if (!v.next && WR_DONE.includes(r.v.status) === false) v.next = r.v.next || ''; }
    return again();
  }
  if (w === 'nodate') { v.next = ''; return again(); }
  if (w === 'addnote') {
    if (blank(v.draft)) return toast('Type the note first');
    v.notes.push({ on: today(), text: v.draft.trim() }); v.draft = '';
    return again();
  }
  if (t.dataset.wnd !== undefined) {
    if (await confirmBox('Delete this note?', '<p>It will be removed from this tablet.</p>', 'Delete', 'red')) { v.notes.splice(+t.dataset.wnd, 1); again(); }
    return;
  }
  if (w === 'cam' || w === 'gal') { wrPend = r.id; $(w === 'cam' ? '#camPick' : '#galPick').click(); return; }
  if (t.dataset.wdel) {
    if (!(await confirmBox('Delete this photo?', '<p>It will be removed from this tablet.</p>', 'Delete', 'red'))) return;
    await delPhoto(t.dataset.wdel);
    wrPhotos = wrPhotos.filter(p => p.id !== t.dataset.wdel);
    return again();
  }
});

async function wrAddPhotos(files, cam) {
  const id = wrPend; wrPend = null;
  if (!wr || !files.length) return;
  const r = wr.data.requests.find(x => x.id === id), y = window.scrollY;
  let n = 0;
  for (const f of files) {
    try {
      const taken = photoTime(f, cam), blob = await shrink(f, cam ? taken : null), d = new Date(), z = (x, l = 2) => String(x).padStart(l, '0');
      // the time taken makes the name unique, so importing twice on the laptop adds nothing twice
      const name = `${r.no}-T${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}${z(d.getMilliseconds(), 3)}`;
      const p = { id: WR_KEY + '#' + id + '#' + name, akey: WR_KEY, rid: id, name, blob, taken: taken.toISOString() };
      await putPhoto(p); wrPhotos.push(p); n++;
    } catch (err) { toast('Could not add the photo: ' + err.message, 5000); }
  }
  if (!n) return;
  wr.updatedOn = new Date().toISOString(); await wrSave();
  if (wrOpen === id) { showWrOne(id); window.scrollTo(0, y); }
  toast(n > 1 ? n + ' photos added' : 'Photo added');
}

async function removeWr() {
  const rec = await wrGet(), ph = await getPhotos(WR_KEY), c = wrNew(rec, ph);
  const ok = await confirmBox('Remove the work requests from this tablet?',
    `<p>This deletes the tablet copy: <b>${c.req}</b> updated request(s) and <b>${c.photos}</b> new photo(s).</p>
     <p>Only do this after you have sent them back and imported them on the laptop.</p>`, 'Remove', 'red');
  if (!ok) return;
  await delPhotosOf(WR_KEY); await delAuditRow(WR_KEY);
  wr = null; toast('Removed'); showHome();
}

async function buildWrResult() {
  if (wr) await wrSave();
  const rec = wr || await wrGet(), photos = (await getPhotos(WR_KEY)).filter(p => !p.orig);
  wrFlushDrafts(rec); await putAudit(rec);
  const requests = rec.data.requests.filter(r => wrChanged(rec, r)).map(r => {
    const v = rec.vals[r.id];
    return { id: r.id, no: r.no, o: { status: r.v.status || '', next: r.v.next || '' }, n: { status: v.status, next: v.next || '', closedOn: v.closedOn || '' }, notes: v.notes };
  });
  const ph = [];
  for (const p of photos) ph.push({ id: p.rid, no: rec.data.requests.find(r => r.id === p.rid).no, name: p.name, taken: p.taken, data: await blobToB64(p.blob) });
  return { rec, empty: !requests.length && !ph.length, out: { tag: WR_RESULT_TAG, appVersion: APP_VERSION, exportedOn: rec.data.exportedOn, savedOn: new Date().toISOString(), requests, photos: ph } };
}

async function sendWr() {
  toast('Preparing the file…', 8000);
  const r = await buildWrResult();
  if (r.empty) return modal('<h3>Nothing to send yet</h3><p>No work request was updated on this tablet.</p>', [{ label: 'OK', value: 1 }]);
  const sent = await shareFile(r.out, 'Work requests tablet result.txt', 'Send work requests back to the laptop',
    `<b>${r.out.requests.length}</b> updated request(s) and <b>${r.out.photos.length}</b> new photo(s)`,
    'On the laptop, open <b>Work requests</b> and click <b>Import from tablet</b>.');
  if (!sent) return;
  r.rec.sentOn = new Date().toISOString();
  await putAudit(r.rec);
  if (!wr) showHome();
}

// asks Share or Save, then hands over the file; returns true when it was handed over
async function shareFile(out, fname, title, what, last) {
  const file = new File([JSON.stringify(out)], fname, { type: 'text/plain' });
  const canShare = navigator.canShare && navigator.canShare({ files: [file] });
  const where = '<b>Desktop &rsaquo; Audit Plan &rsaquo; Audit Database &rsaquo; Reports &rsaquo; Tablet</b>';
  const ans = await modal(`<h3>${title}</h3><p>${what} &middot; file ${(file.size / 1048576).toFixed(1)} MB</p>
    <ol class="help">${canShare ? `<li>Tap <b>Share to OneDrive</b> and choose <b>OneDrive</b>. <b>Before tapping Upload</b>, open ${where}, then tap Upload <b>once</b>.</li>`
      : `<li>Tap <b>Save file</b>. It goes to the tablet's <b>Downloads</b>; then upload it with the OneDrive app to ${where}.</li>`}<li>${last}</li></ol>
    <p class="muted small">The tablet copy is kept. You can carry on and send again later; the laptop only takes what is new.</p>`,
    [{ label: 'Cancel', value: '', cls: 'sec' }, { label: 'Save file', value: 'save', cls: canShare ? 'sec' : '' }].concat(canShare ? [{ label: 'Share to OneDrive', value: 'share', cls: 'teal' }] : []));
  if (!ans) return false;
  try {
    if (ans === 'share') await navigator.share({ files: [file], title: fname });
    else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file); a.download = fname;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 20000);
    }
    toast(ans === 'share' ? 'Shared – finish saving it in OneDrive' : 'Saved to Downloads', 4000);
    return true;
  } catch (err) {
    if (err && err.name === 'AbortError') { toast('Not sent'); return false; }
    await modal(`<h3>Could not send the file</h3><p>${esc(err.message)}</p><p>Try <b>Save file</b> instead.</p>`, [{ label: 'OK', value: 1 }]);
    return false;
  }
}


$('#backBtn').addEventListener('click', async () => { await saveNow(); if (wr) await wrSave(); if (wr && wrOpen != null) showWrList(); else showHome(); });
$('#backBtn').innerHTML = '&larr; Back';
$('#helpBtn').addEventListener('click', () => modal(`<h3>How to use REM Audit Tablet</h3>
  <ol class="help">
    <li><b>Laptop:</b> open the audit in REM Electromechanical Audit and click <b>Send to tablet</b>. The file is saved in OneDrive (Reports &rsaquo; Tablet).</li>
    <li><b>Tablet</b> (needs internet): in the <b>OneDrive app</b> open Reports &rsaquo; Tablet, tap <b>&#8942;</b> next to "<i>ref</i> tablet.txt" and choose <b>Save</b>. Then tap <b>Open file</b> here, tap <b>&#9776;</b> (top left), choose <b>Downloads</b> and pick the file.</li>
    <li><b>On site</b> (no internet needed): tap a status for each check item. For Partial / Non-compliant pick the risk, add observations, a standard finding and photos. Everything is saved on the tablet as you go.</li>
    <li><b>Send back to laptop</b> &rarr; Share to OneDrive &rarr; open the same Reports &rsaquo; Tablet folder &rarr; tap Upload <b>once</b>.</li>
    <li><b>Laptop:</b> open the same audit, click <b>Import from tablet</b> and pick "<i>ref</i> tablet result.txt". Photos go to Reports &rsaquo; Photos &rsaquo; <i>ref</i>.</li>
  </ol>
  <div class="info" style="margin-bottom:8px"><b>Work requests</b> work the same way. Laptop: open <b>Work requests</b>, filter the list, click <b>Send to tablet</b>. On site: tap a request, choose the status, add notes and photos. Then <b>Send back to laptop</b>, and on the laptop click <b>Import from tablet</b> on the Work requests screen.</div>
  <div class="info">Tip: tap a status again to clear it. Install this app with Chrome's menu &rsaquo; <b>Add to Home screen</b> so it opens like an app and works offline.</div>`,
  [{ label: 'Close', value: 1 }]));

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
window.REM = { loadWrFile, buildWrResult, wrGet, openWr, wrAddPhotos, setPend(v) { wrPend = v; }, loadAuditFile, buildResult, getAllAudits, getPhotos, putPhoto, openAudit, get cur() { return cur; } };   // used by tests
showHome();
