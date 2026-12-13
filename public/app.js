// Talk Lobby client: rooms + chat over WebSocket, mic/camera over WebRTC (peer-to-peer mesh).
'use strict';
const $ = (id) => document.getElementById(id);

const ICON = {
  mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5"/></svg>',
  micOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 9.3V5a3 3 0 0 0-5.7-1.3M9 9v2a3 3 0 0 0 5.1 2.1M19 10a7 7 0 0 1-1.1 3.8M5 10a7 7 0 0 0 11.4 5.4M12 17v5M3 3l18 18"/></svg>',
  cam: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3z"/></svg>',
  camOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.7 6H14a2 2 0 0 1 2 2v3.3l1 1 5-3.3v10M16 16v0a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2M3 3l18 18"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L3 21l1.9-6.4A8 8 0 1 1 21 12z"/></svg>',
  leave: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 17l-5-5 5-5M5 12h11M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/></svg>',
};
const COLORS = ['#7c6cff', '#21c7b5', '#ff6b8b', '#ffb547', '#4aa8ff', '#b06bff', '#5ad16a', '#ff8a4c'];
const RANK = { member: 0, mod: 1, owner: 2 };
const ROLE_TAG = { owner: '👑 Owner', mod: '🛡️ Mod', member: '' };

const RTC_CONFIG = { iceServers: [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
] };

// ---------- saved profile ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
let clientKey = store.get('tl-key', '');
if (clientKey.length < 16) { clientKey = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join(''); store.set('tl-key', clientKey); }
const profile = { name: store.get('tl-name', ''), pic: store.get('tl-pic', null), color: store.get('tl-color', COLORS[Math.floor(Math.random() * COLORS.length)]) };
store.set('tl-color', profile.color);

const params = new URLSearchParams(location.search);
if (params.get('owner')) { store.set('tl-owner', params.get('owner')); params.delete('owner'); }
history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params : ''));

// ---------- state ----------
let ws = null, myId = null, myRole = 'member', room = null;   // room = { code, name, isPublic, main }
let leaving = false, reconnectTimer = null, joinReq = null;
const peers = new Map();
// Each device is asked for ONCE; after that, off/on just mutes the same track, so no second prompt.
const local = { audio: null, video: null, mic: false, cam: false, stream: new MediaStream(), meter: null };

// ---------- helpers ----------
let toastT;
function toast(text, ms = 3200) {
  const t = $('toast'); t.textContent = text; t.classList.remove('fade');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.add('fade'), ms);
}
const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const initial = (n) => ([...(n || '').trim()][0] || '?').toUpperCase();
const timeStr = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function paintAv(el, u) {
  el.style.background = u.pic ? `center / cover no-repeat url("${u.pic}")` : u.color;
  el.textContent = u.pic ? '' : initial(u.name);
}
function avEl(u, cls = '') { const d = document.createElement('div'); d.className = 'av ' + cls; paintAv(d, u); return d; }
const meUser = () => ({ id: myId, name: profile.name, pic: profile.pic, color: profile.color, mic: local.mic, cam: local.cam, role: myRole });

// ======================= HOME =======================
$('name').value = profile.name;
paintHomeAv();
function paintHomeAv() { paintAv($('homeAv'), { name: $('name').value || profile.name, pic: profile.pic, color: profile.color }); $('homeAv').insertAdjacentHTML('beforeend', '<span class="edit">✎</span>'); }
$('name').addEventListener('input', () => { profile.name = $('name').value.trim().slice(0, 24); store.set('tl-name', profile.name); if (!profile.pic) paintHomeAv(); });
$('homeAv').onclick = () => openProfile();
if (params.get('room')) $('codeIn').value = params.get('room').toUpperCase().slice(0, 6);

function needName() {
  if (profile.name) return false;
  $('homeErr').textContent = 'Type your name first 🙂'; $('name').focus(); return true;
}
$('codeForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('codeIn').value.trim().toUpperCase();
  if (needName()) return;
  if (!code) { $('homeErr').textContent = 'Type a room code.'; return; }
  startJoin({ room: code });
});
$('showCreate').onclick = () => { $('showCreate').classList.add('hidden'); $('createForm').classList.remove('hidden'); $('roomName').focus(); };
let createPublic = true;
function bindSeg(seg, onPick) {
  seg.querySelectorAll('button').forEach(b => b.onclick = () => { seg.querySelectorAll('button').forEach(x => x.classList.toggle('sel', x === b)); onPick(b.dataset.v === 'public'); });
}
const VIS_HINT = { true: 'Anyone can find it in the public rooms list.', false: 'Hidden from the list. People need the room code to join.' };
bindSeg($('createVis'), (pub) => { createPublic = pub; $('visHint').textContent = VIS_HINT[pub]; });
$('createForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (needName()) return;
  startJoin({ create: { name: $('roomName').value.trim() || `${profile.name}'s room`, isPublic: createPublic } });
});

async function loadRooms() {
  if ($('home').classList.contains('hidden')) return;
  try {
    const list = await (await fetch('/rooms')).json();
    const box = $('roomList'); box.innerHTML = '';
    for (const r of list) {
      const it = document.createElement('div'); it.className = 'room-item';
      const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = (r.main ? '🏠 ' : '🌍 ') + r.name;
      const n = document.createElement('div'); n.className = 'n'; n.textContent = r.n ? `${r.n} ${r.n === 1 ? 'person' : 'people'}` : 'empty';
      const b = document.createElement('button'); b.className = 'btn'; b.textContent = 'Join';
      b.disabled = joining; b.onclick = () => { if (!needName()) startJoin({ room: r.code }); };
      it.append(nm, n, b); box.append(it);
    }
    if (!list.length) box.innerHTML = '<div class="small">No public rooms right now.</div>';
  } catch { $('roomList').innerHTML = '<div class="small">Couldn’t load rooms.</div>'; }
}
loadRooms(); setInterval(loadRooms, 5000);

function setHomeBusy(b) {
  $('codeBtn').textContent = b ? 'Joining…' : 'Join'; $('createBtn').textContent = b ? 'Creating…' : 'Create room'; for (const id of ['codeBtn', 'createBtn']) $(id).disabled = b; $('roomList').querySelectorAll('button').forEach(x => x.disabled = b); }
