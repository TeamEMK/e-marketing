// ══════════════════════════════════════════════════════
// ✉️ COMPOSE EMAIL — admin only (backend/routes/compose-mail.js)
// To and CC take app users from a dropdown or any typed address. The message
// box is a contenteditable editor driven by execCommand (bold, italic,
// colours, lists, links …). Attachments up to 4 MB in total. Below the form
// every admin sees the log of emails sent from here (subject only); it cannot
// be deleted.
// ══════════════════════════════════════════════════════
const CE_MAX_BYTES = 4 * 1024 * 1024;
const CE_MAX_FILES = 10;
const CE_MAX_RECIPIENTS = 100;        // To + CC, the same cap as the server
const CE_EMAIL_RE = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;
// Simran Gurnani is copied on every email unless the sender removes her: CC
// starts with her when the tab is first opened and after each send or Clear.
const CE_DEFAULT_CC = ['gurnani.simran@e-marketing.io'];
const CE_CHIPS_SHOWN = 10;            // past this many, the rest fold into "+N more"
let CE_USERS = [];                    // [{ name, email }] — app users, for the dropdowns and the log
const CE = { to: [], cc: [], files: [] };
const CE_EXPANDED = { to: false, cc: false };
let CE_RANGE = null;                  // the editor's last selection; toolbar inputs take the focus away
let _ceSending = false;
let _ceStarted = false;
let CE_FROM_NAME = '';                // the app's usual sender name, from the server

