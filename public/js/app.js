// NoteKeep - self-hosted notes synced to your own Nextcloud.
// Copyright (C) 2026 MtoseD
// SPDX-License-Identifier: AGPL-3.0-or-later
// Free software under the GNU AGPL v3 or later; see LICENSE. Comes with
// ABSOLUTELY NO WARRANTY. If you run a modified version for others over a
// network, AGPL section 13 requires you to offer them its source.

'use strict';

const BUILD_ID = '2026-12-12.1';
console.log('NoteKeep build', BUILD_ID);

// Upper bound on checklist rows drawn into a card preview. Keep this at or
// above what the .note-checklist max-height can show, so the CSS cap (not this
// number) is what decides where a long checklist gets cut off.
const PREVIEW_CHECKLIST_ITEMS = 10;

// style.css carries the build it was shipped with. If it disagrees with this
// file, the two came from different deploys and the UI will be subtly wrong in
// ways that look like bugs — unstyled controls, the wrong theme — so say so
// rather than leaving it to be rediscovered.
const CSS_BUILD = (() => {
  try {
    return getComputedStyle(document.documentElement)
      .getPropertyValue('--build').trim().replace(/^["']|["']$/g, '');
  } catch (e) { return ''; }
})();
function cssMismatch() { return !!CSS_BUILD && CSS_BUILD !== BUILD_ID; }
if (cssMismatch()) {
  console.warn('[nk] stylesheet/script build mismatch: style.css is ' + CSS_BUILD +
               ' but app.js is ' + BUILD_ID + ' — deploy the whole public/ folder.');
}

/* ================= Utilities ================= */
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const escapeHtml = (s) => (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const COLORS = [
  { key: 'default', label: 'Default' },
  { key: 'coral', label: 'Coral' },
  { key: 'peach', label: 'Peach' },
  { key: 'sand', label: 'Sand' },
  { key: 'sage', label: 'Sage' },
  { key: 'mint', label: 'Mint' },
  { key: 'fog', label: 'Fog' },
  { key: 'storm', label: 'Storm' },
  { key: 'dusk', label: 'Dusk' },
  { key: 'blossom', label: 'Blossom' },
  { key: 'clay', label: 'Clay' },
  { key: 'chalk', label: 'Chalk' },
];

/* ================= State ================= */
let DATA = { notes: [], labels: [] };
let SERVER_VERSION = null;
// "We hold edits the server has not accepted yet." This lives in IndexedDB as
// well as memory: it used to be memory-only, so closing the app threw it away
// while the unsynced edits themselves stayed in the cache. On the next launch
// DIRTY was false, the pull below took the "server wins" branch, and those
// edits were overwritten by an older server copy — silent data loss, and the
// reported "sync deleted everything / went back to the server version".
let DIRTY = false;
// Bumped by every local save. pushToServer captures it before the request and
// only clears DIRTY if it has not moved since, because the PUT body is
// serialised at request time: an edit that landed mid-flight was marked as
// pushed by the setDirty(false) that followed, then skipped by the next
// debounced push because DIRTY was already false. Those keystrokes stayed on
// the device while the UI reported "Synced with Nextcloud".
let LOCAL_REV = 0;
async function setDirty(v) {
  // Only persist a CHANGE. Every keystroke calls saveLocal, which called this
  // with true while it was already true — a second IndexedDB write per
  // character, on top of the dataset write, for a value that had not moved.
  if (DIRTY === v) return;
  DIRTY = v;
  try { await NKDB.set('dirty', v); } catch (e) { console.warn('Dirty flag write failed:', e); }
}
let VIEW = { type: 'notes' }; // {type:'notes'|'archive'|'trash'|'label', labelId}
let SEARCH = '';
let TOKEN = localStorage.getItem('nk_token') || '';
// Set when the token prompt is cancelled, and the reason there is one helper
// for this at all: the prompt used to live in two places with two behaviours.
// pingServer's copy was `window.prompt(...) || ''`, which cannot be cancelled
// out of and stored an empty token, and because _retried is per-request the
// 20-second pull re-prompted indefinitely afterwards. window.prompt blocks the
// main thread, so the app was unusable in 20-second slices with no way out but
// force-quitting it. One declined answer now holds for the session.
let TOKEN_DECLINED = false;
function askForToken() {
  if (TOKEN_DECLINED) return '';
  const entered = window.prompt('This NoteKeep server requires an access token:');
  if (entered === null || !entered.trim()) { TOKEN_DECLINED = true; return ''; }
  TOKEN = entered.trim();
  localStorage.setItem('nk_token', TOKEN);
  return TOKEN;
}

/* ================= API ================= */
// Off the home network the server's host resolves but never answers, so a bare
// fetch() sits there for the better part of a minute instead of rejecting —
// leaving the sync spinner turning and the real state ("offline") unreported.
// Give every API call a deadline so that resolves in seconds.
const API_TIMEOUT_MS = 10000;

async function apiFetch(url, opts = {}) {
  opts.headers = Object.assign({}, opts.headers, TOKEN ? { 'x-app-token': TOKEN } : {});
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, Object.assign({}, opts, { signal: ctrl.signal }));
  } catch (e) {
    // "signal is aborted without reason" means nothing to the user.
    if (e && e.name === 'AbortError') throw new Error('server did not respond');
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401 && !opts._retried) {
    if (!askForToken()) throw new Error('access token required');
    return apiFetch(url, Object.assign({}, opts, { _retried: true }));
  }
  return res;
}

async function pingServer() {
  try {
    const res = await apiFetch('/api/ping');
    const j = await res.json();
    if (j.tokenRequired && !TOKEN) askForToken();
  } catch (e) { /* offline, ignore */ }
}

async function pullFromServer(showToastOnFail) {
  setSyncSpinning(true);
  try {
    const res = await apiFetch('/api/data');
    if (!res.ok) {
      let detail = 'HTTP ' + res.status;
      try { const j = await res.json(); if (j.detail) detail = j.detail; else if (j.error) detail = j.error; } catch (e) { /* ignore */ }
      throw new Error(detail);
    }
    const j = await res.json();
    if (j.version !== SERVER_VERSION) {
      // Belt and braces on top of the persisted flag: even when we believe we
      // have nothing outstanding, refuse to replace a note with an older copy.
      // Getting DIRTY wrong for any reason must not cost anyone their notes.
      const localNewer = (DATA.notes || []).some((n) => {
        const r = ((j.data && j.data.notes) || []).find((x) => x.id === n.id);
        return !r || (n.updatedAt || 0) > (r.updatedAt || 0);
      });
      if (!DIRTY && !localNewer) {
        DATA = j.data && j.data.notes ? j.data : DATA;
        SERVER_VERSION = j.version;
        resetHistory();
        render();
        cacheLocally(DATA, SERVER_VERSION);
      } else {
        // We have unsynced local edits; merge instead of clobbering.
        DATA = mergeData(DATA, j.data);
        SERVER_VERSION = j.version;
        resetHistory();
        render();
        cacheLocally(DATA, SERVER_VERSION);
        pushToServer();
      }
      // The grid re-rendered, but the open note keeps its own copy of the text
      // in its fields, and render() returns early while the full-screen editor
      // covers the grid. Without this the next keystroke committed those stale
      // fields over whatever the merge had just accepted from the other device,
      // destroying the remote edit with no conflict and no toast. Anyone
      // actively typing is left alone: their text is 300ms from being committed
      // and wins on updatedAt anyway, and yanking it out mid-sentence would be
      // its own kind of data loss.
      if (editingId && !editorFieldFocused()) refreshEditorFromData();
    }
    setSyncStatus('ok');
    // A completed pull proves the server is reachable again. If we still hold
    // unpushed edits, push them now: the merge branch above only runs when the
    // server version has moved, so a push that failed while the server sat
    // unchanged was never retried by anything, and every later pull reported
    // "Synced with Nextcloud" over edits that existed only on this device.
    if (DIRTY) pushToServer();
  } catch (e) {
    setSyncStatus('offline');
    if (showToastOnFail) showToast("Can't reach your Nextcloud: " + e.message);
  } finally {
    setSyncSpinning(false);
  }
}

// Best-effort local cache write. This must never affect sync status or
// throw up to the caller — a phone's IndexedDB hiccuping is a local-storage
// problem, not a "can't reach Nextcloud" problem, and shouldn't be reported
// as one or block rendering the data we already fetched.
async function cacheLocally(data, version) {
  try {
    await NKDB.set('data', data);
    await NKDB.set('version', version);
  } catch (e) {
    console.warn('Local cache write failed (will retry next sync):', e);
  }
}

const pushToServer = debounce(async () => {
  if (!DIRTY) return;
  setSyncSpinning(true);
  // Captured before the body below is serialised and re-checked after the round
  // trip: anything saved while the PUT was in flight is not covered by it and
  // has to stay dirty.
  const sentRev = LOCAL_REV;
  try {
    const res = await apiFetch('/api/data', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: DATA, baseVersion: SERVER_VERSION }),
    });
    if (res.status === 409) {
      const j = await res.json();
      DATA = mergeData(DATA, j.remote);
      SERVER_VERSION = j.version;
      resetHistory();
      render();
      cacheLocally(DATA, SERVER_VERSION);
      return pushToServer();
    }
    if (!res.ok) throw new Error('push failed ' + res.status);
    const j = await res.json();
    SERVER_VERSION = j.version;
    if (LOCAL_REV === sentRev) await setDirty(false);
    cacheLocally(DATA, SERVER_VERSION);
    setSyncStatus('ok');
    if (LOCAL_REV !== sentRev) pushToServer();
  } catch (e) {
    // Left dirty deliberately. The retry is the `if (DIRTY) pushToServer()` at
    // the end of every successful pull — the periodic one, the one on
    // visibilitychange, the one on 'online', and the sync button all reach it.
    // The comment here used to promise a "periodic pull/push cycle" that did
    // not exist, and a push that failed once was simply never sent again.
    setSyncStatus('offline');
  } finally {
    setSyncSpinning(false);
  }
}, 1200);

function mergeData(local, remote) {
  remote = remote || { notes: [], labels: [] };
  const byId = new Map();
  (remote.notes || []).forEach((n) => byId.set(n.id, n));
  (local.notes || []).forEach((n) => {
    const r = byId.get(n.id);
    if (!r || (n.updatedAt || 0) >= (r.updatedAt || 0)) byId.set(n.id, n);
  });
  // Labels merge last-write-wins per id, NOT as a union. A union cannot express
  // deletion: whichever side still held the label put it straight back, the
  // restored set was pushed, and the label returned for good on every device.
  // Each label now carries updatedAt, and a delete leaves a tombstone
  // (deletedAt) that travels like any other edit and wins when it is newer.
  // Absent from one side still means "that side has not heard of it", never
  // "deleted" — which is why the tombstone has to be kept and synced, and is
  // only purged long after every device has had a chance to see it.
  const labelIds = new Map();
  (remote.labels || []).forEach((l) => labelIds.set(l.id, l));
  (local.labels || []).forEach((l) => {
    const r = labelIds.get(l.id);
    if (!r || (l.updatedAt || 0) >= (r.updatedAt || 0)) labelIds.set(l.id, l);
  });
  return { notes: Array.from(byId.values()), labels: Array.from(labelIds.values()) };
}

