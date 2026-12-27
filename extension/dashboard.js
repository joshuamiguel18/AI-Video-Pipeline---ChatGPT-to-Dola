'use strict';
/* Control page: holds the scene list and settings, and drives the ChatGPT and
   Dola tabs by injecting page.js and calling its functions. */

const S = window.AIVP_SELECTORS;
const DEFAULTS = {
  prefix: 'Generate an image (do not ask questions, just create it): ',
  ratio: '9:16',
  seconds: 8,
  batch: true,
  perAccount: 0,
  folder: 'AI Video Pipeline',
  imageTimeoutMin: 7,
  videoTimeoutMin: 20,
  uploadWaitSec: 8,
  pauseSec: 5,
  assist: true,
  mode: 'both',
  parallel: false,
  videosPerDay: 0,
  creditsPerVideo: 0,
  resetTime: '00:00',
  autoSwitch: true,
  googleLogin: true,
  restMin: 15
};
const STATUS = {
  pending: 'Waiting', image: 'Making image', image_ok: 'Image ready', video: 'Sending to Dola', sent: 'On Dola',
  done: 'Done', failed: 'Failed', skipped: 'Skipped'
};
const POLL_MS = 20000;

let jobs = [];
let settings = { ...DEFAULTS };
const thumbs = new Map();
let running = false;
let stopRequested = false;
let run = null; // { total, order: Map(id -> position), me: tab }
const workTabs = {};

class SkipJob extends Error {}
class StopRun extends Error {}
class StepFailed extends Error {}
class OutOfCredits extends Error {}
class WaitForSlot extends Error {}
class LoginGone extends Error {}
class RetryVideo extends Error { constructor(m, counted = true) { super(m); this.counted = counted; } }

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================== storage
const imgKey = (id) => 'img_' + id;
async function getImage(id) {
  if (thumbs.has(id)) return thumbs.get(id);
  const v = (await chrome.storage.local.get(imgKey(id)))[imgKey(id)] || null;
  if (v) thumbs.set(id, v);
  return v;
}
async function setImage(id, dataURL) {
  thumbs.set(id, dataURL);
  await chrome.storage.local.set({ [imgKey(id)]: dataURL });
}
async function delImage(id) {
  thumbs.delete(id);
  await chrome.storage.local.remove(imgKey(id));
}
let saveTimer = null;
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(save, 300); }
async function save() { await chrome.storage.local.set({ jobs, settings }); }

async function load() {
  const d = await chrome.storage.local.get(['jobs', 'settings']);
  jobs = d.jobs || [];
  settings = { ...DEFAULTS, ...(d.settings || {}) };
  for (const j of jobs) {
    if (j.status === 'image') { j.status = 'pending'; j.note = 'Interrupted, will retry'; }
    if (j.status === 'video') { j.status = 'image_ok'; j.note = 'Interrupted, will retry'; }
  }
}

// ============================================================== log & UI helpers
function log(msg) {
  const el = $('log');
  const line = `[${new Date().toLocaleTimeString()}] ${msg}\n`;
  el.textContent += line;
  if (el.textContent.length > 60000) el.textContent = el.textContent.slice(-50000);
  el.scrollTop = el.scrollHeight;
  const last = $('lastLog');
  if (last) last.textContent = msg;
  if (/^(Error|⚠)|FAILED/.test(msg) && $('log').closest('[data-pane]').hidden) $('logDot').hidden = false;
}

// ---- tabs
function showPane(name) {
  if (!document.querySelector(`[data-pane="${name}"]`)) name = 'scenes';
  document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== name; });
  document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  localStorage.setItem('aivpPane', name);
  if (name === 'log') { $('logDot').hidden = true; const l = $('log'); l.scrollTop = l.scrollHeight; }
}

function badge(text, color) {
  chrome.action.setBadgeText({ text }).catch(() => {});
  if (color) chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
}

function progressCounts() {
  if (!run) return { done: 0, total: 0 };
  const ids = [...run.order.keys()];
  const done = jobs.filter((j) => ids.includes(j.id) && ['done', 'failed', 'skipped'].includes(j.status) ||
    (ids.includes(j.id) && settings.mode === 'images' && j.status === 'image_ok')).length;
  return { done, total: ids.length };
}

function updateTitle() {
  const pr = $('progress');
  if (!running) { document.title = 'AI Video Pipeline'; badge(''); if (pr) pr.textContent = 'ChatGPT makes the image, Dola animates it'; return; }
  const { done, total } = progressCounts();
  const onDola = jobs.filter((j) => run && run.order.has(j.id) && j.status === 'sent').length;
  if (pr) pr.textContent = `Running · ${done} of ${total} finished${onDola ? ` · ${onDola} animating on Dola` : ''}`;
  document.title = `▶ ${done}/${total} · AI Video Pipeline`;
  badge(`${done}/${total}`, '#6d4cff');
}

function notify(title, message) {
  try {
    chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title, message: message.slice(0, 250) },
      () => void chrome.runtime.lastError);
  } catch { /* notifications unavailable */ }
}

function label(j) {
  const pos = run && run.order.get(j.id);
  return pos ? `${j.name} (${pos}/${run.total})` : j.name;
}

function setJob(j, status, note) {
  if (status) j.status = status;
  if (note !== undefined) j.note = note;
  updateRow(j);
  saveSoon();
  updateTitle();
}

const fmt = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const safePart = (s) => (s || '').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 80) || 'scene';
const folder = () => (settings.folder || DEFAULTS.folder).split(/[\\/]+/).map(safePart).join('/');
const fileBase = (j) => safePart(j.name);
function extOfDataURL(d, fallback = '.png') {
  const m = (d.match(/^data:([^;,]+)/) || [])[1] || '';
  return { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov' }[m] || fallback;
}
function extFromUrl(u, fallback) {
  try { const m = new URL(u).pathname.match(/\.(mp4|webm|mov)$/i); return m ? '.' + m[1].toLowerCase() : fallback; }
  catch { return fallback; }
}
function dataURLtoBlob(d) {
  const [head, b64] = d.split(',');
  const mime = (head.match(/data:([^;]+)/) || [])[1] || 'application/octet-stream';
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type: mime });
}
const fileToDataURL = (blob) => new Promise((res, rej) => {
  const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => rej(fr.error); fr.readAsDataURL(blob);
});
const shortName = (p) => (p || '').split(/[\\/]/).slice(-2).join('/');

// ============================================================== table
function rowEl(id) { return document.querySelector(`tr[data-id="${id}"]`); }

function render() {
  const tb = $('jobs').querySelector('tbody');
  tb.textContent = '';
  jobs.forEach((j, i) => tb.appendChild(makeRow(j, i)));
  $('empty').hidden = jobs.length > 0;
  $('count').textContent = jobs.length ? `(${jobs.length})` : '';
  jobs.forEach(async (j) => { if (j.hasImage) { await getImage(j.id); updateRow(j); } });
}

function makeRow(j, i) {
  const tr = document.createElement('tr');
  tr.dataset.id = j.id;
  tr.innerHTML = `
    <td class="num">${i + 1}</td>
    <td class="t-name"><input class="name" maxlength="60" placeholder="scene_01"></td>
    <td class="t-ip"><textarea class="ip" rows="3" placeholder="What ChatGPT should draw…"></textarea></td>
    <td class="t-ap"><textarea class="ap" rows="3" placeholder="How Dola should animate it…"></textarea></td>
    <td class="t-sec"><input class="sec" type="number" min="4" max="15" step="1" title="Video length in seconds for this scene. Empty = the default in Settings"></td>
    <td class="t-img"><div class="thumb" title="Click to use your own image instead of ChatGPT"><span>+ own image</span></div>
        <button class="link clearimg" hidden>remove image</button></td>
    <td class="t-st"><span class="pill"></span><div class="note"></div><div class="where"></div></td>
    <td class="acts"><button class="icon reset" title="Make this scene again">↺</button><button class="icon del" title="Delete scene">✕</button></td>`;
  const name = tr.querySelector('.name');
  const ip = tr.querySelector('.ip');
  const ap = tr.querySelector('.ap');
  name.value = j.name || '';
  ip.value = j.imagePrompt || '';
  ap.value = j.animatePrompt || '';
  const sec = tr.querySelector('.sec');
  sec.value = j.seconds || '';
  sec.placeholder = String(settings.seconds || DEFAULTS.seconds);
  sec.addEventListener('input', () => { j.seconds = Number(sec.value) || null; saveSoon(); });
  name.addEventListener('input', () => { j.name = name.value; saveSoon(); });
  ip.addEventListener('input', () => { j.imagePrompt = ip.value; saveSoon(); });
  ap.addEventListener('input', () => { j.animatePrompt = ap.value; saveSoon(); });
  tr.querySelector('.thumb').addEventListener('click', () => pickOwnImage(j));
  tr.querySelector('.clearimg').addEventListener('click', async () => {
    if (isBusy(j)) return;
    await delImage(j.id);
    Object.assign(j, { hasImage: false, imageSource: null, imageFile: null });
    if (j.status !== 'pending') setJob(j, 'pending', ''); else updateRow(j);
    saveSoon();
  });
  tr.querySelector('.reset').addEventListener('click', () => resetJob(j));
  tr.querySelector('.del').addEventListener('click', async () => {
    if (isBusy(j)) return;
    if ((j.imagePrompt || j.animatePrompt) && !confirm(`Delete "${j.name}"?`)) return;
    jobs = jobs.filter((x) => x !== j);
    await delImage(j.id);
    await save();
    render();
  });
  updateRow(j, tr);
  return tr;
}

function updateRow(j, tr = rowEl(j.id)) {
  if (!tr) return;
  const pill = tr.querySelector('.pill');
  pill.className = 'pill ' + (j.status || 'pending');
  pill.textContent = STATUS[j.status || 'pending'];
  tr.querySelector('.note').textContent = j.note || '';
  renderWhere(tr.querySelector('.where'), j);
  const th = tr.querySelector('.thumb');
  const data = thumbs.get(j.id);
  th.classList.toggle('has', !!(j.hasImage && data));
  th.style.backgroundImage = j.hasImage && data ? `url("${data}")` : '';
  th.title = j.imageSource === 'attached' ? 'Your own image (ChatGPT is skipped)' :
    j.hasImage ? 'Image from ChatGPT. Click to replace it with your own' : 'Click to use your own image instead of ChatGPT';
  tr.querySelector('.clearimg').hidden = !j.hasImage;
  tr.classList.toggle('active', j.status === 'image' || j.status === 'video');
}

const isBusy = (j) => running && ['image', 'video', 'sent'].includes(j.status);

// Where a scene was made: its ChatGPT chat and its Dola account / video page.
function renderWhere(el, j) {
  if (!el) return;
  el.textContent = '';
  const m = j.made || {};
  const add = (text, url, title) => {
    if (el.childNodes.length) el.append(' · ');
    const x = document.createElement(url ? 'a' : 'span');
    x.textContent = text;
    x.title = title;
    if (url) { x.href = url; x.target = '_blank'; x.rel = 'noreferrer'; }
    el.append(x);
  };
  if (m.chat) add('ChatGPT chat', m.chat, 'The ChatGPT chat this image was made in');
  const d = j.dola || {};
  const acct = d.label || m.account;
  const page = (d.unique && d.url) || m.dola;
  if (acct || page) add(`Dola${acct ? ': ' + acct : ''}${(d.length || m.length) ? ` · ${d.length || m.length}s` : ''}`, page || '',
    page ? `This video's page on Dola (open it while logged in to ${acct || 'that account'})` : 'The Dola account this video was made on');
}

function newJob(fields = {}) {
  return {
    id: crypto.randomUUID(), name: `scene_${String(jobs.length + 1).padStart(2, '0')}`,
    imagePrompt: '', animatePrompt: '', status: 'pending', note: '', hasImage: false, ...fields
  };
}

async function resetJob(j) {
  if (isBusy(j)) return;
  if (j.status === 'sent' && j.dola && !confirm(`${j.name}'s video was already sent to Dola${j.dola.label ? ` (${j.dola.label})` : ''} and isn't downloaded yet. Forget it and make a new video next time?`)) return;
  Object.assign(j, { dola: null, requeue: false });
  if (j.hasImage && j.imageSource !== 'attached' &&
      confirm(`Make a NEW image for "${j.name}" too?\n\nOK = new image and new video\nCancel = keep the image, redo the video only`)) {
    await delImage(j.id);
    Object.assign(j, { hasImage: false, imageSource: null, imageFile: null });
  }
  j.videoFile = null;
  j.made = j.hasImage && j.made ? { chat: j.made.chat, chatAt: j.made.chatAt } : null;
  setJob(j, j.hasImage ? 'image_ok' : 'pending', '');
}

let ownImageTarget = null;
function pickOwnImage(j) {
  if (isBusy(j)) return;
  ownImageTarget = j;
  $('imgFile').value = '';
  $('imgFile').click();
}

// ============================================================== CSV
function parseDelimited(text) {
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',';
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

function jobsFromCSV(text) {
  const rows = parseDelimited(text);
  if (!rows.length) return [];
  const key = (h) => h.toLowerCase().replace(/[^a-z]/g, '');
  const head = rows[0].map(key);
  const find = (...names) => head.findIndex((h) => names.includes(h));
  let iName = find('name', 'scene', 'scenename');
  let iImg = find('imageprompt', 'prompta', 'image', 'imageprompta');
  let iAnim = find('animateprompt', 'promptb', 'animate', 'animationprompt', 'videoprompt', 'animatepromptb');
  let iSec = find('seconds', 'second', 'sec', 'secs', 'length', 'duration', 'videolength', 'videoseconds');
  let body = rows.slice(1);
  if (iImg < 0 && iAnim < 0) { // no header row: assume name, image, animate or image, animate
    body = rows;
    if (rows[0].length >= 3) [iName, iImg, iAnim] = [0, 1, 2]; else [iName, iImg, iAnim] = [-1, 0, 1];
    iSec = rows[0].length >= 4 ? 3 : -1;
  }
  const out = [];
  for (const r of body) {
    const n = jobs.length + out.length + 1;
    out.push(newJob({
      name: (iName >= 0 && r[iName] || '').trim() || `scene_${String(n).padStart(2, '0')}`,
      imagePrompt: (iImg >= 0 && r[iImg] || '').trim(),
      animatePrompt: (iAnim >= 0 && r[iAnim] || '').trim(),
      seconds: (() => { const n = parseInt(iSec >= 0 && r[iSec] || '', 10); return n >= 1 && n <= 60 ? n : null; })()
    }));
  }
  return out;
}

function exportCSV() {
  const esc = (s) => `"${String(s || '').replace(/"/g, '""')}"`;
  const lines = ['name,image_prompt,animate_prompt,seconds,status,note,chatgpt_chat,dola_account,dola_page,video_length',
    ...jobs.map((j) => { const m = j.made || {}, d = j.dola || {};
      return [j.name, j.imagePrompt, j.animatePrompt, j.seconds || '', STATUS[j.status] || '', j.note,
        m.chat, d.label || m.account, (d.unique && d.url) || m.dola, d.length || m.length].map(esc).join(','); })];
  const url = URL.createObjectURL(new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv' }));
  chrome.downloads.download({ url, filename: `${folder()}/scenes.csv`, conflictAction: 'uniquify', saveAs: true })
    .finally(() => setTimeout(() => URL.revokeObjectURL(url), 60000));
}

// ============================================================== settings form
const settingField = (k) => $('settings').elements[k] || $('acctSettings').elements[k];
function fillSettings() {
  for (const [k, v] of Object.entries(settings)) {
    const el = settingField(k);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = el.type === 'number' && el.placeholder && !v ? '' : v;
  }
  $('mode').value = settings.mode;
  $('parallel').checked = !!settings.parallel;
  syncQuick();
}
// The Length / Ratio boxes on the Scenes tab mirror the ones in Settings.
function syncQuick() {
  const qs = $('qSeconds'), qr = $('qRatio');
  if (qs && document.activeElement !== qs) qs.value = settings.seconds || DEFAULTS.seconds;
  if (qr) qr.value = settings.ratio || '';
}
function setQuick(k, v) {
  settingField(k).value = v;
  readSettings();
  saveSoon();
}
function readSettings() {
  for (const k of Object.keys(DEFAULTS)) {
    const el = settingField(k);
    if (!el) continue;
    if (el.type === 'checkbox') settings[k] = el.checked;
    else if (el.type === 'number') settings[k] = el.value.trim() === '' || isNaN(Number(el.value)) ? DEFAULTS[k] : Math.max(Number(el.min) || 0, Number(el.value));
    else settings[k] = el.value;
  }
  settings.mode = $('mode').value;
  settings.parallel = $('parallel').checked;
  settings.seconds = Math.min(15, Math.max(4, Math.round(settings.seconds))) || DEFAULTS.seconds;
  document.querySelectorAll('#jobs .sec').forEach((e) => { e.placeholder = String(settings.seconds); });
  syncQuick();
}

// ============================================================== tabs & page calls
async function tabExists(id) { try { await chrome.tabs.get(id); return true; } catch { return false; } }

function waitTabComplete(tabId, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(l); clearTimeout(t); resolve(); };
    const l = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    chrome.tabs.onUpdated.addListener(l);
    const t = setTimeout(finish, ms);
  });
}