async function loadComposeMail(){
  // The name the mail goes out under, the same as the app's other emails
  // (SMTP_FROM_NAME on the server); the line under the editor shows it.
  if (!CE_FROM_NAME) api('/api/compose-mail/sender').then(r => {
    if (!r || !r.name) return;
    CE_FROM_NAME = r.name;
    if (CE_CARD) { CE_CARD.from(r.name); return; }
    if (_ceCard()) return;   // the React card takes it when it registers
    document.getElementById('ceFromName').textContent = r.name;
    document.getElementById('ceFromAs').hidden = false;
  });
  if (_ceCard() && !CE_CARD && !_ceCardMounting) { _ceCardMounting = true; emkReactMount('cecard', document.getElementById('ceCard')); }
  // Defaults once per page load; coming back to the tab keeps what was there.
  if (!_ceStarted) { _ceStarted = true; CE.cc = [...CE_DEFAULT_CC]; }
  if (!CE_USERS.length) {
    const users = await api('/api/users');
    CE_USERS = (Array.isArray(users) ? users : [])
      .map(u => ({ name: u.name || '', email: String(u.notification_email || u.email || '').trim() }))
      .filter(u => CE_EMAIL_RE.test(u.email))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  if (!window._ceSelHooked) {
    window._ceSelHooked = true;
    document.addEventListener('selectionchange', ceSaveRange);
  }
  ceRenderChips('to'); ceRenderChips('cc'); ceRenderFiles();
  ceLoadLog();
}

// The chips, the attachment chips and the log are React
// (frontend/src/pages/ComposeMail.jsx) since 2026-10-30: #ceChips_to,
// #ceChips_cc, #ceFiles and #ceLogWrap carry data-react. ceView hands a part
// its view and says whether it did, so each renderer keeps its old markup as
// the fallback. Everything else on the page stays here.
// A part can have several listeners (the React card reads the chips and
// files too); ceSubscribe returns the unsubscribe.
const CE_SUBS = {}, _ceViews = {};
function ceSubscribe(part, fn) {
  (CE_SUBS[part] = CE_SUBS[part] || new Set()).add(fn);
  if (_ceViews[part]) fn(_ceViews[part]);
  return () => CE_SUBS[part].delete(fn);
}
function _ceTell(part, view) {
  _ceViews[part] = view;
  const subs = CE_SUBS[part];
  if (subs) subs.forEach(fn => fn(view));
  return !!(subs && subs.size);
}
const CE_REACT_PAGE = { to: 'cechipsto', cc: 'cechipscc', files: 'cefiles', log: 'celog' };
function ceView(part, el, view) {
  // The React card draws the chips and files itself: hand them over, never
  // mount a separate root into its markup.
  if (part !== 'log' && _ceCard()) { _ceTell(part, view); return true; }
  if (!el || !el.dataset.react) return false;
  if (!_ceTell(part, view)) emkReactMount(CE_REACT_PAGE[part], el);
  return true;
}

// The rest of the compose card (address boxes and their suggestions, Remove
// all, subject, toolbar, editor, attach, Send / Clear) is React since
// 2026-11-01 (CeCard in ComposeMail.jsx, mounted on #ceCard). The state stays
// here (CE, CE_USERS); the card calls the functions below, and Send / Clear
// take an io from it instead of reading the old inputs. The editor stays a
// plain contenteditable #ceEditor that React never re-renders, so the
// execCommand toolbar works on it unchanged.
let CE_CARD = null, _ceCardMounting = false;   // { from(name), reset() } from the card
const _ceCard = () => !!document.getElementById('ceCard')?.dataset.react;
function ceCardSetReact(o) {
  CE_CARD = o;
  if (!o) return;
  o.from(CE_FROM_NAME);
  ceRenderChips('to'); ceRenderChips('cc'); ceRenderFiles();
}
function ceUsers() { return CE_USERS; }
function ceList(field) { return CE[field]; }
function ceIsEmail(s) { return CE_EMAIL_RE.test(String(s || '')); }
function cePopLast(field) { if (CE[field].length) { CE[field].pop(); ceRenderChips(field); } }

// ── To / CC ──
function ceLabel(email){
  const u = CE_USERS.find(x => x.email.toLowerCase() === String(email).toLowerCase());
  return u ? u.name : email;
}
function ceAdd(field, email){
  email = String(email || '').trim();
  if (!CE_EMAIL_RE.test(email)) { showToast(`"${email}" is not a valid email address.`, 'error'); return false; }
  if (!CE[field].some(e => e.toLowerCase() === email.toLowerCase())) CE[field].push(email);
  ceRenderChips(field);
  return true;
}
function ceRemove(field, i){ CE[field].splice(i, 1); ceRenderChips(field); }
function ceRenderChips(field){
  const box = document.getElementById('ceChips_' + field);
  if (!box && !_ceCard()) return;   // the React card has no such box, but still wants the view
  const list = CE[field];
  // A long list (e.g. All users) shows its first chips and folds the rest.
  const fold = list.length > CE_CHIPS_SHOWN + 2 && !CE_EXPANDED[field];
  const shown = fold ? list.slice(0, CE_CHIPS_SHOWN) : list;
  if (!ceView(field, box, { list: [...list], expanded: CE_EXPANDED[field] })) box.innerHTML = shown.map((e, i) => {
    const name = ceLabel(e);
    return `<span class="ce-chip" title="${dtEscape(e)}">${dtEscape(name)}` +
      (name !== e ? ` <span class="ce-chip-mail">${dtEscape(e)}</span>` : '') +
      `<button type="button" onclick="ceRemove('${field}',${i})" title="Remove">✕</button></span>`;
  }).join('') +
    (fold ? `<button type="button" class="ce-chip ce-more" onclick="ceToggleMore('${field}')">+${list.length - CE_CHIPS_SHOWN} more</button>` : '') +
    (!fold && list.length > CE_CHIPS_SHOWN + 2 ? `<button type="button" class="ce-chip ce-more" onclick="ceToggleMore('${field}')">Show less</button>` : '');
  const clearBtn = document.getElementById('ceClearAll_' + field);
  if (clearBtn) {
    clearBtn.style.display = list.length > 1 ? '' : 'none';
    clearBtn.textContent = `Remove all (${list.length})`;
  }
}
function ceToggleMore(field){ CE_EXPANDED[field] = !CE_EXPANDED[field]; ceRenderChips(field); }
// Every app user at once. Someone already in the other field is left there,
// so nobody is both in To and in CC.
function ceAddAll(field){
  const other = new Set(CE[field === 'to' ? 'cc' : 'to'].map(e => e.toLowerCase()));
  const have = new Set(CE[field].map(e => e.toLowerCase()));
  let added = 0;
  for (const u of CE_USERS) {
    const k = u.email.toLowerCase();
    if (other.has(k) || have.has(k)) continue;
    CE[field].push(u.email); have.add(k); added++;
  }
  ceRenderChips(field);
  showToast(added ? `Added ${added} user${added === 1 ? '' : 's'} to ${field === 'to' ? 'To' : 'CC'}.` : 'Every user is already added.');
}
function ceRemoveAll(field){ CE[field] = []; CE_EXPANDED[field] = false; ceRenderChips(field); }
function ceSuggest(field){
  const input = document.getElementById('ceInput_' + field);
  const list = document.getElementById('ceSug_' + field);
  const raw = input.value.trim(), q = raw.toLowerCase();
  if (!q) { list.style.display = 'none'; list.innerHTML = ''; return; }
  const taken = new Set(CE[field].map(e => e.toLowerCase()));
  const hits = CE_USERS.filter(u => !taken.has(u.email.toLowerCase()) &&
    (u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))).slice(0, 8);
  // A typed address that is nobody in the list can be added as it is.
  if (CE_EMAIL_RE.test(raw) && !hits.some(u => u.email.toLowerCase() === q) && !taken.has(q)) hits.push({ email: raw, typed: true });
  if (!hits.length) { list.style.display = 'none'; list.innerHTML = ''; return; }
  list.innerHTML = hits.map((u, i) =>
    `<div class="ce-sug${i === 0 ? ' active' : ''}" data-email="${dtEscape(u.email)}" onmousedown="event.preventDefault();cePick('${field}', this.dataset.email)">` +
    (u.typed ? `➕ Add <b>${dtEscape(u.email)}</b>` : `<b>${dtEscape(u.name)}</b><span>${dtEscape(u.email)}</span>`) + `</div>`
  ).join('');
  list.style.display = 'block';
}
function cePick(field, email){
  const input = document.getElementById('ceInput_' + field);
  if (ceAdd(field, email)) { input.value = ''; ceSuggest(field); input.focus(); }
}
function ceKey(field, ev){
  const input = ev.target;
  const items = [...document.querySelectorAll(`#ceSug_${field} .ce-sug`)];
  const at = items.findIndex(x => x.classList.contains('active'));
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    if (!items.length) return;
    ev.preventDefault();
    const next = (at + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items.forEach((x, i) => x.classList.toggle('active', i === next));
    return;
  }
  if (['Enter', ',', ';', 'Tab'].includes(ev.key)) {
    if (!input.value.trim()) return;   // nothing typed: Tab moves on as usual
    ev.preventDefault();
    cePick(field, items.length && at >= 0 ? items[at].dataset.email : input.value.trim());
    return;
  }
  if (ev.key === 'Backspace' && !input.value && CE[field].length) { CE[field].pop(); ceRenderChips(field); }
}
// Pasting several addresses at once (comma, semicolon, space or new line).
function cePaste(field, ev){
  const text = (ev.clipboardData || window.clipboardData)?.getData('text') || '';
  if (cePasteText(field, text)) ev.preventDefault();
}
// Several pasted addresses become chips; true when it took the paste (two or
// more parts), false to let a single one go into the box as typed.
function cePasteText(field, text){
  const parts = String(text || '').split(/[\s,;]+/).map(s => s.replace(/^.*<|>$/g, '').trim()).filter(Boolean);
  if (parts.length < 2) return false;
  const bad = parts.filter(p => !CE_EMAIL_RE.test(p));
  parts.filter(p => CE_EMAIL_RE.test(p)).forEach(p => { if (!CE[field].some(e => e.toLowerCase() === p.toLowerCase())) CE[field].push(p); });
  ceRenderChips(field);
  if (bad.length) showToast(`Not added (not an email address): ${bad.join(', ')}`, 'error');
  return true;
}
function ceBlur(field){
  setTimeout(() => { const l = document.getElementById('ceSug_' + field); if (l) l.style.display = 'none'; }, 150);
  const input = document.getElementById('ceInput_' + field);
  const text = input.value.trim();
  if (text && CE_EMAIL_RE.test(text)) { ceAdd(field, text); input.value = ''; }
}