function goHome(err) {
  $('app').classList.add('hidden'); $('home').classList.remove('hidden');
  $('homeErr').textContent = err || '';
  setHomeBusy(false); loadRooms();
  history.replaceState(null, '', location.pathname);
}

// ======================= CONNECTION =======================
// Only ONE connection per tab, ever: extra clicks while joining are ignored, and any
// older connection is fully shut and its messages ignored.
let joining = false;
function startJoin(req) {
  if (joining || myId) return;
  joining = true; leaving = false; joinReq = req; $('homeErr').textContent = ''; setHomeBusy(true);
  connect();
}
function dropSocket() {
  if (!ws) return;
  const old = ws; ws = null;
  old.onopen = old.onmessage = old.onclose = null;
  try { if (old.readyState === 1) old.send(JSON.stringify({ type: 'leave' })); old.close(); } catch {}
}
function connect() {
  clearTimeout(reconnectTimer);
  dropSocket();
  const sock = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  sock.onopen = () => send({ type: 'join', key: clientKey, name: profile.name, pic: profile.pic, color: profile.color, ownerSecret: store.get('tl-owner', undefined), ...joinReq });
  sock.onmessage = (e) => { if (sock === ws) onServer(JSON.parse(e.data)); };
  sock.onclose = () => {
    if (sock !== ws) return;
    ws = null; joining = false;
    const wasIn = !!myId;
    teardownPeers(); myId = null;
    if (leaving) return;
    if (!wasIn && $('app').classList.contains('hidden')) { goHome('Could not connect. Check your internet and try again.'); return; }
    $('status').textContent = 'Reconnecting…';
    clearTimeout(reconnectTimer); reconnectTimer = setTimeout(connect, 1500);
  };
}

function onServer(m) {
  switch (m.type) {
    case 'error':
      leaving = true; dropSocket(); teardownPeers(); myId = null; joining = false; stopMedia(); goHome(m.msg);
      if (m.nameTaken) { $('name').focus(); $('name').select(); }
      break;
    case 'kicked':
      leaving = true; dropSocket(); teardownPeers(); myId = null; joining = false; stopMedia();
      goHome(m.banned ? `You were banned from “${m.room}” by ${m.by}.` : `You were removed from “${m.room}” by ${m.by}.`);
      break;
    case 'welcome': {
      if (myId) return;
      joining = false;
      myId = m.id; myRole = m.you.role; room = m.room;
      joinReq = { room: room.code };                       // reconnects rejoin the same room
      $('status').textContent = '';
      enterRoom();
      if (local.mic || local.cam) send({ type: 'state', mic: local.mic, cam: local.cam });
      renderHistory(m.history);
      for (const p of m.peers) { addPeer(p); startCall(p.id); }   // I'm new: I call everyone already here
      refreshPeopleUI(); layout();
      break;
    }
    case 'joined':
      addPeer(m.user); refreshPeopleUI(); layout(); sysMsg(`${m.user.name} joined`);
      break;
    case 'left': {
      const p = peers.get(m.id);
      if (p) { if (!m.quiet) sysMsg(`${p.name} left`); removePeer(m.id); refreshPeopleUI(); layout(); }
      break;
    }
    case 'state': {
      const p = peers.get(m.id); if (!p) return;
      p.mic = m.mic; p.cam = m.cam; updateTile(p); refreshPeopleUI();
      break;
    }
    case 'user': {                                         // name / picture / role changed
      const u = m.user;
      if (u.id === myId) {
        if (u.name !== profile.name) { profile.name = u.name; store.set('tl-name', u.name); $('name').value = u.name; paintHomeAv(); }
        const was = myRole; myRole = u.role; if (was !== myRole) toast(myRole === 'owner' ? 'You are now the owner 👑' : myRole === 'mod' ? 'You are now a mod 🛡️' : was === 'owner' ? 'The real owner is back, so you are no longer owner' : 'You are no longer a mod'); updateMyTile(); updateRoomHeader(); }
      else { const p = peers.get(u.id); if (!p) return; Object.assign(p, u); updateTile(p); }
      refreshPeopleUI();
      break;
    }
    case 'room': room = m.room; updateRoomHeader(); toast('Room settings changed'); break;
    case 'forced':
      if (m.what === 'mute' && local.mic) { toggle('audio'); toast(`${m.by} muted you`); }
      if (m.what === 'camoff' && local.cam) { toggle('video'); toast(`${m.by} turned off your camera`); }
      break;
    case 'notice': if (m.toast) toast(m.msg, 4500); else sysMsg(m.msg); break;
    case 'chat': addMsg(m); break;
    case 'deleted': document.querySelector(`.msg[data-mid="${m.mid}"]`)?.remove(); fixFirsts(); break;
    case 'signal': onSignal(m.from, m.data); break;
  }
}

function enterRoom() {
  $('home').classList.add('hidden'); $('app').classList.remove('hidden');
  if (!$('grid').querySelector('.tile.me')) makeMyTile();
  updateMyTile(); updateButtons(); updateRoomHeader();
  if (window.innerWidth > 760) $('side').classList.remove('closed-lg');
  history.replaceState(null, '', location.pathname + '?room=' + room.code);
}
function updateRoomHeader() {
  if (!room) return;
  $('roomTitle').textContent = room.name;
  $('codeTxt').textContent = (room.isPublic ? '' : '🔒 ') + room.code;
  $('settingsBtn').classList.toggle('hidden', !(myRole === 'owner' && !room.main));
  $('meBtn').innerHTML = ''; $('meBtn').append(avEl(meUser()));
  document.title = `${room.name} · Talk Lobby`;
}
$('codeChip').onclick = async () => {
  const link = `${location.origin}/?room=${room.code}`;
  try { await navigator.clipboard.writeText(link); toast(`Invite link copied! Room code: ${room.code}`); }
  catch { toast(`Room code: ${room.code}  ·  ${link}`, 6000); }
};

