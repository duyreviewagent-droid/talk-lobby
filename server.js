// Talk Lobby server: serves the page, keeps rooms, relays chat + video-call setup.
// Audio/video itself flows directly between browsers (WebRTC); this server never sees it.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const OWNER_SECRET = process.env.OWNER_SECRET || '';   // whoever has this owns the Main Lobby
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const MAX_USERS = 12;           // full-mesh video gets heavy beyond this
const MAX_ROOMS = 300;
const MAX_HISTORY = 150;
const MAIN = 'LOBBY';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const COLORS = ['#7c6cff', '#21c7b5', '#ff6b8b', '#ffb547', '#4aa8ff', '#b06bff', '#5ad16a', '#ff8a4c'];

const rooms = new Map();        // code -> room
const online = new Map();       // browser key -> { u, room }  (one connection per browser)
function makeRoom(code, name, isPublic, ownerKey) {
  const r = { code, name, isPublic, ownerKey, mods: new Set(), bans: new Set(), users: new Map(), history: [], emptySince: Date.now(), nextMsg: 1 };
  rooms.set(code, r); return r;
}
makeRoom(MAIN, 'Main Lobby', true, null);
function newCode() {
  for (;;) { let c = ''; for (let i = 0; i < 6; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]; if (!rooms.has(c)) return c; }
}

// ---------- http ----------
const server = http.createServer((req, res) => {
  let p; try { p = decodeURIComponent((req.url || '/').split('?')[0]); } catch { res.writeHead(400); return res.end(); }
  if (p === '/health') { res.writeHead(200); return res.end('ok'); }
  if (p === '/rooms') {
    const list = [...rooms.values()].filter(r => r.isPublic && (r.users.size || r.code === MAIN))
      .map(r => ({ code: r.code, name: r.name, n: r.users.size, main: r.code === MAIN }))
      .sort((a, b) => b.main - a.main || b.n - a.n).slice(0, 50);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(list));
  }
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Permissions-Policy': 'microphone=(self), camera=(self)',
    });
    res.end(data);
  });
});

// ---------- helpers ----------
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const cleanPic = (s) => (typeof s === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s) && s.length <= 40000) ? s : null;
// chat photos: already shrunk by the browser; anything bigger than this is refused
const MAX_IMG = 450 * 1024, MAX_GIF = 2.8 * 1024 * 1024, ROOM_PHOTO_BUDGET = 8 * 1024 * 1024;
const cleanImg = (s) => {
  if (typeof s !== 'string') return null;
  const m = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.exec(s);
  if (!m || s.length > (m[1] === 'gif' ? MAX_GIF : MAX_IMG)) return null;
  return s;
};
// keep each room's saved photos under a budget: the oldest photos are dropped from history first
function trimPhotos(room) {
  let total = 0;
  for (let i = room.history.length - 1; i >= 0; i--) {
    const h = room.history[i]; if (!h.img) continue;
    total += h.img.length;
    if (total > ROOM_PHOTO_BUDGET) { delete h.img; h.expired = true; }
  }
}
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const RANK = { member: 0, mod: 1, owner: 2 };
function roleOf(room, u) {
  if (room.ownerKey && u.key === room.ownerKey) return 'owner';
  if (room.mods.has(u.key)) return 'mod';
  return 'member';
}
const pub = (room, u) => ({ id: u.id, name: u.name, color: u.color, pic: u.pic, mic: u.mic, cam: u.cam, role: roleOf(room, u) });
// names are unique inside a room (ignoring capitals and extra spaces)
const normName = (n) => n.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const nameTaken = (room, name, except) => { const k = normName(name); for (const u of room.users.values()) if (u !== except && normName(u.name) === k) return true; return false; };
const roomInfo = (r) => ({ code: r.code, name: r.name, isPublic: r.isPublic, main: r.code === MAIN });
const toRoom = (room, msg, exceptId) => { for (const u of room.users.values()) if (u.id !== exceptId) send(u.ws, msg); };

// ---------- websocket ----------
const wss = new WebSocketServer({ server, maxPayload: 3 * 1024 * 1024 });