// The control panel is a small window of its own, so ChatGPT and Dola open in a normal
// browser window (the one used last, or a new one).
async function normalWindowId() {
  const mine = await chrome.windows.getCurrent().catch(() => null);
  if (mine && mine.type === 'normal') return mine.id;
  try {
    const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (w && w.id != null) return w.id;
  } catch { /* no normal window open */ }
  return (await chrome.windows.create({ type: 'normal', focused: false })).id;
}
async function openWork(kind, url, show = true) {
  let id = workTabs[kind];
  if (id && !(await tabExists(id))) id = null;
  if (!id) {
    const windowId = await normalWindowId();
    const where = run && run.me && run.me.windowId === windowId ? { index: run.me.index + 1 } : {};
    const t = await chrome.tabs.create({ windowId, url: 'about:blank', active: false, ...where });
    id = workTabs[kind] = t.id;
    chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
  }
  await chrome.tabs.update(id, show ? { url, active: true } : { url });
  await waitLoaded(id, url);
  return id;
}
// Waits until the tab has really loaded the address (not the blank page it started on).
async function waitLoaded(tabId, url, ms = 60000) {
  const origin = new URL(url).origin;
  const end = Date.now() + ms;
  await sleep(300);
  while (Date.now() < end) {
    let t;
    try { t = await chrome.tabs.get(tabId); } catch { return; }
    if (t.status === 'complete' && (t.url || '').startsWith(origin)) return;
    await sleep(300);
  }
}
async function showTab(tabId) {
  try {
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
  } catch { /* tab closed */ }
}
// Brings the control panel into view: its tab, or (in the side panel) its browser window.
async function focusPanel() {
  try {
    const me = await chrome.tabs.getCurrent();
    if (me) {
      await chrome.windows.update(me.windowId, { focused: true });
      await chrome.tabs.update(me.id, { active: true });
    } else {
      const w = await chrome.windows.getCurrent();
      await chrome.windows.update(w.id, { focused: true });
    }
  } catch { /* ignore */ }
}

async function callPage(tabId, fn, ...args) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['page.js'] });
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (name, a) => {
      try { return { ok: true, value: await window.__aivp[name](...a) }; }
      catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    },
    args: [fn, args]
  });
  if (!res || !res.result) throw new Error('No answer from the page (it may have reloaded)');
  if (!res.result.ok) throw new Error(res.result.error);
  return res.result.value;
}

const safeCall = (tabId, fn, ...a) => callPage(tabId, fn, ...a).catch(() => null);

function overlay(tabId, text, ask = false) {
  if (tabId) callPage(tabId, 'overlay', text, ask).catch(() => {});
}

function checkStop() { if (stopRequested) throw new StopRun('Stopped'); }

// Only one lane at a time may bring a tab to the front and type into it.
let fgChain = Promise.resolve();
let fgOwner = null;
function foreground(lane, fn) {
  const go = async () => { fgOwner = lane; try { return await fn(); } finally { fgOwner = null; } };
  const p = fgChain.then(go, go);
  fgChain = p.catch(() => {});
  return p;
}

// ============================================================== asking the user
let askChain = Promise.resolve();
let userWaiter = null;
function needUser(msg, tabId, lane) {
  const p = askChain.then(() => askNow(msg, tabId, lane));
  askChain = p.catch(() => {});
  return p;
}
async function askNow(msg, tabId, lane) {
  checkStop();
  if (!settings.assist) throw new StepFailed(msg);
  log('⚠ ' + msg);
  $('assistMsg').textContent = msg;
  $('assist').hidden = false;
  document.title = '⚠ Needs you · AI Video Pipeline';
  badge('!', '#e0a100');
  notify('AI Video Pipeline needs you', msg);
  if (tabId && (fgOwner === null || fgOwner === lane)) showTab(tabId);
  else if (!tabId) {
    focusPanel();
    if (/Dola accounts|Save current Dola login|Update login/.test(msg)) showPane('accounts');
  }
  renderAccounts();
  overlay(tabId, msg, true);
  const action = await new Promise((r) => { userWaiter = r; });
  $('assist').hidden = true;
  updateTitle();
  overlay(tabId, 'Continuing…');
  if (action === 'skip') throw new SkipJob('Skipped');
  if (action === 'stop') { stopRequested = true; throw new StopRun('Stopped'); }
}
function answerUser(action) {
  if (userWaiter) { const w = userWaiter; userWaiter = null; w(action); }
}
chrome.runtime.onMessage.addListener((m) => { if (m && m.type === 'aivp-user') answerUser(m.action); });

// ============================================================== downloads
function waitDownload(id, ms) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = async (err) => {
      if (done) return; done = true;
      chrome.downloads.onChanged.removeListener(l); clearTimeout(t);
      if (err) return reject(err);
      try {
        const [item] = await chrome.downloads.search({ id });
        if (!item) throw new Error('Chrome no longer lists the download');
        resolve(item);
      } catch (e) { reject(e); }
    };
    const l = (d) => {
      if (d.id !== id || !d.state) return;
      if (d.state.current === 'complete') finish();
      else if (d.state.current === 'interrupted') finish(new Error((d.error && d.error.current) || 'download interrupted'));
    };
    chrome.downloads.onChanged.addListener(l);
    const t = setTimeout(() => finish(new Error('download timed out')), ms);
    chrome.downloads.search({ id }).then(([it]) => {
      if (it && it.state === 'complete') finish();
      else if (it && it.state === 'interrupted') finish(new Error(it.error || 'download interrupted'));
    }).catch(finish);
  });
}

async function downloadAndWait(url, filename, minBytes = 2000) {
  let blobUrl = null;
  if (url.startsWith('data:')) { blobUrl = URL.createObjectURL(dataURLtoBlob(url)); url = blobUrl; }
  try {
    const id = await chrome.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false });
    const item = await waitDownload(id, 10 * 60000);
    const invalid = /\.(mp4|webm|mov)$/i.test(filename) && videoDownloadError(item);
    if (invalid || (item.fileSize >= 0 && Math.max(item.fileSize, item.bytesReceived || 0) < minBytes)) {
      await chrome.downloads.removeFile(id).catch(() => {});
      await chrome.downloads.erase({ id }).catch(() => {});
      throw new Error(invalid || `file was only ${item.fileSize} bytes`);
    }
    return item.filename;
  } finally {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }
}