// ======================= WebRTC =======================
// The newcomer always makes the offer, so two people never offer at the same time.
// Each connection has one audio + one video slot from the start; turning mic/camera
// on just drops a track into the slot (replaceTrack), so no renegotiation is needed.
function makePC(p) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  p.pc = pc; p.pending = [];
  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'signal', to: p.id, data: { ice: e.candidate } }); };
  pc.ontrack = () => attachRemote(p);
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    p.connState = s; updateTile(p);
    if (s === 'failed' && p.caller) restartIce(p);
    if (s === 'disconnected' && p.caller) { clearTimeout(p.discT); p.discT = setTimeout(() => { if (pc.connectionState === 'disconnected') restartIce(p); }, 4000); }
  };
  return pc;
}
async function startCall(id) {
  const p = peers.get(id); if (!p) return;
  p.caller = true;
  const pc = makePC(p);
  p.audioTx = pc.addTransceiver('audio', { direction: 'sendrecv' });
  p.videoTx = pc.addTransceiver('video', { direction: 'sendrecv' });
  fillSenders(p); attachRemote(p);
  await pc.setLocalDescription(await pc.createOffer());
  send({ type: 'signal', to: id, data: { sdp: pc.localDescription } });
}
async function restartIce(p) {
  try {
    await p.pc.setLocalDescription(await p.pc.createOffer({ iceRestart: true }));
    send({ type: 'signal', to: p.id, data: { sdp: p.pc.localDescription } });
  } catch (e) { console.warn('ice restart', e); }
}
async function onSignal(from, data) {
  const p = peers.get(from); if (!p) return;
  try {
    if (data.sdp) {
      if (data.sdp.type === 'offer') {
        if (!p.pc) makePC(p);
        const pc = p.pc;
        await pc.setRemoteDescription(data.sdp);
        for (const t of pc.getTransceivers()) {
          const kind = t.receiver.track.kind;
          if (kind === 'audio') p.audioTx = t; else if (kind === 'video') p.videoTx = t;
          t.direction = 'sendrecv';
        }
        fillSenders(p); attachRemote(p);
        await pc.setLocalDescription(await pc.createAnswer());
        send({ type: 'signal', to: from, data: { sdp: pc.localDescription } });
      } else if (p.pc) {
        await p.pc.setRemoteDescription(data.sdp);
      }
      for (const c of p.pending.splice(0)) await p.pc.addIceCandidate(c).catch(() => {});
    } else if (data.ice) {
      if (p.pc && p.pc.remoteDescription) await p.pc.addIceCandidate(data.ice).catch(() => {});
      else p.pending.push(data.ice);
    }
  } catch (e) { console.warn('signal error', e); }
}
function fillSenders(p) {
  if (p.audioTx) p.audioTx.sender.replaceTrack(local.audio).catch(() => {});
  if (p.videoTx) p.videoTx.sender.replaceTrack(local.video).catch(() => {});
}
function attachRemote(p) {
  if (!p.pc) return;
  const tracks = p.pc.getReceivers().map(r => r.track).filter(Boolean);
  const a = tracks.find(t => t.kind === 'audio'), v = tracks.find(t => t.kind === 'video');
  if (a && p.audioTrack !== a) {
    p.audioTrack = a;
    p.audioEl.srcObject = new MediaStream([a]);
    playAudio(p.audioEl);
    p.meter?.stop(); p.meter = watchLevel(p, new MediaStream([a]));
  }
  if (v && p.videoTrack !== v) {
    p.videoTrack = v;
    p.videoEl.srcObject = new MediaStream([v]);
    p.videoEl.play().catch(() => {});
  }
}
function playAudio(el) { el.play().catch(() => $('soundFix').classList.remove('hidden')); }
$('soundFix').onclick = () => {
  for (const p of peers.values()) p.audioEl.play().catch(() => {});
  audioCtx()?.resume();
  $('soundFix').classList.add('hidden');
};

// ======================= PEOPLE & TILES =======================
function addPeer(u) {
  if (peers.has(u.id)) return peers.get(u.id);
  const p = { ...u, pc: null, pending: [] };
  p.audioEl = new Audio(); p.audioEl.autoplay = true;
  p.tile = document.createElement('div'); p.tile.className = 'tile';
  p.tile.innerHTML = `<video autoplay playsinline muted></video><div class="avatar"><div class="av"></div></div><div class="label"></div><div class="conn hidden"></div>`;
  p.tile.onclick = () => openPerson(p.id);
  p.videoEl = p.tile.querySelector('video');
  $('grid').appendChild(p.tile);
  peers.set(u.id, p);
  updateTile(p);
  return p;
}
function removePeer(id) {
  const p = peers.get(id); if (!p) return;
  try { p.pc && p.pc.close(); } catch {}
  clearTimeout(p.discT);
  p.audioEl.srcObject = null; p.tile.remove();
  p.meter?.stop();
  peers.delete(id);
  if ($('personDlg').open && $('personDlg').dataset.id === id) $('personDlg').close();
}
function teardownPeers() { for (const id of [...peers.keys()]) removePeer(id); refreshPeopleUI(); layout(); }

function fillTile(tile, u, isMe) {
  const v = tile.querySelector('video'), av = tile.querySelector('.avatar');
  v.classList.toggle('hidden', !u.cam); av.classList.toggle('hidden', !!u.cam);
  paintAv(av.querySelector('.av'), u);
  const tag = u.role === 'owner' ? '👑 ' : u.role === 'mod' ? '🛡️ ' : '';
  tile.querySelector('.label').innerHTML = (u.mic ? '' : ICON.micOff) + '<span></span>';
  tile.querySelector('.label span').textContent = tag + (isMe ? `${u.name} (you)` : u.name);
}
function updateTile(p) {
  fillTile(p.tile, p, false);
  if (p.cam && p.videoEl.paused) p.videoEl.play().catch(() => {});
  const c = p.tile.querySelector('.conn'), s = p.connState, show = s && s !== 'connected';
  c.classList.toggle('hidden', !show);
  if (show) c.textContent = s === 'failed' ? 'Can’t connect' : s === 'disconnected' ? 'Reconnecting…' : 'Connecting…';
}
function makeMyTile() {
  const t = document.createElement('div'); t.className = 'tile me';
  t.innerHTML = `<video autoplay playsinline muted></video><div class="avatar"><div class="av"></div></div><div class="label"></div>`;
  t.querySelector('video').srcObject = local.stream;
  $('grid').prepend(t);
}
function updateMyTile() {
  const t = $('grid').querySelector('.tile.me'); if (!t) return;
  fillTile(t, meUser(), true);
  if (local.cam) t.querySelector('video').play().catch(() => {});
}