// ── Editor ──
function ceSaveRange(){
  const ed = document.getElementById('ceEditor');
  const sel = window.getSelection();
  if (ed && sel && sel.rangeCount && ed.contains(sel.anchorNode)) CE_RANGE = sel.getRangeAt(0).cloneRange();
}
function ceRestoreRange(){
  const ed = document.getElementById('ceEditor');
  ed.focus();
  if (CE_RANGE) { const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(CE_RANGE); }
}
function ceCmd(cmd, value){
  ceRestoreRange();
  // Colours and sizes as inline styles, which every mail app keeps.
  try { document.execCommand('styleWithCSS', false, true); } catch (e) {}
  document.execCommand(cmd, false, value == null ? null : value);
  ceSaveRange();
}
// Clear format: the selected text when there is a selection in the message,
// otherwise the whole message (a click with only the cursor in it, or after
// Ctrl+A pressed outside the box, used to do nothing at all). Done through
// execCommand so Undo brings it back.
function ceClearFormat(){
  const ed = document.getElementById('ceEditor');
  const sel = window.getSelection();
  // Links are removed only when the range holds one: an unlink with nothing to
  // do still counts as a step, and Undo then seemed to do nothing the first time.
  const hasLink = r => [...ed.querySelectorAll('a')].some(a => r.intersectsNode(a));
  const selected = sel && sel.rangeCount && !sel.isCollapsed && ed.contains(sel.getRangeAt(0).commonAncestorContainer);
  if (selected) {
    const r = sel.getRangeAt(0);
    const link = hasLink(r);
    CE_RANGE = r.cloneRange();
    ceCmd('removeFormat');
    if (link) ceCmd('unlink');
    return;
  }
  if (!(ed.innerText || '').trim()) return;
  const all = document.createRange();
  all.selectNodeContents(ed);
  CE_RANGE = all;
  const link = !!ed.querySelector('a');
  ceCmd('removeFormat');
  if (link) ceCmd('unlink');
  // Anything removeFormat leaves on whole lines (e.g. a pasted <div style=…>) goes too.
  ed.querySelectorAll('[style]').forEach(el => el.removeAttribute('style'));
  showToast('Formatting removed from the whole message.');
}