async function fetchHere(src) {
  const r = await fetch(src, { credentials: 'include' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return fileToDataURL(await r.blob());
}

function videoDownloadError(item) {
  const mime = (item.mime || '').split(';')[0].trim();
  if (mime && !/^(?:video\/(?:mp4|webm|quicktime|x-m4v)|application\/(?:octet-stream|mp4|force-download|download)|binary\/octet-stream)$/i.test(mime)) {
    return `expected a video but got ${mime}`;
  }
  const size = Math.max(item.fileSize || 0, item.bytesReceived || 0);
  if (!(size >= 20000)) return `video size was ${size || 0} bytes`;
  return '';
}

function matchesDolaDownload(item, src) {
  if (item.byExtensionId) return false;
  const urls = [item.url, item.finalUrl].filter(Boolean);
  const related = urls.includes(src) || [...urls, item.referrer].some((u) => /^(?:blob:)?https:\/\/(?:[\w-]+\.)*dola\.com(?:\/|$)/i.test(u || ''));
  const video = /^video\//i.test(item.mime || '') || [item.filename, ...urls].some((s) => /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(s || ''));
  return related && (video || (src && urls.includes(src) && !/text|image|json/i.test(item.mime || '')));
}

// Chrome exposes one filename suggestion per extension. Only the requested
// Dola file should be renamed, even when the user downloads something else.
let buttonQueue = Promise.resolve();
function captureButtonDownload(tabId, src, base, prompt) {
  const task = buttonQueue.then(() => captureOneDownload(tabId, src, base, prompt));
  buttonQueue = task.catch(() => {});
  return task;
}

async function captureOneDownload(tabId, src, base, prompt) {
  let gotId, timer, claimed = false;
  const got = new Promise((r) => { gotId = r; });
  const listener = (item, suggest) => {
    if (claimed || !matchesDolaDownload(item, src)) { suggest(); return; }
    claimed = true;
    const ext = extFromUrl(item.url, (item.filename || '').match(/\.(mp4|webm|mov)$/i)?.[0] || '.mp4');
    suggest({ filename: base + ext, conflictAction: 'uniquify' });
    gotId(item.id);
  };
  chrome.downloads.onDeterminingFilename.addListener(listener);
  try {
    const r = await callPage(tabId, 'dolaClickDownload', S.dola, src, prompt);
    if (!r.clicked) return null;
    timer = setTimeout(() => gotId(null), 12000);
    const id = await got;
    if (id == null) return null;
    const item = await waitDownload(id, 10 * 60000);
    const invalid = videoDownloadError(item);
    if (invalid) throw new Error(invalid);
    return item.filename;
  } catch (e) {
    log(`Dola: download button didn't work (${e.message})`);
    return null;
  } finally {
    clearTimeout(timer);
    chrome.downloads.onDeterminingFilename.removeListener(listener);
  }
}

// ============================================================== Dola accounts
// Each saved account is a copy of Dola's login cookies. Switching swaps them in,
// so no password is needed. Usage is counted per account per day.
let accounts = [];
let usageLog = [];
let currentAccountId = null;
const acctKey = (id) => 'acctCookies_' + id;
const byId = (id) => accounts.find((a) => a.id === id) || null;
const DOLA_TAB_URLS = ['https://www.dola.com/*', 'https://dola.com/*'];

async function loadAccounts() {
  const d = await chrome.storage.local.get(['accounts', 'usageLog', 'currentAccountId', 'needsYou']);
  accounts = d.accounts || [];
  usageLog = d.usageLog || [];
  currentAccountId = d.currentAccountId || null;
  needsYou = d.needsYou || [];
  accounts.forEach(rollDay);
}

// Accounts the tool skipped because Google or Dola wants a person (a security check, a
// password…). Shown on the Dola accounts tab until that account logs in fine again.
let needsYou = [];
function noteNeedsYou(key, who, what) {
  needsYou = needsYou.filter((n) => n.key !== key);
  needsYou.push({ key, who, what, at: Date.now() });
  chrome.storage.local.set({ needsYou });
  renderNeeds();
}
function clearNeedsYou(...keys) {
  const before = needsYou.length;
  needsYou = needsYou.filter((n) => !keys.includes(n.key));
  if (needsYou.length !== before) { chrome.storage.local.set({ needsYou }); renderNeeds(); }
}
function renderNeeds() {
  const box = $('acctNeeds');
  if (!box) return;
  box.hidden = !needsYou.length;
  const ul = box.querySelector('ul');
  ul.textContent = '';
  for (const n of needsYou) {
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = n.who;
    li.append(b, `: ${n.what}`);
    ul.appendChild(li);
  }
  const c = needsYou.length;
  $('needsCount').textContent = c ? String(c) : '';
}
const googleWho = (email) => { const a = accounts.find((x) => x.google === email); return a ? `${a.label} (${email})` : email; };
async function saveAccounts() { await chrome.storage.local.set({ accounts, usageLog, currentAccountId }); }

function resetMinutes() {
  const [h, m] = String(settings.resetTime || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}
function dayKey(ts = Date.now()) {
  const d = new Date(ts - resetMinutes() * 60000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function nextReset() {
  const now = new Date();
  const t = new Date(now);
  t.setHours(0, resetMinutes(), 0, 0);
  if (t <= now) t.setDate(t.getDate() + 1);
  return t;
}
const fmtClock = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function rollDay(a) {
  const k = dayKey();
  if (a.day !== k) {
    a.day = k; a.videosToday = 0; a.creditsToday = 0; a.lastBalance = null;
    if (a.status === 'out') a.status = 'ok';
  }
}
function remaining(a) {
  if (a.status !== 'ok') return 0;
  return settings.videosPerDay > 0 ? Math.max(0, settings.videosPerDay - a.videosToday) : null;
}
const canLogIn = (a) => !!(a.hasLogin || a.inDolaMenu || (a.google && settings.googleLogin));
const normName = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
const sameName = (a, n) => [a.dolaName, a.label].some((x) => x && normName(x) === normName(n));
function newAccount(label) {
  return { id: crypto.randomUUID(), label, createdAt: Date.now(), status: 'ok', day: dayKey(), ids: [],
    videosToday: 0, creditsToday: 0, totalVideos: 0, totalCredits: 0, lastBalance: null, lastUsedAt: null };
}
function usable(a) {
  rollDay(a);
  const r = remaining(a);
  return a.status === 'ok' && canLogIn(a) && !resting(a) && (r === null || r > 0);
}
// After Dola logs an account out because of "high demand", it rests for a while; then the
// tool logs back in to it (to download its videos and use it again).
const resting = (a) => !!(a.restUntil && Date.now() < a.restUntil);
const restsLater = (a) => { rollDay(a); return a.status === 'ok' && canLogIn(a) && resting(a); };
function markResting(a, text) {
  a.restUntil = Date.now() + Math.max(1, Number(settings.restMin) || DEFAULTS.restMin) * 60000;
  a.restWhy = text || '';
  log(`${a.label}: Dola ${text ? `said "${text.slice(0, 90)}"` : 'logged it out'}. Using other accounts; logging back in to ${a.label} after ${fmtClock(new Date(a.restUntil))}.`);
  addUsage({ event: 'high demand: resting', account: a.label, note: text || '' });
  if (currentAccountId === a.id) currentAccountId = null;
  saveAccounts();
  renderAccounts();
}

function addUsage(entry) {
  usageLog.push({ ts: Date.now(), account: '', scene: '', event: '', credits: null, balance: null, note: '', ...entry });
  if (usageLog.length > 2000) usageLog = usageLog.slice(-2000);
  saveAccounts();
  renderUsage();
}
function markOut(a, text) {
  a.status = 'out';
  a.outAt = Date.now();
  log(`${a.label}: out of Dola credits ("${(text || '').slice(0, 90)}"). Refreshes at ${fmtClock(nextReset())}.`);
  addUsage({ event: 'out of credits', account: a.label, note: text || '' });
  renderAccounts();
}
function markExpired(a, why = '') {
  a.status = 'expired';
  a.failedAt = Date.now();
  a.loginNote = why;
  noteNeedsYou('a:' + a.id, a.google ? `${a.label} (${a.google})` : a.label, why || "the tool can't log in to it");
  log(`${a.label}: ${why ? why + '. ' : ''}${a.google && settings.googleLogin
    ? `Finish signing in to ${a.google} on Google (or log in to ${a.label} on dola.com and press "Update login").`
    : `Log in to it again with Dola's own menu (bottom left → More Accounts → Add Account), or set its Google account with "Google…" so the tool can log back in by itself.`}`);
  addUsage({ event: 'login expired', account: a.label, note: why });
  renderAccounts();
}
function noteBalance(a, b) { a.lastBalance = b; a.lastBalanceAt = Date.now(); }

function recordSent(acct, j, before, after) {
  let credits = null;
  if (before != null && after != null && before > after) { credits = before - after; if (acct) acct.cost = credits; }
  else if (settings.creditsPerVideo > 0) credits = settings.creditsPerVideo;
  if (acct) {
    rollDay(acct);
    acct.videosToday += 1;
    acct.totalVideos += 1;
    if (credits) { acct.creditsToday += credits; acct.totalCredits += credits; }
    acct.lastUsedAt = Date.now();
    if (after != null) noteBalance(acct, after);
  }
  addUsage({ event: 'video sent', account: acct ? acct.label : '(account not saved)', scene: j.name, credits, balance: after ?? null,
    note: `${(j.dola && j.dola.length) || secondsFor(j)}s${j.dola && j.dola.unique ? ' · ' + j.dola.url : ''}` });
  renderAccounts();
}

// ---- cookies
const NEED_RELOAD = 'Saving Dola accounts needs the extension to be reloaded: open chrome://extensions, press the reload arrow on AI Video Pipeline, then reopen this page.';
const cookiesReady = () => !!(chrome.cookies && chrome.cookies.getAll);
// Chrome lists only Dola's "secure" cookies to extensions; the login lives in the others,
// which can only be read by name. So: everything listed, plus every name known or learned.
const DOLA_COOKIE_URLS = ['https://www.dola.com/', 'https://accounts.dola.com/', 'https://dola.com/'];
const KNOWN_DOLA_COOKIES = ['LARK_SUITE_ACCESS_TOKEN', 'LARK_SUITE_DPOP', 'LARK_SUITE_REFRESH_TOKEN', 'user_token', 'odin_tt',
  'feishu_dpop_keypair', 'flow_cur_user_sec_id', 'flow_user_country', 'ttwid', 'passport_csrf_token', 'passport_csrf_token_default',
  'passport_csrf_token_wap_state', 'passport_auth_status', 'passport_auth_status_ss', 'passport_mfa_token', 'sessionid', 'sessionid_ss',
  'sid_tt', 'sid_guard', 'uid_tt', 'uid_tt_ss', 'sid_ucp_v1', 'ssid_ucp_v1', 'sid_ucp_sso_v1', 'ssid_ucp_sso_v1', 'sso_uid_tt',
  'sso_uid_tt_ss', 'sso_auth_status', 'sso_auth_status_ss', 'toutiao_sso_user', 'toutiao_sso_user_ss', 'multi_sids', 'cmpl_token',
  'd_ticket', 'n_mh', 'is_staff_user', 'store-idc', 'store-country-code', 'store-country-code-src', 'store-country-sign',
  'tt-target-idc', 'tt-target-idc-sign', 'tt_session_tlb_tag', 'tt_chain_token', 'csrf_session_id', 'msToken', 's_v_web_id',
  'install_id', 'ttreq', 'hook_slardar_session_id', 'i18next', 'dbx-web-theme', 'conversation_list_v2_group_mode'];
async function dolaCookieList() {
  const found = new Map();
  const add = (c) => {
    if (c && /(^|\.)dola\.com$/.test(c.domain)) found.set(`${c.name}|${c.domain}|${c.path}|${c.partitionKey ? JSON.stringify(c.partitionKey) : ''}`, c);
  };
  (await chrome.cookies.getAll({ domain: 'dola.com' })).forEach(add);
  try { (await chrome.cookies.getAll({ domain: 'dola.com', partitionKey: {} })).forEach(add); } catch { /* older Chrome */ }
  const learned = (await chrome.storage.local.get('dolaCookieNames')).dolaCookieNames || [];
  const names = [...new Set(KNOWN_DOLA_COOKIES.concat(learned))];
  await Promise.all(DOLA_COOKIE_URLS.flatMap((url) => names.map((name) => chrome.cookies.get({ url, name }).then(add, () => {}))));
  return [...found.values()];
}
async function captureCookies() {
  if (!cookiesReady()) throw new Error(NEED_RELOAD);
  const all = await dolaCookieList();
  return all.map((c) => ({
    name: c.name, value: c.value, domain: c.domain, hostOnly: c.hostOnly, path: c.path, secure: c.secure,
    httpOnly: c.httpOnly, sameSite: c.sameSite, session: c.session, expirationDate: c.expirationDate,
    storeId: c.storeId, partitionKey: c.partitionKey
  }));
}
const cookieUrl = (c) => `https://${c.domain.replace(/^\./, '')}${c.path || '/'}`;
async function clearCookies() {
  if (!cookiesReady()) throw new Error(NEED_RELOAD);
  for (const c of await dolaCookieList()) {
    const det = { url: cookieUrl(c), name: c.name, storeId: c.storeId };
    if (c.partitionKey) det.partitionKey = c.partitionKey;
    await chrome.cookies.remove(det).catch(() => {});
  }
}
async function restoreCookies(list) {
  await clearCookies();
  let ok = 0;
  for (const c of list) {
    const d = { url: cookieUrl(c), name: c.name, value: c.value, path: c.path, secure: c.secure, httpOnly: c.httpOnly, storeId: c.storeId };
    if (!c.hostOnly) d.domain = c.domain;
    if (c.sameSite && c.sameSite !== 'unspecified') d.sameSite = c.sameSite;
    if (!c.session && c.expirationDate) d.expirationDate = c.expirationDate;
    if (c.partitionKey) d.partitionKey = c.partitionKey;
    try { await chrome.cookies.set(d); ok++; } catch { /* skip a cookie Chrome refuses */ }
  }
  return ok;
}
// Who a set of Dola cookies belongs to. Dola keeps a signed token in LARK_SUITE_ACCESS_TOKEN
// whose "uid" is the user's id (the token itself changes often, the uid doesn't); a
// logged-out visitor gets an anonymous token. flow_cur_user_sec_id names the user too.
function jwtPayload(t) {
  try {
    let p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    p += '='.repeat((4 - (p.length % 4)) % 4);
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(p), (c) => c.charCodeAt(0))));
  } catch { return null; }
}
function identityOf(cookies) {
  const get = (n) => { const c = cookies.find((x) => x.name === n && x.value); return c ? decodeURIComponent(c.value) : ''; };
  const ids = [];
  let anonymous = false, hint = '';
  const tok = jwtPayload(get('LARK_SUITE_ACCESS_TOKEN'));
  if (tok) {
    const ex = tok.session_extra || {};
    if (ex.is_anonymous === true || ex.is_anonymous === 'true') anonymous = true;
    else {
      const u = tok.uid || tok.user_id || ex.uid || ex.user_id;
      if (u) { ids.push('uid:' + u); hint = String(u).slice(-4); }
    }
  }
  const sec = get('flow_cur_user_sec_id');
  if (sec) { ids.push('sec:' + sec); hint = hint || sec.slice(-4); }
  // uid_tt is worked out from the user number, so it stays the same for one account
  const utt = get('uid_tt') || get('uid_tt_ss');
  if (utt) { ids.push('utt:' + utt); hint = hint || utt.slice(-4); }
  for (const n of ['sessionid', 'sessionid_ss', 'sid_tt', 'sid_ucp_v1']) { const v = get(n); if (v) { ids.push('session:' + v); break; } }
  return { ids, hint, anonymous: anonymous && !ids.length };
}
const sameUser = (a, ids) => !!(a && a.ids && a.ids.some((x) => ids.includes(x)));

// ---- who is logged in to Dola
// Asked from Dola itself first: an open Dola tab makes the same "who am I" request Dola's own
// page makes, which reports whether someone is logged in and who. The cookies above are only
// a fallback for when no Dola tab is open.
const PAGE_ID = /^p(id|sec):/;
const SESSION_ID = /^(session|sessionid|sid_tt|uid_tt):/; // changes at every login: never saved
let whoCache = null;
async function dolaTabToAsk(open) {
  const cands = [];
  if (workTabs.dola) cands.push(workTabs.dola);
  for (const t of await chrome.tabs.query({ url: DOLA_TAB_URLS })) if (!t.discarded) cands.push(t.id);
  for (const id of cands) {
    try {
      let t = await chrome.tabs.get(id);
      if (t.status !== 'complete') { await waitTabComplete(id, 20000); t = await chrome.tabs.get(id); }
      // the work tab may still be on Google's sign-in page: only a Dola page can answer
      if (/^https:\/\/([a-z0-9-]+\.)?dola\.com\//i.test(t.url || '')) return id;
    } catch { /* closed */ }
  }
  return open ? openWork('dola', S.dola.url, false) : null;
}
async function askDolaPage({ open = false, fresh = false } = {}) {
  if (!fresh && whoCache && Date.now() - whoCache.at < 5000) return whoCache.r;
  let r = null;
  try {
    const tabId = await dolaTabToAsk(open);
    if (tabId) r = await Promise.race([callPage(tabId, 'dolaWho', S.dola), sleep(15000).then(() => null)]);
  } catch { r = null; }
  whoCache = { at: Date.now(), r };
  return r;
}
async function currentIdentity(opts) {
  const cookies = await captureCookies();
  const idt = identityOf(cookies);
  const page = await askDolaPage(opts);
  const cur = { cookies, idt, page, ids: [], hint: idt.hint, name: '', loggedIn: null };
  if (page && page.ok) {
    cur.loggedIn = !!page.isLogin;
    if (page.isLogin) {
      if (page.sec) cur.ids.push('psec:' + page.sec);
      if (page.userId) cur.ids.push('pid:' + page.userId);
      cur.name = page.name || page.pageName || '';
      cur.email = page.email || '';
      cur.hint = String(page.userId || page.sec || '').slice(-4) || idt.hint;
      if (!cur.ids.length) cur.ids = idt.ids.filter((x) => !SESSION_ID.test(x));
      // weakest: the name Dola shows (only used when nothing else matches)
      if (cur.name) cur.ids.push('pname:' + cur.name);
    }
  } else {
    cur.ids = idt.ids.slice();
    cur.loggedIn = cur.ids.length ? true : (idt.anonymous || !cookies.length ? false : null);
  }
  return cur;
}
// Ids, strongest first: Dola's user number (0), ids from the cookies (1), the name Dola shows (2).
const WEAK_ID = /^pname:/;
const idKind = (x) => (PAGE_ID.test(x) ? 0 : WEAK_ID.test(x) ? 2 : 1);
function matchAccount(cur) {
  const mine = [...new Set(cur.ids.concat(cur.idt.ids))].filter((x) => !SESSION_ID.test(x));
  const ofKind = (list, k) => list.filter((x) => idKind(x) === k);
  // an account with a Dola id of the same type that differs is never the one
  const otherUser = (a) => ['psec:', 'pid:'].some((pre) => {
    const t = (a.ids || []).filter((x) => x.startsWith(pre)), o = mine.filter((x) => x.startsWith(pre));
    return t.length && o.length && !t.some((x) => o.includes(x));
  });
  for (const k of [0, 1, 2]) {
    const ours = ofKind(mine, k);
    if (!ours.length) continue;
    const a = accounts.find((x) => sameUser(x, ours) && !otherUser(x));
    if (a) return a;
  }
  return null;
}
function adoptIds(a, cur) {
  a.ids = a.ids || [];
  const more = [...new Set(cur.ids.concat(cur.idt.ids))].filter((x) => !a.ids.includes(x) && !SESSION_ID.test(x));
  if (more.length) a.ids.push(...more);
  if (cur.name) a.dolaName = cur.name;
  if (cur.hint) a.hint = cur.hint;
  if (cur.email && !a.google) a.google = cur.email.toLowerCase();
  saveAccounts();
}
// Which saved account is Dola logged in as in this browser right now?
// state: known | unknown (logged in, not saved) | none (logged out) | cantTell
async function whoIsOnDola(opts = {}) {
  const cur = await currentIdentity(opts);
  if (cur.loggedIn === false) return { state: 'none', account: null, cur };
  if (!cur.ids.length) return { state: 'cantTell', account: null, cur };
  const a = matchAccount(cur);
  if (a) { adoptIds(a, cur); return { state: 'known', account: a, hint: cur.hint, name: cur.name, cur }; }
  return { state: 'unknown', account: null, hint: cur.hint, name: cur.name, cur };
}
const whoText = (on) => on.name ? ` (Dola shows "${on.name}")` : on.hint ? ` (Dola user …${on.hint})` : '';
function whoDetails(cur) {
  const toks = cur.cookies.filter((c) => c.value.split('.').length === 3).map((c) => {
    const p = jwtPayload(decodeURIComponent(c.value));
    return p ? `${c.name}{${Object.keys(p).join(',')}${p.session_extra ? ` anonymous=${p.session_extra.is_anonymous}` : ''}}` : null;
  }).filter(Boolean);
  const p = cur.page;
  return `Dola page: ${p ? `${p.how}, logged in ${p.isLogin}, id ${p.sec || p.userId ? 'yes' : 'no'}, name ${p.name ? 'yes' : 'no'}, login button ${p.loginButton}${p.keys ? `, answer has: ${p.keys}` : ''}` : 'no Dola tab answered'}` +
    ` · tells accounts apart by: ${cur.ids.map((x) => x.split(':')[0]).join(', ') || 'nothing'}` +
    ` · cookies: ${cur.cookies.map((c) => c.name).join(', ') || 'none'}${toks.length ? ` · tokens: ${toks.join(' ')}` : ''}`;
}

// Older versions saved a cookie hash that changed all the time; work the user id out of
// each saved login instead.
async function upgradeAccounts() {
  let changed = false;
  for (const a of accounts) {
    if (a.ids && a.ids.length) continue;
    const saved = (await chrome.storage.local.get(acctKey(a.id)))[acctKey(a.id)] || [];
    const idt = identityOf(saved);
    a.ids = idt.ids.filter((x) => !/^(sessionid|sid_tt|uid_tt):/.test(x));
    if (!a.ids.length) a.ids = idt.ids;
    a.hint = idt.hint;
    changed = true;
  }
  if (changed) await saveAccounts();
}

// Keeps an account's saved login up to date (Dola renews its tokens now and then).
// Only call it right after whoIsOnDola() said Dola is logged in as a.
let switching = 0;
async function refreshSaved(a) {
  if (switching || !a) return;
  const cookies = await captureCookies();
  const ids = identityOf(cookies).ids.filter((x) => !SESSION_ID.test(x));
  const mine = (a.ids || []).filter((x) => idKind(x) === 1 && !SESSION_ID.test(x));
  if (ids.length && mine.length && !sameUser(a, ids)) return; // cookies belong to someone else
  if (cookies.length) await chrome.storage.local.set({ [acctKey(a.id)]: cookies });
}

// Is Dola logged in as account a? (An older saved account without Dola's user number
// takes on the ids Dola shows now.)
function isOn(on, a) {
  if (on.state === 'known') return on.account === a;
  if (on.state === 'unknown' && !(a.ids || []).some((x) => PAGE_ID.test(x))) { adoptIds(a, on.cur); return true; }
  return on.state === 'cantTell'; // no way to check: go ahead
}
const dolaWarning = async () => (workTabs.dola ? safeCall(workTabs.dola, 'dolaState', S.dola) : null);

// Logs Dola in as account a: with its saved login first, then (if that no longer works and
// the account has a Google account set) with "Continue with Google". False = not possible now.
async function switchTo(a, { show = false } = {}) {
  let on = null, why = '', menuFailed = true;
  if (a.inDolaMenu) {
    const r = await switchViaMenu(a, show);
    menuFailed = !!r.menuFailed;
    if (r.on && isOn(r.on, a)) { await keepLogin(a); return switched(a, r.on, r.already ? '' : " (with Dola's account menu)"); }
    if (r.on && r.on.state === 'none') {
      const st = await dolaWarning();
      if (st && st.highDemand) { markResting(a, st.highDemand); return notSwitched(); }
    }
    why = r.why || `Dola's account menu opened ${r.on && r.on.account ? r.on.account.label : 'another account'}${r.on ? whoText(r.on) : ''}`;
    log(`${a.label}: ${why}.`);
  }
  const saved = (await chrome.storage.local.get(acctKey(a.id)))[acctKey(a.id)];
  // (a saved login replaces all of Dola's logins in this browser: only when Dola's menu can't be used)
  if (saved && saved.length && menuFailed) {
    switching++;
    try {
      await restoreCookies(saved);
      whoCache = null;
      const tabs = await chrome.tabs.query({ url: DOLA_TAB_URLS });
      await Promise.all(tabs.map((t) => { const done = waitTabComplete(t.id, 30000); chrome.tabs.reload(t.id).catch(() => {}); return done; }));
    } finally { setTimeout(() => { switching--; }, 4000); }
    on = await whoIsOnDola({ open: true, fresh: true });
    if (isOn(on, a)) return switched(a, on, '');
    if (on.state === 'none') {
      const st = await dolaWarning();
      if (st && st.highDemand) { markResting(a, st.highDemand); return notSwitched(); }
      why = "Dola didn't accept the saved login (it shows logged out)";
    } else {
      why = `the saved login opened ${on.account ? on.account.label : 'another account'}${whoText(on)}`;
    }
    log(`${a.label}: ${why}.`);
  } else if (!why) why = 'no saved login';
  if (a.google && settings.googleLogin) {
    log(`${a.label}: logging in again with Google (${a.google})…`);
    const g = await googleFlow({ email: a.google, show });
    if (g.result === 'ok') {
      on = await whoIsOnDola({ open: true, fresh: true });
      if (isOn(on, a)) {
        await keepLogin(a);
        a.inDolaMenu = true;
        a.loginNote = '';
        if (a.status === 'expired') a.status = 'ok';
        addUsage({ event: 'logged in with Google', account: a.label, note: a.google });
        return switched(a, on, ' (logged in with Google)');
      }
      why = `Google account ${a.google} opened ${on.account ? on.account.label : on.state === 'none' ? 'nothing (Dola still logged out)' : 'a different Dola account'}${whoText(on)}`;
    } else if (g.result === 'highdemand') { markResting(a, g.text); return notSwitched(); }
    else {
      why = `couldn't log in with Google: ${g.text}`;
      if (g.result === 'needsyou' && g.tabId) a.googleTab = g.tabId;
    }
  }
  markExpired(a, why);
  return notSwitched();
}
// Switches with Dola's own account menu (the button at the bottom of Dola's sidebar).
async function switchViaMenu(a, show) {
  const tabId = await dolaTabToAsk(true);
  if (!tabId) return { menuFailed: true, why: 'no Dola tab' };
  if (show) showTab(tabId);
  const r = await safeCall(tabId, 'dolaSwitchAccount', S.dola, a.dolaName || a.label);
  if (!r) return { menuFailed: true, why: "the Dola tab didn't answer" };
  if (!r.clicked) return { menuFailed: !!r.menuFailed, why: r.why };
  if (!r.already) {
    switching++;
    try {
      await sleep(1500);
      await waitLoaded(tabId, S.dola.url, 30000);
      for (const t of await chrome.tabs.query({ url: DOLA_TAB_URLS })) if (t.id !== tabId) chrome.tabs.reload(t.id).catch(() => {});
    } finally { setTimeout(() => { switching--; }, 4000); }
  }
  whoCache = null;
  let on = await whoIsOnDola({ open: true, fresh: true });
  if (!(on.state === 'known' && on.account === a)) { await sleep(3000); on = await whoIsOnDola({ open: true, fresh: true }); }
  return { on, already: !!r.already };
}
// A copy of the login, in case Dola's menu ever loses the account.
async function keepLogin(a) {
  try { await chrome.storage.local.set({ [acctKey(a.id)]: await captureCookies() }); a.hasLogin = true; } catch { /* keep going */ }
}
async function switched(a, on, how) {
  currentAccountId = a.id;
  clearNeedsYou('a:' + a.id, 'g:' + (a.google || ''));
  log(`Dola account switched to ${a.label}${how}${whoText(on)}`);
  addUsage({ event: 'switched to', account: a.label });
  await saveAccounts();
  renderAccounts();
  refreshNow();
  return true;
}
async function notSwitched() {
  const on = await whoIsOnDola({ fresh: true }).catch(() => null);
  if (!on || on.state !== 'known') currentAccountId = null;
  await saveAccounts();
  renderAccounts();
  refreshNow();
  return false;
}

// ---- logging in with Google
// Uses Dola's own "Continue with Google" button. On Google's "Choose an account" page it
// clicks the account (and presses Google's Continue to sign in to Dola). It never types a
// password or code: when Google asks for one, a person has to do that step.
// result: ok | highdemand | needsyou | failed | list (with listOnly: Google's accounts)
const GOOGLE_PAGE = /^https:\/\/accounts\.google\.com\//;
const DOLA_PAGE = /^https:\/\/(www\.)?dola\.com\//;
async function googleFlow({ email = '', listOnly = false, show = false } = {}) {
  email = String(email || '').trim().toLowerCase();
  const stopCheck = () => { if (running) checkStop(); };
  switching++;
  whoCache = null;
  try {
    // Logged in already? Then Dola's own "Add Account" opens its login box, and the accounts
    // already logged in on this browser stay in Dola's menu.
    const tabId = await openWork('dola', 'https://www.dola.com/chat/', show);
    const start = await safeCall(tabId, 'dolaStartGoogle', S.dola);
    if (!start || !start.clicked) {
      const st = await safeCall(tabId, 'dolaState', S.dola);
      if (st && st.highDemand) return { result: 'highdemand', text: st.highDemand, tabId };
      return { result: 'failed', text: `Dola's "Continue with Google" button didn't appear${start && start.why ? ` (${start.why})` : ''}`, tabId };
    }
    const t0 = Date.now();
    let onGoogle = false, picks = 0, pickedAt = 0, presses = 0, pressedAt = 0, backAt = 0;
    while (Date.now() - t0 < 120000) {
      stopCheck();
      await sleep(800);
      let t;
      try { t = await chrome.tabs.get(tabId); } catch { return { result: 'failed', text: 'the Dola tab was closed' }; }
      const url = t.url || t.pendingUrl || '';
      if (DOLA_PAGE.test(url)) {
        if (!onGoogle) {
          if (Date.now() - t0 > 25000) return { result: 'failed', text: "Dola didn't open Google's sign-in page", tabId };
          continue;
        }
        if (t.status !== 'complete' || /\/auth\//.test(url)) continue;
        if (!backAt) { backAt = Date.now(); continue; }
        if (Date.now() - backAt < 2500) continue;
        const st = await safeCall(tabId, 'dolaState', S.dola);
        if (!st) continue;
        if (st.highDemand) return { result: 'highdemand', text: st.highDemand, tabId };
        if (st.loggedOut && Date.now() - backAt < 9000) continue;
        if (st.loggedOut) return { result: 'failed', text: 'Dola still shows logged out after Google', tabId };
        return { result: 'ok', tabId };
      }
      if (!GOOGLE_PAGE.test(url)) continue;
      onGoogle = true;
      backAt = 0;
      if (t.status !== 'complete') continue;
      const g = await safeCall(tabId, 'googleState', S.google);
      if (!g) continue;
      if (g.kind === 'chooser') {
        if (listOnly) return { result: 'list', accounts: g.accounts, tabId };
        if (Date.now() - pickedAt < 8000) continue; // Google is still moving on
        const it = g.accounts.find((x) => x.email === email);
        if (!it) {
          return { result: 'needsyou', tabId, text: `${email} isn't in Google's account list in this Chrome` +
            ` (it shows ${g.accounts.map((x) => x.email).join(', ') || 'none'}). Add it on that Google page first` };
        }
        if (picks >= 2) return { result: 'needsyou', tabId, text: `clicking ${email} on Google's "Choose an account" page didn't work` };
        await safeCall(tabId, 'googlePick', S.google, email);
        picks++;
        pickedAt = Date.now();
        continue;
      }
      if (listOnly && g.kind !== 'other') {
        return { result: 'needsyou', tabId, text: "Google shows a sign-in page instead of a list of accounts, so no Google account is signed in to this Chrome yet" };
      }
      if (g.kind === 'continue' && /dola/i.test(g.text) && presses < 3) {
        if (Date.now() - pressedAt < 6000) continue;
        await safeCall(tabId, 'googleContinue', S.google);
        presses++;
        pressedAt = Date.now();
        continue;
      }
      if (g.kind !== 'other') {
        const who = email || 'the account';
        const quote = g.heading ? ` ("${g.heading}")` : '';
        return { result: 'needsyou', hurdle: g.kind, tabId, text: g.kind === 'password' ? `Google wants the password for ${who} (that Google account is signed out in this Chrome)`
          : g.kind === 'check' ? `Google wants to verify it's you with ${g.hurdle}${quote}`
          : g.kind === 'blocked' ? `Google won't sign ${who} in right now${quote}`
          : g.kind === 'email' ? `Google is asking which account to sign in with`
          : `Google is waiting for a click on its page${quote || ` (${g.text.slice(0, 80)})`}` };
      }
    }
    return { result: 'failed', text: 'Google sign-in took too long' };
  } finally { setTimeout(() => { switching--; }, 4000); }
}

function pickNext(cur, ok = usable) {
  const start = cur ? accounts.indexOf(cur) + 1 : 0;
  for (let i = 0; i < accounts.length; i++) {
    const a = accounts[(start + i) % accounts.length];
    if (a !== cur && ok(a)) return a;
  }
  return null;
}

// ---- account UI
// Runs a button action and shows any error instead of failing silently.
const guarded = (fn) => async (...a) => {
  try { await fn(...a); }
  catch (e) { const m = (e && e.message) || String(e); log('Error: ' + m); alert(m); }
};
const canTouchAccounts = () => {
  if (running && !userWaiter) { alert('Wait until the run pauses or stops before changing Dola accounts.'); return false; }
  return true;
};

async function saveCurrentLogin(target) {
  if (!canTouchAccounts()) return;
  log(target ? `Updating the saved login for ${target.label}…` : 'Reading the Dola login in this Chrome profile…');
  const cur = await currentIdentity({ open: true, fresh: true });
  const cookies = cur.cookies;
  log(`Checked with Dola: ${whoDetails(cur)}`);
  if (!cur.ids.length) {
    alert(cur.loggedIn === false
      ? 'Dola is logged out in this Chrome profile. Log in on dola.com first (in this same Chrome window), then click this again.'
      : "Couldn't tell which Dola account is logged in. Reload the Dola tab, make sure you're logged in, then try again. If it keeps happening, send the Log text to whoever set this up.");
    return;
  }
  const who = whoText(cur);
  if (target && target.ids && target.ids.length && !sameUser(target, cur.ids) &&
      !confirm(`Dola is logged in as a different account${who} than the one saved as "${target.label}". Replace it with this one?`)) return;
  const dup = accounts.find((a) => a !== target && sameUser(a, cur.ids));
  if (dup) { alert(`This Dola login${who} is already saved as "${dup.label}".`); return; }
  let a = target;
  if (!a) {
    const name = prompt('Name for this Dola account:', cur.name || `Dola account ${accounts.length + 1}`);
    if (!name || !name.trim()) return;
    a = { id: crypto.randomUUID(), label: name.trim(), createdAt: Date.now(), status: 'ok', day: dayKey(),
      videosToday: 0, creditsToday: 0, totalVideos: 0, totalCredits: 0, lastBalance: null, lastUsedAt: null };
    accounts.push(a);
  }
  await chrome.storage.local.set({ [acctKey(a.id)]: cookies });
  a.ids = [];
  adoptIds(a, cur);
  a.inDolaMenu = true;
  if (cur.name) a.dolaName = cur.name;
  delete a.sig;
  a.hasLogin = true;
  if (a.status === 'expired') a.status = 'ok';
  currentAccountId = a.id;
  log(`${target ? 'Updated the login for' : 'Saved Dola account'} ${a.label}${who}`);
  addUsage({ event: target ? 'login updated' : 'account added', account: a.label });
  await saveAccounts();
  renderAccounts();
  refreshNow();
}

// Reads the accounts listed in Dola's own account menu and adds the ones ticked. Each is
// switched to once with Dola's menu, to check it works and learn who it is.
async function addFromDola() {
  if (!canTouchAccounts()) return;
  const tabId = await dolaTabToAsk(true);
  showTab(tabId);
  log("Reading the accounts in Dola's own account menu…");
  const m = await callPage(tabId, 'dolaAccountsMenu', S.dola);
  if (!m.ok) {
    const msg = `Couldn't read Dola's account menu: ${m.why}.`;
    log(`${msg} (Dola shows: ${(m.seen || []).join(' | ') || 'nothing'})`);
    alert(`${msg} Make sure Dola is logged in on the Dola tab, then try again. If it keeps happening, send the Log text.`);
    focusPanel();
    return;
  }
  log(`Dola's account menu lists: ${m.names.join(', ')}${m.current ? ` (logged in now: ${m.current})` : ''}`);
  const picked = await pickFromList("Accounts in Dola's account menu.",
    "Tick the ones to use. The tool switches to each one once with Dola's own menu, to check it and save it, then goes back.",
    m.names.map((n) => {
      const have = accounts.find((a) => sameName(a, n));
      return { value: n, note: have ? `already saved${have.label !== n ? ` as ${have.label}` : ''}` : normName(n) === normName(m.current) ? 'logged in now' : '', checked: !have };
    }), "Dola's menu lists no accounts.");
  if (!picked || !picked.length) { log('No accounts added.'); return; }
  const done = [];
  for (const n of picked) {
    let a = accounts.find((x) => sameName(x, n));
    if (!a) {
      a = newAccount(n);
      a.ids = ['pname:' + n];
      accounts.push(a);
      addUsage({ event: 'account added', account: n, note: "from Dola's account menu" });
    }
    a.dolaName = n;
    a.inDolaMenu = true;
    if (a.status === 'expired') a.status = 'ok';
    await saveAccounts();
    renderAccounts();
    log(`Checking ${n}…`);
    const ok = await switchTo(a, { show: true });
    done.push(ok ? n : `${n} (couldn't switch to it, see above)`);
  }
  const back = m.current && accounts.find((x) => sameName(x, m.current));
  if (back && currentAccountId !== back.id) await switchTo(back);
  log(`Added from Dola's account menu: ${done.join(', ')}`);
  refreshNow();
}

// Opens Dola's own "Add Account" login box (the accounts already logged in stay in Dola's menu).
async function addAnotherAccount() {
  if (!canTouchAccounts()) return;
  const tabId = await dolaTabToAsk(true);
  showTab(tabId);
  const st = await safeCall(tabId, 'dolaState', S.dola);
  if (st && st.loggedOut) {
    log('Log in to the account on the Dola tab, then click "Add accounts from Dola" here.');
    return;
  }
  const r = await safeCall(tabId, 'dolaOpenAddAccount', S.dola);
  log(r && r.ok ? "Dola's login box is open on the Dola tab. Log in to the next account there, then click \"Add accounts from Dola\" here."
    : `Couldn't open Dola's "Add Account" (${r ? r.why : 'no answer'}). On the Dola tab, open your account menu (bottom left) → More Accounts → Add Account, log in, then click "Add accounts from Dola" here.`);
}

// Lists the Google accounts signed in to this Chrome (Google's "Choose an account" page)
// and adds the ones picked: each is logged in to Dola with "Continue with Google" and saved.
async function addFromGoogle() {
  if (!canTouchAccounts()) return;
  const on = await whoIsOnDola({ open: true, fresh: true });
  if ((on.state === 'unknown' || on.state === 'cantTell') &&
      !confirm(`The account logged in to Dola right now${whoText(on)} isn't saved. Adding Google accounts signs it out of this browser. Continue?`)) return;
  if (on.state === 'known' && on.account) await refreshSaved(on.account);
  log("Opening Google's list of accounts through Dola's \"Continue with Google\"…");
  const g = await googleFlow({ listOnly: true, show: true });
  if (g.result !== 'list') {
    if (g.tabId) showTab(g.tabId);
    const m = g.result === 'highdemand' ? `Dola says: "${g.text}". Try again in a few minutes.` : `Couldn't get Google's account list: ${g.text}.`;
    log(m); alert(m);
    refreshNow();
    return;
  }
  const picked = await pickGoogleAccounts(g.accounts);
  if (!picked || !picked.length) { log('No Google accounts added.'); return restoreAfter(on); }
  const added = [], skipped = [];
  for (const email of picked) {
    log(`Logging in to Dola with ${email}…`);
    const r = await googleFlow({ email, show: true });
    if (r.result !== 'ok') {
      const why = r.result === 'highdemand' ? `Dola says "${r.text}" (try again later)` : r.text;
      log(`${email}: skipped. ${why}.`);
      skipped.push({ email, why });
      if (r.result === 'needsyou') noteNeedsYou('g:' + email, googleWho(email), why);
      continue;
    }
    clearNeedsYou('g:' + email);
    const cur = await currentIdentity({ open: true, fresh: true });
    if (!cur.ids.length) { log(`${email}: Dola is logged in but couldn't tell which account (${whoDetails(cur)})`); continue; }
    let a = matchAccount(cur);
    if (!a) {
      a = { id: crypto.randomUUID(), label: cur.name || email.split('@')[0], createdAt: Date.now(), status: 'ok', day: dayKey(),
        videosToday: 0, creditsToday: 0, totalVideos: 0, totalCredits: 0, lastBalance: null, lastUsedAt: null, ids: [] };
      accounts.push(a);
      addUsage({ event: 'account added', account: a.label, note: email });
    }
    a.google = email;
    a.inDolaMenu = true;
    if (cur.name) a.dolaName = cur.name;
    await chrome.storage.local.set({ [acctKey(a.id)]: cur.cookies });
    adoptIds(a, cur);
    a.hasLogin = true;
    a.loginNote = '';
    if (a.status === 'expired') a.status = 'ok';
    currentAccountId = a.id;
    added.push(`${a.label} (${email})`);
    await saveAccounts();
    renderAccounts();
  }
  log(added.length ? `Added with Google: ${added.join(', ')}` : 'No Google accounts added.');
  if (skipped.length) {
    // leave Dola on its own page, not on Google's check
    if (workTabs.dola) await openWork('dola', S.dola.url, false).catch(() => {});
    const list = skipped.map((s) => `• ${googleWho(s.email)}: ${s.why}`).join('\n');
    log(`Skipped, need you: ${skipped.map((s) => `${s.email} (${s.why})`).join('; ')}`);
    notify('Some Google accounts need you', skipped.map((s) => s.email).join(', '));
    showPane('accounts');
    focusPanel();
    alert(`${added.length} account(s) added. These were skipped because Google wants a person:\n\n${list}\n\n` +
      'For each one: sign in to that Google account yourself in this Chrome (on google.com, click your picture → Add another account) and finish Google\'s check there. Then click "Add Google accounts" again.');
  }
  refreshNow();
}
async function restoreAfter(on) {
  if (on && on.state === 'known' && on.account) await switchTo(on.account);
  else refreshNow();
}
// Shows Google's accounts with tick boxes in the Accounts tab. Resolves with the ticked emails.
function pickGoogleAccounts(list) {
  return pickFromList('Google accounts in this Chrome.', 'Tick the ones to add as Dola accounts. Each one is logged in to Dola with "Continue with Google" and saved.',
    list.map((g) => {
      const have = accounts.find((a) => a.google === g.email);
      return { value: g.email, note: have ? `already saved as ${have.label}` : g.signedOut ? 'signed out of Google: it will ask for the password' : '', checked: !have };
    }), "Google's list is empty.");
}
// A list with tick boxes in the Accounts tab. Resolves with the ticked values (null = Cancel).
function pickFromList(title, help, items, empty) {
  showPane('accounts');
  focusPanel();
  const box = $('gPick'), ul = box.querySelector('.glist');
  $('gPickTitle').textContent = title;
  $('gPickHelp').textContent = help;
  ul.textContent = '';
  for (const it of items) {
    const li = document.createElement('label');
    li.className = 'chk';
    li.innerHTML = '<input type="checkbox"> <span class="em"></span> <span class="muted small"></span>';
    li.querySelector('input').value = it.value;
    li.querySelector('input').checked = !!it.checked;
    li.querySelector('.em').textContent = it.value;
    li.querySelector('.muted').textContent = it.note || '';
    ul.appendChild(li);
  }
  if (!items.length) ul.textContent = empty;
  box.hidden = false;
  box.scrollIntoView({ block: 'nearest' });
  return new Promise((resolve) => {
    const done = (v) => { box.hidden = true; $('gAdd').onclick = $('gCancel').onclick = null; resolve(v); };
    $('gAdd').onclick = () => done([...ul.querySelectorAll('input:checked')].map((i) => i.value));
    $('gCancel').onclick = () => done(null);
  });
}

// Logs in to every saved account once (saved login, else Google) and reports which work.
async function checkAccounts() {
  if (!canTouchAccounts()) return;
  if (!accounts.length) { alert('No saved accounts yet.'); return; }
  const start = await whoIsOnDola({ open: true, fresh: true });
  if ((start.state === 'unknown' || start.state === 'cantTell') &&
      !confirm(`The account logged in to Dola right now${whoText(start)} isn't saved. Checking signs it out of this browser. Continue?`)) return;
  if (start.state === 'known' && start.account) await refreshSaved(start.account);
  $('acctCheck').disabled = true;
  const out = [];
  try {
    for (const a of accounts) {
      log(`Checking ${a.label}…`);
      if (resting(a)) a.restUntil = 0; // the check itself shows whether Dola lets it in again
      if (a.status === 'expired') a.status = 'ok';
      const ok = await switchTo(a);
      let bal = null;
      if (ok) {
        bal = await safeCall(workTabs.dola, 'dolaCredits', S.dola);
        if (bal && bal.balance != null) noteBalance(a, bal.balance);
      }
      out.push(`${a.label}: ${ok ? `logs in${bal && bal.balance != null ? `, Dola shows ${bal.balance} credits` : ''}${a.status === 'out' ? ' (marked out of credits today)' : ''}`
        : resting(a) ? `high demand, resting until ${fmtClock(new Date(a.restUntil))}` : `needs you (${a.loginNote || 'log in again'})`}`);
      await saveAccounts();
      renderAccounts();
    }
  } finally { $('acctCheck').disabled = false; }
  if (start.state === 'known' && start.account && currentAccountId !== start.account.id && usable(start.account)) await switchTo(start.account);
  log('Account check: ' + out.join(' · '));
  refreshNow();
}

function setGoogle(a) {
  const v = prompt(`Google account (email) that ${a.label} logs in to Dola with.\nThe tool uses it to log back in by itself when the saved login stops working. Leave empty for none.`, a.google || '');
  if (v === null) return;
  const e = v.trim().toLowerCase();
  if (e && !/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e)) { alert('That doesn\'t look like an email address.'); return; }
  a.google = e;
  if (e && a.status === 'expired') a.loginNote = '';
  saveAccounts();
  renderAccounts();
}

async function manualSwitch(a) {
  if (!canTouchAccounts()) return;
  const on = await whoIsOnDola({ open: true, fresh: true });
  if (on.state === 'known' && on.account === a) { log(`Dola is already logged in as ${a.label}`); return; }
  if ((on.state === 'unknown' || on.state === 'cantTell') &&
      !confirm(`The account logged in to Dola right now${whoText(on)} isn't saved. Switching signs it out of this browser. Continue?`)) return;
  if (on.state === 'known' && on.account) await refreshSaved(on.account);
  if (a.status === 'expired') a.status = 'ok'; // the user asked for it: try again
  await switchTo(a, { show: true });
}

let nowState = null;
async function refreshNow() {
  if (!cookiesReady()) {
    $('acctBlocked').hidden = false;
    $('acctNow').textContent = '';
    renderAccounts();
    return;
  }
  $('acctBlocked').hidden = true;
  try { nowState = await whoIsOnDola({ fresh: true }); }
  catch (e) { log('Error checking the Dola login: ' + e.message); return; }
  const el = $('acctNow');
  const who = whoText(nowState);
  el.textContent = nowState.state === 'known' ? `Dola is logged in as: ${nowState.account.label}${who}` :
    nowState.state === 'unknown' ? `Dola is logged in to an account that isn't saved yet${who}. Click "Save current Dola login" to add it.` :
    nowState.state === 'cantTell' ? 'Open dola.com in this window (or reload it) to see which Dola account is logged in.' :
    'Dola is logged out in this Chrome profile.';
  if (nowState.state === 'known') {
    if (currentAccountId !== nowState.account.id) { currentAccountId = nowState.account.id; saveAccounts(); }
    refreshSaved(nowState.account).catch(() => {});
  }
  renderAccounts();
}

function renderAccounts() {
  renderNeeds();
  const tb = $('accts').querySelector('tbody');
  tb.textContent = '';
  $('acctEmpty').hidden = accounts.length > 0;
  $('acctWrap').hidden = !accounts.length;
  const usableCount = accounts.filter(usable).length;
  $('acctCount').textContent = accounts.length ? `(${usableCount}/${accounts.length})` : '';
  $('acctCount').title = `${usableCount} of ${accounts.length} saved accounts have credits`;
  accounts.forEach((a, i) => {
    rollDay(a);
    const live = nowState && nowState.state === 'known' && nowState.account === a;
    const [cls, text] = a.status === 'out' ? ['failed', `Out · refreshes ${fmtClock(nextReset())}`]
      : a.status === 'expired' ? ['skipped', 'Log in again']
      : resting(a) ? ['sent', `High demand · back ${fmtClock(new Date(a.restUntil))}`] : ['done', 'Has credits'];
    const r = remaining(a);
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="num">${i + 1}</td>
      <td class="t-aname"><input class="aname" maxlength="40"><div class="note who"><span class="hint"></span><span class="live"></span></div><div class="note gacct"></div></td>
      <td class="t-pill"><span class="pill ${cls}"></span></td>
      <td class="n" data-label="Videos today"></td><td class="n" data-label="Credits today"></td><td class="n" data-label="Total videos"></td>
      <td class="n" data-label="Total credits"></td><td class="n" data-label="Dola balance"></td><td class="n small" data-label="Last used"></td>
      <td class="acts"><button class="btn small sw">Switch to</button><button class="btn small upd" title="Save the login that's in Dola right now into this account">Update login</button><button class="btn small gset" title="The Google account this Dola account logs in with">Google…</button><button class="btn small tog"></button><button class="icon del" title="Remove account">✕</button></td>`;
    const name = tr.querySelector('.aname');
    name.value = a.label;
    name.addEventListener('change', () => { a.label = name.value.trim() || a.label; saveAccounts(); refreshNow(); });
    tr.querySelector('.hint').textContent = a.dolaName ? `Dola: ${a.dolaName}` : a.hint ? `Dola user …${a.hint}` : 'not checked with Dola yet';
    tr.querySelector('.live').textContent = live ? `${a.hint ? ' · ' : ''}● logged in now` : '';
    tr.querySelector('.pill').textContent = text;
    tr.querySelector('.pill').title = a.status === 'expired' ? (a.loginNote || '') : resting(a) ? (a.restWhy || '') : '';
    tr.querySelector('.gacct').textContent = a.google ? `Google: ${a.google}` : 'Google: not set';
    tr.querySelector('.gset').addEventListener('click', () => setGoogle(a));
    const cells = tr.querySelectorAll('td.n');
    cells[0].textContent = r !== null && settings.videosPerDay > 0 ? `${a.videosToday} / ${settings.videosPerDay}` : String(a.videosToday);
    cells[1].textContent = a.creditsToday ? String(a.creditsToday) : '—';
    cells[2].textContent = String(a.totalVideos);
    cells[3].textContent = a.totalCredits ? String(a.totalCredits) : '—';
    cells[4].textContent = a.lastBalance != null ? String(a.lastBalance) : '—';
    cells[5].textContent = a.lastUsedAt ? new Date(a.lastUsedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
    const sw = tr.querySelector('.sw');
    sw.disabled = live;
    sw.addEventListener('click', guarded(() => manualSwitch(a)));
    tr.querySelector('.upd').addEventListener('click', guarded(() => saveCurrentLogin(a)));
    const tog = tr.querySelector('.tog');
    tog.textContent = a.status === 'ok' ? 'Mark out' : 'Mark has credits';
    tog.addEventListener('click', () => {
      if (a.status === 'ok') markOut(a, 'marked by hand');
      else { a.status = 'ok'; addUsage({ event: 'marked as having credits', account: a.label }); renderAccounts(); }
      saveAccounts();
    });
    tr.querySelector('.del').addEventListener('click', guarded(async () => {
      if (!canTouchAccounts()) return;
      if (!confirm(`Remove ${a.label} from the list? Its saved login is deleted here (the Dola account itself isn't touched).`)) return;
      accounts = accounts.filter((x) => x !== a);
      if (currentAccountId === a.id) currentAccountId = null;
      await chrome.storage.local.remove(acctKey(a.id));
      await saveAccounts();
      refreshNow();
    }));
    tb.appendChild(tr);
  });
}

function renderUsage() {
  const tb = $('usage').querySelector('tbody');
  tb.textContent = '';
  const rows = usageLog.slice(-150).reverse();
  $('usageCount').textContent = usageLog.length ? `(${usageLog.length})` : '';
  for (const u of rows) {
    const tr = document.createElement('tr');
    for (const v of [new Date(u.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
      u.account, u.scene, u.event, u.credits ?? '', u.balance ?? '', u.note]) {
      const td = document.createElement('td');
      td.textContent = v == null ? '' : String(v);
      tr.appendChild(td);
    }
    tb.appendChild(tr);
  }
}

function exportUsage() {
  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const lines = ['time,account,scene,event,credits,dola_balance,note',
    ...usageLog.map((u) => [new Date(u.ts).toLocaleString(), u.account, u.scene, u.event, u.credits, u.balance, u.note].map(esc).join(','))];
  const url = URL.createObjectURL(new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv' }));
  chrome.downloads.download({ url, filename: `${folder()}/dola-usage.csv`, conflictAction: 'uniquify', saveAs: true })
    .finally(() => setTimeout(() => URL.revokeObjectURL(url), 60000));
}

// ============================================================== the pipeline
async function ensureReady(tabId, fn, sel, site, lane, reopen) {
  for (;;) {
    checkStop();
    let r = null;
    for (let i = 0; i < 4 && !r; i++) { // the page may still be loading: try a few times
      try { r = await callPage(tabId, fn, sel, 30000); }
      catch { await sleep(2000); }
    }
    r = r || { ready: false, loggedOut: false, blocked: true };
    if (r.ready && !r.loggedOut) return tabId;
    await needUser(r.loggedOut
      ? `${site} looks logged out. Log in on the ${site} tab, then press Continue.`
      : `${site}'s message box didn't appear. Finish any login or check on the ${site} tab, then press Continue.`, tabId, lane);
    tabId = await reopen();
  }
}

async function waitLoop({ tabId, lane, j, poll, timeoutMs, waitingText, noResultMsg, timeoutMsg }) {
  const t0 = Date.now();
  let deadline = t0 + timeoutMs;
  let errors = 0;
  for (;;) {
    checkStop();
    overlay(tabId, `${label(j)}: ${waitingText} (${fmt(Date.now() - t0)})`);
    let r;
    try { r = await poll(); errors = 0; }
    catch (e) {
      if (!(await tabExists(tabId))) throw new StepFailed('The tab was closed');
      if (++errors > 8) throw e;
      await sleep(2000);
      continue;
    }
    if (r.status === 'done') return r;
    if (r.progress) setJob(j, null, `${waitingText} ${r.progress}`);
    if (r.status === 'nocredits') throw new OutOfCredits(r.text);
    if (r.status === 'refused') throw new StepFailed(`Dola declined this prompt: ${r.text.slice(0, 160)}`);
    if (r.status === 'failed') {
      await needUser(`Dola reported a problem: "${r.text.slice(0, 120)}". Press Continue to try this scene again, or Skip scene.`, tabId, lane);
      throw new RetryVideo('retry', false);
    }
    if (r.status === 'noresult') await needUser(noResultMsg(r), tabId, lane);
    else if (Date.now() > deadline) {
      await needUser(timeoutMsg, tabId, lane);
      deadline = Date.now() + 10 * 60000;
    }
  }
}

// ============================================================== ChatGPT setup
// Optional: before the images, a new ChatGPT chat gets the reference image(s) with the
// first setup prompt, then each further setup prompt once ChatGPT has answered the one
// before. Every image prompt is then sent in that same chat, so ChatGPT keeps the
// reference in mind. The chat is reused on later runs while the setup stays the same.
let cgSetup = { on: false, images: [], prompts: [''] }; // images: [{ name, dataURL }]
let cgChat = null; // { url, sig, at }: the chat the setup ran in
const DEFAULT_SETUP_PROMPT = 'This is my reference image. Use it for every image I ask for in this chat: keep the same character and look. Reply "Ready" and wait for my first image prompt.';

async function loadSetup() {
  const d = await chrome.storage.local.get(['cgSetup', 'cgChat']);
  cgSetup = { on: false, images: [], prompts: [''], ...(d.cgSetup || {}) };
  if (!cgSetup.prompts.length) cgSetup.prompts = [''];
  cgChat = d.cgChat || null;
}
const setupPrompts = () => {
  const p = cgSetup.prompts.map((x) => String(x || '').trim()).filter(Boolean);
  return p.length ? p : (cgSetup.images.length ? [DEFAULT_SETUP_PROMPT] : []);
};
const setupActive = () => cgSetup.on && setupPrompts().length > 0;
function setupSig() {
  const s = JSON.stringify([setupPrompts(), cgSetup.images.map((i) => i.dataURL)]);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36) + ':' + s.length;
}
let setupSaveTimer = null;
function saveSetup(now = false) {
  clearTimeout(setupSaveTimer);
  const go = () => chrome.storage.local.set({ cgSetup });
  if (now) go(); else setupSaveTimer = setTimeout(go, 400);
  renderSetupSummary();
}
function renderSetupSummary() {
  const n = cgSetup.images.length, p = setupPrompts().length;
  $('setupSum').textContent = !cgSetup.on ? 'off' : !p ? 'on, but empty' :
    `on · ${n} image${n === 1 ? '' : 's'} · ${p} prompt${p === 1 ? '' : 's'}`;
  $('setupBox').classList.toggle('on', setupActive());
  const st = $('setupStatus');
  if (!setupActive()) st.textContent = 'When this is on, Start sends these first and makes every image in that chat.';
  else if (cgChat && cgChat.sig === setupSig()) {
    st.textContent = `Setup chat ready (${new Date(cgChat.at).toLocaleString()}). The next images go into it. `;
    const a = document.createElement('a');
    a.href = cgChat.url; a.target = '_blank'; a.textContent = 'Open it';
    st.appendChild(a);
  } else st.textContent = 'Not run yet with these settings: Start runs it first (or click "Run setup now").';
}
function renderSetup() {
  $('setupOn').checked = !!cgSetup.on;
  const imgs = $('setupImgs');
  imgs.textContent = '';
  cgSetup.images.forEach((im, i) => {
    const d = document.createElement('div');
    d.className = 'simg';
    const img = document.createElement('img');
    img.src = im.dataURL; img.alt = im.name; img.title = im.name;
    const x = document.createElement('button');
    x.className = 'btn small'; x.textContent = '✕'; x.title = 'Remove this image';
    x.addEventListener('click', () => { cgSetup.images.splice(i, 1); saveSetup(true); renderSetup(); });
    d.append(img, x);
    imgs.appendChild(d);
  });
  const list = $('setupPrompts');
  list.textContent = '';
  cgSetup.prompts.forEach((text, i) => {
    const row = document.createElement('div');
    row.className = 'sprompt';
    const lab = document.createElement('div');
    lab.className = 'small muted';
    lab.textContent = i === 0 ? 'Prompt 1: sent together with the reference image(s)'
      : `Prompt ${i + 1}: sent after ChatGPT has answered prompt ${i}`;
    const ta = document.createElement('textarea');
    ta.rows = i === 0 ? 4 : 3;
    ta.value = text;
    ta.placeholder = i === 0 ? DEFAULT_SETUP_PROMPT : 'Another instruction, for example the camera or style rules';
    ta.addEventListener('input', () => { cgSetup.prompts[i] = ta.value; saveSetup(); });
    row.append(lab, ta);
    if (i > 0) {
      const x = document.createElement('button');
      x.className = 'btn small'; x.textContent = 'Remove';
      x.addEventListener('click', () => { cgSetup.prompts.splice(i, 1); saveSetup(true); renderSetup(); });
      row.appendChild(x);
    }
    list.appendChild(row);
  });
  renderSetupSummary();
}

// Opens a saved chat in the ChatGPT work tab. Returns null if ChatGPT didn't open it.
async function openChat(url) {
  let id = workTabs.chatgpt;
  if (id && !(await tabExists(id))) id = null;
  if (id) {
    const t = await chrome.tabs.get(id);
    if (sameAddress(t.url, url)) { await chrome.tabs.update(id, { active: true }); return id; }
  }
  id = await openWork('chatgpt', url);
  await sleep(1500);
  const t = await chrome.tabs.get(id);
  return sameAddress(t.url, url) ? id : null;
}

// Waits for ChatGPT's answer to one setup prompt. If it can't tell after a few minutes,
// it asks, and Continue means "ChatGPT has answered, go on".
const SETUP_ASK_MS = 3 * 60000;
async function waitSetupAnswer(tabId, r, sentAt, i, total) {
  const t0 = Date.now();
  let errors = 0, told = false;
  for (;;) {
    checkStop();
    overlay(tabId, `ChatGPT setup: waiting for the answer to prompt ${i + 1} of ${total} (${fmt(Date.now() - t0)})`);
    let w;
    try { w = await callPage(tabId, 'cgWaitReply', S.chatgpt, r.turns, 8000, sentAt, r.textLen); errors = 0; }
    catch (e) {
      if (!(await tabExists(tabId))) throw new StepFailed('The ChatGPT tab was closed');
      if (++errors > 8) throw e;
      await sleep(2000);
      continue;
    }
    if (w.status === 'done') return w;
    if (!told && Date.now() - t0 > 60000) { told = true; log(`ChatGPT setup: still waiting for the answer to prompt ${i + 1} (${w.diag || 'no details'})`); }
    if (Date.now() - t0 > SETUP_ASK_MS) {
      await needUser(`The tool can't tell whether ChatGPT has finished answering setup prompt ${i + 1}. ` +
        `If ChatGPT has answered on the ChatGPT tab, press Continue to go on.`, tabId, 'image');
      return { status: 'done', reply: '', byYou: true };
    }
  }
}

// Runs the setup in a new chat and returns its tab.
async function runSetup() {
  const prompts = setupPrompts();
  const n = cgSetup.images.length;
  const who = { id: 'setup', name: 'ChatGPT setup' };
  log(`ChatGPT setup: new chat, ${n} reference image(s), ${prompts.length} prompt(s)…`);
  const reopen = () => openWork('chatgpt', S.chatgpt.url);
  let tabId = await ensureReady(await reopen(), 'cgReady', S.chatgpt, 'ChatGPT', 'image', reopen);
  if (n) {
    overlay(tabId, `ChatGPT setup: attaching ${n} reference image(s)…`);
    const a = await callPage(tabId, 'cgAttach', S.chatgpt, cgSetup.images, 90000);
    if (a.attached) log(`ChatGPT setup: reference image(s) attached`);
    else await needUser(`Couldn't attach the reference image in ChatGPT. Attach it yourself in the ChatGPT tab (the + button next to the message box), wait until it has uploaded, then press Continue.`, tabId, 'image');
  }
  for (let i = 0; i < prompts.length; i++) {
    checkStop();
    overlay(tabId, `ChatGPT setup: sending prompt ${i + 1} of ${prompts.length}…`);
    const sentAt = Date.now();
    const r = await callPage(tabId, 'cgSubmit', S.chatgpt, prompts[i], i === 0 && n ? 120000 : 15000);
    if (!r.sent) log(`ChatGPT setup: not sure ChatGPT got prompt ${i + 1}, watching for its answer anyway`);
    const w = await waitSetupAnswer(tabId, r, sentAt, i, prompts.length);
    log(`ChatGPT setup: prompt ${i + 1} ` + (w.byYou ? 'answered (you pressed Continue)' :
      `answered${w.reply ? `: "${w.reply.slice(0, 100)}${w.reply.length > 100 ? '…' : ''}"` : ''}`));
  }
  const t = await chrome.tabs.get(tabId);
  cgChat = { url: t.url, sig: setupSig(), at: Date.now() };
  await chrome.storage.local.set({ cgChat });
  renderSetupSummary();
  log(`ChatGPT setup done. The images are made in this chat: ${t.url}`);
  return tabId;
}

// The ChatGPT tab to send an image prompt in: a new chat, or the setup chat.
async function imageChat() {
  if (!setupActive()) {
    const reopen = () => openWork('chatgpt', S.chatgpt.url);
    return ensureReady(await reopen(), 'cgReady', S.chatgpt, 'ChatGPT', 'image', reopen);
  }
  if (cgChat && cgChat.url && cgChat.sig === setupSig()) {
    const url = cgChat.url;
    const id = await openChat(url);
    if (id) {
      const reopen = async () => (await openChat(url)) || openWork('chatgpt', url);
      return ensureReady(id, 'cgReady', S.chatgpt, 'ChatGPT', 'image', reopen);
    }
    log('The ChatGPT setup chat didn\'t open any more, so the setup runs again in a new chat.');
  }
  return runSetup();
}

// "Run setup now": runs it on its own, with Stop and "Needs you" working as in a run.
async function setupNow() {
  if (running) { log('Wait for the run to finish (or stop it) before running the setup.'); return; }
  if (!cgSetup.on) { cgSetup.on = true; saveSetup(true); renderSetup(); }
  if (!setupActive()) { alert('Add a reference image or a prompt first.'); return; }
  const release = await new Promise((resolve) => {
    navigator.locks.request('aivp-run', { ifAvailable: true }, (lock) => new Promise((done) => resolve(lock ? done : null)));
  });
  if (!release) { log('A run is going in another Chrome window. Stop it there first.'); return; }
  run = { total: 0, order: new Map(), me: null, release };
  running = true; stopRequested = false;
  setRunningUI(true);
  try { await foreground('image', runSetup); }
  catch (e) { if (!(e instanceof StopRun)) log('ChatGPT setup failed: ' + e.message); }
  finally {
    release(); running = false; setRunningUI(false); $('assist').hidden = true;
    for (const id of Object.values(workTabs)) overlay(id, null);
    updateTitle();
  }
}

async function doImage(j) {
  if (!(j.imagePrompt || '').trim()) throw new StepFailed('No image prompt (or click the image box to use your own)');
  setJob(j, 'image', 'Opening ChatGPT…');
  const { tabId, before, sentAt } = await foreground('image', async () => {
    const tabId = await imageChat();
    overlay(tabId, `${label(j)}: sending the image prompt…`);
    const sentAt = Date.now();
    const r = await callPage(tabId, 'cgSubmit', S.chatgpt, (settings.prefix || '') + j.imagePrompt.trim());
    if (!r.sent) log(`${j.name}: not sure ChatGPT got the prompt, watching for an image anyway`);
    return { tabId, before: r.before, sentAt };
  });
  setJob(j, 'image', 'ChatGPT is drawing…');
  log(`${j.name}: image prompt sent to ChatGPT`);
  const r = await waitLoop({
    tabId, lane: 'image', j, timeoutMs: settings.imageTimeoutMin * 60000,
    waitingText: 'waiting for the ChatGPT image',
    poll: () => callPage(tabId, 'cgWaitImage', S.chatgpt, before, sentAt, POLL_MS),
    noResultMsg: (x) => `ChatGPT answered without an image${x.reply ? `: "${x.reply.slice(0, 120)}…"` : ''}. Get it to make the image on the ChatGPT tab, then press Continue.`,
    timeoutMsg: 'Still no image from ChatGPT. Check the ChatGPT tab and press Continue once the image is fully shown.'
  });
  let data;
  try { data = await callPage(tabId, 'fetchDataURL', r.src); }
  catch (e) { log(`${j.name}: in-page image download failed (${e.message}), retrying`); data = await fetchHere(r.src); }
  await setImage(j.id, data);
  Object.assign(j, { hasImage: true, imageSource: 'chatgpt' });
  const fn = await downloadAndWait(data, `${folder()}/${fileBase(j)}_image${extOfDataURL(data)}`, 5000);
  j.imageFile = fn;
  let chat = '';
  try { chat = (await chrome.tabs.get(tabId)).url || ''; } catch { /* tab closed */ }
  j.made = { chat: /chatgpt\.com\/(c|g|uc)\//.test(chat) ? chat : '', chatAt: Date.now() };
  log(`${j.name}: image saved → ${fn}${j.made.chat ? ` (ChatGPT chat ${j.made.chat})` : ''}`);
  setJob(j, 'image_ok', 'Saved ' + shortName(fn));
}

// ============================================================== Dola videos
// Videos are sent one after another without waiting for each to finish, so several
// animate on Dola at once. Each sent scene remembers its Dola page and account. The
// collector goes back to those pages (switching to the right account first) and
// downloads every finished video.
const BUSY_MS = 3 * 60000;
const busyFlags = new Map(); // account id ('' = no saved account) -> when Dola said "too many at once"
let warnedSamePage = false;
const inRun = (j) => !!(run && run.order.has(j.id));
const uncollected = () => jobs.filter((j) => inRun(j) && j.status === 'sent' && j.dola);
const inFlight = (id) => jobs.filter((j) => j.status === 'sent' && j.dola && j.dola.acct === id).length;
const secondsFor = (j) => Math.max(4, Math.min(15, Math.round(Number(j.seconds) || Number(settings.seconds) || DEFAULTS.seconds)));
const sameAddress = (a, b) => String(a || '').split(/[?#]/)[0].replace(/\/+$/, '') === String(b || '').split(/[?#]/)[0].replace(/\/+$/, '');
function slotsFull(id) {
  if (settings.perAccount > 0 && inFlight(id) >= settings.perAccount) return true;
  const t = busyFlags.get(id);
  return !!t && Date.now() - t < BUSY_MS;
}
const canSend = (a) => usable(a) && !slotsFull(a.id);

async function idle(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { checkStop(); await sleep(1000); }
}

// Makes sure Dola is logged in to a saved account that can take another video now.
// Returns that account, or null when no accounts are saved (tracking off). Throws
// WaitForSlot when every account is busy or out but videos are still to be collected.
async function accountForSending() {
  if (!accounts.length) {
    if (slotsFull('')) throw new WaitForSlot();
    return null;
  }
  for (;;) {
    checkStop();
    const on = await whoIsOnDola({ open: true, fresh: true });
    if (on.state === 'known' && canSend(on.account)) {
      if (currentAccountId !== on.account.id) { currentAccountId = on.account.id; saveAccounts(); renderAccounts(); }
      await recheckOwn(on.account);
      if (!canSend(on.account)) continue; // its last video said "limit reached": switch
      return on.account;
    }
    if (on.state === 'unknown' || on.state === 'cantTell') {
      await needUser(on.state === 'unknown'
        ? `Dola is logged in to an account that isn't in your Dola accounts list${whoText(on)}. In the Dola accounts tab, click "Save current Dola login" to add it (or "Update login" on the matching account), then press Continue.`
        : "Couldn't tell which Dola account is logged in. Reload the Dola tab, make sure it's logged in, then press Continue.", workTabs.dola || null, 'video');
      continue;
    }
    if (on.state === 'none' && currentAccountId && byId(currentAccountId)) {
      // Dola logged out by itself: was it "high demand"?
      const was = byId(currentAccountId);
      const st = await dolaWarning();
      if (st && st.highDemand && !resting(was)) markResting(was, st.highDemand);
      currentAccountId = null;
    }
    const next = settings.autoSwitch ? pickNext(on.account, canSend) : null;
    if (next) {
      if (on.state === 'known') await refreshSaved(on.account);
      if (await switchTo(next)) return next;
      continue;
    }
    const pool = settings.autoSwitch ? accounts : (on.account ? [on.account] : []);
    if (pool.some(usable) || uncollected().length) throw new WaitForSlot();
    const later = pool.filter(restsLater).sort((x, y) => x.restUntil - y.restUntil);
    if (later.length) throw Object.assign(new WaitForSlot(), { until: later[0].restUntil, who: later[0].label });
    const why = on.account
      ? `${on.account.label} ${on.account.status === 'expired' ? 'needs logging in again' : 'has no Dola credits left'}, and ${settings.autoSwitch ? 'no other saved account has credits' : 'automatic switching is off'}.`
      : 'Dola is logged out and no saved account has credits left.';
    await needUser(`${why} Credits refresh at ${fmtClock(nextReset())}. Switch or add an account in the Dola accounts tab (or mark one as having credits), then press Continue.`, null, 'video');
  }
}

// Before another video goes to account a: one more look at its videos still on Dola.
// Dola can answer "limit reached" on a video's page a while after Send; then the account
// is marked out, the scene is sent again from another account, and this one isn't used.
async function recheckOwn(a) {
  const mine = uncollected().filter((j) => j.dola.acct === a.id && Date.now() - j.dola.sentAt > 30000 &&
    Date.now() - (j.dola.checkedAt || 0) > 90000);
  for (const j of mine.slice(-2)) {
    checkStop();
    j.dola.checkedAt = Date.now();
    try { await collectOne(j, 4000); }
    catch (e) {
      if (e instanceof StopRun) throw e;
      if (e instanceof LoginGone) { if (e.message) markResting(a, e.message); return; }
      handleJobError(j, e);
    }
    if (!usable(a)) return;
  }
}

async function sendVideo(j) {
  if (j.status === 'sent' && j.dola) return; // already on Dola: the collector downloads it
  if (!(j.animatePrompt || '').trim()) throw new StepFailed('No animate prompt');
  const img = await getImage(j.id);
  if (!img) throw new StepFailed('No image yet');
  let tries = 0, waited = false;
  for (;;) {
    checkStop();
    try {
      return await sendAttempt(j, img);
    } catch (e) {
      if (e instanceof WaitForSlot) {
        setJob(j, 'video', e.until ? `Waiting for ${e.who} (high demand) until ${fmtClock(new Date(e.until))}…` : 'Waiting for a Dola account that can take another video…');
        if (!waited) log(e.until ? `${j.name}: every other Dola account is used up, so waiting until ${fmtClock(new Date(e.until))} to log back in to ${e.who} (it was logged out for high demand).`
          : `${j.name}: every Dola account is busy, resting or out of credits right now. Downloading finished videos meanwhile, then trying again.`);
        waited = true;
        const got = await collectPass();
        if (!got) await idle(20000);
        continue;
      }
      if (e instanceof RetryVideo) {
        if (e.counted && ++tries > accounts.length + 2) throw new StepFailed('Gave up after trying every Dola account');
        continue;
      }
      if (!(e instanceof OutOfCredits)) throw e;
      if (e.account) markOut(e.account, e.message);
      else addUsage({ event: 'out of credits', account: '(account not saved)', scene: j.name, note: e.message });
      if (accounts.length) {
        if (++tries > accounts.length * 2 + 2) throw new StepFailed('Gave up after trying every Dola account');
        continue; // accountForSending() switches, waits for videos, or explains what's needed
      }
      if (uncollected().length) await collectAll();
      await needUser(`Dola says it's out of credits: "${e.message.slice(0, 120)}". Log in to another Dola account on the Dola tab, then press Continue to try this scene again. (Tip: save your accounts in the Dola accounts tab and this happens automatically.)`, workTabs.dola, 'video');
    }
  }
}

// After Send, how long to watch for Dola starting the video or saying "limit reached".
const CONFIRM_MS = 30000;
let lastPrepNotes = '';

async function sendAttempt(j, img) {
  setJob(j, 'video', 'Opening Dola…');
  const prompt = j.animatePrompt.trim();
  const secs = secondsFor(j);
  const ratio = (settings.ratio || '').trim();
  const s = await foreground('video', async () => {
    const acct = await accountForSending();
    const key = acct ? acct.id : '';
    const on = acct ? ` on ${acct.label}` : '';
    const out = (text) => Object.assign(new OutOfCredits(text), { account: acct });
    // Dola's answer: out of credits / limit reached, high demand, too many at once, failed
    const onProblem = async (p, tabId) => {
      if (!p) return;
      if (p.kind === 'nocredits') throw out(p.text);
      if (p.kind === 'highdemand') {
        addUsage({ event: 'high demand', account: acct ? acct.label : '(account not saved)', scene: j.name, note: p.text });
        if (acct) { markResting(acct, p.text); throw new RetryVideo('high demand', false); }
        await needUser(`Dola says: "${p.text.slice(0, 120)}". Wait a few minutes (or log in to another account on the Dola tab), then press Continue. (Save your accounts with their Google account in the Dola accounts tab and this is handled automatically.)`, tabId, 'video');
        throw new RetryVideo('retry', false);
      }
      if (p.kind === 'busy') {
        busyFlags.set(key, Date.now());
        const elsewhere = settings.autoSwitch && accounts.some((a) => a.id !== key && canSend(a));
        log(`${j.name}: ${acct ? acct.label : 'Dola'} already has as many videos running as Dola allows ("${p.text.slice(0, 90)}"). ${elsewhere ? 'Using another account.' : 'Waiting for one to finish.'}`);
        addUsage({ event: 'busy (too many at once)', account: acct ? acct.label : '(account not saved)', scene: j.name, note: p.text });
        throw new RetryVideo('busy', false);
      }
      if (p.kind === 'refused') throw new StepFailed(`Dola declined this prompt: ${p.text.slice(0, 160)}`);
      if (p.kind === 'failed') {
        await needUser(`Dola reported a problem: "${p.text.slice(0, 120)}". Press Continue to try this scene again, or Skip scene.`, tabId, 'video');
        throw new RetryVideo('retry', false);
      }
    };
    if (acct) setJob(j, null, `Opening Dola (${acct.label})…`);
    // New Chat's Create Videos can offer a length slider; AI Creation may only have 5s / 10s.
    const reopen = () => openWork('dola', S.dola.chatUrl);
    let tabId = await reopen();
    if (acct) {
      const r = await safeCall(tabId, 'dolaReady', S.dola, 30000);
      if (r && r.ready && r.loggedOut) { await lostLogin(acct, tabId); throw new RetryVideo('logged out'); }
    }
    tabId = await ensureReady(tabId, 'dolaReady', S.dola, 'Dola', 'video', reopen);
    const bal = await safeCall(tabId, 'dolaCredits', S.dola);
    if (acct && bal && bal.balance != null) {
      noteBalance(acct, bal.balance);
      // the cost was measured on an earlier video of this account
      if (acct.cost > 0 && bal.balance < acct.cost) throw out(`Dola shows ${bal.balance} credits left and a video costs about ${acct.cost}`);
    }
    overlay(tabId, `${label(j)}: setting up a ${secs}s Dola video${on}…`);
    let prep = await callPage(tabId, 'dolaPrepare', S.dola, ratio, secs);
    if (prep.unsupported && !prep.limit) {
      log(`${j.name}: Dola's chat has no Create Videos button, using AI Creation`);
      const creation = () => openWork('dola', S.dola.url);
      tabId = await ensureReady(await creation(), 'dolaReady', S.dola, 'Dola', 'video', creation);
      prep = await callPage(tabId, 'dolaPrepare', S.dola, ratio, secs);
    }
    if (prep.limit) throw out(prep.limit);
    if (prep.unsupported) throw new StepFailed("Couldn't find Dola's video controls");
    // the same settings notes for every scene: write them once, and again when they change
    const noteKey = prep.notes.join(' / ');
    if (noteKey !== lastPrepNotes) { prep.notes.forEach((n) => log(`${j.name}: Dola ${n}`)); lastPrepNotes = noteKey; }
    let length = prep.verified ? prep.length : null;
    overlay(tabId, `${label(j)}: uploading the image…`);
    try {
      await callPage(tabId, 'dolaUpload', S.dola, img, `${fileBase(j)}${extOfDataURL(img)}`, settings.uploadWaitSec * 1000);
    } catch (e) {
      await needUser(`Couldn't attach the image automatically (${e.message}). Attach ${fileBase(j)}_image from Downloads/${folder()} in Dola's box, then press Continue.`, tabId, 'video');
    }
    checkStop();
    overlay(tabId, `${label(j)}: sending the animate prompt…`);
    let r = { sent: false, problem: null, url: '', disabled: false };
    try {
      r = await callPage(tabId, 'dolaSubmit', S.dola, prompt, ratio, secs);
    } catch (e) {
      if (/unload|removed|frame|context|navigat/i.test(e.message)) r.sent = true;
      else log(`${j.name}: ${e.message}`);
    }
    // The length is checked with the image and prompt in place, just before Send. If it can't
    // be confirmed, nothing is sent until a person has looked.
    while (r.lengthProblem) {
      const want = r.length.target || secs;
      await needUser(`Couldn't confirm Dola's video length: it should be ${want}s${r.actual ? ` but shows ${r.actual}s` : ''}. Set it to ${want}s on the Dola tab, then press Continue.`, tabId, 'video');
      r = await callPage(tabId, 'dolaSubmit', S.dola, prompt, ratio, secs);
    }
    if (r.length && r.length.verified) length = r.length.length;
    await onProblem(r.problem, tabId);
    if (r.disabled && inFlight(key) > 0) await onProblem({ kind: 'busy', text: "Dola's Send button stayed disabled" }, tabId);
    if (r.disabled) {
      await needUser("Dola's Send button stayed disabled. Check the Dola tab (is the image still uploading?), press Send there yourself, then press Continue.", tabId, 'video');
    } else if (!r.sent) {
      await needUser("Dola didn't seem to start. Make sure the image and prompt are in the box and press Send there, then press Continue.", tabId, 'video');
    }
    // Did Dola really start it? "Limit reached" often comes a few seconds after Send.
    overlay(tabId, `${label(j)}: checking that Dola started the video${on}…`);
    const c = await safeCall(tabId, 'dolaConfirm', S.dola, prompt, prep.before, CONFIRM_MS);
    let started = '';
    if (c && c.status === 'loggedout' && acct) { await lostLogin(acct, tabId); throw new RetryVideo('logged out'); }
    if (c && !['started', 'unknown', 'loggedout'].includes(c.status)) await onProblem({ kind: c.status, text: c.text }, tabId);
    if (c && c.status === 'started') started = c.sign;
    else log(`${j.name}: couldn't see Dola start the video${on}. Its page is looked at again before the next video goes to that account.`);
    let url = (c && c.url) || r.url || '';
    try { url = (await chrome.tabs.get(tabId)).url || url; } catch { /* keep the page's answer */ }
    const after = await safeCall(tabId, 'dolaCredits', S.dola);
    return { tabId, acct, url, length, started, before: prep.before, balBefore: bal ? bal.balance : null, balAfter: after ? after.balance : null };
  });
  const { tabId, acct } = s;
  const unique = /dola\.com\/chat\/[^/?#]+/i.test(s.url) && !sameAddress(s.url, S.dola.url) &&
    !jobs.some((x) => x !== j && x.status === 'sent' && x.dola && sameAddress(x.dola.url, s.url));
  const len = s.length || secs;
  j.dola = {
    acct: acct ? acct.id : '', label: acct ? acct.label : '', url: s.url, unique, prompt, secs, length: len, started: s.started,
    sentAt: Date.now(), deadline: Date.now() + settings.videoTimeoutMin * 60000
  };
  j.made = { ...(j.made || {}), account: acct ? acct.label : '', accountId: acct ? acct.id : '', dola: unique ? s.url : '', length: len, sentAt: Date.now() };
  j.requeue = false;
  recordSent(acct, j, s.balBefore, s.balAfter);
  log(`${j.name}: ${len}s video started in Dola${acct ? ` on ${acct.label}` : ''}${s.started ? ` (${s.started})` : ''}${unique ? ` · ${s.url}` : ''}`);
  const lenNote = len !== secs ? ` · ${len}s` : '';
  if (settings.batch && unique) {
    setJob(j, 'sent', `Animating on Dola${acct ? ` (${acct.label})` : ''}${lenNote}. Downloads when it's ready`);
    return;
  }
  if (settings.batch && !warnedSamePage) {
    warnedSamePage = true;
    log("Dola didn't open a separate page for this video, so each video is waited for before the next one is sent.");
  }
  setJob(j, 'sent', `Dola is animating${acct ? ` (${acct.label})` : ''}${lenNote}…`);
  await waitHere(j, tabId, s.before, acct);
}

// Dola showed the account as logged out while it was being used: either "high demand"
// (rest it, carry on with another account) or the login ended (log back in).
async function lostLogin(a, tabId) {
  const st = tabId ? await safeCall(tabId, 'dolaState', S.dola) : await dolaWarning();
  if (st && st.highDemand) { markResting(a, st.highDemand); return false; }
  log(`${a.label}: Dola logged it out. Logging back in…`);
  return switchTo(a);
}

// Old way: stay on the page the video was sent from until it appears.
async function waitHere(j, tabId, before, acct) {
  let r;
  try {
    r = await waitLoop({
      tabId, lane: 'video', j, timeoutMs: settings.videoTimeoutMin * 60000,
      waitingText: 'waiting for the Dola video',
      poll: () => callPage(tabId, 'dolaWaitVideo', S.dola, before, POLL_MS, j.dola.prompt),
      noResultMsg: () => '',
      timeoutMsg: 'Still no video from Dola. Check the Dola tab and press Continue once the video is shown.'
    });
  } catch (e) {
    if (e instanceof OutOfCredits) e.account = acct;
    if (e instanceof OutOfCredits || e instanceof RetryVideo) { j.dola = null; setJob(j, 'video', ''); }
    throw e;
  }
  await saveVideo(j, tabId, r.src);
}

async function saveVideo(j, tabId, src) {
  setJob(j, null, 'Saving the video…');
  const base = `${folder()}/${fileBase(j)}_video`;
  let fn = null;
  const stream = /\.(m3u8|mpd)(?:[?#]|$)/i.test(src);
  if (!stream && /^https?:/i.test(src)) {
    try { fn = await downloadAndWait(src, base + extFromUrl(src, '.mp4'), 20000); }
    catch (e) { log(`${j.name}: direct video download failed (${e.message}), trying another way`); }
  }
  if (!fn && !stream && /^(https?:|blob:)/i.test(src)) {
    try { const d = await callPage(tabId, 'fetchDataURL', src, true); fn = await downloadAndWait(d, base + extOfDataURL(d, '.mp4'), 20000); }
    catch (e) { log(`${j.name}: in-page video download failed (${e.message})`); }
  }
  if (!fn) fn = await captureButtonDownload(tabId, src, base, j.dola && j.dola.prompt);
  if (!fn) {
    await needUser(`Couldn't save ${j.name}'s video automatically. Download it with Dola's own button on the Dola tab, then press Continue.`, tabId, 'video');
    fn = '(downloaded by hand)';
  }
  const d = j.dola || {};
  const a = d.acct ? byId(d.acct) : null;
  busyFlags.delete(d.acct || '');
  const bal = await safeCall(tabId, 'dolaCredits', S.dola);
  if (a) { a.lastUsedAt = Date.now(); if (bal && bal.balance != null) noteBalance(a, bal.balance); }
  addUsage({ event: 'video saved', account: d.label || '(account not saved)', scene: j.name, balance: bal ? bal.balance : null, note: shortName(fn) });
  Object.assign(j, { videoFile: fn, videoSrc: src, dola: null, requeue: false });
  log(`${j.name}: video saved → ${fn}${d.label ? ` (${d.label})` : ''}`);
  setJob(j, 'done', 'Saved ' + shortName(fn) + (d.label ? ` · ${d.label}` : ''));
  renderAccounts();
}

// Logs Dola in as account a (to download its videos). False = not possible right now.
async function onAccount(a, list) {
  const on = await whoIsOnDola({ open: true, fresh: true });
  if (on.state === 'known' && on.account === a) return true;
  if (a.status === 'expired' || !canLogIn(a)) {
    const retryAt = (a.failedAt || 0) + Math.max(1, Number(settings.restMin) || DEFAULTS.restMin) * 60000;
    if (a.google && settings.googleLogin && Date.now() > retryAt) {
      a.status = 'ok';
      if (await switchTo(a)) return true;
    }
    // It needs a person: its videos stay on Dola for now, and Start downloads them once it's fixed.
    for (const j of list) setJob(j, null, `On Dola (${a.label}), which needs you: see the Dola accounts tab. Press Start again once it's fixed`);
    return false;
  }
  if (on.state === 'unknown' || on.state === 'cantTell') {
    await needUser(`Dola is logged in to an account that isn't saved${whoText(on)}, and switching to ${a.label} (to download its videos) would sign it out. Save it in the Dola accounts tab first, then press Continue.`, null, 'video');
    return false;
  }
  if (on.state === 'known') await refreshSaved(on.account);
  return switchTo(a);
}

// One look at a sent scene's Dola page. True when its video was saved.
async function collectOne(j, ms = 12000) {
  const d = j.dola;
  const who = d.label ? ` (${d.label})` : '';
  setJob(j, null, `Checking Dola${who}…`);
  const tabId = await openWork('dola', d.url, false);
  overlay(tabId, `${label(j)}: looking for the finished video…`);
  const exclude = jobs.filter((x) => x !== j && x.videoSrc).map((x) => x.videoSrc);
  let r;
  try { r = await callPage(tabId, 'dolaFindVideo', S.dola, d.prompt, exclude, d.unique, ms); }
  catch (e) { log(`${j.name}: couldn't check its Dola page (${e.message})`); return false; }
  if (r.status === 'loggedout') throw new LoginGone(r.warning || '');
  if (r.status === 'done') { await saveVideo(j, tabId, r.src); return true; }
  if (r.status === 'refused') throw new StepFailed(`Dola declined this prompt: ${r.text.slice(0, 160)}`);
  if (r.status === 'nocredits' || r.status === 'failed') {
    const a = d.acct ? byId(d.acct) : null;
    if (r.status === 'nocredits' && a) markOut(a, r.text);
    addUsage({ event: r.status === 'nocredits' ? 'out of credits' : 'video failed', account: d.label || '(account not saved)', scene: j.name, note: r.text });
    j.tries = (j.tries || 0) + 1;
    if (j.tries > 2) throw new StepFailed(`Dola: ${r.text.slice(0, 120)}`);
    log(`${j.name}: Dola said "${r.text.slice(0, 100)}". It will be sent again${r.status === 'nocredits' ? ' from another account' : ''}.`);
    Object.assign(j, { dola: null, requeue: true });
    setJob(j, 'image_ok', 'Will be sent to Dola again');
    return false;
  }
  const age = Date.now() - d.sentAt;
  setJob(j, null, `Animating on Dola${who} · ${fmt(age)}${r.progress ? ' · ' + r.progress : ''}`);
  if (Date.now() > d.deadline) {
    await needUser(`No video yet for ${j.name}${d.label ? ` on ${d.label}` : ''} after ${Math.round(age / 60000)} min. Look at the Dola tab: press Continue to wait 10 more minutes, or Skip scene.`, tabId, 'video');
    d.deadline = Date.now() + 10 * 60000;
    saveSoon();
  }
  return false;
}

// Visits every sent scene once, account by account. Returns how many videos were saved.
const restNoted = new Set();
async function collectPass() {
  const left = uncollected().filter((j) => Date.now() - j.dola.sentAt > 10000);
  if (!left.length) return 0;
  const groups = new Map();
  for (const j of left) {
    const k = j.dola.acct || '';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(j);
  }
  let nowId = '';
  if (accounts.length) { const on = await whoIsOnDola({ open: true }); nowId = on.state === 'known' ? on.account.id : null; }
  // accounts resting after "high demand" are visited once their rest is over
  for (const k of [...groups.keys()]) {
    const a = k ? byId(k) : null;
    if (a && resting(a)) {
      if (!restNoted.has(a.id + a.restUntil)) {
        restNoted.add(a.id + a.restUntil);
        log(`${groups.get(k).length} video(s) on ${a.label} are downloaded after ${fmtClock(new Date(a.restUntil))}, when the tool logs back in to it.`);
      }
      groups.delete(k);
    }
  }
  const keys = [...groups.keys()].sort((x, y) => (y === nowId) - (x === nowId)); // fewest switches
  let got = 0;
  for (const k of keys) {
    checkStop();
    const list = groups.get(k);
    if (k) {
      const a = byId(k);
      if (!a) {
        list.forEach((j) => handleJobError(j, new StepFailed("Its Dola account was removed from the list, so the video can't be fetched")));
        continue;
      }
      let ok = false;
      try { ok = await onAccount(a, list); }
      catch (e) {
        if (e instanceof SkipJob) { handleJobError(list[0], e); continue; }
        if (e instanceof StepFailed) { list.forEach((j) => handleJobError(j, e)); continue; }
        throw e;
      }
      if (!ok) continue;
    }
    for (const j of list) {
      try {
        if (await collectOne(j)) got++;
      } catch (e) {
        if (e instanceof StopRun) throw e;
        if (e instanceof LoginGone) {
          const a = byId(k);
          if (a && e.message) markResting(a, e.message);
          else if (a) await lostLogin(a, null);
          else {
            await needUser(`Dola is logged out${e.message ? ` (it said "${e.message.slice(0, 100)}")` : ''}, so the finished videos can't be downloaded. Log in on the Dola tab, then press Continue.` +
              ' (Tip: add your accounts in the Dola accounts tab with "Add Google accounts" and the tool logs back in by itself.)', workTabs.dola, 'video');
          }
          break;
        }
        handleJobError(j, e);
      }
    }
  }
  return got;
}

// Waits until every sent video of this run is downloaded (or given up on).
async function collectAll() {
  let told = false;
  for (;;) {
    checkStop();
    const left = uncollected();
    if (!left.length) return;
    if (!told) { log(`Waiting for ${left.length} video(s) on Dola. Each one is downloaded as soon as it's ready.`); told = true; }
    const got = await collectPass();
    if (!uncollected().length) return;
    // only videos on accounts that need a person are left: don't wait for them
    const stuck = uncollected().filter((j) => { const a = j.dola.acct && byId(j.dola.acct); return a && a.status === 'expired'; });
    if (stuck.length === uncollected().length) {
      log(`${stuck.length} video(s) stay on Dola because their account needs you (${[...new Set(stuck.map((j) => j.dola.label))].join(', ')}). ` +
        'Fix it (see the Dola accounts tab), then press Start again to download them.');
      return;
    }
    if (!got) await idle(new Set(uncollected().map((j) => j.dola.acct)).size > 1 ? 20000 : 5000);
  }
}

// Collects everything, then sends again whatever Dola refused, until nothing is left.
async function finishVideos(todo) {
  for (;;) {
    await collectAll();
    const again = todo.filter((j) => j.requeue);
    if (!again.length || stopRequested) return;
    for (const j of again) {
      j.requeue = false;
      try { await sendVideo(j); } catch (e) { handleJobError(j, e); }
    }
  }
}

function handleJobError(j, e) {
  if (e instanceof StopRun) {
    if (j.status === 'sent' && j.dola) setJob(j, null, 'Stopped. Press Start again to download it from Dola');
    else setJob(j, j.hasImage ? 'image_ok' : 'pending', 'Stopped');
    return;
  }
  Object.assign(j, { dola: null, requeue: false });
  if (e instanceof SkipJob) {
    log(`${j.name}: skipped`);
    setJob(j, 'skipped', '');
  } else {
    log(`${j.name}: FAILED: ${e.message}`);
    setJob(j, 'failed', e.message);
  }
}

function needsWork(j, mode) {
  if (mode === 'images') return !j.hasImage;
  if (mode === 'videos') return j.status !== 'done' && j.hasImage;
  return j.status !== 'done';
}

async function runSequential(todo, mode) {
  for (let k = 0; k < todo.length; k++) {
    if (stopRequested) break;
    const j = todo[k];
    let did = false;
    try {
      if (mode !== 'videos' && !j.hasImage) { await doImage(j); did = true; }
      if (mode !== 'images' && !(j.status === 'sent' && j.dola)) {
        await sendVideo(j);
        did = true;
      }
    } catch (e) { handleJobError(j, e); }
    if (did && k < todo.length - 1 && !stopRequested) await sleep(settings.pauseSec * 1000);
  }
  if (mode !== 'images' && !stopRequested) await finishVideos(todo);
}

async function runOverlapped(todo) {
  const ready = new Map(todo.map((j) => { let resolve; const promise = new Promise((r) => { resolve = r; }); return [j.id, { promise, resolve }]; }));
  const imageLane = async () => {
    for (const j of todo) {
      if (stopRequested) { ready.get(j.id).resolve(false); continue; }
      try { if (!j.hasImage) await doImage(j); ready.get(j.id).resolve(true); }
      catch (e) { handleJobError(j, e); ready.get(j.id).resolve(false); }
    }
  };
  const videoLane = async () => {
    for (const j of todo) {
      const ok = await ready.get(j.id).promise;
      if (!ok || stopRequested) continue;
      try { await sendVideo(j); } catch (e) { handleJobError(j, e); }
    }
  };
  await Promise.all([imageLane(), videoLane()]);
  if (!stopRequested) await finishVideos(todo);
}

async function start() {
  if (running) return;
  readSettings();
  await save();
  const mode = settings.mode;
  const todo = jobs.filter((j) => needsWork(j, mode));
  if (!todo.length) {
    log(mode === 'videos' ? 'Nothing to do: no scene has an image without a finished video.'
      : 'Nothing to do: every scene is already done. Use ↺ on a scene to make it again.');
    return;
  }
  // Only one run at a time, even with the panel open in several windows.
  const release = await new Promise((resolve) => {
    navigator.locks.request('aivp-run', { ifAvailable: true }, (lock) => new Promise((done) => resolve(lock ? done : null)));
  });
  if (!release) { log('A run is already going in another Chrome window. Stop it there first.'); return; }
  const me = (await chrome.tabs.getCurrent().catch(() => null)) || null; // none in the side panel
  if (me) chrome.tabs.update(me.id, { autoDiscardable: false }).catch(() => {});
  run = { total: todo.length, order: new Map(todo.map((j, i) => [j.id, i + 1])), me, release };
  todo.forEach((j) => { j.tries = 0; j.requeue = false; });
  busyFlags.clear();
  warnedSamePage = false;
  lastPrepNotes = '';
  running = true;
  stopRequested = false;
  setRunningUI(true);
  log(`Starting ${todo.length} scene(s): ${{ both: 'images + videos', images: 'images only', videos: 'videos only' }[mode]}` +
    (settings.parallel && mode === 'both' ? ', overlapping image and video' : '') + (me ? '' : '. Keep this panel open until it finishes.'));
  try {
    if (settings.parallel && mode === 'both') await runOverlapped(todo);
    else await runSequential(todo, mode);
  } catch (e) {
    if (!(e instanceof StopRun)) log('Error: ' + e.message);
  } finally {
    run.release();
    running = false;
    setRunningUI(false);
    $('assist').hidden = true;
    for (const id of Object.values(workTabs)) overlay(id, null);
    const ids = [...run.order.keys()];
    const mine = jobs.filter((j) => ids.includes(j.id));
    const c = (s) => mine.filter((j) => j.status === s).length;
    const summary = mode === 'images'
      ? `${mine.filter((j) => j.hasImage).length} image(s) ready, ${c('failed')} failed, ${c('skipped')} skipped`
      : `${c('done')} done, ${c('failed')} failed, ${c('skipped')} skipped` + (c('sent') ? `, ${c('sent')} still on Dola (Start again to download)` : '');
    log((stopRequested ? 'Stopped. ' : 'Finished. ') + summary);
    if (needsYou.length) {
      const t = needsYou.map((n) => `${n.who}: ${n.what}`).join(' · ');
      log(`These accounts were skipped and need you (see the Dola accounts tab): ${t}`);
      notify('Some Dola accounts need you', needsYou.map((n) => n.who).join(', '));
    }
    if (!stopRequested) notify('AI Video Pipeline finished', summary);
    updateTitle();
    await save();
    focusPanel();
  }
}

function stop() {
  if (!running) return;
  stopRequested = true;
  log('Stopping after the current step…');
  answerUser('stop');
}

function setRunningUI(on) {
  $('setupRun').disabled = on;
  $('start').disabled = on;
  $('stop').disabled = !on;
  $('mode').disabled = on;
  $('parallel').disabled = on;
  for (const id of ['clear', 'import', 'resetAll']) $(id).disabled = on;
}

// ============================================================== wiring
async function init() {
  window.addEventListener('unhandledrejection', (e) => log('Error: ' + ((e.reason && e.reason.message) || e.reason)));
  window.addEventListener('error', (e) => log('Error: ' + e.message));
  await load();
  await loadSetup();
  await loadAccounts();
  try { await upgradeAccounts(); } catch (e) { log('Error reading saved Dola logins: ' + e.message); }
  fillSettings();
  renderSetup();
  render();
  renderUsage();
  refreshNow();
  document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.addEventListener('click', () => showPane(b.dataset.tab)));
  showPane(localStorage.getItem('aivpPane') || 'scenes');
  $('settings').addEventListener('input', () => { readSettings(); saveSoon(); });
  $('qSeconds').addEventListener('change', () => { setQuick('seconds', $('qSeconds').value); $('qSeconds').value = settings.seconds; });
  $('qRatio').addEventListener('change', () => setQuick('ratio', $('qRatio').value));
  $('mode').addEventListener('change', () => { readSettings(); saveSoon(); });
  $('parallel').addEventListener('change', () => { readSettings(); saveSoon(); });
  $('start').addEventListener('click', () => start().catch((e) => log('Error: ' + e.message)));
  $('stop').addEventListener('click', stop);
  document.querySelectorAll('#assist [data-a]').forEach((b) => b.addEventListener('click', () => answerUser(b.dataset.a)));
  $('add').addEventListener('click', async () => {
    jobs.push(newJob());
    await save();
    render();
    const last = document.querySelector('#jobs tbody tr:last-child .ip');
    if (last) last.focus();
  });
  $('import').addEventListener('click', () => { $('csvFile').value = ''; $('csvFile').click(); });
  $('csvFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const incoming = jobsFromCSV(await f.text());
    if (!incoming.length) { log(`No scenes found in ${f.name}`); return; }
    if (jobs.length && confirm(`Replace the ${jobs.length} current scene(s) with the ${incoming.length} from ${f.name}?\n\nOK = replace\nCancel = add them to the end`)) {
      for (const j of jobs) await delImage(j.id);
      jobs = [];
      incoming.forEach((j, i) => { if (/^scene_\d+$/.test(j.name)) j.name = `scene_${String(i + 1).padStart(2, '0')}`; });
    }
    jobs.push(...incoming);
    await save();
    render();
    log(`Imported ${incoming.length} scene(s) from ${f.name}`);
  });
  $('imgFile').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    const j = ownImageTarget;
    if (!f || !j) return;
    await setImage(j.id, await fileToDataURL(f));
    Object.assign(j, { hasImage: true, imageSource: 'attached', imageFile: f.name });
    setJob(j, j.status === 'done' ? 'done' : 'image_ok', 'Using your image: ' + f.name);
  });
  $('export').addEventListener('click', exportCSV);
  $('setupOn').addEventListener('change', () => { cgSetup.on = $('setupOn').checked; saveSetup(true); });
  $('setupAddImg').addEventListener('click', () => { $('setupFile').value = ''; $('setupFile').click(); });
  $('setupFile').addEventListener('change', async (e) => {
    for (const f of e.target.files) cgSetup.images.push({ name: f.name, dataURL: await fileToDataURL(f) });
    if (cgSetup.images.length) cgSetup.on = true;
    saveSetup(true); renderSetup();
  });
  $('setupAddPrompt').addEventListener('click', () => {
    cgSetup.prompts.push(''); saveSetup(true); renderSetup();
    const all = document.querySelectorAll('#setupPrompts textarea');
    all[all.length - 1].focus();
  });
  $('setupRun').addEventListener('click', () => { cgChat = null; chrome.storage.local.set({ cgChat }); setupNow(); });
  $('resetAll').addEventListener('click', async () => {
    if (!confirm('Mark every scene as not done? (Images are kept, so only the videos are made again.)')) return;
    for (const j of jobs) { Object.assign(j, { status: j.hasImage ? 'image_ok' : 'pending', note: '', videoFile: null, dola: null, requeue: false }); }
    await save();
    render();
  });
  $('clear').addEventListener('click', async () => {
    if (!jobs.length || !confirm(`Delete all ${jobs.length} scene(s)? Files already in Downloads are kept.`)) return;
    for (const j of jobs) await delImage(j.id);
    jobs = [];
    await save();
    render();
  });
  $('clearLog').addEventListener('click', () => { $('log').textContent = ''; });
  $('acctSettings').addEventListener('input', () => { readSettings(); saveSoon(); renderAccounts(); });
  $('acctSave').addEventListener('click', guarded(() => saveCurrentLogin(null)));
  $('acctAdd').addEventListener('click', guarded(addAnotherAccount));
  $('acctGoogle').addEventListener('click', guarded(addFromGoogle));
  $('acctDola').addEventListener('click', guarded(addFromDola));
  $('needsClear').addEventListener('click', () => { needsYou = []; chrome.storage.local.set({ needsYou }); renderNeeds(); });
  $('acctCheck').addEventListener('click', guarded(checkAccounts));
  $('usageExport').addEventListener('click', exportUsage);
  let cookieTimer = null;
  if (cookiesReady()) chrome.cookies.onChanged.addListener((info) => {
    if (!/dola\.com$/.test(info.cookie.domain)) return;
    clearTimeout(cookieTimer);
    cookieTimer = setTimeout(refreshNow, 1200);
  });
  let tabTimer = null;
  chrome.tabs.onUpdated.addListener((id, info, tab) => {
    if (info.status !== 'complete' || !/^https:\/\/([a-z0-9-]+\.)?dola\.com\//.test(tab.url || '') || switching) return;
    clearTimeout(tabTimer);
    tabTimer = setTimeout(refreshNow, 1500);
  });
  window.addEventListener('beforeunload', (e) => { if (running) { e.preventDefault(); e.returnValue = ''; } });
  log('Ready. Make sure you are logged in to chatgpt.com and dola.com in this Chrome profile.');
}

init();