// Pick the column count that makes 16:9 tiles as big as possible.
function layout() {
  const grid = $('grid'), tiles = grid.children.length; if (!tiles) return;
  const W = grid.clientWidth, H = grid.clientHeight, gap = parseFloat(getComputedStyle(grid).gap) || 10;
  let best = { w: 0, cols: 1 };
  for (let cols = 1; cols <= tiles; cols++) {
    const rows = Math.ceil(tiles / cols);
    let w = (W - gap * (cols - 1)) / cols, h = w * 9 / 16;
    if (h * rows + gap * (rows - 1) > H) { h = (H - gap * (rows - 1)) / rows; w = h * 16 / 9; }
    if (w > best.w) best = { w, cols };
  }
  grid.style.gridTemplateColumns = `repeat(${best.cols}, ${Math.floor(best.w)}px)`;
}
new ResizeObserver(layout).observe($('stage'));

// people list + "send to" picker
function sortedPeople() {
  return [meUser(), ...peers.values()].sort((a, b) => RANK[b.role] - RANK[a.role] || (a.id === myId ? -1 : b.id === myId ? 1 : a.name.localeCompare(b.name)));
}
function refreshPeopleUI() {
  const list = sortedPeople();
  $('peopleTab').textContent = `People (${list.length})`;
  const box = $('people'); box.innerHTML = '';
  for (const u of list) {
    const row = document.createElement('div'); row.className = 'person';
    const nm = document.createElement('div'); nm.className = 'nm';
    const b = document.createElement('b'); b.textContent = u.id === myId ? `${u.name} (you)` : u.name;
    const s = document.createElement('small'); s.textContent = ROLE_TAG[u.role];
    nm.append(b, s);
    const ic = document.createElement('div'); ic.className = 'ic';
    ic.innerHTML = (u.mic ? ICON.mic : `<span class="off">${ICON.micOff}</span>`) + (u.cam ? ICON.cam : `<span class="off">${ICON.camOff}</span>`);
    row.append(avEl(u), nm, ic);
    if (u.id !== myId) {
      const more = document.createElement('button'); more.className = 'more'; more.textContent = '⋯'; more.setAttribute('aria-label', 'Options for ' + u.name);
      more.onclick = () => openPerson(u.id); row.append(more);
    }
    box.append(row);
  }
  // keep the "send to" choice if that person is still here
  const sel = $('toSel'), cur = sel.value;
  sel.innerHTML = '<option value="">🌍 To: Everyone</option>';
  for (const p of peers.values()) { const o = document.createElement('option'); o.value = p.id; o.textContent = `🔒 Private to ${p.name}`; sel.append(o); }
  sel.value = peers.has(cur) ? cur : '';
  updateToSel();
}
function updateToSel() {
  const to = peers.get($('toSel').value);
  $('toSel').classList.toggle('pm', !!to);
  $('text').placeholder = to ? `Private message to ${to.name}…` : 'Message everyone…';
}
$('toSel').onchange = () => { updateToSel(); $('text').focus(); };

// person menu (private message / mod actions)
function openPerson(id) {
  const p = peers.get(id); if (!p) return;
  const dlg = $('personDlg'); dlg.dataset.id = id;
  const head = $('personHead'); head.innerHTML = '';
  const t = document.createElement('div'); const b = document.createElement('b'); b.textContent = p.name;
  const s = document.createElement('div'); s.className = 'small'; s.textContent = ROLE_TAG[p.role] || 'Member';
  t.append(b, s); head.append(avEl(p), t);
  const menu = $('personMenu'); menu.innerHTML = '';
  const add = (label, fn, bad) => { const x = document.createElement('button'); x.textContent = label; if (bad) x.className = 'bad'; x.onclick = () => { dlg.close(); fn(); }; menu.append(x); };
  add('🔒 Send a private message', () => { setSide(true, 'chat'); $('toSel').value = id; updateToSel(); $('text').focus(); });
  const canMod = RANK[myRole] >= 1 && RANK[myRole] > RANK[p.role];
  if (canMod) {
    menu.insertAdjacentHTML('beforeend', `<div class="lbl">${myRole === 'owner' ? 'Owner' : 'Mod'} tools</div>`);
    if (p.mic) add('🔇 Mute their mic', () => send({ type: 'mod', action: 'mute', target: id }));
    if (p.cam) add('📷 Turn off their camera', () => send({ type: 'mod', action: 'camoff', target: id }));
    add('👋 Remove from room', () => { if (confirm(`Remove ${p.name} from the room? They can come back.`)) send({ type: 'mod', action: 'kick', target: id }); }, true);
    add('⛔ Ban from room', () => { if (confirm(`Ban ${p.name}? They won’t be able to come back to this room.`)) send({ type: 'mod', action: 'ban', target: id }); }, true);
  }
  if (myRole === 'owner') {
    if (p.role === 'mod') add('Remove mod', () => send({ type: 'mod', action: 'demote', target: id }));
    else add('🛡️ Make mod', () => send({ type: 'mod', action: 'promote', target: id }));
  }
  const close = document.createElement('button'); close.textContent = 'Close'; close.onclick = () => dlg.close(); close.style.marginTop = '6px'; menu.append(close);
  dlg.showModal();
}
$('personDlg').addEventListener('click', (e) => { if (e.target === $('personDlg')) $('personDlg').close(); });