/* ================= Persistence ================= */
/* ================= Undo / redo ================= */
// Scoped to the note currently open in the editor, and to this sitting with it:
// opening a note starts a fresh session, closing it discards the history. Undo
// therefore only ever rewrites the fields of the note you are looking at.
//
// This replaced a whole-dataset history, which was both surprising — undo in
// one note could revert an edit made in another — and dangerous: a snapshot
// taken before the first sync could restore an empty dataset over everything.
// Snapshots of a single note cannot express "no notes at all", so that class of
// failure is gone by construction rather than by guard.
const HISTORY_LIMIT = 60;
const HISTORY_COALESCE_MS = 700;
let HISTORY_NOTE_ID = null;
let UNDO_STACK = [];
let REDO_STACK = [];
let BASELINE = null;
let historyTimer = null;
let APPLYING_HISTORY = false;

function serializeNote() {
  if (!HISTORY_NOTE_ID) return null;
  const n = getNote(HISTORY_NOTE_ID);
  return n ? JSON.stringify(n) : null;
}

// Called when the editor opens or closes, and whenever a sync replaces DATA
// underneath us — in that case the entries describe a version of the note the
// server has since moved past.
function resetHistory() {
  UNDO_STACK = [];
  REDO_STACK = [];
  clearTimeout(historyTimer); historyTimer = null;
  HISTORY_NOTE_ID = editingId || null;
  BASELINE = serializeNote();
  updateHistoryButtons();
}

function commitHistory() {
  clearTimeout(historyTimer); historyTimer = null;
  const now = serializeNote();
  if (now === null) return;
  if (BASELINE === null) { BASELINE = now; return; }
  if (BASELINE === now) return;          // this edit was to some other note
  UNDO_STACK.push(BASELINE);
  if (UNDO_STACK.length > HISTORY_LIMIT) UNDO_STACK.shift();
  REDO_STACK = [];                        // a fresh edit invalidates redo
  BASELINE = now;
  updateHistoryButtons();
}

// Debounced, so a burst of typing collapses into one step rather than one per
// character.
function scheduleHistory() {
  if (!HISTORY_NOTE_ID) return;
  clearTimeout(historyTimer);
  historyTimer = setTimeout(commitHistory, HISTORY_COALESCE_MS);
  updateHistoryButtons();
}

async function applyNoteSnapshot(json) {
  const snap = JSON.parse(json);
  const idx = DATA.notes.findIndex((n) => n.id === snap.id);
  if (idx === -1) { resetHistory(); return; }   // note went away; nothing to restore into
  APPLYING_HISTORY = true;
  DATA.notes[idx] = snap;
  BASELINE = JSON.stringify(snap);
  render();
  refreshEditorFromData();
  updateHistoryButtons();
  await setDirty(true);
  try { await NKDB.set('data', DATA); } catch (e) { console.warn('Local cache write failed:', e); }
  pushToServer();
  APPLYING_HISTORY = false;
}

function undo() {
  commitHistory();                 // fold in anything still being typed
  if (!UNDO_STACK.length) return;
  const current = serializeNote();
  if (current === null) { resetHistory(); return; }
  REDO_STACK.push(current);
  applyNoteSnapshot(UNDO_STACK.pop());
}

function redo() {
  commitHistory();
  if (!REDO_STACK.length) return;
  const current = serializeNote();
  if (current === null) { resetHistory(); return; }
  UNDO_STACK.push(current);
  applyNoteSnapshot(REDO_STACK.pop());
}

function updateHistoryButtons() {
  const u = document.getElementById('editorUndoBtn');
  const r = document.getElementById('editorRedoBtn');
  if (u) u.disabled = UNDO_STACK.length === 0;
  if (r) r.disabled = REDO_STACK.length === 0;
}

async function saveLocal() {
  if (!APPLYING_HISTORY) scheduleHistory();
  LOCAL_REV++;
  await setDirty(true);
  try { await NKDB.set('data', DATA); } catch (e) { console.warn('Local cache write failed:', e); }
  pushToServer();
}

function touch(note) { note.updatedAt = Date.now(); }

/* ================= CRUD ================= */
function nextOrder() {
  return (DATA.notes.reduce((m, n) => Math.max(m, n.order || 0), 0) || 0) + 10;
}

