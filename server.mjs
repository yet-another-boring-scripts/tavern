import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const scrypt = promisify(scryptCb);
const PUB = fileURLToPath(new URL('./public/', import.meta.url));
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', webmanifest: 'application/manifest+json', svg: 'image/svg+xml' };
const CSP = "default-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob:; img-src 'self' data:; frame-ancestors 'none'";
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
const MAX_VOICE = 8; // shortcut: mesh WebRTC, every peer uploads to every other; use an SFU for bigger rooms
const NAME_RE = /^[\p{L}\p{N}_.-]{2,24}$/u;
const CH_RE = /^[\p{L}\p{N}_ -]{1,32}$/u;
const int = (x) => (Number.isInteger(x) ? x : 0);

export function createApp({ dbPath = ':memory:', invite = '', ice = DEFAULT_ICE } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    pragma journal_mode = wal;
    create table if not exists users(id integer primary key, name text not null, key text not null unique, hash text not null);
    create table if not exists sessions(token text primary key, user integer not null);
    create table if not exists channels(id integer primary key, name text not null unique, kind text not null);
    create table if not exists messages(id integer primary key, ch integer not null, thread integer, user integer not null, text text not null, ts integer not null);
    create index if not exists messages_ch on messages(ch, thread, id);
  `);
  if (!db.prepare('select 1 from channels').get()) {
    const add = db.prepare('insert into channels(name, kind) values(?, ?)');
    add.run('general', 'text'); add.run('random', 'text'); add.run('Lobby', 'voice');
  }
  const q = (sql) => db.prepare(sql);

  const files = new Set(readdirSync(PUB));
  const server = http.createServer((req, res) => {
    const name = req.url.split('?')[0].slice(1) || 'index.html';
    if (!files.has(name)) return void res.writeHead(404).end('not found');
    res.writeHead(200, { 'content-type': TYPES[name.split('.').pop()], 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache' });
    res.end(readFileSync(PUB + name));
  });
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  const voice = new Map(); // channel id -> Map(user id -> ws)
  const bad = new Map(); // throttle key -> [failures, reset time]
  const blocked = (k) => { const b = bad.get(k); return b && b[1] > Date.now() && b[0] >= 10; };
  const fail = (k) => {
    if (bad.size > 1000) bad.clear();
    const b = bad.get(k);
    if (!b || b[1] <= Date.now()) bad.set(k, [1, Date.now() + 600e3]); else b[0]++;
  };

  const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const all = (o) => { for (const c of wss.clients) if (c.user) send(c, o); };
  const online = () => [...new Set([...wss.clients].filter((c) => c.user).map((c) => c.user.id))];

  const hashPw = async (pw) => { const s = randomBytes(16); return `${s.toString('hex')}:${(await scrypt(pw, s, 32)).toString('hex')}`; };
  const checkPw = async (pw, h) => { const [s, k] = h.split(':'); return timingSafeEqual(await scrypt(pw, Buffer.from(s, 'hex'), 32), Buffer.from(k, 'hex')); };
  const newSession = (user) => { const token = randomBytes(32).toString('hex'); q('insert into sessions(token, user) values(?, ?)').run(token, user); return token; };

  function ready(ws, user, token) {
    ws.user = user;
    send(ws, {
      t: 'ready', token, me: user, ice,
      users: q('select id, name from users').all(),
      channels: q('select id, name, kind from channels order by id').all(),
      online: online(),
      voice: Object.fromEntries([...voice].map(([ch, room]) => [ch, [...room.keys()]])),
    });
    all({ t: 'online', id: user.id, on: true });
  }

  function vleave(ws) {
    const ch = ws.voice;
    if (!ch) return;
    ws.voice = 0;
    const room = voice.get(ch);
    room.delete(ws.user.id);
    if (!room.size) voice.delete(ch);
    all({ t: 'voice', ch, users: [...room.keys()] });
  }

  async function handle(ws, m) {
    const autherr = (e) => send(ws, { t: 'autherr', e });
    if (!ws.user) {
      if (m.t === 'auth') {
        const u = q('select u.id, u.name from sessions s join users u on u.id = s.user where s.token = ?').get(String(m.token));
        return u ? ready(ws, u, m.token) : autherr('Сессия устарела');
      }
      if (m.t === 'login') {
        const key = String(m.name ?? '').toLowerCase();
        if (blocked(`u:${key}`)) return autherr('Слишком много попыток, подождите 10 минут');
        const u = q('select id, name, hash from users where key = ?').get(key);
        if (!u || !(await checkPw(String(m.pass ?? ''), u.hash))) { fail(`u:${key}`); return autherr('Неверное имя или пароль'); }
        return ready(ws, { id: u.id, name: u.name }, newSession(u.id));
      }
      if (m.t === 'reg') {
        if (blocked('invite')) return autherr('Слишком много попыток, подождите 10 минут');
        if (invite && m.invite !== invite) { fail('invite'); return autherr('Неверный код приглашения'); }
        const name = String(m.name ?? '').trim(), pass = String(m.pass ?? '');
        if (!NAME_RE.test(name)) return autherr('Имя: 2–24 символа, буквы, цифры, _ . -');
        if (pass.length < 6 || pass.length > 200) return autherr('Пароль: минимум 6 символов');
        let id;
        try { id = q('insert into users(name, key, hash) values(?, ?, ?)').run(name, name.toLowerCase(), await hashPw(pass)).lastInsertRowid; } catch { return autherr('Это имя уже занято'); }
        ready(ws, { id, name }, newSession(id));
        return all({ t: 'user', u: { id, name } });
      }
      return;
    }
    const me = ws.user.id;
    switch (m.t) {
      case 'logout': q('delete from sessions where token = ?').run(String(m.token)); break;
      case 'msg': {
        const ch = int(m.ch), text = String(m.text ?? '').trim().slice(0, 4000);
        if (!text || q('select kind from channels where id = ?').get(ch)?.kind !== 'text') return;
        let thread = null;
        if (m.thread) {
          const p = q('select ch, thread from messages where id = ?').get(int(m.thread));
          if (!p || p.ch !== ch || p.thread) return; // threads hang off a root message of the same channel, one level deep
          thread = int(m.thread);
        }
        const ts = Date.now();
        const id = q('insert into messages(ch, thread, user, text, ts) values(?, ?, ?, ?, ?)').run(ch, thread, me, text, ts).lastInsertRowid;
        const n = thread ? q('select count(*) n from messages where thread = ?').get(thread).n : 0;
        all({ t: 'msg', m: { id, ch, thread, user: me, text, ts }, n });
        break;
      }
      case 'hist': { // shortcut: last 100 root messages, no scrollback; upgrade by adding a `before` id
        const ch = int(m.ch), thread = int(m.thread);
        const rows = thread
          ? q('select id, ch, thread, user, text, ts from messages where thread = ? order by id limit 500').all(thread)
          : q(`select * from (select id, ch, thread, user, text, ts, (select count(*) from messages r where r.thread = m.id) n
               from messages m where ch = ? and thread is null order by id desc limit 100) order by id`).all(ch);
        send(ws, { t: 'hist', ch, thread, rows });
        break;
      }
      case 'mkch': {
        const kind = m.kind === 'voice' ? 'voice' : 'text';
        let name = String(m.name ?? '').trim();
        if (!CH_RE.test(name)) return send(ws, { t: 'err', e: 'Название канала: до 32 символов, буквы, цифры, пробел, - _' });
        if (kind === 'text') name = name.toLowerCase().replace(/ +/g, '-');
        if (q('select count(*) n from channels').get().n >= 50) return send(ws, { t: 'err', e: 'Каналов уже 50' });
        let id;
        try { id = q('insert into channels(name, kind) values(?, ?)').run(name, kind).lastInsertRowid; } catch { return send(ws, { t: 'err', e: 'Такой канал уже есть' }); }
        all({ t: 'ch', c: { id, name, kind } });
        break;
      }
      case 'vjoin': {
        const ch = int(m.ch);
        if (q('select kind from channels where id = ?').get(ch)?.kind !== 'voice') return;
        vleave(ws);
        const old = voice.get(ch)?.get(me); // same account in another tab: the newest tab wins
        if (old) { vleave(old); send(old, { t: 'vkick' }); }
        let room = voice.get(ch);
        if (!room) voice.set(ch, (room = new Map()));
        if (room.size >= MAX_VOICE) return send(ws, { t: 'err', e: `В голосовом канале максимум ${MAX_VOICE} человек` });
        const peers = [...room.keys()];
        room.set(me, ws);
        ws.voice = ch;
        send(ws, { t: 'vpeers', ch, peers });
        all({ t: 'voice', ch, users: [...room.keys()] });
        break;
      }
      case 'vleave': vleave(ws); break;
      case 'sig': { // WebRTC offer/answer/ICE relay, only inside the sender's own voice channel
        const peer = voice.get(ws.voice)?.get(int(m.to));
        if (peer && m.d && typeof m.d === 'object') send(peer, { t: 'sig', from: me, d: m.d });
        break;
      }
    }
  }

  wss.on('connection', (ws) => {
    ws.dead = false;
    ws.on('pong', () => { ws.dead = false; });
    ws.on('message', async (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m !== 'object') return;
      try { await handle(ws, m); } catch (e) { console.error(e); send(ws, { t: 'err', e: 'Ошибка сервера' }); }
    });
    ws.on('close', () => {
      if (!ws.user) return;
      vleave(ws);
      if (!online().includes(ws.user.id)) all({ t: 'online', id: ws.user.id, on: false });
    });
  });
  const beat = setInterval(() => {
    for (const c of wss.clients) { if (c.dead) { c.terminate(); continue; } c.dead = true; c.ping(); }
  }, 30000);

  return {
    server,
    close: () => { clearInterval(beat); for (const c of wss.clients) c.terminate(); wss.close(); server.close(); db.close(); },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { INVITE = '', PORT = '8790', DB = 'data/tavern.db', ICE_JSON } = process.env;
  if (!INVITE) { console.error('Set INVITE in .env: the code people need to register'); process.exit(1); }
  const app = createApp({ dbPath: DB, invite: INVITE, ice: ICE_JSON ? JSON.parse(ICE_JSON) : DEFAULT_ICE });
  app.server.listen(Number(PORT), '0.0.0.0', () => console.log(`tavern on :${PORT}`));
}