// ======================= MIC & CAMERA =======================
async function getDevice(kind) {
  const what = kind === 'audio' ? 'microphone' : 'camera';
  if (!navigator.mediaDevices?.getUserMedia) { toast(`Your browser can’t use the ${what} here. Try Chrome or Safari.`); return null; }
  const constraints = kind === 'audio'
    ? { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }
    : { video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 }, facingMode: 'user' } };
  try {
    const s = await navigator.mediaDevices.getUserMedia(constraints);
    const track = kind === 'audio' ? s.getAudioTracks()[0] : s.getVideoTracks()[0];
    track.onended = () => {          // device unplugged or permission revoked
      if (local[kind] !== track) return;
      local.stream.removeTrack(track); local[kind] = null;
      if (kind === 'audio') local.mic = false; else local.cam = false;
      for (const p of peers.values()) fillSenders(p);
      afterMediaChange();
    };
    return track;
  } catch (e) {
    const denied = e.name === 'NotAllowedError' || e.name === 'SecurityError';
    toast(denied ? `The ${what} is blocked. Allow it in your browser’s site settings (the icon next to the address).` : `Couldn’t start the ${what} (${e.name}).`, 5500);
    return null;
  }
}
async function toggle(kind) {
  const flag = kind === 'audio' ? 'mic' : 'cam';
  if (!local[kind]) {                       // first time: ask the browser once
    const btn = kind === 'audio' ? $('micBtn') : $('camBtn');
    btn.disabled = true;
    const track = await getDevice(kind);
    btn.disabled = false;
    if (!track) return;
    local[kind] = track; local.stream.addTrack(track);
    for (const p of peers.values()) fillSenders(p);
    if (kind === 'audio') local.meter = watchLevel(null, new MediaStream([track]));
    local[flag] = true;
  } else {                                  // afterwards: just mute/unmute, no new prompt
    local[flag] = !local[flag];
    local[kind].enabled = local[flag];
  }
  afterMediaChange();
}
function afterMediaChange() {
  updateButtons(); updateMyTile(); refreshPeopleUI();
  send({ type: 'state', mic: local.mic, cam: local.cam });
}
function stopMedia() {
  for (const k of ['audio', 'video']) if (local[k]) { local[k].stop(); local.stream.removeTrack(local[k]); local[k] = null; }
  local.mic = local.cam = false;
  local.meter?.stop(); local.meter = null;
  $('grid').innerHTML = ''; updateButtons();
}
function updateButtons() {
  const m = $('micBtn'), c = $('camBtn');
  m.innerHTML = (local.mic ? ICON.mic : ICON.micOff) + `<span class="tip">${local.mic ? 'Mute' : 'Unmute'}</span>`;
  m.className = 'ctl ' + (local.mic ? 'on' : 'off');
  c.innerHTML = (local.cam ? ICON.cam : ICON.camOff) + `<span class="tip">${local.cam ? 'Stop video' : 'Start video'}</span>`;
  c.className = 'ctl ' + (local.cam ? 'on' : 'off');
}
$('micBtn').onclick = () => toggle('audio');
$('camBtn').onclick = () => toggle('video');

// speaking indicator
let _ctx = null;
function audioCtx() {
  if (!_ctx) { try { _ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; } }
  return _ctx;
}
function watchLevel(p, stream) {
  const ctx = audioCtx(); if (!ctx) return null;
  ctx.resume().catch(() => {});
  const src = ctx.createMediaStreamSource(stream), an = ctx.createAnalyser();
  an.fftSize = 512; src.connect(an);
  const buf = new Float32Array(an.fftSize);
  let hold = 0;
  const iv = setInterval(() => {
    an.getFloatTimeDomainData(buf);
    let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
    const on = p ? p.mic : local.mic;
    if (on && Math.sqrt(s / buf.length) > 0.02) hold = 4; else if (hold > 0) hold--;
    const tile = p ? p.tile : $('grid').querySelector('.tile.me');
    if (tile) tile.classList.toggle('speaking', hold > 0);
  }, 100);
  return { stop() { clearInterval(iv); try { src.disconnect(); } catch {} } };
}

// ======================= SIDE PANEL: CHAT =======================
let unread = 0, tab = 'chat';
const sideOpen = () => !$('side').classList.contains(window.innerWidth > 760 ? 'closed-lg' : 'closed-sm');
function setSide(open, which) {
  if (which) setTab(which);
  $('side').classList.toggle(window.innerWidth > 760 ? 'closed-lg' : 'closed-sm', !open);
  if (open && tab === 'chat') { unread = 0; scrollChat(true); }
  updateChatBtn(); setTimeout(layout, 0);
}
function setTab(t) {
  tab = t;
  document.querySelectorAll('.tabs .tab').forEach(b => b.classList.toggle('sel', b.dataset.tab === t));
  $('chatPane').classList.toggle('hidden', t !== 'chat'); $('peoplePane').classList.toggle('hidden', t !== 'people');
  if (t === 'chat') { unread = 0; updateChatBtn(); scrollChat(true); }
}
document.querySelectorAll('.tabs .tab').forEach(b => b.onclick = () => setTab(b.dataset.tab));
function updateChatBtn() {
  $('chatBtn').innerHTML = ICON.chat + '<span class="tip">Chat</span>' + (unread ? `<span class="badge">${unread > 99 ? '99+' : unread}</span>` : '');
  $('chatBtn').className = 'ctl' + (sideOpen() ? ' on' : '');
}
$('chatBtn').onclick = () => setSide(!sideOpen());
$('sideClose').onclick = () => setSide(false);