function createNote({ title, body, items, type, color, pinned, labels, archived }) {
  const clean = (title && title.trim()) || (body && body.trim()) || (items && items.some((i) => i.text.trim()));
  if (!clean) return null;
  const note = {
    id: uid(),
    type: type || 'text',
    title: (title || '').trim(),
    body: (body || '').trim(),
    items: type === 'checklist' ? (items || []).filter((i) => i.text.trim() || items.length === 1) : [],
    color: color || 'default',
    pinned: !!pinned,
    archived: !!archived,
    trashed: false,
    trashedAt: null,
    labels: labels ? labels.filter((id) => !!findLabel(id)) : [],
    order: nextOrder(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  DATA.notes.unshift(note);
  saveLocal();
  return note;
}

function getNote(id) { return DATA.notes.find((n) => n.id === id); }

function updateNote(id, patch) {
  const n = getNote(id);
  if (!n) return;
  Object.assign(n, patch);
  touch(n);
  saveLocal();
}

function deleteForever(id) {
  DATA.notes = DATA.notes.filter((n) => n.id !== id);
  saveLocal();
  render();
}

// Each of these makes a note vanish from the view you are looking at, so each
// says so and offers the way back. The pinned flag is captured before it is
// cleared, otherwise undo would silently unpin.
function trashNote(id) {
  const n = getNote(id);
  const wasPinned = !!(n && n.pinned);
  updateNote(id, { trashed: true, trashedAt: Date.now(), pinned: false });
  render();
  showToast('Note moved to trash', 'Undo', () => {
    updateNote(id, { trashed: false, trashedAt: null, pinned: wasPinned });
    render();
  });
}
function restoreNote(id) {
  updateNote(id, { trashed: false, trashedAt: null });
  render();
  showToast('Note restored');
}
function archiveNote(id) {
  const n = getNote(id);
  const wasPinned = !!(n && n.pinned);
  updateNote(id, { archived: true, pinned: false });
  render();
  showToast('Note archived', 'Undo', () => {
    updateNote(id, { archived: false, pinned: wasPinned });
    render();
  });
}
function unarchiveNote(id) {
  updateNote(id, { archived: false });
  render();
  showToast('Note unarchived');
}
function togglePin(id) { const n = getNote(id); if (n) updateNote(id, { pinned: !n.pinned }); render(); }
function setColor(id, color) { updateNote(id, { color }); render(); }

function convertNoteType(id) {
  const n = getNote(id);
  if (!n) return;
  if (n.type === 'text') {
    const lines = (n.body || '').split('\n').map((l) => l.trim()).filter((l) => l.length);
    n.items = (lines.length ? lines : ['']).map((t) => ({ id: uid(), text: t, checked: false }));
    n.type = 'checklist';
    n.body = '';
  } else {
    n.body = (n.items || []).map((i) => i.text).filter((t) => t.trim()).join('\n');
    n.items = [];
    n.type = 'text';
  }
  touch(n);
  saveLocal();
}

function purgeOldTrash() {
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const before = DATA.notes.length;
  DATA.notes = DATA.notes.filter((n) => !(n.trashed && n.trashedAt && n.trashedAt < weekAgo));
  // Label tombstones go after 30 days, not 7. Dropping one while another device
  // still holds the live label would let that device reintroduce it, since an
  // id missing from a dataset reads as "not heard of" rather than "deleted".
  // 30 days is well past any plausible stretch of a phone being offline.
  const monthAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const labelsBefore = DATA.labels.length;
  DATA.labels = DATA.labels.filter((l) => !(l.deletedAt && l.deletedAt < monthAgo));
  if (DATA.notes.length !== before || DATA.labels.length !== labelsBefore) saveLocal();
}

// Every label read in the app goes through one of these two. A tombstone is
// still a member of DATA.labels and must never reach a sidebar row, a chip, the
// label popover or the search index; keeping that filter in one place is what
// stops the next call site from forgetting it.
function activeLabels() {
  return DATA.labels.filter((l) => !l.deletedAt);
}
function findLabel(id) {
  const l = DATA.labels.find((x) => x.id === id);
  return l && !l.deletedAt ? l : undefined;
}

function addLabel(name) {
  name = (name || '').trim();
  if (!name) return null;
  // Deliberately searches tombstones too. Re-adding a label you deleted should
  // revive that label, not mint a second id with the same name — the old id is
  // still on other devices' notes, and two labels reading "Work" is the bug
  // this whole change exists to stop.
  const existing = DATA.labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    if (existing.deletedAt) {
      delete existing.deletedAt;
      existing.updatedAt = Date.now();
      saveLocal();
      renderSidebarLabels();
    }
    return existing;
  }
  const label = { id: uid(), name, updatedAt: Date.now() };
  DATA.labels.push(label);
  saveLocal();
  renderSidebarLabels();
  return label;
}

function renameLabel(id) {
  const label = findLabel(id);
  if (!label) return;
  const name = window.prompt('Rename label', label.name);
  if (!name || !name.trim()) return;
  label.name = name.trim();
  label.updatedAt = Date.now();
  saveLocal();
  render();
}

function deleteLabel(id) {
  if (!window.confirm('Delete this label? It will be removed from all notes.')) return;
  const label = findLabel(id);
  if (!label) return;
  // A tombstone rather than a splice — see mergeData. The record stays in the
  // dataset so the deletion is something the other devices can receive;
  // activeLabels() and findLabel() keep it out of the interface.
  label.deletedAt = Date.now();
  label.updatedAt = label.deletedAt;
  // touch() every note the id comes off. Without it those notes kept their old
  // updatedAt, so a server copy that was newer for any unrelated reason won the
  // merge and carried the label reference back in with it.
  DATA.notes.forEach((n) => {
    if (!(n.labels || []).includes(id)) return;
    n.labels = n.labels.filter((lid) => lid !== id);
    touch(n);
  });
  if (VIEW.type === 'label' && VIEW.labelId === id) setView({ type: 'notes' });
  saveLocal();
  render();
}

function toggleNoteLabel(noteId, labelId) {
  const n = getNote(noteId);
  if (!n) return;
  n.labels = n.labels || [];
  const i = n.labels.indexOf(labelId);
  // Removing is always allowed (it may be a stale id); adding is not, or a
  // label deleted on another device mid-session gets re-attached here.
  if (i >= 0) n.labels.splice(i, 1);
  else if (findLabel(labelId)) n.labels.push(labelId);
  else return;
  touch(n);
  saveLocal();
}

/* Checklist helpers */
function addChecklistItem(note, text = '') {
  note.items = note.items || [];
  note.items.push({ id: uid(), text, checked: false });
  return note.items[note.items.length - 1];
}
function removeChecklistItem(note, itemId) {
  note.items = (note.items || []).filter((i) => i.id !== itemId);
}
function toggleChecklistItem(note, itemId) {
  const it = (note.items || []).find((i) => i.id === itemId);
  if (it) it.checked = !it.checked;
}

/* ================= Filtering ================= */
function matchesSearch(n, q) {
  if (!q) return true;
  q = q.toLowerCase();
  if (n.title && n.title.toLowerCase().includes(q)) return true;
  if (n.body && n.body.toLowerCase().includes(q)) return true;
  if (n.items && n.items.some((i) => i.text.toLowerCase().includes(q))) return true;
  const labelNames = (n.labels || []).map((id) => (findLabel(id) || {}).name || '');
  if (labelNames.some((name) => name.toLowerCase().includes(q))) return true;
  return false;
}

function currentList() {
  let list;
  if (SEARCH.trim()) {
    list = DATA.notes.filter((n) => !n.trashed && matchesSearch(n, SEARCH));
    return { list, flat: true };
  }
  if (VIEW.type === 'archive') list = DATA.notes.filter((n) => n.archived && !n.trashed);
  else if (VIEW.type === 'trash') list = DATA.notes.filter((n) => n.trashed);
  else if (VIEW.type === 'label') list = DATA.notes.filter((n) => !n.archived && !n.trashed && (n.labels || []).includes(VIEW.labelId));
  else list = DATA.notes.filter((n) => !n.archived && !n.trashed);
  return { list, flat: VIEW.type === 'trash' };
}

/* ================= Rendering ================= */
const pinnedGrid = document.getElementById('pinnedGrid');
const notesGrid = document.getElementById('notesGrid');
const pinnedHeading = document.getElementById('pinnedHeading');
const othersHeading = document.getElementById('othersHeading');
const viewHeading = document.getElementById('viewHeading');

// "Empty trash", sitting beside the Trash heading. Built here rather than in
// index.html to keep this to app.js and style.css.
const emptyTrashBtn = document.createElement('button');
emptyTrashBtn.type = 'button';
emptyTrashBtn.className = 'empty-trash-btn hidden';
const trashHint = document.createElement('p');
trashHint.className = 'trash-hint hidden';
trashHint.textContent = 'Notes in the trash are deleted permanently after 7 days.';
viewHeading.insertAdjacentElement('afterend', emptyTrashBtn);
emptyTrashBtn.insertAdjacentElement('afterend', trashHint);
emptyTrashBtn.addEventListener('click', () => {
  const doomed = DATA.notes.filter((n) => n.trashed);
  if (!doomed.length) return;
  const msg = doomed.length === 1
    ? 'Permanently delete 1 note? This cannot be undone.'
    : `Permanently delete all ${doomed.length} notes in the trash? This cannot be undone.`;
  if (!window.confirm(msg)) return;
  DATA.notes = DATA.notes.filter((n) => !n.trashed);
  saveLocal();
  render();
  showToast(doomed.length === 1 ? 'Note deleted' : doomed.length + ' notes deleted');
});
const emptyState = document.getElementById('emptyState');
const emptyStateText = document.getElementById('emptyStateText');

// On a phone the open note covers the whole screen, so rebuilding the grid
// behind it is work on pixels nobody can see — and it happens on every
// keystroke, every tick and every sync. Defer it and flush once on the way out.
const MQ_FULLSCREEN_EDITOR = window.matchMedia('(max-width:520px)');
let gridRenderDeferred = false;
function gridIsHidden() { return !!editingId && MQ_FULLSCREEN_EDITOR.matches; }

function render() {
  // A label view whose label has gone — deleted on another device and received
  // by a sync — would otherwise sit there with no heading and no notes, with no
  // obvious way back. Locally deleteLabel already redirects; this covers the
  // remote case, which it cannot see.
  if (VIEW.type === 'label' && !findLabel(VIEW.labelId)) { setView({ type: 'notes' }); return; }
  // The sidebar label list is part of rendering DATA, so it belongs here
  // rather than at each call site. It used to be the caller's job, and
  // pullFromServer — which replaces DATA wholesale on every sync — never did
  // it: labels stayed missing from the sidebar until something called
  // setView(), i.e. until you clicked Archive or Trash.
  renderSidebarLabels();

  const { list, flat } = currentList();
  list.sort((a, b) => (b.order || 0) - (a.order || 0));

  viewHeading.style.display = 'none';
  pinnedHeading.classList.add('hidden');
  othersHeading.classList.add('hidden');

  let pinned = [], others = [];
  if (flat || SEARCH.trim()) {
    others = list;
  } else {
    pinned = list.filter((n) => n.pinned);
    others = list.filter((n) => !n.pinned);
  }

  const label = VIEW.type === 'label' ? (findLabel(VIEW.labelId) || {}).name : null;
  if (!SEARCH.trim()) {
    if (VIEW.type === 'archive') { viewHeading.textContent = 'Archive'; viewHeading.style.display = 'block'; }
    else if (VIEW.type === 'trash') { viewHeading.textContent = 'Trash'; viewHeading.style.display = 'block'; }
    else if (VIEW.type === 'label') { viewHeading.textContent = label || 'Label'; viewHeading.style.display = 'block'; }
  }

  const trashedCount = DATA.notes.filter((n) => n.trashed).length;
  const showEmptyTrash = VIEW.type === 'trash' && !SEARCH.trim() && trashedCount > 0;
  emptyTrashBtn.classList.toggle('hidden', !showEmptyTrash);
  // Say out loud that the trash empties itself. purgeOldTrash deletes anything
  // older than a week on startup, and nothing in the UI ever mentioned it.
  trashHint.classList.toggle('hidden', !(VIEW.type === 'trash' && !SEARCH.trim()));
  if (showEmptyTrash) {
    emptyTrashBtn.innerHTML =
      '<svg viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M9 7V4h6v3"/>' +
      '<path d="M6 7l1 13a1 1 0 001 1h8a1 1 0 001-1l1-13"/></svg>' +
      '<span>Empty trash</span><span class="empty-trash-count">' + trashedCount + '</span>';
  }

  const showSections = pinned.length > 0 && others.length > 0 && !flat;
  if (showSections) { pinnedHeading.classList.remove('hidden'); othersHeading.classList.remove('hidden'); }

  if (gridIsHidden()) { gridRenderDeferred = true; return; }

  renderGrid(pinnedGrid, pinned, { pinnedContext: true });
  renderGrid(notesGrid, others, { pinnedContext: false });

  const empty = pinned.length === 0 && others.length === 0;
  emptyState.classList.toggle('hidden', !empty);
  if (empty) {
    emptyStateText.textContent = SEARCH.trim() ? 'No matching notes'
      : VIEW.type === 'archive' ? 'Your archived notes appear here'
      : VIEW.type === 'trash' ? 'No notes in trash'
      : VIEW.type === 'label' ? 'No notes with this label yet'
      : 'Notes you add appear here';
  }

  requestAnimationFrame(() => { layoutMasonry(pinnedGrid); layoutMasonry(notesGrid); });
  setupSortable();
}

function renderGrid(grid, notes, ctx) {
  grid.innerHTML = '';
  notes.forEach((n) => grid.appendChild(renderNoteCard(n, ctx)));
}

// What a screen reader reads when a card takes focus. setAttribute does not
// parse markup, so this needs no escaping — unlike everything built into
// innerHTML below it.
function cardAriaLabel(n) {
  const title = (n.title || '').trim();
  const count = (n.items || []).length;
  const rest = n.type === 'checklist'
    ? `checklist, ${count} item${count === 1 ? '' : 's'}`
    : (n.body || '').trim().slice(0, 80);
  return [title || 'Untitled note', rest].filter(Boolean).join(', ');
}

function renderNoteCard(n, ctx) {
  const el = document.createElement('div');
  el.className = 'note-card';
  // A div is not reachable by keyboard and announces nothing, so the card is
  // focusable and carries a label. NOT role="button": that role makes its
  // descendants presentational, so every real button inside the card — pin,
  // colour, label, archive, more, and Restore / Delete forever in the trash —
  // stopped being announced or reachable for a screen-reader user. Trading the
  // card's six controls for one openable card was a worse deal than the plain
  // div it replaced. (The proper fix is a dedicated "Open note" control inside
  // the card, with the actions as its siblings; this keeps both reachable
  // without that restructuring.)
  el.tabIndex = 0;
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', cardAriaLabel(n));
  el.dataset.id = n.id;
  const bg = n.color && n.color !== 'default' ? `var(--c-${n.color})` : 'var(--surface)';
  el.style.background = bg;
  el.style.setProperty('--card-bg', bg);

  const inTrash = VIEW.type === 'trash' && !SEARCH.trim();
  // Trash cards keep their actions on phones: the footer is hidden there for
  // ordinary notes (you open the note to act on it), but a trashed note only
  // opens read-only, so Restore and Delete forever would otherwise be
  // unreachable on mobile. (This said "a trashed note cannot be opened" for
  // several builds after that stopped being true — see openEditor, which
  // opened one fully editable.)
  if (inTrash) el.classList.add('in-trash');

  let inner = '';
  if (!inTrash) {
    inner += `<button class="note-pin-btn ${n.pinned ? 'pinned' : ''}" data-act="pin" title="${n.pinned ? 'Unpin' : 'Pin'} note">
      <svg viewBox="0 0 24 24"><path d="M12 2l1.8 5.6L19 9l-4 3.6.9 6.4L12 16l-3.9 3 .9-6.4L5 9l5.2-1.4z"/></svg>
    </button>`;
  }
  if (n.title) inner += `<div class="note-title">${escapeHtml(n.title)}</div>`;

  if (n.type === 'checklist') {
    const items = n.items || [];
    // Like Keep: the card lists what is still to do, and reduces the ticked
    // ones to a count. A card that keeps showing everything you have already
    // finished tells you nothing at a glance.
    const open = items.filter((i) => !i.checked);
    const done = items.filter((i) => i.checked);
    // The CSS max-height still does the real clipping; this just bounds DOM work.
    const shown = open.slice(0, PREVIEW_CHECKLIST_ITEMS);
    inner += '<ul class="note-checklist">' + shown.map((i) => `
      <li><span class="chk"></span><span>${escapeHtml(i.text)}</span></li>
    `).join('') + '</ul>';
    if (open.length > shown.length) inner += `<div class="note-checklist-more">+ ${open.length - shown.length} more</div>`;
    if (done.length) inner += `<div class="note-checklist-more">+ ${done.length} ticked</div>`;
  } else if (n.body) {
    inner += `<div class="note-body">${escapeHtml(n.body)}</div>`;
  }

  if (n.labels && n.labels.length) {
    inner += '<div class="note-labels">' + n.labels.map((id) => {
      const l = findLabel(id);
      return l ? `<span class="note-label-chip">${escapeHtml(l.name)}</span>` : '';
    }).join('') + '</div>';
  }

  if (inTrash) {
    inner += `<div class="note-footer" style="opacity:1">
      <button class="icon-btn" data-act="restore" title="Restore"><svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1015-6.7L21 8"/><path d="M21 2v6h-6"/></svg></button>
      <button class="icon-btn" data-act="delete-forever" title="Delete forever"><svg viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13a1 1 0 001 1h8a1 1 0 001-1l1-13"/></svg></button>
    </div>`;
  } else {
    const archiveIcon = n.archived
      ? `<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1015-6.7L21 8"/><path d="M21 2v6h-6"/></svg>`
      : `<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 001 1h12a1 1 0 001-1V8"/><path d="M10 13h4"/></svg>`;
    inner += `<div class="note-footer">
      <button class="icon-btn" data-act="color" title="Background options"><svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 100 20c1.5 0 2-1 2-2s-.5-1.5-.5-2 .5-1 1.5-1h1a5 5 0 005-5c0-5.5-4.5-10-9-10z"/><circle cx="7.5" cy="10.5" r="1.2"/><circle cx="12" cy="7.5" r="1.2"/><circle cx="16.5" cy="10.5" r="1.2"/></svg></button>
      <button class="icon-btn" data-act="label" title="Add label"><svg viewBox="0 0 24 24"><path d="M20.6 12.6L12 21.2 2.8 12 11.4 3.4 20.6 12.6z"/><circle cx="8.5" cy="8.5" r="1.3"/></svg></button>
      <button class="icon-btn" data-act="${n.archived ? 'unarchive' : 'archive'}" title="${n.archived ? 'Unarchive' : 'Archive'}">${archiveIcon}</button>
      <button class="icon-btn" data-act="more" title="More"><svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/></svg></button>
    </div>`;
  }

  el.innerHTML = inner;

  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target !== el) return;          // let the inner buttons handle their own keys
    e.preventDefault();
    openEditor(n.id);
  });
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) { openEditor(n.id); return; }
    e.stopPropagation();
    const act = btn.dataset.act;
    if (act === 'pin') togglePin(n.id);
    else if (act === 'restore') restoreNote(n.id);
    else if (act === 'delete-forever') { if (window.confirm('Delete this note forever?')) deleteForever(n.id); }
    else if (act === 'archive') archiveNote(n.id);
    else if (act === 'unarchive') unarchiveNote(n.id);
    else if (act === 'color') openColorPopover(btn, n.id);
    else if (act === 'label') openLabelPopover(btn, n.id);
    else if (act === 'more') openMorePopover(btn, n.id);
  });

  return el;
}