async function ceLink(){
  const saved = CE_RANGE ? CE_RANGE.cloneRange() : null;
  const url = await appPromptText('Paste the link address.', { title: 'Insert link', placeholder: 'https://', okLabel: 'Insert' });
  if (typeof url !== 'string' || !url.trim()) return;
  let href = url.trim();
  if (!/^(https?:\/\/|mailto:)/i.test(href)) href = 'https://' + href;
  CE_RANGE = saved;
  if (!saved || saved.collapsed) {
    // Nothing selected: the address itself becomes the link text.
    ceRestoreRange();
    document.execCommand('insertHTML', false, `<a href="${dtEscape(href)}">${dtEscape(href)}</a>&nbsp;`);
    ceSaveRange();
  } else ceCmd('createLink', href);
}

// ── Attachments ──
function ceFilesBytes(){ return CE.files.reduce((n, f) => n + f.size, 0); }
function ceSize(n){ return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
function cePickFiles(input){
  const tooBig = [];
  for (const f of [...(input.files || [])]) {
    if (CE.files.some(x => x.name === f.name && x.size === f.size)) continue;
    if (CE.files.length >= CE_MAX_FILES) { showToast(`At most ${CE_MAX_FILES} files can be attached.`, 'error'); break; }
    if (ceFilesBytes() + f.size > CE_MAX_BYTES) { tooBig.push(f.name); continue; }
    CE.files.push(f);
  }
  if (tooBig.length) showToast(`Attachments can be 4 MB in total. Not added: ${tooBig.join(', ')}`, 'error');
  input.value = '';
  ceRenderFiles();
}
function ceRemoveFile(i){ CE.files.splice(i, 1); ceRenderFiles(); }
function ceRenderFiles(){
  const box = document.getElementById('ceFiles');
  const info = document.getElementById('ceFilesInfo');
  if (!box && !_ceCard()) return;   // the React card has no such box, but still wants the view
  if (!ceView('files', box, { files: CE.files.map(f => ({ name: f.name, size: f.size })), bytes: ceFilesBytes() })) box.innerHTML = CE.files.map((f, i) =>
    `<span class="ce-chip ce-file">📎 ${dtEscape(f.name)} <span class="ce-chip-mail">${ceSize(f.size)}</span>` +
    `<button type="button" onclick="ceRemoveFile(${i})" title="Remove">✕</button></span>`).join('');
  if (info) info.textContent = CE.files.length ? `${ceSize(ceFilesBytes())} of 4 MB` : 'Up to 4 MB in total';
}

// ── Send / clear ──
// What Send and Clear read and set, off the old form's inputs; the React card
// passes its own.
function ceDomIO(){
  const btn = document.getElementById('ceSendBtn');
  return {
    pending: f => document.getElementById('ceInput_' + f).value.trim(),
    clearPending: f => { document.getElementById('ceInput_' + f).value = ''; },
    subject: () => document.getElementById('ceSubject').value.trim(),
    editor: () => document.getElementById('ceEditor'),
    busy: on => { btn.disabled = on; btn.textContent = on ? 'Sending…' : 'Send'; },
  };
}
async function ceSend(io){
  if (_ceSending) return;
  io = io || ceDomIO();
  // An address still typed in a box, not yet turned into a chip, counts too.
  for (const f of ['to', 'cc']) {
    const text = io.pending(f);
    if (text) { if (!ceAdd(f, text)) return; io.clearPending(f); }
  }
  const subject = io.subject();
  const ed = io.editor();
  if (!CE.to.length) return showToast('Add at least one address in To.', 'error');
  const inTo = new Set(CE.to.map(e => e.toLowerCase()));
  const total = CE.to.length + CE.cc.filter(e => !inTo.has(e.toLowerCase())).length;
  if (total > CE_MAX_RECIPIENTS) return showToast(`At most ${CE_MAX_RECIPIENTS} addresses in To and CC together (now ${total}).`, 'error');
  if (!subject) return showToast('Add a subject.', 'error');
  if (!(ed.innerText || '').trim() && !CE.files.length) return showToast('Write the message.', 'error');

  const fd = new FormData();
  fd.append('to', JSON.stringify(CE.to));
  fd.append('cc', JSON.stringify(CE.cc));
  fd.append('subject', subject);
  fd.append('html', ed.innerHTML);
  CE.files.forEach(f => fd.append('files', f, f.name));

  _ceSending = true; io.busy(true);
  try {
    const r = await fetch('/api/compose-mail/send', { method: 'POST', body: fd, credentials: 'include' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) { showToast(j.error || `The email could not be sent (HTTP ${r.status}).`, 'error'); return; }
    showToast('✅ Email sent');
    ceReset();
  } catch (e) {
    showToast('Network problem — the email was NOT sent. Please try again.', 'error');
  } finally {
    _ceSending = false; io.busy(false);
    ceLoadLog();
  }
}
function ceReset(){
  CE.to = []; CE.cc = [...CE_DEFAULT_CC]; CE.files = []; CE_RANGE = null;
  CE_EXPANDED.to = CE_EXPANDED.cc = false;
  if (CE_CARD) { CE_CARD.reset(); ['to', 'cc'].forEach(ceRenderChips); }
  else {
    ['to', 'cc'].forEach(f => { document.getElementById('ceInput_' + f).value = ''; ceRenderChips(f); });
    document.getElementById('ceSubject').value = '';
    document.getElementById('ceEditor').innerHTML = '';
  }
  ceRenderFiles();
}
async function ceClear(io){
  io = io || ceDomIO();
  const ed = io.editor();
  const ccChanged = CE.cc.join(',').toLowerCase() !== CE_DEFAULT_CC.join(',').toLowerCase();
  const dirty = CE.to.length || ccChanged || CE.files.length ||
    io.subject() || (ed.innerText || '').trim();
  if (dirty && !await appConfirm('Discard this email?')) return;
  ceReset();
}

// ── Log (every admin sees it; nothing here can delete it) ──
async function ceLoadLog(){
  const wrap = document.getElementById('ceLogWrap');
  if (!wrap) return;
  const rows = await api('/api/compose-mail/log');
  if (ceView('log', wrap, Array.isArray(rows) ? { rows } : { error: (rows && rows.error) || 'Could not load the list.' })) return;
  if (!Array.isArray(rows)) { wrap.innerHTML = `<div class="empty">${dtEscape((rows && rows.error) || 'Could not load the list.')}</div>`; return; }
  if (!rows.length) { wrap.innerHTML = '<div class="empty">No emails sent from here yet.</div>'; return; }
  const who = list => list.map(e => `<span title="${dtEscape(e)}">${dtEscape(ceLabel(e))}</span>`).join(', ');
  wrap.innerHTML = `<table>
    <thead><tr><th>When</th><th>Sent by</th><th>To</th><th>CC</th><th>Subject</th><th>Files</th><th>Status</th></tr></thead>
    <tbody>${rows.map(r => `<tr>
      <td style="white-space:nowrap">${dtEscape(fmtDate(String(r.sent_at).slice(0, 10)))}<br><span style="color:#94a3b8;font-size:11px">${dtEscape(String(r.sent_at).slice(11, 16))}</span></td>
      <td><b>${dtEscape(r.sent_by_name)}</b></td>
      <td style="font-size:12px">${who(r.to_list)}</td>
      <td style="font-size:12px">${who(r.cc_list) || '—'}</td>
      <td>${dtEscape(r.subject)}</td>
      <td style="text-align:center;white-space:nowrap">${r.attachment_count ? '📎 ' + r.attachment_count : '—'}</td>
      <td>${r.status === 'sent' ? '<span style="color:#16a34a;font-weight:700">Sent</span>' : '<span style="color:#dc2626;font-weight:700">Failed</span>'}</td>
    </tr>`).join('')}</tbody>
  </table>`;
}

// ══════════════════════════════════════════════════════
// ✉️ SEND INDIVIDUALLY — one email per person, each with their own figures
//
// The ordinary Send puts every address in To: one message, and everybody sees
// everybody. That is wrong for anything personal. Telling someone their hours
// are short is between them and the office, and the figures differ per person,
// so each one needs their own email with only their own name on it.
//
// The admin pastes a table (straight out of Excel), the first line being the
// column names. Those names become the placeholders: a column "Hours" is
// written {{Hours}} in the message.
//
// ⚠️ A name that does not match exactly one person in the app is NOT guessed.
// Sending "your hours are short" to the wrong person is far worse than making
// someone type an address, so those rows are shown, left out of the count, and
// skipped unless the admin fills the address in themselves.
// ══════════════════════════════════════════════════════
const CEM = { rows: [], cols: [], subject: '', html: '' };

function cemNorm(s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, ' '); }

// Excel pastes tabs; a typed list is usually commas. Whichever the first line
// has more of wins, so neither has to be explained to the user.
function cemSplit(line) {
  return (line.indexOf('\t') > -1 ? line.split('\t') : line.split(',')).map(c => c.trim());
}

// Each pasted row gets the address of the one app user whose name matches.
// `matches` carries how many people answered to that name, so "nobody" and
// "two of them" can be told apart in the table.
function cemResolve(row, cols) {
  const emailCol = cols.find(c => /^e-?mail$/i.test(c));
  if (emailCol && CE_EMAIL_RE.test(row[emailCol] || '')) return { email: row[emailCol].trim(), matches: 1, typed: true };
  const nameCol = cols.find(c => /name/i.test(c)) || cols[0];
  const want = cemNorm(row[nameCol]);
  if (!want) return { email: '', matches: 0 };
  const hits = CE_USERS.filter(u => cemNorm(u.name) === want);
  return { email: hits.length === 1 ? hits[0].email : '', matches: hits.length };
}

// The message with {{Column}} swapped for this row's values. Anything the
// template asks for that the table does not have is left visible as
// {{Whatever}} rather than blanked, so a typo in a placeholder is obvious in
// the preview instead of going out as an empty space.
function cemMerge(html, row, cols) {
  return String(html || '').replace(/\{\{\s*([^}]+?)\s*\}\}/g, function (whole, key) {
    const col = cols.find(c => cemNorm(c) === cemNorm(key));
    if (!col) return whole;
    return String(row[col] == null ? '' : row[col])
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  });
}