function scrollChat(force) {
  const el = $('msgs');
  if (force || el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
}
// a message shows the name/picture header when it starts a new group
function fixFirsts() {
  let prev = null;
  for (const el of $('msgs').children) {
    if (!el.classList.contains('msg')) { prev = null; continue; }
    const first = !prev || el.classList.contains('pm') || prev.classList.contains('pm') || prev.dataset.from !== el.dataset.from || el.dataset.t - prev.dataset.t > 5 * 60e3;
    el.classList.toggle('first', first);
    el.querySelector('.who').classList.toggle('hidden', !first);
    prev = el;
  }
}
function addMsg(m, quiet) {
  $('msgs').querySelector('.empty')?.remove();
  const d = document.createElement('div'); d.className = 'msg' + (m.to ? ' pm' : '');
  d.dataset.from = m.from; d.dataset.t = m.t; if (m.mid) d.dataset.mid = m.mid;
  const who = document.createElement('div'); who.className = 'who';
  const n = document.createElement('span'); n.textContent = m.from === myId ? `${m.name} (you)` : m.name; n.style.color = m.color;
  const t = document.createElement('time'); t.textContent = timeStr(m.t);
  who.append(avEl(m), n, t);
  if (m.to) { const tag = document.createElement('span'); tag.className = 'pmtag'; tag.textContent = m.from === myId ? `🔒 private to ${m.toName}` : '🔒 private to you'; who.append(tag); }
  d.append(who);
  if (m.img) {
    const im = document.createElement('img'); im.className = 'photo'; im.alt = 'Photo from ' + m.name; im.src = m.img;
    const near = m.from === myId || $('msgs').scrollHeight - $('msgs').scrollTop - $('msgs').clientHeight < 160;
    im.onload = () => { if (near) scrollChat(true); };
    im.onclick = () => { $('viewerImg').src = m.img; $('viewer').showModal(); };
    d.append(im);
  } else if (m.expired) {
    const ex = document.createElement('div'); ex.className = 'expired'; ex.textContent = '🖼️ Older photo (no longer saved)'; d.append(ex);
  }
  if (m.text) {
    const txt = document.createElement('div'); txt.className = 'txt' + (!m.img && isBigEmoji(m.text) ? ' big' : '');
    linkify(txt, m.text);
    d.append(txt);
    // a link straight to a picture or GIF shows the picture too
    const pv = !m.img && previewUrl(m.text);
    if (pv) {
      const im = document.createElement('img'); im.className = 'photo'; im.alt = ''; im.referrerPolicy = 'no-referrer'; im.loading = 'lazy'; im.src = pv;
      const near = m.from === myId || $('msgs').scrollHeight - $('msgs').scrollTop - $('msgs').clientHeight < 160;
      im.onload = () => { if (near) scrollChat(true); };
      im.onerror = () => im.remove();
      im.onclick = () => { $('viewerImg').src = pv; $('viewer').showModal(); };
      d.append(im);
    }
  }
  if (!m.to && (m.from === myId || RANK[myRole] >= 1)) {
    const del = document.createElement('button'); del.className = 'del'; del.textContent = '×'; del.title = 'Delete message';
    del.onclick = () => { if (confirm('Delete this message for everyone?')) send({ type: 'delete', mid: m.mid }); };
    d.append(del);
  }
  $('msgs').append(d); fixFirsts();
  scrollChat(m.from === myId);
  if (!quiet && m.from !== myId && !(sideOpen() && tab === 'chat')) { unread++; updateChatBtn(); }
  if (!quiet && m.to && m.from !== myId) toast(`🔒 Private ${m.img ? 'photo' : 'message'} from ${m.name}`);
}
function sysMsg(text) {
  $('msgs').querySelector('.empty')?.remove();
  const d = document.createElement('div'); d.className = 'sys'; d.textContent = text;
  $('msgs').append(d); scrollChat();
}
function renderHistory(list) {
  $('msgs').innerHTML = '';
  if (!list.length) $('msgs').innerHTML = '<div class="empty">No messages yet. Say hi 👋</div>';
  for (const m of list) addMsg(m, true);
  scrollChat(true); updateChatBtn();
}
$('form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text && !attached) return;
  if (attached && attached.length > (attached.startsWith('data:image/gif') ? 2.8 : 0.45) * 1024 * 1024) { toast('That picture is too big. Try a smaller one.'); return; }
  send({ type: 'chat', text, img: attached || undefined, to: $('toSel').value || undefined });
  $('text').value = ''; clearAttach(); showEmoji(false);
});