/* ---- Masonry via CSS grid row-span technique ---- */
function layoutMasonry(grid) {
  // Read the *used* row height and gap off the grid itself rather than the
  // --row/--gap custom properties on :root. The mobile breakpoint narrows the
  // gap by setting `gap` on .notes-grid directly, which leaves --gap untouched
  // — so measuring the variable made every card on a phone come out one row
  // too short and clipped the label chips off the bottom.
  const styles = getComputedStyle(grid);
  const row = parseFloat(styles.gridAutoRows) || 8;
  const gap = parseFloat(styles.rowGap) || 14;
  const cards = Array.from(grid.children);
  // Reset spans first so a previously-set span doesn't mask the true
  // content height when shrinking.
  cards.forEach((card) => { card.style.gridRowEnd = 'span 1'; });
  // scrollHeight reflects the full content height even while the card is
  // visually clipped by the grid row sizing — unlike getBoundingClientRect,
  // which only reports the clipped height and was locking every card to
  // the minimum size.
  // Measure everything first, then write everything. Interleaving a write with
  // the next card's read forced the browser to re-lay-out the whole grid once
  // per card; with 200 notes that is hundreds of synchronous layouts on every
  // render, and it is what makes the board settle in a jolt. Reading in one
  // pass costs a single flush.
  //
  // Measuring before the span is applied is safe: a card clips its content with
  // overflow:hidden, so the content's own height comes from its max-height and
  // line-clamp, not from the card's grid span.
  const measured = cards.map((card) => {
    const content = card.querySelector('.note-body, .note-checklist');
    return {
      card,
      content,
      h: card.scrollHeight,
      more: content ? content.scrollHeight > content.clientHeight + 2 : false,
    };
  });
  measured.forEach(({ card, content, h, more }) => {
    card.style.gridRowEnd = `span ${Math.ceil((h + gap + 2) / (row + gap))}`;
    if (content) card.classList.toggle('has-more', more);
  });
}
window.addEventListener('resize', debounce(() => { layoutMasonry(pinnedGrid); layoutMasonry(notesGrid); }, 150));
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => { layoutMasonry(pinnedGrid); layoutMasonry(notesGrid); });
}

/* ---- Drag & drop reordering ---- */
let sortablePinned = null, sortableOthers = null;
function setupSortable() {
  const draggable = (VIEW.type === 'notes' || VIEW.type === 'label') && !SEARCH.trim();
  if (sortablePinned) { sortablePinned.destroy(); sortablePinned = null; }
  if (sortableOthers) { sortableOthers.destroy(); sortableOthers = null; }
  if (!draggable || typeof Sortable === 'undefined') return;

  const opts = {
    group: 'notes-group',
    animation: 150,
    // 80ms was short enough that starting a scroll picked a card up instead.
    // 200ms is a deliberate press; touchStartThreshold then cancels it the
    // moment the finger travels, so a flick always scrolls and only a still
    // finger drags.
    delay: 200,
    delayOnTouchOnly: true,
    touchStartThreshold: 6,
    onEnd: onDragEnd,
  };
  sortablePinned = new Sortable(pinnedGrid, opts);
  sortableOthers = new Sortable(notesGrid, opts);
}

function onDragEnd(evt) {
  const pinnedIds = Array.from(pinnedGrid.children).map((el) => el.dataset.id);
  const otherIds = Array.from(notesGrid.children).map((el) => el.dataset.id);
  let order = pinnedIds.length + otherIds.length;
  pinnedIds.forEach((id) => {
    const n = getNote(id);
    if (n) { n.pinned = true; n.order = order--; }
  });
  otherIds.forEach((id) => {
    const n = getNote(id);
    if (n) { n.pinned = false; n.order = order--; }
  });
  saveLocal();
}

/* ================= Sidebar ================= */
const sidebar = document.getElementById('sidebar');
const sidebarScrim = document.getElementById('sidebarScrim');
// One way to open and one to close, so the drawer's state, the page lock and
// its reachability can never disagree. While closed it sits off-screen but was
// still focusable and still read out, so tabbing from the menu button walked
// invisibly through every nav item and label.
const MQ_DRAWER = window.matchMedia('(max-width: 880px)');
function setDrawer(open) {
  // Everything here is conditional on actually being in drawer mode. Above
  // 880px the sidebar is simply part of the page: no scrim, no page lock, and
  // never inert.
  const asDrawer = MQ_DRAWER.matches;
  const shown = open && asDrawer;
  sidebar.classList.toggle('open', shown);
  sidebarScrim.classList.toggle('show', shown);
  const concealed = asDrawer && !shown;
  sidebar.setAttribute('aria-hidden', concealed ? 'true' : 'false');
  if (concealed) sidebar.setAttribute('inert', ''); else sidebar.removeAttribute('inert');
  // The board scrolled away underneath the scrim otherwise.
  document.documentElement.classList.toggle('drawer-open', shown);
  document.body.classList.toggle('drawer-open', shown);
}
function closeDrawer() { setDrawer(false); }
// Re-evaluate on rotate/resize so a drawer left open does not strand the page
// locked once the layout widens past the breakpoint.
MQ_DRAWER.addEventListener('change', closeDrawer);
closeDrawer();

document.getElementById('menuBtn').addEventListener('click', () => {
  if (MQ_DRAWER.matches) setDrawer(!sidebar.classList.contains('open'));
  else sidebar.classList.toggle('collapsed');
});
sidebarScrim.addEventListener('click', closeDrawer);

document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => setView({ type: btn.dataset.view }));
});

function setView(v) {
  VIEW = v;
  SEARCH = '';
  searchInput.value = '';
  clearSearchBtn.classList.add('hidden');
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === v.type));
  closeDrawer();
  // VIEW has just changed, so the composer's draft needs re-seeding for the
  // label now open. Clicking away to get here already committed anything that
  // was half-written, so this discards nothing.
  resetComposer();
  render();
}

// Label options menu. Built here rather than in index.html so this stays a
// single-file change — index.html/app.js deploy coupling has broken this app
// twice. Reuses the shared .popover machinery, so hideAllPopovers() and the
// click-outside handler pick it up for free.
let labelMenuTarget = null;
let labelMenuPopover = null;
function ensureLabelMenuPopover() {
  if (labelMenuPopover) return labelMenuPopover;
  const pop = document.createElement('div');
  pop.className = 'popover hidden';
  pop.id = 'labelMenuPopover';
  pop.innerHTML =
    '<button class="popover-item" data-act="label-rename">Rename label</button>' +
    '<button class="popover-item" data-act="label-delete">Delete label</button>';
  pop.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    hideAllPopovers();
    if (!labelMenuTarget) return;
    if (btn.dataset.act === 'label-rename') renameLabel(labelMenuTarget);
    else deleteLabel(labelMenuTarget);
  });
  document.body.appendChild(pop);
  labelMenuPopover = pop;
  return pop;
}
function openLabelMenu(anchor, labelId) {
  const pop = ensureLabelMenuPopover();
  hideAllPopovers();
  labelMenuTarget = labelId;
  positionPopover(pop, anchor, 'right');
}

function renderSidebarLabels() {
  const list = document.getElementById('labelList');
  list.innerHTML = '';
  activeLabels().sort((a, b) => a.name.localeCompare(b.name)).forEach((l) => {
    // The row is a wrapper, not a button: the options button cannot be nested
    // inside the label button (invalid, and the clicks fight each other), so it
    // sits alongside and is positioned over the row's right edge in CSS.
    const wrap = document.createElement('div');
    wrap.className = 'label-row';

    const row = document.createElement('button');
    row.className = 'label-item' + (VIEW.type === 'label' && VIEW.labelId === l.id ? ' active' : '');
    row.innerHTML = `<svg viewBox="0 0 24 24"><path d="M20.6 12.6L12 21.2 2.8 12 11.4 3.4 20.6 12.6z"/><circle cx="8.5" cy="8.5" r="1.3"/></svg><span>${escapeHtml(l.name)}</span>`;
    row.addEventListener('click', () => setView({ type: 'label', labelId: l.id }));

    // Replaces a contextmenu handler that asked you to *type* "rename" or
    // "delete" into a prompt. iOS does not reliably fire contextmenu — long
    // press shows the system callout instead — so on a phone renaming or
    // deleting a label was simply unreachable.
    const menu = document.createElement('button');
    menu.type = 'button';
    // icon-btn/tiny are the app's standard control styles — reused rather than
    // restyled, so this button matches every other icon button by construction.
    menu.className = 'icon-btn tiny label-menu-btn popover-trigger';
    menu.title = 'Label options';
    menu.setAttribute('aria-label', 'Options for label ' + l.name);
    menu.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/></svg>';
    menu.addEventListener('click', (e) => { e.stopPropagation(); openLabelMenu(menu, l.id); });

    wrap.appendChild(row);
    wrap.appendChild(menu);
    list.appendChild(wrap);
  });
}
document.getElementById('addLabelBtn').addEventListener('click', () => {
  const name = window.prompt('New label name');
  if (name) addLabel(name);
});

/* ================= Search ================= */
const searchInput = document.getElementById('searchInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');
// Debounced: a full grid rebuild per keystroke made typing in the search box
// stutter on a long list. 120ms is below the threshold where it reads as lag.
const renderSearchResults = debounce(render, 120);
searchInput.addEventListener('input', () => {
  SEARCH = searchInput.value;
  clearSearchBtn.classList.toggle('hidden', !SEARCH);
  renderSearchResults();
});
clearSearchBtn.addEventListener('click', () => { searchInput.value = ''; SEARCH = ''; clearSearchBtn.classList.add('hidden'); render(); });

/* ================= Composer ================= */
const composer = document.getElementById('composer');
const composerTitle = document.getElementById('composerTitle');
const composerBody = document.getElementById('composerBody');
const composerActions = document.getElementById('composerActions');
const composerChecklist = document.getElementById('composerChecklist');
let draft = { type: 'text', color: 'default', items: [], pinned: false, labels: [], archived: false };
const composerPinBtn = document.getElementById('composerPinBtn');
const composerArchiveBtn = document.getElementById('composerArchiveBtn');