function cemClose() { const o = document.getElementById('cemOverlay'); if (o) o.remove(); }

function ceSendEach(io) {
  io = io || ceDomIO();
  CEM.subject = io.subject();
  CEM.html = (io.editor() || {}).innerHTML || '';
  if (!CEM.subject) return showToast('Add a subject first.', 'error');
  if (!(io.editor().innerText || '').trim()) return showToast('Write the message first.', 'error');
  if (CEM.html.indexOf('{{') < 0)
    showToast('No {{Column}} in the message — everyone would get identical text.', 'error');
  cemClose();
  CEM.rows = []; CEM.cols = [];

  const o = document.createElement('div');
  o.id = 'cemOverlay';
  // ⚠️ BELOW .modal-overlay, which is z-index 1000 (modals.css).
  //
  // This panel asks appConfirm() before sending. At 1100 that confirmation
  // opened BEHIND the panel: the user pressed Send, saw nothing happen, and the
  // app sat waiting for an answer they could not reach. A confirmation must
  // always sit above the thing it is confirming.
  o.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:999;display:flex;align-items:center;justify-content:center');
  o.innerHTML =
    '<div style="background:#fff;border-radius:16px;padding:22px;width:min(900px,96vw);max-height:90vh;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,.22)">' +
      '<div style="display:flex;align-items:flex-start;gap:12px;margin-bottom:14px">' +
        '<div style="flex:1">' +
          '<div style="font-size:16px;font-weight:700;color:#0f172a">Send individually</div>' +
          '<div style="font-size:12px;color:#64748b;margin-top:2px">Each person gets their own email, with only their own name on it. Paste the table below &mdash; the first line is the column names.</div>' +
        '</div>' +
        '<button type="button" onclick="cemClose()" style="background:#f1f5f9;border:0;border-radius:8px;width:32px;height:32px;font-size:16px;cursor:pointer;color:#475569">&times;</button>' +
      '</div>' +
      // oninput, not just the button: a user pasted the table, pressed Send and
      // nothing happened, because Send stays disabled until the list is read.
      // Reading it as soon as there is something to read makes that step
      // invisible; the button stays as a way to re-read after an edit.
      '<textarea id="cemPaste" oninput="cemRead(true)" placeholder="Name\tHours\tLate&#10;Naman Gupta\t142\t6&#10;Ritu Tilokani\t118\t9" ' +
        'style="width:100%;box-sizing:border-box;min-height:120px;border:1.5px solid #e2e8f0;border-radius:10px;padding:10px 12px;font-size:13px;font-family:ui-monospace,Consolas,monospace;outline:none;resize:vertical"></textarea>' +
      '<div style="display:flex;gap:10px;align-items:center;margin-top:10px;flex-wrap:wrap">' +
        '<button type="button" class="btn btn-outline btn-sm" onclick="cemRead()">Read the list</button>' +
        '<span id="cemHint" style="font-size:12px;color:#64748b"></span>' +
      '</div>' +
      '<div id="cemBody" style="overflow:auto;flex:1;margin-top:12px"></div>' +
      '<div id="cemFoot" style="display:flex;gap:10px;justify-content:flex-end;align-items:center;margin-top:14px;border-top:1px solid #f1f5f9;padding-top:12px">' +
        // Filled in from the start, not only once something has been read:
        // the panel opens with Send disabled, and a disabled button that
        // explains itself only after you interact is the bug all over again.
        '<span id="cemProgress" style="margin-right:auto;font-size:12px;color:#64748b">Paste the list above to begin.</span>' +
        '<button type="button" class="btn btn-outline" onclick="cemClose()">Cancel</button>' +
        '<button type="button" class="btn btn-primary" id="cemSendBtn" disabled onclick="cemSend()">Send</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(o);
  setTimeout(function () { const t = document.getElementById('cemPaste'); if (t) t.focus(); }, 50);
}