// ---------- links ----------
const URL_RE = /\b((?:https?:\/\/|www\.)[^\s<>"']+)/gi;
function trimUrl(u) { return u.replace(/[.,!?;:)\]}'"]+$/, ''); }
function linkify(el, text) {
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const raw = trimUrl(m[1]), i = m.index;
    if (i > last) el.append(text.slice(last, i));
    const href = /^https?:/i.test(raw) ? raw : 'https://' + raw;
    let ok = false; try { ok = ['http:', 'https:'].includes(new URL(href).protocol); } catch {}
    if (ok) { const a = document.createElement('a'); a.href = href; a.textContent = raw; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; el.append(a); }
    else el.append(raw);
    last = i + raw.length;
  }
  if (last < text.length) el.append(text.slice(last));
}
function previewUrl(text) {
  for (const m of text.matchAll(URL_RE)) {
    let u; try { u = new URL(/^https?:/i.test(m[1]) ? trimUrl(m[1]) : 'https://' + trimUrl(m[1])); } catch { continue; }
    if (u.protocol !== 'https:') continue;            // only secure links, so the page stays secure
    if (/\.(gif|png|jpe?g|webp)$/i.test(u.pathname)) return u.href;
    // giphy page link -> the GIF itself
    const g = /^(?:www\.)?giphy\.com$/i.test(u.hostname) && u.pathname.match(/^\/(?:gifs|stickers)\/(?:.*-)?([A-Za-z0-9]+)\/?$/);
    if (g) return `https://media.giphy.com/media/${g[1]}/giphy.gif`;
  }
  return null;
}

// ---------- emoji ----------
const EMOJI = {
  '😀': '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 😮‍💨 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🥵 🥶 🥴 😵 🤯 🤠 🥳 🥸 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 🥹 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 ☠️ 💩 🤡 👹 👺 👻 👽 👾 🤖 😺 😸 😹 😻 😼 😽 🙀 😿 😾',
  '👍': '👍 👎 👌 🤌 🤏 ✌️ 🤞 🫰 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 🖖 👋 🫡 👏 🙌 🫶 👐 🤲 🤝 🙏 ✍️ 💪 🦾 🧠 👀 👁️ 👅 👄 💋 🫦 👶 🧒 👦 👧 🧑 👱 👨 🧔 👩 🧓 👴 👵 🙋 🙆 🙅 🤷 🤦 💁 🙇 🧏 💃 🕺 🏃 🚶 🧍 🧎',
  '❤️': '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❤️‍🔥 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ✨ ⭐ 🌟 💫 🔥 💥 💯 ✅ ❌ ❗ ❓ ‼️ ⁉️ 💤 💢 💬 👁️‍🗨️ 🗯️ 💭 🎵 🎶 ➕ ➖ ✖️ ➗ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪',
  '🐶': '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐻‍❄️ 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🦇 🐺 🐗 🐴 🦄 🐝 🐛 🦋 🐌 🐞 🐜 🕷️ 🐢 🐍 🦎 🦖 🦕 🐙 🦑 🦐 🦀 🐡 🐠 🐟 🐬 🐳 🐋 🦈 🐊 🐅 🐆 🦓 🦍 🐘 🦒 🦘 🐪 🐄 🐎 🐖 🐑 🐐 🦌 🐕 🐩 🐈 🐓 🦃 🦚 🦜 🦢 🐇 🦝 🦨 🦦 🦥 🐁 🐀 🐿️ 🦔 🌵 🎄 🌲 🌳 🌴 🌱 🌿 ☘️ 🍀 🍁 🍂 🍃 🍄 🌷 🌹 🥀 🌺 🌸 🌼 🌻 🌞 🌝 🌚 🌙 🌎 🪐 ☀️ 🌈 ☁️ ⛈️ ❄️ ☃️ ⛄ 🌊',
  '🍕': '🍏 🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍈 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🍆 🥑 🥦 🥬 🥒 🌶️ 🌽 🥕 🧄 🧅 🥔 🍠 🥐 🍞 🥖 🥨 🧀 🥚 🍳 🧈 🥞 🧇 🥓 🥩 🍗 🍖 🌭 🍔 🍟 🍕 🥪 🌮 🌯 🥗 🍝 🍜 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍘 🍥 🥠 🍢 🍡 🍧 🍨 🍦 🥧 🧁 🍰 🎂 🍮 🍭 🍬 🍫 🍿 🍩 🍪 🥛 🍼 ☕ 🍵 🧃 🥤 🧋 🍶 🍺 🍻 🥂 🍷 🧊',
  '⚽': '⚽ 🏀 🏈 ⚾ 🥎 🎾 🏐 🏉 🥏 🎱 🏓 🏸 🏒 🏑 🥍 🏏 🥅 ⛳ 🏹 🎣 🥊 🥋 🛹 🛼 ⛸️ 🎿 🏂 🏆 🥇 🥈 🥉 🏅 🎖️ 🎗️ 🎫 🎟️ 🎪 🤹 🎭 🎨 🎬 🎤 🎧 🎼 🎹 🥁 🎷 🎺 🎸 🪕 🎻 🎲 ♟️ 🎯 🎳 🎮 🕹️ 🧩 🎉 🎊 🎈 🎁 🎀 🪅',
  '🚗': '🚗 🚕 🚙 🚌 🏎️ 🚓 🚑 🚒 🚚 🚜 🛵 🏍️ 🚲 🛴 🚨 🚔 🚍 🚘 🚖 ✈️ 🚀 🛸 🚁 ⛵ 🚤 🛳️ 🚂 🚆 🚇 🗺️ 🗽 🗼 🏰 🏯 🎡 🎢 🎠 ⛲ 🏖️ 🏝️ 🏜️ 🌋 ⛰️ 🏔️ 🏕️ 🏠 🏡 🏫 🏥 🏦 🏪 ⌚ 📱 💻 ⌨️ 🖥️ 🖨️ 🖱️ 💾 📷 📸 📹 🎥 📺 📻 ⏰ 💡 🔦 🕯️ 💸 💵 💰 💳 💎 🔧 🔨 🛠️ 🔑 🗝️ 🔒 🔓 🛒 🎒 👑 🎩 🧢 👓 🕶️ 👕 👖 👗 👟 👠',
};
let emojiCat = Object.keys(EMOJI)[0];
function buildEmoji() {
  const cats = $('ecats'); cats.innerHTML = '';
  for (const k of Object.keys(EMOJI)) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = k; b.classList.toggle('sel', k === emojiCat);
    b.onclick = () => { emojiCat = k; buildEmoji(); }; cats.append(b);
  }
  const grid = $('egrid'); grid.innerHTML = ''; grid.scrollTop = 0;
  for (const e of EMOJI[emojiCat].split(' ')) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = e;
    b.onclick = () => insertText(e); grid.append(b);
  }
}
function insertText(t) {
  const el = $('text'), a = el.selectionStart ?? el.value.length, b = el.selectionEnd ?? el.value.length;
  if (el.value.length + t.length > 1000) return;
  el.value = el.value.slice(0, a) + t + el.value.slice(b);
  const pos = a + t.length; el.setSelectionRange(pos, pos);
  if (window.innerWidth > 760) el.focus();   // on phones, don't pop the keyboard over the picker
}
function showEmoji(on) {
  $('emojiPanel').classList.toggle('hidden', !on); $('emojiBtn').classList.toggle('sel', on);
  if (on && !$('egrid').children.length) buildEmoji();
}
$('emojiBtn').onclick = () => showEmoji($('emojiPanel').classList.contains('hidden'));
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#emojiPanel, #emojiBtn')) showEmoji(false); });
// messages that are only 1-3 emoji show up big
function isBigEmoji(t) {
  if (!/^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f|\s)+$/u.test(t) || /^[\d#*\s]+$/.test(t)) return false;
  const n = [...(new Intl.Segmenter ? new Intl.Segmenter().segment(t.replace(/\s/g, '')) : t)].length;
  return n <= 3;
}

// ---------- photos ----------
let attached = null;
async function attachFile(file) {
  if (!file || !file.type.startsWith('image/')) { toast('That’s not a picture.'); return; }
  $('sendBtn').disabled = true; $('attachInfo').textContent = 'Getting photo ready…';
  $('attach').classList.remove('hidden'); $('attachImg').removeAttribute('src');
  try {
    attached = await shrinkPhoto(file);
    $('attachImg').src = attached;
    $('attachInfo').textContent = (attached.startsWith('data:image/gif') ? 'GIF' : 'Photo') + ' ready — press Send';
  } catch (e) { clearAttach(); toast(e && e.message === 'gif too big' ? 'That GIF is too big (2 MB max). Try a smaller one.' : 'Couldn’t read that picture. Try another one.', 4500); }
  $('sendBtn').disabled = false;
  if (window.innerWidth > 760) $('text').focus();
}
function clearAttach() { attached = null; $('attach').classList.add('hidden'); $('attachImg').removeAttribute('src'); }
$('attachX').onclick = clearAttach;
$('photoBtn').onclick = () => $('photoFile').click();
$('photoFile').onchange = () => { const f = $('photoFile').files[0]; $('photoFile').value = ''; if (f) attachFile(f); };
// paste a picture into the message box
$('text').addEventListener('paste', (e) => {
  const f = [...(e.clipboardData?.files || [])].find(f => f.type.startsWith('image/'));
  if (f) { e.preventDefault(); attachFile(f); }
});
// drag a picture onto the chat
const pane = $('chatPane');
pane.addEventListener('dragover', (e) => { if ([...e.dataTransfer.items].some(i => i.kind === 'file')) { e.preventDefault(); pane.classList.add('drop'); } });
pane.addEventListener('dragleave', (e) => { if (!pane.contains(e.relatedTarget)) pane.classList.remove('drop'); });
pane.addEventListener('drop', (e) => { e.preventDefault(); pane.classList.remove('drop'); const f = e.dataTransfer.files[0]; if (f) attachFile(f); });
$('viewerX').onclick = () => $('viewer').close();
$('viewer').addEventListener('click', (e) => { if (e.target === $('viewer')) $('viewer').close(); });

const readAsDataURL = (f) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); });
// shrink big photos (phone cameras are huge) so they send fast; small GIFs stay animated
async function shrinkPhoto(file) {
  if (file.type === 'image/gif') {                   // keep GIFs moving: send as-is if not too big
    if (file.size <= 2 * 1024 * 1024) return readAsDataURL(file);
    throw new Error('gif too big');
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    let max = 1280, out;
    for (;;) {
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
      for (const q of [0.82, 0.7, 0.55]) { out = c.toDataURL('image/jpeg', q); if (out.length < 420 * 1024) return out; }
      if (max <= 480) return out;
      max = Math.round(max * 0.75);
    }
  } finally { URL.revokeObjectURL(url); }
}