// A note started while a label is open belongs to that label — the same way
// Keep does it, and the same way a note started in Archive would be archived.
// Without this you had to open the new note and add the label by hand, which
// is most of the reason to be in a label view in the first place.
function currentViewLabels() {
  if (VIEW.type !== 'label' || !VIEW.labelId) return [];
  return findLabel(VIEW.labelId) ? [VIEW.labelId] : [];
}

function resetComposer() {
  draft = { type: 'text', color: 'default', items: [], pinned: false, labels: currentViewLabels(), archived: false };
  composerTitle.value = '';
  composerBody.value = '';
  composerBody.style.height = 'auto';
  composerChecklist.innerHTML = '';
  composerChecklist.classList.add('hidden');
  composerBody.classList.remove('hidden');
  composer.style.background = 'var(--surface)';
  composerActions.classList.add('hidden');
  composerPinBtn.classList.remove('on');
  composerArchiveBtn.classList.remove('on');
  renderComposerLabels();
}

// The composer had nowhere to show its labels, so one added here — otherwise
// the label attached above is invisible until after the note is saved, and you
// cannot tell it happened or take it off again.
const composerLabels = document.createElement('div');
composerLabels.className = 'composer-labels';
composerChecklist.insertAdjacentElement('afterend', composerLabels);

function renderComposerLabels() {
  composerLabels.innerHTML = draft.labels.map((id) => {
    const l = findLabel(id);
    if (!l) return '';
    return `<span class="editor-label-chip" data-id="${id}">${escapeHtml(l.name)}<button data-remove="${id}" title="Remove label"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button></span>`;
  }).join('');
  composerLabels.classList.toggle('hidden', !composerLabels.innerHTML);
  composerLabels.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const i = draft.labels.indexOf(btn.dataset.remove);
      if (i >= 0) draft.labels.splice(i, 1);
      renderComposerLabels();
    });
  });
}
composerPinBtn.addEventListener('click', () => { draft.pinned = !draft.pinned; composerPinBtn.classList.toggle('on', draft.pinned); });
composerArchiveBtn.addEventListener('click', () => { draft.archived = !draft.archived; composerArchiveBtn.classList.toggle('on', draft.archived); });
document.getElementById('composerLabelBtn').addEventListener('click', (e) => openLabelPopover(e.currentTarget, 'composer'));

function expandComposer() { composerActions.classList.remove('hidden'); }
composerTitle.addEventListener('focus', expandComposer);
composerBody.addEventListener('focus', expandComposer);
composerBody.addEventListener('input', () => { composerBody.style.height = 'auto'; composerBody.style.height = composerBody.scrollHeight + 'px'; });

document.getElementById('composerChecklistBtn').addEventListener('click', () => {
  if (draft.type === 'checklist') {
    // Toggle back to a plain text note, carrying item text over as lines.
    draft.type = 'text';
    composerBody.value = draft.items.map((i) => i.text).filter((t) => t.trim()).join('\n');
    composerChecklist.classList.add('hidden');
    // Reveal before measuring. This used to size the field while it was still
    // display:none, where scrollHeight is 0, so it was committed at height:0px
    // and came back invisible — text present in .value but no line of text and
    // nothing to tap. autoGrowRow refuses to commit a zero measurement, so it
    // cannot happen this way again.
    composerBody.classList.remove('hidden');
    autoGrowRow(composerBody);
    draft.items = [];
    return;
  }
  draft.type = 'checklist';
  // Carry over anything already typed as one item per non-empty line.
  const lines = composerBody.value.split('\n').map((l) => l.trim()).filter((l) => l.length);
  draft.items = (lines.length ? lines : ['']).map((t) => ({ id: uid(), text: t, checked: false }));
  composerBody.classList.add('hidden');
  composerChecklist.classList.remove('hidden');
  renderComposerChecklist();
});

function renderComposerChecklist() {
  composerChecklist.innerHTML = '';
  draft.items.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'editor-checklist-row' + (item.checked ? ' checked' : '');
    row.dataset.id = item.id;   // focusChecklistRow finds the new row by this
    // Mirrors the editor's row, including the way to remove an item — the
    // composer's copy had drifted and offered no way to drop a line except
    // emptying it and pressing backspace.
    row.innerHTML = `<button class="chk-toggle" role="checkbox" aria-checked="${item.checked ? 'true' : 'false'}" aria-label="${escapeHtml(item.text) || 'List item'}"></button>`
      + `<textarea rows="1" placeholder="List item">${escapeHtml(item.text)}</textarea>`
      + `<button class="row-remove" title="Remove item" aria-label="Remove item"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>`;
    row.querySelector('.row-remove').addEventListener('click', (e) => {
      e.stopPropagation();
      draft.items.splice(idx, 1);
      if (!draft.items.length) draft.items.push({ id: uid(), text: '', checked: false });
      renderComposerChecklist();
    });
    const input = row.querySelector('textarea');
    focusOnPress(input);
    input.addEventListener('input', () => { item.text = input.value; autoGrowRow(input); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        draft.items.splice(idx + 1, 0, { id: uid(), text: '', checked: false });
        renderComposerChecklist();
        setTimeout(() => {
          const inputs = composerChecklist.querySelectorAll('textarea');
          if (inputs[idx + 1]) inputs[idx + 1].focus();
        }, 0);
      } else if (e.key === 'Backspace' && input.value === '' && draft.items.length > 1) {
        e.preventDefault();
        draft.items.splice(idx, 1);
        renderComposerChecklist();
        setTimeout(() => {
          const inputs = composerChecklist.querySelectorAll('textarea');
          const focusIdx = Math.max(0, idx - 1);
          if (inputs[focusIdx]) inputs[focusIdx].focus();
        }, 0);
      }
    });
    bindTap(row.querySelector('.chk-toggle'), () => { item.checked = !item.checked; renderComposerChecklist(); });
    composerChecklist.appendChild(row);
    autoGrowRow(input);   // now attached, so scrollHeight is meaningful
  });
  const addBtn = document.createElement('button');
  addBtn.className = 'text-btn add-item-btn';
  addBtn.textContent = '+ Add item';
  bindTap(addBtn, () => {
    const item = { id: uid(), text: '', checked: false };
    draft.items.push(item);
    renderComposerChecklist();
    focusChecklistRow(composerChecklist, item.id);
  });
  composerChecklist.appendChild(addBtn);
}

document.getElementById('composerColorBtn').addEventListener('click', (e) => {
  openColorPopover(e.currentTarget, 'composer');
});

function commitComposer() {
  if (draft.type === 'checklist') {
    createNote({ type: 'checklist', title: composerTitle.value, items: draft.items, color: draft.color, pinned: draft.pinned, labels: draft.labels, archived: draft.archived });
  } else {
    createNote({ type: 'text', title: composerTitle.value, body: composerBody.value, color: draft.color, pinned: draft.pinned, labels: draft.labels, archived: draft.archived });
  }
  resetComposer();
  render();
}
document.getElementById('composerCloseBtn').addEventListener('click', commitComposer);
// Clicking outside the open composer commits it, like Keep does.
//
// Decided from the event's dispatch path rather than from where the clicked
// node is *now*. Handlers inside the composer rebuild their lists — "+ Add
// item" and the checkbox toggles call renderComposerChecklist(), the label
// popover calls renderLabelPopoverList() — which detaches the very element
// that was clicked. By the time this listener runs, composer.contains(target)
// and target.closest('.popover') both say "outside" for a click that plainly
// happened inside, so the composer committed itself and closed mid-edit.
// composedPath() is fixed when the event is dispatched and survives that.
document.addEventListener('click', (e) => {
  if (composerActions.classList.contains('hidden')) return;

  const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  if (path.length) {
    for (const node of path) {
      if (node === composer) return;
      if (node.nodeType === 1 && node.classList && node.classList.contains('popover')) return;
    }
  } else {
    if (composer.contains(e.target)) return;
    if (e.target.closest && e.target.closest('.popover')) return;
  }
  commitComposer();
});

/* ================= Editor ================= */
const editorOverlay = document.getElementById('editorOverlay');
const editorScrim = document.getElementById('editorScrim');
const editor = document.getElementById('editor');
const editorTitle = document.getElementById('editorTitle');
const editorBody = document.getElementById('editorBody');
const editorChecklist = document.getElementById('editorChecklist');
const addChecklistItemBtn = document.getElementById('addChecklistItemBtn');
const editorLabels = document.getElementById('editorLabels');
const editorPinBtn = document.getElementById('editorPinBtn');
const editorArchiveBtn = document.getElementById('editorArchiveBtn');
let editingId = null;
let checklistSortable = null;

// Checklist rows are textareas, not single-line inputs: an <input> cannot wrap,
// so any item longer than the row was clipped with no way to read or edit the
// rest of it. Keep them looking like one line until they need more.
function autoGrowRow(el) {
  el.style.height = 'auto';
  // scrollHeight is 0 while the row is still detached from the document, and
  // committing that collapses the field to nothing. Only trust a real
  // measurement; the caller re-runs this once the row is in the DOM.
  if (el.scrollHeight > 0) el.style.height = el.scrollHeight + 'px';
}

// After undo/redo the open note may have changed underneath us — or vanished,
// if the step being undone was its creation. Update the fields in place rather
// than reopening, so the reader does not lose their scroll position.
// Every way out of the editor goes through here. Hiding the overlay is only a
// third of the job: the page behind it is scroll-locked while a note is open,
// and the undo session belongs to the note being left. Deleting a note from
// its own menu used to hide the overlay directly and skip both — which left
// the whole app unable to scroll until some other path happened to call
// closeEditor(), the "open and close a note and it works again" workaround.
// A toggle that signals itself with colour alone says nothing to a screen
// reader, and its name stayed "Pin note" even once the note was pinned.
function setToggleState(btn, on, offLabel, onLabel) {
  if (!btn) return;
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  const label = on ? onLabel : offLabel;
  btn.setAttribute('aria-label', label);
  btn.title = label;
}

let editorReturnFocus = null;
function hideEditor() {
  editorReadonly = false;
  editorOverlay.classList.add('hidden');
  lockBackgroundScroll(false);
  editingId = null;
  resetHistory();
  // Anything the grid missed while it was covered gets drawn now. Without this
  // a note deleted from its own menu would leave a stale card behind, because
  // that path renders before it closes.
  if (gridRenderDeferred) { gridRenderDeferred = false; render(); }
  if (editorReturnFocus && document.contains(editorReturnFocus)) {
    try { editorReturnFocus.focus(); } catch (e) { /* element went away */ }
  }
  editorReturnFocus = null;
}

// Escape closes whatever is on top — a popover first, then the note, then the
// drawer. Nothing responded to it before.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const popoverOpen = Array.from(document.querySelectorAll('.popover'))
    .some((pop) => !pop.classList.contains('hidden'));
  if (popoverOpen) { hideAllPopovers(); return; }
  if (!editorOverlay.classList.contains('hidden')) { closeEditor(); return; }
  if (sidebar.classList.contains('open')) closeDrawer();
});

// True while the caret is in one of the open note's own text fields. Used to
// decide whether a sync may repopulate the editor underneath the person using it.
function editorFieldFocused() {
  const a = document.activeElement;
  if (!a || !editorOverlay || !editorOverlay.contains(a)) return false;
  return a.tagName === 'TEXTAREA' || a.tagName === 'INPUT';
}