wss.on('connection', (ws) => {
  let me = null, room = null;
  const sent = [];                 // timestamps for chat rate limit
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const fail = (msg) => { send(ws, { type: 'error', msg }); ws.close(); };

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.type === 'join' && !me) {
      const key = clean(m.key, 64);
      if (key.length < 16) return fail('Something went wrong. Reload the page.');
      if (m.create) {
        if (rooms.size >= MAX_ROOMS) return fail('Too many rooms right now. Try again later.');
        room = makeRoom(newCode(), clean(m.create.name, 40) || 'My room', !!m.create.isPublic, key);
      } else {
        const code = clean(m.room, 10).toUpperCase();
        room = rooms.get(code);
        if (!room) return fail(`No room with code ${code || '(empty)'}. Check the code and try again.`);
      }
      if (room.bans.has(key)) return fail('You were banned from this room.');
      // one of you at a time: drop any other copy of this browser, in ANY room
      const old = online.get(key);
      if (old) { send(old.u.ws, { type: 'error', msg: 'You joined from another tab or window.' }); old.u.ws.close(); leave(old.room, old.u); }
      if (room.users.size >= MAX_USERS) return fail(`This room is full (${MAX_USERS} people).`);
      const wanted = clean(m.name, 24) || 'Guest';
      if (nameTaken(room, wanted)) return send(ws, { type: 'error', msg: `Someone in this room is already called “${wanted}”. Pick a different name.`, nameTaken: true }), ws.close();
      let stand_in = null;   // someone filling in as Main Lobby owner while the real owner was away
      if (room.code === MAIN && OWNER_SECRET && m.ownerSecret === OWNER_SECRET && room.ownerKey !== key) {
        stand_in = [...room.users.values()].find(u => u.key === room.ownerKey) || null;
        room.ownerKey = key;
      }
      me = { id: crypto.randomBytes(6).toString('hex'), key, ws, name: wanted, pic: cleanPic(m.pic),
             color: COLORS[crypto.randomInt(COLORS.length)], mic: false, cam: false };
      if (/^#[0-9a-f]{6}$/i.test(m.color || '')) me.color = m.color;
      room.users.set(me.id, me); room.emptySince = 0;
      online.set(key, { u: me, room });
      send(ws, { type: 'welcome', id: me.id, you: pub(room, me), room: roomInfo(room),
        peers: [...room.users.values()].filter(u => u !== me).map(u => pub(room, u)),
        history: room.history });
      toRoom(room, { type: 'joined', user: pub(room, me) }, me.id);
      if (stand_in) toRoom(room, { type: 'user', user: pub(room, stand_in) });
      ensureOwner(room);
      return;
    }
    if (!me) return;
    const myRole = roleOf(room, me);

    switch (m.type) {
      case 'leave': leave(room, me); ws.close(); break;
      case 'chat': {
        const text = String(m.text ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 1000);
        const img = cleanImg(m.img);
        if (!text && !img) return;
        const now = Date.now(); while (sent.length && now - sent[0] > 5000) sent.shift();
        if (sent.length >= 8) return send(ws, { type: 'notice', msg: 'Slow down a little 🙂' });
        sent.push(now);
        const msg = { type: 'chat', mid: room.nextMsg++, from: me.id, name: me.name, color: me.color, pic: me.pic, text, t: now };
        if (img) msg.img = img;
        if (m.to) {                                   // private message: only sender + receiver see it, never stored
          const to = room.users.get(m.to); if (!to || to === me) return;
          msg.to = to.id; msg.toName = to.name;
          send(to.ws, msg); send(ws, msg);
        } else {
          room.history.push(msg); if (room.history.length > MAX_HISTORY) room.history.shift();
          trimPhotos(room);
          toRoom(room, msg);
        }
        break;
      }
      case 'delete': {
        const i = room.history.findIndex(h => h.mid === m.mid); if (i < 0) return;
        if (room.history[i].from !== me.id && RANK[myRole] < 1) return;
        room.history.splice(i, 1);
        toRoom(room, { type: 'deleted', mid: m.mid });
        break;
      }
      case 'profile': {
        const newName = clean(m.name, 24) || me.name;
        if (nameTaken(room, newName, me)) {
          send(ws, { type: 'notice', msg: `Someone here is already called “${newName}”. Your name was not changed.`, toast: true });
        } else me.name = newName;
        me.pic = m.pic === null ? null : (cleanPic(m.pic) || me.pic);
        if (/^#[0-9a-f]{6}$/i.test(m.color || '')) me.color = m.color;
        toRoom(room, { type: 'user', user: pub(room, me) });   // also tells me my real name if it was refused
        break;
      }
      case 'state': {
        me.mic = !!m.mic; me.cam = !!m.cam;
        toRoom(room, { type: 'state', id: me.id, mic: me.mic, cam: me.cam }, me.id);
        break;
      }
      case 'signal': {   // WebRTC offer/answer/ice, forwarded to one person in the same room
        const to = room.users.get(m.to);
        if (to) send(to.ws, { type: 'signal', from: me.id, data: m.data });
        break;
      }
      case 'mod': {
        const target = room.users.get(m.target); if (!target || target === me) return;
        const tRole = roleOf(room, target);
        const canModerate = RANK[myRole] >= 1 && RANK[myRole] > RANK[tRole];
        switch (m.action) {
          case 'mute': case 'camoff':
            if (!canModerate) return;
            send(target.ws, { type: 'forced', what: m.action, by: me.name });
            break;
          case 'kick': case 'ban':
            if (!canModerate) return;
            if (m.action === 'ban') room.bans.add(target.key);
            send(target.ws, { type: 'kicked', banned: m.action === 'ban', by: me.name, room: room.name });
            toRoom(room, { type: 'notice', msg: `${target.name} was ${m.action === 'ban' ? 'banned' : 'removed'} by ${me.name}` }, target.id);
            target.ws.close(); leave(room, target, true);
            break;
          case 'promote': case 'demote':
            if (myRole !== 'owner') return;
            if (m.action === 'promote') room.mods.add(target.key); else room.mods.delete(target.key);
            toRoom(room, { type: 'user', user: pub(room, target) });
            toRoom(room, { type: 'notice', msg: `${target.name} is ${m.action === 'promote' ? 'now a mod 🛡️' : 'no longer a mod'}` });
            break;
        }
        break;
      }
      case 'room': {      // owner changes room name / public-private
        if (myRole !== 'owner' || room.code === MAIN) return;
        room.name = clean(m.name, 40) || room.name;
        room.isPublic = !!m.isPublic;
        toRoom(room, { type: 'room', room: roomInfo(room) });
        break;
      }
    }
  });

  ws.on('close', () => { if (me && room) leave(room, me); });
});

