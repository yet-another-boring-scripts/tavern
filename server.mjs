import http from 'node:http';
import { readFileSync, readdirSync, existsSync, mkdirSync, createReadStream, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { openDb, newInvite, TEXT_CAT, VOICE_CAT } from './db.mjs';
import { makeExtra } from './extra.mjs';

const scrypt = promisify(scryptCb);
const PUB = fileURLToPath(new URL('./public/', import.meta.url));
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', webmanifest: 'application/manifest+json', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2' };
const CSP = "default-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob:; img-src 'self' data:; frame-ancestors 'none'";
const DEFAULT_ICE = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
const ASSET_RE = /^(icons\/[a-z0-9-]+\.svg|fonts\/[\w-]+\.woff2)$/;
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/wav']);
const MAX_VOICE = 8; // shortcut: mesh WebRTC, every peer uploads to every other; use an SFU for bigger rooms
const MAX_FILE = 8 << 20;
const MAX_STORE = 400 << 20; // all uploads together, the container disk is small
const NAME_RE = /^[\p{L}\p{N}_.-]{2,24}$/u;
const CH_RE = /^[\p{L}\p{N}_ -]{1,32}$/u;
const GUILD_RE = /^[\p{L}\p{N}_ .'-]{2,32}$/u;
const MSG_COLS = 'id, ch, thread, user, text, ts, edited, reply, pinned';
const U_COLS = 'id, name, avatar, bot, custom, about';
const P = { CHANNELS: 1, MESSAGES: 2, KICK: 4, ROLES: 8, SERVER: 16 }; // role permission bits; owner and admin have all of them
const ALL_PERMS = 31;
const int = (x) => (Number.isInteger(x) ? x : 0);
const inList = (a) => a.map(() => '?').join(',');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); // no '-': escaping it outside a class is a syntax error under the u flag