function refreshEditorFromData() {
  if (!editingId) return;
  const n = getNote(editingId);
  // Not `|| n.trashed` any more: a trashed note opens read-only instead of
  // refusing to open. It still closes if the note is gone outright, which is
  // what happens when undo removes the note being edited.
  if (!n) { hideEditor(); return; }
  editorTitle.value = n.title || '';
  editor.style.background = n.color && n.color !== 'default' ? `var(--c-${n.color})` : 'var(--surface)';
  setToggleState(editorPinBtn, !!n.pinned, 'Pin note', 'Unpin note');
  setToggleState(editorArchiveBtn, !!n.archived, 'Archive', 'Unarchive');
  if (n.type === 'checklist') {
    editorBody.classList.add('hidden');
    editorChecklist.classList.remove('hidden');
    addChecklistItemBtn.classList.remove('hidden');
    renderEditorChecklist(n);
    editorChecklist.querySelectorAll('textarea').forEach(autoGrowRow);
  } else {
    editorBody.classList.remove('hidden');
    editorChecklist.classList.add('hidden');
    addChecklistItemBtn.classList.add('hidden');
    editorBody.value = n.body || '';
    autoGrowEditorBody();
  }
  renderEditorLabels(n);
  applyEditorReadonly();
}

// A note in the trash can be read but not changed. Restoring or deleting it
// stays on its card, where those actions already are.
let editorReadonly = false;
function applyEditorReadonly() {
  editor.classList.toggle('readonly', editorReadonly);
  editorTitle.readOnly = editorReadonly;
  editorBody.readOnly = editorReadonly;
  editorChecklist.querySelectorAll('textarea').forEach((t) => { t.readOnly = editorReadonly; });
  editorChecklist.querySelectorAll('button').forEach((b) => { b.disabled = editorReadonly; });
  addChecklistItemBtn.disabled = editorReadonly;
}

function autoGrowEditorBody() {
  // Via autoGrowRow for its zero-measurement guard. This used to commit
  // scrollHeight unguarded, so sizing the body while the overlay was still
  // display:none collapsed it to 0 — the same fault that made the composer's
  // field vanish.
  autoGrowRow(editorBody);
}
editorBody.addEventListener('input', autoGrowEditorBody);

// How much of the window the on-screen keyboard is covering, published as --kb
// for the stylesheet to use. The editor pads its bottom by it so the last lines
// can scroll clear, and the action bar floats above it.
//
// Sizing the OVERLAY from visualViewport was tried before and reverted, because
// a transient value during the keyboard animation stuck and collapsed the whole
// overlay to a couple of hundred pixels. The lesson was not "never use
// visualViewport", it was "never let it decide something that fails badly".
// Padding fails benignly: a wrong value is some empty space you can scroll past,
// not an unusable app. The clamp below also ignores anything that is not
// keyboard-shaped, and only resize is listened to — the scroll event was the
// one producing nonsense.
let KEYBOARD_INSET = 0;
function updateKeyboardInset() {
  const vv = window.visualViewport;
  let inset = 0;
  if (vv) {
    const raw = window.innerHeight - vv.height - vv.offsetTop;
    if (raw > 80 && raw < window.innerHeight * 0.7) inset = Math.round(raw);
  }
  KEYBOARD_INSET = inset;
  document.documentElement.style.setProperty('--kb', inset + 'px');
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', updateKeyboardInset);
}
updateKeyboardInset();

// scrollIntoView is no use here: it reckons against the scrollport, which still
// extends behind the keyboard, so it considers a field "visible" while you
// cannot see a word of it. Work out where the readable area actually ends —
// above the keyboard and above the action bar — and scroll by the shortfall.
function keepFieldVisible(el) {
  if (!el || editorOverlay.classList.contains('hidden')) return;
  const kb = KEYBOARD_INSET;   // cached by updateKeyboardInset, not re-read per keystroke
  const footer = editor.querySelector('.editor-footer');
  const safeBottom = editor.getBoundingClientRect().bottom - kb
    - (footer ? footer.offsetHeight : 0) - 10;
  const overshoot = el.getBoundingClientRect().bottom - safeBottom;
  if (overshoot > 0) editor.scrollTop += overshoot;
}

editorOverlay.addEventListener('focusin', (e) => {
  const el = e.target;
  if (!el || (el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT')) return;
  setTimeout(() => { updateKeyboardInset(); keepFieldVisible(el); }, 250);
});

// Also while typing: a growing field pushes its own last line down behind the
// keyboard, and nothing refocuses to trigger the handler above.
editorOverlay.addEventListener('input', (e) => {
  const el = e.target;
  if (!el || (el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT')) return;
  keepFieldVisible(el);
});

// Sizing the overlay from visualViewport was tried and removed. It reports
// transient values while the iOS keyboard animates, and one of those would
// stick: the overlay collapsed to a couple of hundred pixels with the note
// grid showing through underneath, and its scroll area was too short to
// scroll. The stylesheet uses 100dvh instead, which tracks the browser chrome
// without any of that. dvh does not shrink for the keyboard, so a focused
// field near the bottom can still sit behind it — that is the known trade and
// it is far better than a broken overlay.

// With the editor open the page behind it must not scroll at all — otherwise a
// swipe moves the grid, and the note's top ends up somewhere unreachable.
function lockBackgroundScroll(on) {
  document.documentElement.classList.toggle('editor-open', on);
  document.body.classList.toggle('editor-open', on);
}

function openEditor(id) {
  const n = getNote(id);
  if (!n) return;
  editingId = id;
  // BEFORE the render below, not after: renderEditorChecklist reads
  // doneCollapsed, so setting it afterwards meant the first draw of a checklist
  // used the previous note's state — open one with the ticked section expanded,
  // close it, open another, and that one came up expanded too.
  doneCollapsed = true;
  // Trashed notes are read-only. The grid's own comment claimed they could not
  // be opened at all, but tapping one opened a fully editable note you could
  // silently change while it sat in the bin.
  editorReadonly = !!n.trashed;
  // The field-by-field population lives in refreshEditorFromData; this used to
  // be a second copy of it, and the two had already drifted apart.
  refreshEditorFromData();
  resetHistory();   // a fresh undo session, scoped to this note
  // Remember what to hand focus back to, so closing does not dump the reader at
  // the top of the document.
  editorReturnFocus = document.activeElement;
  editorOverlay.classList.remove('hidden');
  lockBackgroundScroll(true);
  editor.scrollTop = 0;   // always begin at the note's title
  // The rows above were built while the overlay was still display:none, where
  // scrollHeight reads 0 and a wrapped item would stay clipped to one line.
  // Now that it has a real size, measure them properly.
  editorChecklist.querySelectorAll('textarea').forEach(autoGrowRow);
  if (n.type === 'text') requestAnimationFrame(autoGrowEditorBody);
  setTimeout(() => (n.title ? editorBody.focus() : editorTitle.focus()), 30);
}

// Ticked items drop out of the list into a collapsed "N ticked items" section
// at the bottom, the way Keep does it. Ticking something should get it out of
// your way; leaving it in place, merely struck through, means a list you have
// worked through stays as long and as noisy as when you started.
//
// The grouping is presentational only — note.items keeps its own order, so
// unticking an item returns it to where it was rather than to the end.
let doneCollapsed = true;

// Ticking is bound to pointerdown, not click, and the two are guarded against
// each other. Two separate things made a tap "not take":
//   - click arrives only after focus has moved. With the keyboard up from
//     typing in an item, iOS spends the first tap dismissing it and the button
//     never sees a click at all — hence having to tap twice.
//   - preventDefault stops that focus shift, so the row you were editing does
//     not blur out from under the gesture.
// A click still fires afterwards on browsers without pointer events, and the
// timestamp guard stops that counting as a second tick — the row is rebuilt
// between the two, so a stray click would otherwise land on its replacement.
let lastTapAt = 0;
function bindTap(btn, fn) {
  const run = (e) => {
    if (e.cancelable) e.preventDefault();
    const now = Date.now();
    if (now - lastTapAt < 350) return;
    lastTapAt = now;
    fn();
  };
  btn.addEventListener('pointerdown', run);
  btn.addEventListener('click', run);
}

// Focus must happen inside the gesture that asked for the row. A setTimeout,
// however short, breaks iOS's association between the tap and the focus() call,
// and the keyboard then refuses to open — so the field is focused but you still
// have to tap it to type into it.
// Focus on pointerdown rather than waiting for the click. A click arrives only
// after the press is released and after focus has settled, and several ordinary
// things on a phone consume that first tap instead: dismissing the keyboard,
// halting a scroll that still has momentum, a library's own touch handling.
// Whatever it is, the press itself is ours — so take focus there and the first
// tap always lands. Nothing is prevented, so iOS still places the caret where
// the finger went.
function focusOnPress(el) {
  el.addEventListener('pointerdown', () => {
    if (document.activeElement !== el) el.focus();
  });
}

function focusChecklistRow(container, id) {
  const el = container.querySelector(`[data-id="${id}"] textarea`);
  if (el) { el.focus(); autoGrowRow(el); }
}

function renderEditorChecklist(n) {
  editorChecklist.innerHTML = '';
  const items = n.items || [];
  const open = items.filter((i) => !i.checked);
  const done = items.filter((i) => i.checked);

  const makeRow = (item) => {
    const row = document.createElement('div');
    row.className = 'editor-checklist-row' + (item.checked ? ' checked' : '');
    row.dataset.id = item.id;
    row.innerHTML = `
      <svg class="row-drag" viewBox="0 0 24 24"><path d="M8 6h.01M8 12h.01M8 18h.01M16 6h.01M16 12h.01M16 18h.01"/></svg>
      <button class="chk-toggle" role="checkbox" aria-checked="${item.checked ? 'true' : 'false'}" aria-label="${escapeHtml(item.text) || 'List item'}"></button>
      <textarea rows="1" placeholder="List item">${escapeHtml(item.text)}</textarea>
      <button class="row-remove" title="Remove item" aria-label="Remove item"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
    `;
    bindTap(row.querySelector('.chk-toggle'), () => {
      toggleChecklistItem(n, item.id); touch(n); saveLocal(); renderEditorChecklist(n); render();
    });
    const input = row.querySelector('textarea');
    focusOnPress(input);
    input.addEventListener('input', () => {
      item.text = input.value; autoGrowRow(input); touch(n); saveLocal();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const idx = n.items.findIndex((i) => i.id === item.id);
        const newItem = { id: uid(), text: '', checked: false };
        n.items.splice(idx + 1, 0, newItem);
        touch(n); saveLocal(); renderEditorChecklist(n); render();
        focusChecklistRow(editorChecklist, newItem.id);
      } else if (e.key === 'Backspace' && input.value === '') {
        e.preventDefault();
        removeChecklistItem(n, item.id);
        touch(n); saveLocal(); renderEditorChecklist(n); render();
      }
    });
    row.querySelector('.row-remove').addEventListener('click', () => {
      removeChecklistItem(n, item.id); touch(n); saveLocal(); renderEditorChecklist(n); render();
    });
    editorChecklist.appendChild(row);
    autoGrowRow(input);   // now attached, so scrollHeight is meaningful
  };

  open.forEach(makeRow);

  if (done.length) {
    const header = document.createElement('button');
    header.type = 'button';
    header.className = 'checklist-done-header' + (doneCollapsed ? '' : ' open');
    header.innerHTML =
      '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>' +
      '<span>' + done.length + (done.length === 1 ? ' ticked item' : ' ticked items') + '</span>';
    header.addEventListener('click', () => { doneCollapsed = !doneCollapsed; renderEditorChecklist(n); });
    editorChecklist.appendChild(header);
    if (!doneCollapsed) done.forEach(makeRow);
  }

  if (checklistSortable) checklistSortable.destroy();
  checklistSortable = new Sortable(editorChecklist, {
    handle: '.row-drag',
    // Belt and braces, not the fix for anything observed: Sortable only calls
    // preventDefault on a filtered element, and with filter unset it never
    // reached that path. Naming the interactive elements and turning
    // preventOnFilter off means it cannot start doing so.
    filter: 'textarea, button',
    preventOnFilter: false,
    // Without this, draggable defaults to every child, which made the
    // "N ticked items" header draggable as though it were a row.
    draggable: '.editor-checklist-row',
    animation: 150,
    onEnd: () => {
      // Only rows carry a data-id; the section header does not, and ticked rows
      // are absent entirely while collapsed. Order by what is on screen and let
      // a stable sort keep everything else where it was.
      const ids = Array.from(editorChecklist.children)
        .map((el) => el.dataset.id).filter(Boolean);
      const pos = new Map(ids.map((id, i) => [id, i]));
      n.items.sort((a, b) => {
        const pa = pos.has(a.id) ? pos.get(a.id) : Infinity;
        const pb = pos.has(b.id) ? pos.get(b.id) : Infinity;
        return pa - pb;
      });
      touch(n); saveLocal();
    },
  });
}

bindTap(addChecklistItemBtn, () => {
  const n = getNote(editingId);
  if (!n) return;
  // This looked for 'input', but these rows became textareas — so it matched
  // nothing, focused nothing, and adding an item left you to tap it yourself.
  const item = addChecklistItem(n, '');
  touch(n); saveLocal(); renderEditorChecklist(n);
  focusChecklistRow(editorChecklist, item.id);
});

function renderEditorLabels(n) {
  editorLabels.innerHTML = (n.labels || []).map((id) => {
    const l = findLabel(id);
    if (!l) return '';
    return `<span class="editor-label-chip" data-id="${id}">${escapeHtml(l.name)}<button data-remove="${id}"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button></span>`;
  }).join('');
  editorLabels.classList.toggle('hidden', !editorLabels.innerHTML);
  editorLabels.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => { toggleNoteLabel(n.id, btn.dataset.remove); renderEditorLabels(getNote(n.id)); render(); });
  });
}