// `quiet` is passed while typing: the box is half-filled most of that time, and
// scolding someone mid-paste would be noise.
function cemRead(quiet) {
  const raw = (document.getElementById('cemPaste') || {}).value || '';
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const hint = document.getElementById('cemHint');
  if (lines.length < 2) {
    if (hint) hint.textContent = quiet ? '' : 'Paste the column names and at least one person.';
    if (!quiet) return;
    // Half a table is not a list: clear what was read before, so Send cannot
    // still be armed from an older paste.
    CEM.rows = []; CEM.cols = [];
    const body = document.getElementById('cemBody'); if (body) body.innerHTML = '';
    const btn = document.getElementById('cemSendBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Send'; }
    return;
  }
  const cols = cemSplit(lines[0]).filter(Boolean);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = cemSplit(lines[i]);
    const row = {};
    cols.forEach((c, j) => { row[c] = cells[j] == null ? '' : cells[j]; });
    const r = cemResolve(row, cols);
    rows.push({ row: row, email: r.email, matches: r.matches, typed: !!r.typed });
  }
  CEM.cols = cols; CEM.rows = rows;
  if (hint) hint.textContent = cols.length + ' column(s): ' + cols.map(c => '{{' + c + '}}').join(' ');
  cemRender();
}

function cemRender() {
  const body = document.getElementById('cemBody');
  if (!body) return;
  const ready = CEM.rows.filter(r => CE_EMAIL_RE.test(r.email));
  const stuck = CEM.rows.length - ready.length;

  // An Email column in the pasted table is already shown as the resolved
  // address at the end of the row; printing it twice reads as a mistake.
  const dataCols = CEM.cols.filter(c => !/^e-?mail$/i.test(c));
  const rowsHtml = CEM.rows.map(function (r, i) {
    const ok = CE_EMAIL_RE.test(r.email);
    const why = r.matches === 0 ? 'no one in the app has this name'
      : r.matches > 1 ? r.matches + ' people have this name' : '';
    return '<tr>' +
      '<td style="padding:8px;border-top:1px solid #f1f5f9;font-size:13px">' + dtEscape(r.row[dataCols[0]] || '') + '</td>' +
      dataCols.slice(1).map(c => '<td style="padding:8px;border-top:1px solid #f1f5f9;font-size:13px;color:#475569">' + dtEscape(r.row[c] || '') + '</td>').join('') +
      '<td style="padding:8px;border-top:1px solid #f1f5f9">' +
        (ok
          ? '<span style="font-size:12px;color:#15803d">' + dtEscape(r.email) + '</span>'
          : '<input value="" placeholder="type the email" oninput="cemFix(' + i + ', this.value)" ' +
            'style="width:200px;border:1.5px solid #fca5a5;border-radius:6px;padding:5px 8px;font-size:12px;outline:none">' +
            '<div style="font-size:11px;color:#b45309;margin-top:3px">' + dtEscape(why) + '</div>') +
      '</td></tr>';
  }).join('');

  const first = ready[0];
  body.innerHTML =
    '<table style="width:100%;border-collapse:collapse">' +
      '<thead><tr>' + dataCols.map(c => '<th style="text-align:left;padding:0 8px 8px;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase">' + dtEscape(c) + '</th>').join('') +
        '<th style="text-align:left;padding:0 8px 8px;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase">Email</th></tr></thead>' +
      '<tbody>' + rowsHtml + '</tbody>' +
    '</table>' +
    (stuck ? '<div style="margin-top:10px;font-size:12px;color:#b45309">' + stuck + ' row(s) have no address and will be skipped. Type an address to include them &mdash; the app will not guess who was meant.</div>' : '') +
    (first
      ? '<div style="margin-top:16px"><div style="font-size:12px;font-weight:700;color:#64748b;margin-bottom:6px">PREVIEW &mdash; what ' + dtEscape(first.email) + ' will receive</div>' +
        '<div style="border:1.5px solid #e2e8f0;border-radius:10px;padding:14px;font-size:13px;color:#111;line-height:1.6">' +
          '<div style="font-weight:700;margin-bottom:8px">' + dtEscape(CEM.subject) + '</div>' +
          cemMerge(CEM.html, first.row, CEM.cols) +
        '</div></div>'
      : '');

  const btn = document.getElementById('cemSendBtn');
  if (btn) { btn.disabled = !ready.length; btn.textContent = ready.length ? 'Send to ' + ready.length : 'Send'; }
  // A disabled button that says nothing is the reason someone pressed Send and
  // thought the app was broken. When it cannot send, say why, beside it.
  const why = document.getElementById('cemProgress');
  if (why) {
    why.textContent = ready.length ? ''
      : CEM.rows.length ? 'No one can be reached yet — fill in the missing addresses above.'
      : 'Paste the list above to begin.';
  }
}