export function createApp({ dataDir = 'data', invite = '', ice = DEFAULT_ICE, turn = null } = {}) {
  mkdirSync(join(dataDir, 'files'), { recursive: true });
  // TURN with a shared secret (the `turn/` server checks the same HMAC): every login gets its own credentials that expire in a day
  const iceList = () => {
    if (!turn) return ice;
    const username = String(Math.floor(Date.now() / 1000) + 86400);
    return [...ice, { urls: turn.urls, username, credential: createHmac('sha1', turn.secret).update(username).digest('base64') }];
  };
  const db = openDb(join(dataDir, 'tavern.db'));
  const q = (sql) => db.prepare(sql);
  const fileAt = (id) => join(dataDir, 'files', id);

  // ---- http: client files, uploads, downloads ----
  const files = new Set(readdirSync(PUB));
  async function upload(req, res) {
    const json = (code, o) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    const user = q('select user from sessions where token = ?').get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    const refuse = (code, e) => void res.writeHead(code, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({ e }), () => req.destroy()); // body unread: close after the answer
    if (!user) return refuse(401, 'Нужен вход');
    const body = await new Promise((resolve) => { // events, not for-await: breaking out of that destroys the socket before the 413 is sent
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_FILE) { req.pause(); resolve(null); } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(null));
    });
    if (!body) return refuse(413, 'Файл больше 8 МБ');
    const size = body.length;
    if (!size) return json(400, { e: 'Пустой файл' });
    if (q('select coalesce(sum(size), 0) s from files').get().s + size > MAX_STORE) return json(507, { e: 'Хранилище сервера заполнено' });
    const name = (new URL(req.url, 'http://x').searchParams.get('name') ?? 'file').replace(/[\\/\0]/g, '_').trim().slice(0, 100) || 'file';
    const mime = String(req.headers['content-type'] ?? '').split(';')[0].toLowerCase().slice(0, 100) || 'application/octet-stream';
    const id = randomBytes(16).toString('hex');
    writeFileSync(fileAt(id), body);
    q('insert into files(id, user, name, size, mime, ts) values(?, ?, ?, ?, ?, ?)').run(id, user.user, name, size, mime, Date.now());
    json(200, { id, name, size, mime });
  }
  function download(req, path, res) { // /files/<id>/<name>: the 128-bit id is the capability, like a CDN link
    const id = path.split('/')[2];
    const f = /^[0-9a-f]{32}$/.test(id ?? '') && q('select name, mime, size from files where id = ?').get(id);
    if (!f) return void res.writeHead(404).end('not found');
    const inline = INLINE.has(f.mime);
    const head = {
      'content-type': inline ? f.mime : 'application/octet-stream',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'x-content-type-options': 'nosniff', 'content-security-policy': "sandbox; default-src 'none'", 'cache-control': 'private, max-age=31536000, immutable', 'accept-ranges': 'bytes',
    };
    let start = 0, end = f.size - 1, code = 200;
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? ''); // video and audio seeking needs byte ranges
    if (r && (r[1] || r[2])) {
      if (r[1]) { start = +r[1]; if (r[2]) end = Math.min(+r[2], end); } else start = Math.max(0, f.size - +r[2]);
      if (start > end) return void res.writeHead(416, { 'content-range': `bytes */${f.size}` }).end();
      code = 206; head['content-range'] = `bytes ${start}-${end}/${f.size}`;
    }
    res.writeHead(code, { ...head, 'content-length': end - start + 1 });
    createReadStream(fileAt(id), { start, end }).on('error', () => res.destroy()).pipe(res);
  }
  const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    try {
      if (req.method === 'POST' && path === '/upload') return await upload(req, res);
      if (req.method === 'GET' && path.startsWith('/files/')) return download(req, path, res);
      if (req.method === 'POST' && path.startsWith('/hook/')) return await ex.hook(req, res, path.split('/')[2]);
    } catch (e) { console.error(e); return void res.writeHead(500).end('error'); }
    const name = path.slice(1) || 'index.html';
    const asset = ASSET_RE.test(name) && existsSync(PUB + name); // icons/ and fonts/ are too many to list in `files`, and never change
    if (req.method !== 'GET' || !(asset || files.has(name))) return void res.writeHead(404).end('not found');
    res.writeHead(200, { 'content-type': TYPES[name.split('.').pop()], 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'cache-control': asset ? 'public, max-age=86400' : 'no-cache' });
    res.end(readFileSync(PUB + name));
  });
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  // ---- state and helpers ----
  const voice = new Map(); // channel id -> Map(user id -> ws)
  const bad = new Map(); // throttle key -> [failures, reset time]
  const blocked = (k) => { const b = bad.get(k); return b && b[1] > Date.now() && b[0] >= 10; };
  const fail = (k) => {
    if (bad.size > 1000) bad.clear();
    const b = bad.get(k);
    if (!b || b[1] <= Date.now()) bad.set(k, [1, Date.now() + 600e3]); else b[0]++;
  };
  const flood = (ws) => { const now = Date.now(); ws.hits = (ws.hits ?? []).filter((t) => now - t < 10000); ws.hits.push(now); return ws.hits.length > 30; };

  const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const each = (pred, o) => { const s = JSON.stringify(o); for (const c of wss.clients) if (c.user && c.readyState === 1 && pred(c)) c.send(s); };
  const all = (o) => each(() => true, o);
  const toGuild = (g, o) => each((c) => c.guilds.has(g), o);
  const ofUser = (id) => [...wss.clients].filter((c) => c.user?.id === id);
  const online = () => [...new Set([...wss.clients].filter((c) => c.user).map((c) => c.user.id))];
  // what others see: invisible looks offline, dnd sticks, idle when the user chose it or every open tab is idle
  const presence = (id) => {
    const s = ofUser(id);
    if (!s.length) return 'offline';
    const p = q('select status from users where id = ?').get(id)?.status;
    return p === 'invisible' ? 'offline' : p === 'dnd' ? 'dnd' : p === 'idle' || s.every((c) => c.idle) ? 'idle' : 'online';
  };
  const announce = (id) => all({ t: 'presence', id, s: presence(id) });
  const brief = (id) => q(`select ${U_COLS} from users where id = ?`).get(id);
  const briefs = (ids) => (ids.length ? q(`select ${U_COLS} from users where id in (${inList(ids)})`).all(...ids) : []);

  const chan = (id) => q('select id, guild, name, kind, topic from channels where id = ?').get(id);
  const dmRow = (ch) => q('select a, b from dms where ch = ?').get(ch);
  const dmUsers = (c) => (c.kind === 'gdm' ? q('select user from dm_members where ch = ?').all(c.id).map((r) => r.user) : (d => (d ? [d.a, d.b] : []))(dmRow(c.id)));
  const canSee = (ws, c) => { if (!c) return false; if (c.guild) return ws.guilds.has(c.guild); return dmUsers(c).includes(ws.user.id); };
  const emit = (c, o) => { if (c.guild) toGuild(c.guild, o); else { const u = dmUsers(c); each((w) => u.includes(w.user.id), o); } };
  const roleOf = (guild, user) => q('select role from members where guild = ? and user = ?').get(guild, user)?.role;
  const perms = (guild, user) => {
    const r = roleOf(guild, user);
    if (!r) return 0;
    if (r === 'owner' || r === 'admin') return ALL_PERMS;
    return q('select r.perms from member_roles mr join roles r on r.id = mr.role where mr.user = ? and r.guild = ?').all(user, guild).reduce((a, x) => a | x.perms, 0);
  };
  const can = (guild, user, p) => (perms(guild, user) & p) === p;
  // two people may open a DM when they share a server or are friends (or already talk)
  const related = (a, b) => !!(q('select 1 from members x join members y on x.guild = y.guild where x.user = ? and y.user = ?').get(a, b)
    || q("select 1 from friends where a = ? and b = ? and state = 'ok'").get(Math.min(a, b), Math.max(a, b)));
  const refresh = (user) => { const g = new Set(q('select guild from members where user = ?').all(user).map((r) => r.guild)); for (const c of ofUser(user)) c.guilds = g; };

  const voiceList = (ch) => [...(voice.get(ch) ?? [])].map(([id, w]) => ({ id, mute: !!w.vs?.mute, deaf: !!w.vs?.deaf }));
  const voiceEvent = (ch) => { const c = chan(ch); if (c) emit(c, { t: 'voice', ch, users: voiceList(ch) }); };
  function vleave(ws) {
    const ch = ws.voice;
    if (!ch) return;
    ws.voice = 0;
    const room = voice.get(ch);
    room.delete(ws.user.id);
    if (!room.size) voice.delete(ch);
    voiceEvent(ch);
  }

  const markRead = (user, ch) => q('insert or replace into reads(user, ch, last) values(?, ?, (select coalesce(max(id), 0) from messages where ch = ?))').run(user, ch, ch);
  function unreadFor(user, name, chans) {
    const re = new RegExp(`@(everyone|${esc(name)})(?![\\p{L}\\p{N}_.-])`, 'iu');
    const out = {};
    for (const c of chans) {
      const r = q('select last from reads where user = ? and ch = ?').get(user, c.id);
      if (!r) { markRead(user, c.id); continue; } // a channel seen for the first time starts out read
      const rows = q('select text from messages where ch = ? and thread is null and id > ? and user != ? order by id desc limit 100').all(c.id, r.last, user);
      if (rows.length) out[c.id] = { n: rows.length, m: c.guild ? rows.filter((x) => re.test(x.text)).length : rows.length };
    }
    return out;
  }

  // messages with their reactions, files and reply preview attached
  function hydrate(rows) {
    if (!rows.length) return rows;
    const ids = rows.map((r) => r.id), ph = inList(ids);
    const rx = {}, fl = {};
    for (const r of q(`select msg, emoji, user from reactions where msg in (${ph}) order by rowid`).all(...ids)) ((rx[r.msg] ??= {})[r.emoji] ??= []).push(r.user);
    for (const f of q(`select id, msg, name, size, mime from files where msg in (${ph})`).all(...ids)) (fl[f.msg] ??= []).push({ id: f.id, name: f.name, size: f.size, mime: f.mime });
    const refIds = [...new Set(rows.map((r) => r.reply).filter(Boolean))];
    const refs = Object.fromEntries((refIds.length ? q(`select id, user, text from messages where id in (${inList(refIds)})`).all(...refIds) : []).map((r) => [r.id, { id: r.id, user: r.user, text: r.text.slice(0, 120) }]));
    return rows.map((r) => ({ ...r, rx: rx[r.id] ?? {}, files: fl[r.id] ?? [], ref: refs[r.reply] ?? null }));
  }
  function removeMessages(ids) {
    const ph = inList(ids);
    for (const f of q(`select id from files where msg in (${ph})`).all(...ids)) rmSync(fileAt(f.id), { force: true });
    q(`delete from files where msg in (${ph})`).run(...ids);
    q(`delete from reactions where msg in (${ph})`).run(...ids);
    q(`delete from messages where id in (${ph})`).run(...ids);
  }

  function snapshot(ws) {
    const me = ws.user.id;
    const guilds = q('select g.id, g.name, g.owner, g.icon, m.role, g.invite from guilds g join members m on m.guild = g.id where m.user = ? order by g.id').all(me)
      .map((g) => { const p = perms(g.id, me); return { ...g, perms: p, invite: p & P.SERVER ? g.invite : undefined }; }); // only those who may invite see the code
    const gids = guilds.map((g) => g.id);
    const dms = q("select c.id, 0 guild, 'dm' kind, case when d.a = ? then d.b else d.a end peer from dms d join channels c on c.id = d.ch where d.a = ? or d.b = ?").all(me, me, me);
    const groups = q("select c.id, 0 guild, 'gdm' kind, c.topic name from dm_members dm join channels c on c.id = dm.ch where dm.user = ?").all(me)
      .map((c) => ({ ...c, peers: q('select user from dm_members where ch = ? and user != ?').all(c.id, me).map((r) => r.user) }));
    const channels = [...(gids.length ? q(`select id, guild, name, kind, cat, topic from channels where guild in (${inList(gids)}) order by id`).all(...gids) : []), ...dms, ...groups];
    const members = gids.length ? q(`select guild, user, role from members where guild in (${inList(gids)})`).all(...gids) : [];
    const roles = gids.length ? q(`select id, guild, name, color, perms, hoist from roles where guild in (${inList(gids)}) order by id`).all(...gids) : [];
    const held = {};
    for (const r of gids.length ? q(`select mr.user, mr.role, r.guild from member_roles mr join roles r on r.id = mr.role where r.guild in (${inList(gids)})`).all(...gids) : []) (held[`${r.guild}:${r.user}`] ??= []).push(r.role);
    for (const m of members) m.roles = held[`${m.guild}:${m.user}`] ?? [];
    const friends = q('select a, b, req, state from friends where a = ? or b = ?').all(me, me)
      .map((f) => ({ user: f.a === me ? f.b : f.a, state: f.state === 'ok' ? 'ok' : f.req === me ? 'out' : 'in' }));
    const uids = [...new Set([me, ...members.map((m) => m.user), ...dms.map((c) => c.peer), ...groups.flatMap((c) => c.peers), ...friends.map((f) => f.user)])];
    const ids = new Set(channels.map((c) => c.id));
    const mutes = q('select kind, id from mutes where user = ?').all(me);
    return {
      me: brief(me), pref: q('select status from users where id = ?').get(me).status, guilds, channels, members, roles, friends, users: briefs(uids), ice: iceList(),
      presence: Object.fromEntries(online().map((id) => [id, presence(id)]).filter(([, st]) => st !== 'offline')),
      voice: Object.fromEntries([...voice.keys()].filter((ch) => ids.has(ch)).map((ch) => [ch, voiceList(ch)])),
      unread: unreadFor(me, ws.user.name, channels),
      mutes: { guilds: mutes.filter((x) => x.kind === 'guild').map((x) => x.id), chans: mutes.filter((x) => x.kind === 'chan').map((x) => x.id) },
    };
  }
  const syncGuild = (guild) => toGuildSockets(guild).forEach(sync);
  const toGuildSockets = (guild) => [...wss.clients].filter((c) => c.user && c.guilds?.has(guild));
  const sync = (ws) => { refresh(ws.user.id); send(ws, { t: 'sync', ...snapshot(ws) }); };

  function ready(ws, user, token) {
    ws.user = user;
    ws.token = token;
    ws.guilds = new Set(q('select guild from members where user = ?').all(user.id).map((r) => r.guild));
    send(ws, { t: 'ready', token, ...snapshot(ws) });
    announce(user.id);
  }

  const hashPw = async (pw) => { const s = randomBytes(16); return `${s.toString('hex')}:${(await scrypt(pw, s, 32)).toString('hex')}`; };
  const checkPw = async (pw, h) => { const [s, k] = h.split(':'); return timingSafeEqual(await scrypt(pw, Buffer.from(s, 'hex'), 32), Buffer.from(k, 'hex')); };
  const newSession = (user) => { const token = randomBytes(32).toString('hex'); q('insert into sessions(token, user) values(?, ?)').run(token, user); return token; };

  function newGuild(owner, name) {
    const id = q('insert into guilds(name, owner, invite) values(?, ?, ?)').run(name, owner, newInvite()).lastInsertRowid;
    q("insert into members(guild, user, role) values(?, ?, 'owner')").run(id, owner);
    const add = q('insert into channels(guild, name, kind, cat) values(?, ?, ?, ?)');
    add.run(id, 'general', 'text', TEXT_CAT); add.run(id, 'Lobby', 'voice', VOICE_CAT);
    return id;
  }
  function dropChannel(c) { // channel and everything hanging off it
    for (const w of [...(voice.get(c.id)?.values() ?? [])]) { vleave(w); send(w, { t: 'vkick' }); }
    const ids = q('select id from messages where ch = ?').all(c.id).map((r) => r.id);
    if (ids.length) removeMessages(ids);
    for (const t of ['reads', 'webhooks', 'dm_members']) q(`delete from ${t} where ch = ?`).run(c.id);
    q("delete from mutes where kind = 'chan' and id = ?").run(c.id);
    q('delete from dms where ch = ?').run(c.id);
    q('delete from channels where id = ?').run(c.id);
  }
  function removeMember(guild, user) {
    q('delete from members where guild = ? and user = ?').run(guild, user);
    q('delete from member_roles where user = ? and role in (select id from roles where guild = ?)').run(user, guild);
    for (const c of ofUser(user)) {
      if (c.voice && chan(c.voice)?.guild === guild) { vleave(c); send(c, { t: 'vkick' }); }
      sync(c);
    }
    toGuild(guild, { t: 'memberleft', guild, user });
  }

  const ex = makeExtra({ q, send, all, ofUser, sync, syncGuild, toGuildSockets, chan, canSee, emit, roleOf, perms, can, related, flood, brief, briefs, announce, hydrate, markRead, dropChannel, vleave, voiceEvent, fileAt, hashPw, checkPw, blocked, fail, P, ALL_PERMS, MSG_COLS, GUILD_RE, CH_RE, int, inList });

  // ---- websocket protocol ----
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
        const u = q('select id, name, hash from users where key = ? and bot = 0').get(key);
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
        const first = !q('select owner from guilds where id = 1').get().owner; // a fresh server: the first account owns the home guild
        if (first) q('update guilds set owner = ? where id = 1').run(id);
        q('insert or ignore into members(guild, user, role) values(1, ?, ?)').run(id, first ? 'owner' : 'member');
        ready(ws, { id, name }, newSession(id));
        return toGuild(1, { t: 'member', guild: 1, user: { id, name }, role: first ? 'owner' : 'member' });
      }
      return;
    }
    const me = ws.user.id;
    const err = (e) => send(ws, { t: 'err', e });
    switch (m.t) {
      case 'logout': q('delete from sessions where token = ?').run(String(m.token)); break;
      case 'msg': {
        if (flood(ws)) return;
        const c = chan(int(m.ch));
        if (!canSee(ws, c) || c.kind === 'voice') return;
        const text = String(m.text ?? '').trim().slice(0, 4000);
        const mine = (Array.isArray(m.files) ? m.files.slice(0, 10) : []).filter((f) => /^[0-9a-f]{32}$/.test(f) && q('select 1 from files where id = ? and user = ? and msg is null').get(f, me));
        if (!text && !mine.length) return;
        let thread = null;
        if (m.thread) {
          const p = q('select ch, thread from messages where id = ?').get(int(m.thread));
          if (!p || p.ch !== c.id || p.thread) return; // threads hang off a root message of the same channel, one level deep
          thread = int(m.thread);
        }
        const reply = q('select ch from messages where id = ?').get(int(m.reply))?.ch === c.id ? int(m.reply) : null;
        const id = q('insert into messages(ch, thread, user, text, ts, reply) values(?, ?, ?, ?, ?, ?)').run(c.id, thread, me, text, Date.now(), reply).lastInsertRowid;
        for (const f of mine) q('update files set msg = ? where id = ?').run(id, f);
        markRead(me, c.id);
        const n = thread ? q('select count(*) n from messages where thread = ?').get(thread).n : 0;
        emit(c, { t: 'msg', m: hydrate([q(`select ${MSG_COLS} from messages where id = ?`).get(id)])[0], n, u: brief(me) });
        break;
      }
      case 'edit': {
        if (flood(ws)) return;
        const r = q('select id, ch, user from messages where id = ?').get(int(m.id));
        const text = String(m.text ?? '').trim().slice(0, 4000);
        if (!r || r.user !== me || !text || !canSee(ws, chan(r.ch))) return;
        const edited = Date.now();
        q('update messages set text = ?, edited = ? where id = ?').run(text, edited, r.id);
        emit(chan(r.ch), { t: 'edit', id: r.id, ch: r.ch, text, edited });
        break;
      }
      case 'del': {
        const r = q('select id, ch, thread, user from messages where id = ?').get(int(m.id));
        const c = r && chan(r.ch);
        if (!c || !canSee(ws, c) || !(r.user === me || (c.guild && can(c.guild, me, P.MESSAGES)))) return;
        const ids = [r.id, ...q('select id from messages where thread = ?').all(r.id).map((x) => x.id)];
        removeMessages(ids);
        emit(c, { t: 'del', ch: c.id, thread: r.thread, ids });
        break;
      }
      case 'react': {
        if (flood(ws)) return;
        const id = int(m.id), emoji = String(m.emoji ?? '');
        const r = q('select ch from messages where id = ?').get(id);
        const c = r && chan(r.ch);
        if (!c || !canSee(ws, c) || [...emoji].length > 8 || !/\p{Extended_Pictographic}/u.test(emoji)) return;
        const had = q('delete from reactions where msg = ? and user = ? and emoji = ?').run(id, me, emoji).changes;
        if (!had) {
          if (q('select count(distinct emoji) n from reactions where msg = ?').get(id).n >= 20) return;
          q('insert into reactions(msg, user, emoji) values(?, ?, ?)').run(id, me, emoji);
        }
        emit(c, { t: 'react', id, ch: c.id, emoji, user: me, on: !had });
        break;
      }
      case 'typing': {
        const c = chan(int(m.ch));
        if (!canSee(ws, c) || c.kind === 'voice' || Date.now() - (ws.typed ?? 0) < 2000) return;
        ws.typed = Date.now();
        emit(c, { t: 'typing', ch: c.id, user: me });
        break;
      }
      case 'read': { const c = chan(int(m.ch)); if (canSee(ws, c)) markRead(me, c.id); break; }
      case 'hist': {
        const c = chan(int(m.ch)), thread = int(m.thread), before = int(m.before), after = int(m.after), around = int(m.around);
        if (!canSee(ws, c)) return;
        const base = `select ${MSG_COLS}, (select count(*) from messages r where r.thread = m.id) n from messages m where ch = ? and thread is null`;
        let rows, more = false, newer = false; // more: older rows exist; newer: rows after the last one exist
        if (thread) rows = q(`select ${MSG_COLS} from messages where thread = ? and ch = ? order by id limit 500`).all(thread, c.id);
        else if (around) { // jump to a message: 25 before it and 25 from it on
          rows = [...q(`select * from (${base} and id < ? order by id desc limit 25) order by id`).all(c.id, around), ...q(`${base} and id >= ? order by id limit 26`).all(c.id, around)];
          if (rows.length > 50) rows.pop();
          newer = rows.length > 0 && q('select 1 from messages where ch = ? and thread is null and id > ?').get(c.id, rows.at(-1).id) !== undefined;
          more = rows.length > 0 && q('select 1 from messages where ch = ? and thread is null and id < ?').get(c.id, rows[0].id) !== undefined;
        } else if (after) { // scrolling down after a jump
          rows = q(`${base} and id > ? order by id limit 50`).all(c.id, after);
          newer = rows.length === 50;
        } else {
          rows = q(`select * from (${base} and (? = 0 or id < ?) order by id desc limit 50) order by id`).all(c.id, before, before);
          more = rows.length === 50;
        }
        const out = hydrate(rows);
        send(ws, { t: 'hist', ch: c.id, thread, before, after, around, rows: out, more, newer, users: briefs([...new Set(out.flatMap((r) => [r.user, r.ref?.user]).filter(Boolean))]) });
        break;
      }
      case 'gcreate': {
        const name = String(m.name ?? '').trim();
        if (!GUILD_RE.test(name)) return err('Название сервера: 2–32 символа');
        if (q("select count(*) n from members where user = ? and role = 'owner'").get(me).n >= 10) return err('Можно владеть не больше чем 10 серверами');
        newGuild(me, name);
        sync(ws);
        break;
      }
      case 'gjoin': {
        const g = q('select id from guilds where invite = ?').get(String(m.code ?? '').trim().toLowerCase());
        if (!g) return err('Приглашение не найдено');
        if (roleOf(g.id, me)) return err('Вы уже на этом сервере');
        q("insert into members(guild, user, role) values(?, ?, 'member')").run(g.id, me);
        for (const c of ofUser(me)) sync(c);
        toGuild(g.id, { t: 'member', guild: g.id, user: ws.user, role: 'member' });
        break;
      }
      case 'gleave': {
        const guild = int(m.guild);
        if (!roleOf(guild, me) || roleOf(guild, me) === 'owner') return err('Владелец не может покинуть сервер');
        removeMember(guild, me);
        break;
      }
      case 'kick': {
        const guild = int(m.guild), target = int(m.user), mine = roleOf(guild, me), theirs = roleOf(guild, target);
        if (!theirs || target === me || theirs === 'owner' || !can(guild, me, P.KICK)) return;
        const pm = perms(guild, me), pt = perms(guild, target);
        if (mine !== 'owner' && (theirs !== 'member' || (pt & ~pm) !== 0 || pt === pm)) return; // never kick someone at your own level or above
        removeMember(guild, target);
        break;
      }
      case 'role': {
        const guild = int(m.guild), target = int(m.user);
        const u = q('select id, name from users where id = ?').get(target);
        if (roleOf(guild, me) !== 'owner' || !roleOf(guild, target) || target === me || !['admin', 'member'].includes(m.role)) return;
        q('update members set role = ? where guild = ? and user = ?').run(m.role, guild, target);
        toGuild(guild, { t: 'member', guild, user: u, role: m.role });
        for (const c of ofUser(target)) sync(c); // their snapshot carries the invite code, which only admins see
        break;
      }
      case 'mkch': {
        const guild = int(m.guild), kind = m.kind === 'voice' ? 'voice' : 'text';
        if (!can(guild, me, P.CHANNELS)) return err('Нужны права на управление каналами');
        let name = String(m.name ?? '').trim();
        const cat = String(m.cat ?? '').trim().slice(0, 32) || (kind === 'voice' ? VOICE_CAT : TEXT_CAT);
        if (!CH_RE.test(name) || !CH_RE.test(cat)) return err('Название: до 32 символов, буквы, цифры, пробел, - _');
        if (kind === 'text') name = name.toLowerCase().replace(/ +/g, '-');
        if (q('select count(*) n from channels where guild = ?').get(guild).n >= 50) return err('Каналов уже 50');
        let id;
        try { id = q('insert into channels(guild, name, kind, cat) values(?, ?, ?, ?)').run(guild, name, kind, cat).lastInsertRowid; } catch { return err('Такой канал уже есть'); }
        toGuild(guild, { t: 'ch', c: { id, guild, name, kind, cat } });
        break;
      }
      case 'delch': {
        const c = chan(int(m.ch));
        if (!c?.guild || !can(c.guild, me, P.CHANNELS)) return;
        if (c.kind === 'text' && q("select count(*) n from channels where guild = ? and kind = 'text'").get(c.guild).n <= 1) return err('Нельзя удалить последний текстовый канал');
        dropChannel(c);
        toGuild(c.guild, { t: 'chdel', ch: c.id });
        break;
      }
      case 'dm': {
        const other = int(m.user);
        if (!q('select 1 from users where id = ? and bot = 0').get(other) || other === me) return;
        const [a, b] = me < other ? [me, other] : [other, me];
        let d = q('select ch from dms where a = ? and b = ?').get(a, b);
        if (!d) {
          if (!related(me, other)) return err('Написать можно тем, с кем у вас общий сервер или кто в друзьях');
          const ch = q("insert into channels(guild, name, kind, cat) values(0, ?, 'dm', '')").run(`${a}-${b}`).lastInsertRowid;
          q('insert into dms(ch, a, b) values(?, ?, ?)').run(ch, a, b);
          d = { ch };
          for (const w of [...ofUser(me), ...ofUser(other)]) sync(w);
        }
        send(ws, { t: 'opened', ch: d.ch });
        break;
      }
      case 'vjoin': {
        const c = chan(int(m.ch));
        if (!c || !canSee(ws, c) || c.kind === 'text') return; // voice channels, and calls inside DMs and group DMs
        vleave(ws);
        const old = voice.get(c.id)?.get(me); // same account in another tab: the newest tab wins
        if (old) { vleave(old); send(old, { t: 'vkick' }); }
        let room = voice.get(c.id);
        if (!room) voice.set(c.id, (room = new Map()));
        if (room.size >= MAX_VOICE) return err(`В голосовом канале максимум ${MAX_VOICE} человек`);
        const peers = [...room.keys()];
        room.set(me, ws);
        ws.voice = c.id;
        ws.vs = { mute: !!m.mute, deaf: !!m.deaf };
        send(ws, { t: 'vpeers', ch: c.id, peers, ice: iceList() }); // fresh credentials: a tab can be open for days
        voiceEvent(c.id);
        if (!c.guild && !peers.length) emit(c, { t: 'ring', ch: c.id, from: me }); // the first one into a DM call rings the others
        break;
      }
      case 'vleave': vleave(ws); break;
      case 'vstate': ws.vs = { mute: !!m.mute, deaf: !!m.deaf }; if (ws.voice) voiceEvent(ws.voice); break;
      case 'sig': { // WebRTC offer/answer/ICE relay, only inside the sender's own voice channel
        const peer = voice.get(ws.voice)?.get(int(m.to));
        if (peer && m.d && typeof m.d === 'object') send(peer, { t: 'sig', from: me, d: m.d });
        break;
      }
      default: if (Object.hasOwn(ex.handlers, m.t)) await ex.handlers[m.t](ws, m, { me, err });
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
      if (!ws.user || !db.isOpen) return; // sockets are terminated while the app shuts down
      vleave(ws);
      announce(ws.user.id);
    });
  });
  ex.sweep();
  const sweeper = setInterval(ex.sweep, 3600e3);
  const beat = setInterval(() => {
    for (const c of wss.clients) { if (c.dead) { c.terminate(); continue; } c.dead = true; c.ping(); }
  }, 30000);

  return {
    server, db,
    close: () => { clearInterval(beat); clearInterval(sweeper); for (const c of wss.clients) c.terminate(); wss.close(); server.close(); db.close(); },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { INVITE = '', PORT = '8790', DATA_DIR = 'data', ICE_JSON, TURN_URLS, TURN_SECRET } = process.env;
  if (!INVITE) { console.error('Set INVITE in .env: the code people need to register'); process.exit(1); }
  const app = createApp({ dataDir: DATA_DIR, invite: INVITE, ice: ICE_JSON ? JSON.parse(ICE_JSON) : DEFAULT_ICE, turn: TURN_URLS && TURN_SECRET ? { urls: TURN_URLS.split(',').map((u) => u.trim()), secret: TURN_SECRET } : null });
  app.server.listen(Number(PORT), '0.0.0.0', () => console.log(`tavern on :${PORT}`));
}