// Split so closing a note can FLUSH what was typed instead of rescheduling it.
// closeEditor used to call the debounced wrapper, which only pushed the commit
// 300ms further out — so a note closed within 300ms of typing still had an
// empty title and body when the "is this note empty?" check ran, and was
// deleteForever()'d. Typing into a brand new note and closing it quickly
// destroyed it outright, not even to the trash.
function commitEditorTextNow() {
  const n = getNote(editingId);
  if (!n) return;
  if (n.type === 'text') { n.title = editorTitle.value; n.body = editorBody.value; }
  else { n.title = editorTitle.value; }
  touch(n); saveLocal(); render();
}
const commitEditorText = debounce(commitEditorTextNow, 300);
editorTitle.addEventListener('input', commitEditorText);
editorBody.addEventListener('input', commitEditorText);

function closeEditor() {
  const n = getNote(editingId);
  // Nothing was editable, so there is nothing to commit and nothing to tidy
  // away — and the empty-note destructor below must not run over something
  // sitting in the trash.
  if (editorReadonly) { hideEditor(); render(); return; }
  commitEditorTextNow();   // flush, do not reschedule — see commitEditorTextNow
  if (n && n.type === 'text' && !n.title.trim() && !n.body.trim()) deleteForever(n.id);
  else if (n && n.type === 'checklist' && !n.title.trim() && !(n.items || []).some((i) => i.text.trim())) deleteForever(n.id);
  hideEditor();
  render();
}
document.getElementById('editorCloseBtn').addEventListener('click', closeEditor);
editorScrim.addEventListener('click', closeEditor);

document.getElementById('editorUndoBtn').addEventListener('click', undo);
document.getElementById('editorRedoBtn').addEventListener('click', redo);
// The usual keyboard shortcuts, ignored while typing in a field so they do not
// fight the browser's own per-field undo.
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
  e.preventDefault();
  if (e.shiftKey) redo(); else undo();
});

editorPinBtn.addEventListener('click', () => {
  togglePin(editingId);
  const n = getNote(editingId);
  // Read the state back rather than blind-toggling the class, which could drift
  // out of step with the note it is supposed to describe.
  setToggleState(editorPinBtn, !!(n && n.pinned), 'Pin note', 'Unpin note');
});
editorArchiveBtn.addEventListener('click', () => { archiveNote(editingId); closeEditor(); });
document.getElementById('editorColorBtn').addEventListener('click', (e) => openColorPopover(e.currentTarget, editingId));
document.getElementById('editorLabelBtn').addEventListener('click', (e) => openLabelPopover(e.currentTarget, editingId));
document.getElementById('editorMoreBtn').addEventListener('click', (e) => openMorePopover(e.currentTarget, editingId));

/* ================= Popovers ================= */
// align:'right' lines the popover's right edge up with the anchor's, so it
// opens back across the thing it belongs to instead of trailing away from it.
// Anything anchored to a control at the right-hand end of a row wants this;
// left alignment there leaves the menu sitting diagonally off the item.
function positionPopover(pop, anchor, align) {
  const r = anchor.getBoundingClientRect();
  pop.classList.remove('hidden');
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = Math.min(align === 'right' ? r.right - pw : r.left, window.innerWidth - pw - 12);
  let top = r.bottom + 6;
  if (top + ph > window.innerHeight - 8) top = r.top - ph - 6;
  pop.style.left = Math.max(8, left) + 'px';
  pop.style.top = Math.max(8, top) + 'px';
}
function hideAllPopovers() {
  document.querySelectorAll('.popover').forEach((p) => p.classList.add('hidden'));
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('.popover') && !e.target.closest('[data-act]') && !e.target.closest('.popover-trigger')) {
    hideAllPopovers();
  }
});

const colorPopover = document.getElementById('colorPopover');
const colorGrid = document.getElementById('colorGrid');
let colorTarget = null;
colorGrid.innerHTML = COLORS.map((c) => `<button type="button" class="color-swatch" data-key="${c.key}" style="background:${c.key === 'default' ? 'var(--surface)' : `var(--c-${c.key})`}" title="${c.label}" aria-label="${c.label}" aria-pressed="false"></button>`).join('');
colorGrid.querySelectorAll('.color-swatch').forEach((sw) => {
  sw.addEventListener('click', () => {
    const key = sw.dataset.key;
    if (colorTarget === 'composer') { draft.color = key; composer.style.background = key === 'default' ? 'var(--surface)' : `var(--c-${key})`; }
    else if (colorTarget) {
      setColor(colorTarget, key);
      if (editingId === colorTarget) editor.style.background = key === 'default' ? 'var(--surface)' : `var(--c-${key})`;
    }
    hideAllPopovers();
  });
});
function markCurrentColor(key) {
  // .color-swatch.selected was styled but never applied, so the picker gave no
  // sign of the note's current colour.
  colorGrid.querySelectorAll('.color-swatch').forEach((sw) => {
    const on = sw.dataset.key === key;
    sw.classList.toggle('selected', on);
    sw.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function openColorPopover(anchor, targetId) {
  hideAllPopovers();
  colorTarget = targetId;
  const current = targetId === 'composer'
    ? (draft.color || 'default')
    : ((getNote(targetId) || {}).color || 'default');
  markCurrentColor(current);
  positionPopover(colorPopover, anchor);
}

const morePopover = document.getElementById('morePopover');
const moreConvertBtn = document.getElementById('moreConvertBtn');
let moreTarget = null;
function openMorePopover(anchor, targetId) {
  hideAllPopovers();
  moreTarget = targetId;
  const n = getNote(targetId);
  if (n) moreConvertBtn.textContent = n.type === 'checklist' ? 'Convert to text note' : 'Convert to checklist';
  positionPopover(morePopover, anchor);
}
moreConvertBtn.addEventListener('click', () => {
  hideAllPopovers();
  if (!moreTarget) return;
  convertNoteType(moreTarget);
  render();
  // refreshEditorFromData, not openEditor: reopening threw away the undo
  // session for the note and jumped the reader back to the title.
  if (editingId === moreTarget) refreshEditorFromData();
});
document.getElementById('moreDeleteBtn').addEventListener('click', () => {
  hideAllPopovers();
  if (!moreTarget) return;
  trashNote(moreTarget);
  if (editingId === moreTarget) hideEditor();
});
document.getElementById('moreCopyBtn').addEventListener('click', () => {
  hideAllPopovers();
  const n = getNote(moreTarget);
  if (!n) return;
  const copy = JSON.parse(JSON.stringify(n));
  copy.id = uid(); copy.pinned = false; copy.order = nextOrder(); copy.createdAt = Date.now(); copy.updatedAt = Date.now();
  if (copy.items) copy.items = copy.items.map((i) => ({ ...i, id: uid() }));
  DATA.notes.unshift(copy);
  saveLocal(); render();
});

const labelPopover = document.getElementById('labelPopover');
const labelPopoverList = document.getElementById('labelPopoverList');
const labelPopoverInput = document.getElementById('labelPopoverInput');
let labelTarget = null;
function openLabelPopover(anchor, targetId) {
  hideAllPopovers();
  labelTarget = targetId;
  renderLabelPopoverList();
  positionPopover(labelPopover, anchor);
}
function currentLabelSet() {
  if (labelTarget === 'composer') return draft.labels;
  const n = getNote(labelTarget);
  return n ? (n.labels || []) : [];
}
function toggleLabelOnTarget(labelId) {
  if (labelTarget === 'composer') {
    const i = draft.labels.indexOf(labelId);
    if (i >= 0) draft.labels.splice(i, 1); else draft.labels.push(labelId);
    renderComposerLabels();
  } else {
    toggleNoteLabel(labelTarget, labelId);
  }
}
function renderLabelPopoverList() {
  const current = currentLabelSet();
  labelPopoverList.innerHTML = activeLabels().map((l) => {
    const checked = current.includes(l.id);
    return `<button type="button" class="label-popover-row ${checked ? 'checked' : ''}" data-id="${l.id}" role="checkbox" aria-checked="${checked ? 'true' : 'false'}"><span class="chk"></span><span>${escapeHtml(l.name)}</span></button>`;
  }).join('') || '<div style="padding:10px;color:var(--text-dim);font-size:13px;">No labels yet</div>';
  labelPopoverList.querySelectorAll('.label-popover-row').forEach((row) => {
    row.addEventListener('click', () => {
      toggleLabelOnTarget(row.dataset.id);
      renderLabelPopoverList();
      if (editingId === labelTarget) renderEditorLabels(getNote(labelTarget));
      render();
    });
  });
}
document.getElementById('labelPopoverAddBtn').addEventListener('click', addLabelFromPopover);
labelPopoverInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addLabelFromPopover(); });
function addLabelFromPopover() {
  const name = labelPopoverInput.value.trim();
  if (!name) return;
  const label = addLabel(name);
  labelPopoverInput.value = '';
  if (labelTarget) toggleLabelOnTarget(label.id);
  renderLabelPopoverList();
  if (editingId === labelTarget) renderEditorLabels(getNote(labelTarget));
  render();
}

/* ================= Theme ================= */
// Dark unless you have explicitly chosen otherwise with the toggle.
//
// Deliberately a NEW storage key. The previous code called applyTheme() on
// every load and persisted the result — including the automatic default — so
// every existing install already holds a value under 'nk_theme' that is
// indistinguishable from a deliberate choice. Reading that key would pin those
// installs to whatever the OS happened to say the first time the app was ever
// opened, and changing the default here would silently do nothing on exactly
// the devices that matter. The old key is left untouched so rolling this build
// back restores the previous behaviour intact.
const THEME_KEY = 'nk_theme_v2';
const DEFAULT_THEME = 'dark';

const themeBtn = document.getElementById('themeBtn');
// `remember` is only true for an explicit toggle — never for the default.
function applyTheme(t, remember) {
  document.documentElement.setAttribute('data-theme', t);
  if (remember) localStorage.setItem(THEME_KEY, t);
}
themeBtn.addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(cur, true);
});