// ======================= PROFILE DIALOG =======================
let draft = null;
function openProfile() {
  draft = { name: profile.name || $('name').value.trim(), pic: profile.pic, color: profile.color };
  $('pfName').value = draft.name; paintDraft();
  const sw = $('swatches'); sw.innerHTML = '';
  for (const c of COLORS) {
    const b = document.createElement('button'); b.type = 'button'; b.style.background = c; b.setAttribute('aria-label', 'Color ' + c);
    b.onclick = () => { draft.color = c; paintDraft(); }; sw.append(b);
  }
  paintDraft(); $('profileDlg').showModal();
}
function paintDraft() {
  paintAv($('pfpPreview'), { ...draft, name: $('pfName').value || draft.name });
  $('swatches').querySelectorAll('button').forEach(b => b.classList.toggle('sel', b.style.background && sameColor(b.style.background, draft.color)));
  $('pfpRemove').classList.toggle('hidden', !draft.pic);
}
function sameColor(rgb, hex) { const m = rgb.match(/\d+/g); return m && '#' + m.slice(0, 3).map(x => (+x).toString(16).padStart(2, '0')).join('') === hex.toLowerCase(); }
$('pfName').addEventListener('input', paintDraft);
$('pfpPick').onclick = () => $('pfpFile').click();
$('pfpRemove').onclick = () => { draft.pic = null; paintDraft(); };
$('pfpFile').onchange = async () => {
  const f = $('pfpFile').files[0]; $('pfpFile').value = ''; if (!f) return;
  try { draft.pic = await shrinkImage(f); paintDraft(); } catch { toast('Couldn’t read that picture. Try another one.'); }
};
// crop to a square and shrink to 128px so it's small enough to send to everyone
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      const S = 128, c = document.createElement('canvas'); c.width = c.height = S;
      const s = Math.min(img.naturalWidth, img.naturalHeight);
      c.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, S, S);
      URL.revokeObjectURL(url);
      let q = 0.85, out = c.toDataURL('image/jpeg', q);
      while (out.length > 38000 && q > 0.3) { q -= 0.15; out = c.toDataURL('image/jpeg', q); }
      resolve(out);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(); };
    img.src = url;
  });
}
$('pfCancel').onclick = () => $('profileDlg').close();
$('profileForm').addEventListener('submit', (e) => {
  const name = $('pfName').value.trim().slice(0, 24);
  if (!name) { e.preventDefault(); $('pfName').focus(); return; }
  const norm = (n) => n.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  if (myId && [...peers.values()].some(p => norm(p.name) === norm(name))) {
    e.preventDefault(); toast(`Someone here is already called “${name}”. Pick a different name.`, 4000); $('pfName').focus(); return;
  }
  Object.assign(profile, { name, pic: draft.pic, color: draft.color });
  store.set('tl-name', name); store.set('tl-pic', profile.pic); store.set('tl-color', profile.color);
  $('name').value = name; paintHomeAv();
  if (myId) { send({ type: 'profile', name, pic: profile.pic, color: profile.color }); updateMyTile(); updateRoomHeader(); refreshPeopleUI(); }
});
$('meBtn').onclick = () => openProfile();

// ======================= ROOM SETTINGS (owner) =======================
let rsPublic = true;
bindSeg($('rsVis'), (pub) => { rsPublic = pub; $('rsHint').textContent = VIS_HINT[pub]; });
$('settingsBtn').onclick = () => {
  $('rsName').value = room.name; rsPublic = room.isPublic;
  $('rsVis').querySelectorAll('button').forEach(b => b.classList.toggle('sel', (b.dataset.v === 'public') === rsPublic));
  $('rsHint').textContent = VIS_HINT[rsPublic];
  $('roomDlg').showModal();
};
$('rsCancel').onclick = () => $('roomDlg').close();
$('roomForm').addEventListener('submit', () => send({ type: 'room', name: $('rsName').value.trim(), isPublic: rsPublic }));

// ======================= LEAVE =======================
$('leaveBtn').innerHTML = ICON.leave + '<span class="tip">Leave</span>';
$('leaveBtn').onclick = () => {
  leaving = true; joining = false; clearTimeout(reconnectTimer);
  dropSocket();
  teardownPeers(); myId = null; room = null; myRole = 'member';
  stopMedia(); document.title = 'Talk Lobby';
  goHome();
};

window.addEventListener('resize', () => { updateChatBtn(); layout(); });
window.addEventListener('pagehide', () => { leaving = true; dropSocket(); });
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });   // came back via Back button
updateButtons(); updateChatBtn();