function cemFix(i, value) {
  if (!CEM.rows[i]) return;
  CEM.rows[i].email = String(value || '').trim();
  const btn = document.getElementById('cemSendBtn');
  const ready = CEM.rows.filter(r => CE_EMAIL_RE.test(r.email)).length;
  // Only the button, the count and the note are touched: redrawing the table
  // here would take the focus out of the box being typed in.
  if (btn) { btn.disabled = !ready; btn.textContent = ready ? 'Send to ' + ready : 'Send'; }
  const why = document.getElementById('cemProgress');
  if (why) why.textContent = ready ? '' : 'No one can be reached yet — fill in the missing addresses above.';
}

async function cemSend() {
  const btn = document.getElementById('cemSendBtn');
  const prog = document.getElementById('cemProgress');
  const ready = CEM.rows.filter(r => CE_EMAIL_RE.test(r.email));
  if (!ready.length) return;
  const skipped = CEM.rows.length - ready.length;
  const ask = 'Send ' + ready.length + ' separate email(s)?'
    + (skipped ? '\n\n' + skipped + ' row(s) with no address will be skipped.' : '')
    + '\n\nEach person sees only their own.';
  if (!await appConfirm(ask, 'Send individually?')) return;

  if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
  // Ten at a time. Vercel stops a request at 60 seconds and a mail takes close
  // to one, so a single request for forty people would be cut off halfway with
  // no way to tell who had been written to.
  const BATCH = 10;
  let sent = 0; const failed = [];
  for (let i = 0; i < ready.length; i += BATCH) {
    const part = ready.slice(i, i + BATCH);
    if (prog) prog.textContent = 'Sending ' + (i + 1) + '–' + Math.min(i + BATCH, ready.length) + ' of ' + ready.length + '…';
    const r = await api('/api/compose-mail/send-each', 'POST', {
      subject: CEM.subject,
      rows: part.map(x => ({ to: x.email, html: cemMerge(CEM.html, x.row, CEM.cols) })),
    });
    if (!r || r.error) { failed.push.apply(failed, part.map(x => x.email)); continue; }
    (r.results || []).forEach(function (x) { if (x.sent) sent++; else failed.push(x.to); });
  }
  if (prog) prog.textContent = '';
  if (btn) { btn.disabled = false; btn.textContent = 'Send to ' + ready.length; }
  // Said out loud, with the addresses: a silent failure here means someone was
  // never told, and nobody would know.
  if (failed.length) showToast(sent + ' sent, ' + failed.length + ' failed: ' + failed.join(', '), 'error');
  else showToast(sent + ' email(s) sent, one to each person.');
  if (!failed.length) cemClose();
  if (typeof ceLoadLog === 'function') ceLoadLog();
}