/* ================= Sync UI ================= */
const syncBtn = document.getElementById('syncBtn');
const syncIcon = document.getElementById('syncIcon');
function setSyncSpinning(on) { syncIcon.style.animation = on ? 'spin .8s linear infinite' : 'none'; }
function setSyncStatus(status) { syncBtn.title = status === 'ok' ? 'Synced with Nextcloud' : 'Offline — changes saved locally'; syncBtn.style.color = status === 'ok' ? '' : 'var(--danger)'; }
syncBtn.addEventListener('click', () => pullFromServer(true));
const styleTag = document.createElement('style');
styleTag.textContent = '@keyframes spin{to{transform:rotate(360deg)}}';
document.head.appendChild(styleTag);

// Optionally carries an action. Trashing and archiving happened silently and
// could not be taken back — the editor's undo is scoped to one note's contents,
// so it never covered them. Keep answers this with an Undo in the toast.
function showToast(msg, actionLabel, onAction) {
  const t = document.getElementById('toast');
  t.innerHTML = '';
  const text = document.createElement('span');
  text.textContent = msg;
  t.appendChild(text);
  if (actionLabel && onAction) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      t.classList.add('hidden');
      clearTimeout(showToast._t);
      onAction();
    });
    t.appendChild(btn);
  }
  t.classList.remove('hidden');
  clearTimeout(showToast._t);
  // Longer when there is something to act on — 3.5s is not enough to notice an
  // Undo, move a thumb to it and press it.
  showToast._t = setTimeout(() => t.classList.add('hidden'), actionLabel ? 7000 : 3500);
}

/* ================= Init ================= */
let SHELL_STATUS = null;
let SW_ERROR = null;

// Tap the build badge for this. There is no devtools on a phone, and every
// interesting offline failure (worker never registered, registered but not
// controlling, controlling but over an empty cache, blocked by a proxy header)
// looks identical from the outside: "it doesn't open". This prints the
// difference in one screenshottable panel.
async function buildDiagnostics() {
  const L = [];
  const yn = (v) => (v ? 'yes' : 'NO');
  L.push('build       ' + BUILD_ID);
  L.push('stylesheet  ' + (CSS_BUILD || 'unknown') + (cssMismatch() ? '   <-- MISMATCH' : ''));
  L.push('origin      ' + window.location.origin);
  L.push('secure ctx  ' + yn(window.isSecureContext));
  L.push('online      ' + yn(navigator.onLine));
  L.push('standalone  ' + yn(window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true));
  L.push('protocol    ' + window.location.protocol);
  // Which browser/OS this is narrows "no service worker" a lot: private
  // browsing, an old WebKit and a certificate error all present the same way.
  L.push('agent       ' + navigator.userAgent);

  if (!('serviceWorker' in navigator)) {
    L.push('worker      UNAVAILABLE — untrusted TLS cert or private browsing');
  } else {
    L.push('controller  ' + yn(navigator.serviceWorker.controller));
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) L.push('registration NONE');
      else {
        L.push('scope       ' + reg.scope);
        L.push('states      installing=' + yn(reg.installing) + ' waiting=' + yn(reg.waiting) + ' active=' + yn(reg.active));
      }
    } catch (e) { L.push('registration lookup failed: ' + e.message); }
  }
  if (SW_ERROR) L.push('register err ' + SW_ERROR);

  try {
    const keys = await caches.keys();
    L.push('caches      ' + (keys.join(', ') || 'NONE'));
  } catch (e) { L.push('caches      unavailable: ' + e.message); }

  if (SHELL_STATUS) {
    L.push('shell       ' + SHELL_STATUS.have + '/' + SHELL_STATUS.total);
    if (SHELL_STATUS.missing.length) L.push('missing     ' + SHELL_STATUS.missing.join(' '));
  } else {
    L.push('shell       no answer from worker');
  }

  try {
    const d = await NKDB.get('data');
    L.push('notes cached ' + (((d || {}).notes) || []).length);
  } catch (e) { L.push('notes cached read failed: ' + e.message); }

  return L.join('\n');
}

function toggleDiagnostics() {
  let panel = document.getElementById('diagPanel');
  if (panel) { panel.remove(); return; }
  panel = document.createElement('pre');
  panel.id = 'diagPanel';
  panel.className = 'diag-panel';
  panel.textContent = 'collecting…';
  panel.addEventListener('click', () => panel.remove());
  document.body.appendChild(panel);
  buildDiagnostics().then((t) => { panel.textContent = t + '\n\n(tap to close)'; });
}

// Shown at the bottom of the sidebar — behind the drawer on mobile, out of the
// way on desktop. Kept rather than deleted because the build number is the only
// thing that proves a deploy actually landed, and it is the way into the
// diagnostics panel.
// Debug mode is off for everyone by default, and sticky per device once turned
// on: visit <app-url>/#debug to enable, /#debug-off to disable. The hash is
// stripped afterwards so it does not linger in the PWA's start URL. The build
// number also always goes to the console, so it is readable even with the
// stamp hidden.
const DEBUG_KEY = 'nk_debug';
function debugModeEnabled() {
  try {
    const h = (window.location.hash || '').toLowerCase();
    if (h === '#debug') localStorage.setItem(DEBUG_KEY, '1');
    else if (h === '#debug-off') localStorage.removeItem(DEBUG_KEY);
    if (h === '#debug' || h === '#debug-off') {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    return localStorage.getItem(DEBUG_KEY) === '1';
  } catch (e) {
    return false; // private mode with storage denied: just stay hidden
  }
}

function updateBuildStamp() {
  const badge = document.getElementById('buildStamp');
  if (!badge) return;
  badge.classList.toggle('visible', debugModeEnabled());
  // Just the build number. It is the one thing worth reading at a glance —
  // proof that a deploy landed — and it is the only reason this line exists.
  // Worker state and shell counts moved into the diagnostics panel behind a
  // tap: useful when something is wrong, jargon the rest of the time. The
  // case that must not be missed, offline being impossible at all, already
  // announces itself in a banner.
  badge.textContent = 'Build ' + BUILD_ID;
}

// Ask the worker to top up the shell cache and tell us what it holds.
function checkShellCache() {
  const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
  if (!sw) return;
  const ch = new MessageChannel();
  ch.port1.onmessage = (e) => {
    SHELL_STATUS = e.data;
    if (e.data && e.data.missing && e.data.missing.length) {
      console.warn('[nk] shell cache incomplete, missing:', e.data.missing);
    }
  };
  try { sw.postMessage({ type: 'shell-check' }, [ch.port2]); } catch (e) { /* ignore */ }
}

// The failure modes the app cannot fix for itself. In both of these the browser
// refuses to give us a service worker, so offline can never work no matter what
// the code does — say why, loudly, instead of leaving it as three small words
// in the corner badge.
function offlineBlocker() {
  if (!window.isSecureContext) return 'insecure';
  // An https:// origin that still has no navigator.serviceWorker is almost
  // always a certificate the browser does not trust: service workers are
  // disabled on any origin with a TLS error, and clicking through the warning
  // does not re-enable them. (Private browsing is the other cause.)
  if (!('serviceWorker' in navigator)) {
    return window.location.protocol === 'https:' ? 'untrusted-cert' : 'no-sw';
  }
  return null;
}

function warnIfOfflineImpossible() {
  const why = offlineBlocker();
  if (!why) return;
  const origin = escapeHtml(window.location.origin);
  const msg = {
    insecure: 'Offline mode is unavailable: this app was opened over an insecure connection ('
      + origin + '), and browsers only allow offline caching on HTTPS. Open your HTTPS address '
      + 'instead, then re-add it to your home screen.',
    'untrusted-cert': 'Offline mode is unavailable: the browser is not exposing service workers on '
      + origin + '. That almost always means the TLS certificate is not trusted — browsers disable '
      + 'service workers on any origin with a certificate warning, and continuing past the warning '
      + 'does not re-enable them. Install a certificate your device trusts for this hostname (or '
      + 'check you are not in a private browsing window).',
    'no-sw': 'Offline mode is unavailable: this browser does not support service workers.',
  }[why];
  const bar = document.createElement('div');
  bar.className = 'insecure-banner';
  bar.textContent = msg;
  document.body.appendChild(bar);
}

// Registered before anything else, and deliberately independent of everything
// else. This used to sit at the end of init(), which meant a single throw
// anywhere above it — a DOM id that moved between a deploy's index.html and its
// app.js, a bad cached note, one unguarded lookup — silently cost the app its
// service worker, and with it the cache and the ability to open away from home.
// Nothing on screen said so, and the app looked fine until you were somewhere
// with no route to the server. Touches no DOM and no network, so there is
// nothing here for the rest of the app to break.
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    navigator.serviceWorker.register('/sw.js')
      // Swallowing this was hiding the most useful sentence available: a proxy
      // CSP, a bad MIME type on sw.js or a scope violation all land here.
      .catch((e) => { SW_ERROR = (e && e.message) || String(e); });
    navigator.serviceWorker.addEventListener('controllerchange', checkShellCache);
    // "pending" resolves to "offline-ready" shortly after first install
    setTimeout(checkShellCache, 3000);
    checkShellCache();
  } catch (e) {
    SW_ERROR = (e && e.message) || String(e);
  }
}

async function init() {
  registerServiceWorker();

  updateBuildStamp();
  applyTheme(localStorage.getItem(THEME_KEY) || DEFAULT_THEME, false);
  resetComposer();

  try {
    const cachedData = await NKDB.get('data');
    const cachedVersion = await NKDB.get('version');
    const cachedDirty = await NKDB.get('dirty');
    if (cachedData) DATA = cachedData;
    if (cachedVersion) SERVER_VERSION = cachedVersion;
    // Restore it BEFORE the first pull, or that pull discards whatever went
    // unsynced last session.
    DIRTY = cachedDirty === true;
  } catch (e) {
    console.warn('Local cache read failed, starting fresh from Nextcloud:', e);
  }
  purgeOldTrash();
  render();

  // Cosmetic wiring — isolated so it can never take anything else down.
  try {
    warnIfOfflineImpossible();
    const stamp = document.getElementById('buildStamp');
    if (stamp) stamp.addEventListener('click', toggleDiagnostics);
  } catch (e) {
    console.warn('Non-fatal UI wiring failed:', e);
  }

  // These must be wired up BEFORE the first network round-trip: off the home
  // network the server is unreachable and those requests hang until they time
  // out, and anything awaited after them would not happen for that whole
  // window.
  setInterval(() => { if (document.visibilityState === 'visible') pullFromServer(false); }, 20000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pullFromServer(false); });
  window.addEventListener('online', () => pullFromServer(false));

  await pingServer();
  await pullFromServer(true);
}
init();