function leave(room, u, quiet) {
  if (online.get(u.key)?.u === u) online.delete(u.key);
  if (room.users.get(u.id) !== u) return;
  room.users.delete(u.id);
  toRoom(room, { type: 'left', id: u.id, quiet: !!quiet });
  if (!room.users.size) room.emptySince = Date.now();
  ensureOwner(room);
}

// If the owner is gone for 15 seconds, a random person in the room becomes the new owner.
// (The wait means a quick Wi-Fi blip or screen lock doesn't cost the owner their room.)
const OWNER_GRACE = +process.env.OWNER_GRACE_MS || 15000;
function ensureOwner(room) {
  const ownerHere = [...room.users.values()].some(u => u.key === room.ownerKey);
  if (ownerHere || !room.users.size) { clearTimeout(room.ownerTimer); room.ownerTimer = null; return; }
  if (room.ownerTimer) return;
  room.ownerTimer = setTimeout(() => {
    room.ownerTimer = null;
    const people = [...room.users.values()];
    if (!people.length || people.some(u => u.key === room.ownerKey)) return;
    const pick = people[crypto.randomInt(people.length)];
    room.ownerKey = pick.key; room.mods.delete(pick.key);
    toRoom(room, { type: 'user', user: pub(room, pick) });
    toRoom(room, { type: 'notice', msg: `👑 The owner left, so ${pick.name} is the new owner` });
  }, OWNER_GRACE);
}

// drop dead connections; delete rooms nobody has used for 30 minutes
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
  const now = Date.now();
  for (const r of rooms.values()) if (r.code !== MAIN && !r.users.size && r.emptySince && now - r.emptySince > 30 * 60e3) rooms.delete(r.code);
}, 8000);

server.listen(PORT, () => console.log('Talk Lobby on http://localhost:' + PORT));
