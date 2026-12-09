import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { newInvite } from './db.mjs';

const STATUS = ['online', 'idle', 'dnd', 'invisible'];
const COLOR_RE = /^(#[0-9a-f]{6})?$/i;
const ROLE_RE = /^[\p{L}\p{N}_ .'-]{1,24}$/u;
const HOOK_RE = /^[0-9a-f]{40}$/;
const IMG_RE = /^image\/(png|jpeg|gif|webp)$/;

// The less common protocol messages: profiles, roles, server settings, pins, search, friends, group DMs, webhooks.
// `c` carries the helpers of createApp (database, sockets, permissions), so this file never touches module state.
export function makeExtra(c) {
  const { q, send, all, ofUser, sync, syncGuild, toGuildSockets, chan, canSee, emit, roleOf, perms, can, related, flood, brief, briefs, announce, hydrate, markRead, dropChannel, vleave, voiceEvent, fileAt, hashPw, checkPw, blocked, fail, P, ALL_PERMS, MSG_COLS, GUILD_RE, CH_RE, int, inList } = c;
  const hookHits = new Map();

  const rmFile = (id) => { rmSync(fileAt(id), { force: true }); q('delete from files where id = ?').run(id); };
  // an uploaded, still unattached image of this user (avatars and server icons)
  const image = (me, id, max) => {
    if (!/^[0-9a-f]{32}$/.test(String(id))) return null;
    const f = q('select id, mime, size from files where id = ? and user = ? and msg is null').get(id, me);
    return f && IMG_RE.test(f.mime) && f.size <= max ? f : null;
  };
  const pair = (a, b) => [Math.min(a, b), Math.max(a, b)];
  const friendState = (viewer, other) => {
    const f = q('select req, state from friends where a = ? and b = ?').get(...pair(viewer, other));
    return !f ? null : f.state === 'ok' ? 'ok' : f.req === viewer ? 'out' : 'in';
  };
  const tellFriends = (a, b) => { for (const [x, y] of [[a, b], [b, a]]) for (const s of ofUser(x)) send(s, { t: 'friend', u: brief(y), state: friendState(x, y) }); };
  const syncUsers = (ids) => { for (const id of ids) for (const s of ofUser(id)) sync(s); };
  // a role may not hand out more power than its editor has (owners have everything)
  const within = (guild, me, bits) => roleOf(guild, me) === 'owner' || (bits & ~perms(guild, me)) === 0;
  const roleFields = (m, old, err) => {
    const name = m.name === undefined ? old.name : String(m.name).trim();
    const color = m.color === undefined ? old.color : String(m.color).trim();
    if (!ROLE_RE.test(name)) return err('Название роли: до 24 символов');
    if (!COLOR_RE.test(color)) return err('Цвет: #rrggbb');
    return { name, color: color.toLowerCase(), perms: m.perms === undefined ? old.perms : int(m.perms) & ALL_PERMS, hoist: m.hoist === undefined ? old.hoist : m.hoist ? 1 : 0 };
  };

  const handlers = {
    // ---- account and presence ----
    profile(ws, m, { me }) {
      if (flood(ws)) return;
      const set = [], vals = [];
      if (m.status !== undefined) { if (!STATUS.includes(m.status)) return; set.push('status = ?'); vals.push(m.status); }
      if (m.custom !== undefined) { set.push('custom = ?'); vals.push(String(m.custom).trim().slice(0, 64)); }
      if (m.about !== undefined) { set.push('about = ?'); vals.push(String(m.about).trim().slice(0, 190)); }
      if (!set.length) return;
      q(`update users set ${set.join(', ')} where id = ?`).run(...vals, me);
      all({ t: 'user', u: brief(me) });
      for (const s of ofUser(me)) send(s, { t: 'pref', pref: q('select status from users where id = ?').get(me).status });
      announce(me);
    },
    avatar(ws, m, { me, err }) {
      const old = q('select avatar from users where id = ?').get(me).avatar;
      let id = null;
      if (m.file) { if (!image(me, m.file, 2 << 20)) return err('Нужна картинка PNG, JPEG, GIF или WebP до 2 МБ'); id = m.file; }
      q('update users set avatar = ? where id = ?').run(id, me);
      if (old && old !== id) rmFile(old);
      all({ t: 'user', u: brief(me) });
    },
    idle(ws, m, { me }) { ws.idle = !!m.on; announce(me); },
    async passwd(ws, m, { me, err }) {
      if (blocked(`p:${me}`)) return err('Слишком много попыток, подождите 10 минут');
      const row = q('select hash from users where id = ?').get(me);
      if (!(await checkPw(String(m.old ?? ''), row.hash))) { fail(`p:${me}`); return err('Текущий пароль неверен'); }
      const next = String(m.next ?? '');
      if (next.length < 6 || next.length > 200) return err('Пароль: минимум 6 символов');
      q('update users set hash = ? where id = ?').run(await hashPw(next), me);
      q('delete from sessions where user = ? and token != ?').run(me, ws.token); // other devices have to log in again
      send(ws, { t: 'toast', e: 'Пароль изменён' });
    },
    mute(ws, m, { me }) {
      const kind = m.kind === 'guild' ? 'guild' : 'chan', id = int(m.id);
      if (kind === 'guild' ? !ws.guilds.has(id) : !canSee(ws, chan(id))) return;
      if (m.on) q('insert or ignore into mutes(user, kind, id) values(?, ?, ?)').run(me, kind, id); else q('delete from mutes where user = ? and kind = ? and id = ?').run(me, kind, id);
      for (const s of ofUser(me)) sync(s);
    },
    readall(ws, m, { me }) {
      const g = int(m.guild);
      if (g && !ws.guilds.has(g)) return;
      const rows = g ? q("select id from channels where guild = ? and kind = 'text'").all(g)
        : q('select id from channels where guild = 0 and (id in (select ch from dms where a = ? or b = ?) or id in (select ch from dm_members where user = ?))').all(me, me, me);
      for (const r of rows) markRead(me, r.id);
      for (const s of ofUser(me)) sync(s);
    },

    // ---- server and channel settings ----
    gedit(ws, m, { me, err }) {
      const g = int(m.guild), cur = q('select name, icon from guilds where id = ?').get(g);
      if (!cur || !can(g, me, P.SERVER)) return err('Нет прав на настройки сервера');
      let name = cur.name, icon = cur.icon;
      if (m.name !== undefined) { name = String(m.name).trim(); if (!GUILD_RE.test(name)) return err('Название сервера: 2–32 символа'); }
      if (m.icon !== undefined) {
        if (m.icon === '') icon = null;
        else if (image(me, m.icon, 1 << 20)) icon = m.icon;
        else return err('Нужна картинка до 1 МБ');
      }
      q('update guilds set name = ?, icon = ? where id = ?').run(name, icon, g);
      if (cur.icon && cur.icon !== icon) rmFile(cur.icon);
      syncGuild(g);
    },
    gdelete(ws, m, { me, err }) {
      const g = int(m.guild);
      if (g === 1) return err('Главный сервер удалить нельзя');
      const cur = q('select icon from guilds where id = ?').get(g);
      if (!cur || roleOf(g, me) !== 'owner') return err('Удалить сервер может только владелец');
      const socks = toGuildSockets(g);
      for (const ch of q('select id, guild, name, kind, topic from channels where guild = ?').all(g)) dropChannel(ch);
      q('delete from member_roles where role in (select id from roles where guild = ?)').run(g);
      q('delete from roles where guild = ?').run(g);
      q('delete from members where guild = ?').run(g);
      q('delete from guilds where id = ?').run(g);
      q("delete from mutes where kind = 'guild' and id = ?").run(g);
      if (cur.icon) rmFile(cur.icon);
      for (const s of socks) sync(s);
    },
    ginvite(ws, m, { me, err }) {
      const g = int(m.guild);
      if (!can(g, me, P.SERVER)) return err('Нет прав на приглашения');
      q('update guilds set invite = ? where id = ?').run(newInvite(), g);
      syncGuild(g);
    },
    chedit(ws, m, { me, err }) {
      const ch = chan(int(m.ch));
      if (!ch?.guild || !can(ch.guild, me, P.CHANNELS)) return err('Нужны права на управление каналами');
      let name = ch.name, topic = ch.topic;
      if (m.name !== undefined) {
        name = String(m.name).trim();
        if (!CH_RE.test(name)) return err('Название: до 32 символов, буквы, цифры, пробел, - _');
        if (ch.kind === 'text') name = name.toLowerCase().replace(/ +/g, '-');
      }
      if (m.topic !== undefined) topic = String(m.topic).trim().slice(0, 120);
      try { q('update channels set name = ?, topic = ? where id = ?').run(name, topic, ch.id); } catch { return err('Такой канал уже есть'); }
      syncGuild(ch.guild);
    },

    // ---- roles ----
    rolenew(ws, m, { me, err }) {
      const g = int(m.guild);
      if (!can(g, me, P.ROLES)) return err('Нужны права на управление ролями');
      if (q('select count(*) n from roles where guild = ?').get(g).n >= 25) return err('Ролей уже 25');
      const f = roleFields(m, { name: '', color: '', perms: 0, hoist: 0 }, err);
      if (!f) return;
      if (!within(g, me, f.perms)) return err('Нельзя выдать роли больше прав, чем есть у вас');
      q('insert into roles(guild, name, color, perms, hoist) values(?, ?, ?, ?, ?)').run(g, f.name, f.color, f.perms, f.hoist);
      syncGuild(g);
    },
    roleedit(ws, m, { me, err }) {
      const r = q('select id, guild, name, color, perms, hoist from roles where id = ?').get(int(m.id));
      if (!r || !can(r.guild, me, P.ROLES)) return err('Нужны права на управление ролями');
      const f = roleFields(m, r, err);
      if (!f) return;
      if (!within(r.guild, me, r.perms | f.perms)) return err('Нельзя выдать роли больше прав, чем есть у вас');
      q('update roles set name = ?, color = ?, perms = ?, hoist = ? where id = ?').run(f.name, f.color, f.perms, f.hoist, r.id);
      syncGuild(r.guild);
    },
    roledel(ws, m, { me, err }) {
      const r = q('select id, guild, perms from roles where id = ?').get(int(m.id));
      if (!r || !can(r.guild, me, P.ROLES) || !within(r.guild, me, r.perms)) return err('Нет прав на эту роль');
      q('delete from member_roles where role = ?').run(r.id);
      q('delete from roles where id = ?').run(r.id);
      syncGuild(r.guild);
    },
    roleset(ws, m, { me, err }) {
      const r = q('select id, guild, perms from roles where id = ?').get(int(m.role)), target = int(m.user);
      if (!r || !can(r.guild, me, P.ROLES) || !within(r.guild, me, r.perms)) return err('Нет прав на эту роль');
      const theirs = roleOf(r.guild, target);
      if (!theirs || (roleOf(r.guild, me) !== 'owner' && theirs !== 'member')) return;
      if (m.on) q('insert or ignore into member_roles(user, role) values(?, ?)').run(target, r.id); else q('delete from member_roles where user = ? and role = ?').run(target, r.id);
      syncGuild(r.guild);
    },

    // ---- pins and search ----
    pin(ws, m, { me }) {
      const r = q('select id, ch from messages where id = ?').get(int(m.id)), ch = r && chan(r.ch);
      if (!ch || !canSee(ws, ch) || (ch.guild && !can(ch.guild, me, P.MESSAGES))) return;
      if (m.on && q('select count(*) n from messages where ch = ? and pinned = 1').get(ch.id).n >= 50) return send(ws, { t: 'err', e: 'Закреплено уже 50 сообщений' });
      q('update messages set pinned = ? where id = ?').run(m.on ? 1 : 0, r.id);
      emit(ch, { t: 'pin', id: r.id, ch: ch.id, on: !!m.on });
    },
    pins(ws, m) {
      const ch = chan(int(m.ch));
      if (!canSee(ws, ch)) return;
      const rows = hydrate(q(`select ${MSG_COLS} from messages where ch = ? and pinned = 1 order by id desc`).all(ch.id));
      send(ws, { t: 'pins', ch: ch.id, rows, users: briefs([...new Set(rows.flatMap((r) => [r.user, r.ref?.user]).filter(Boolean))]) });
    },
    search(ws, m, { me }) {
      if (flood(ws)) return;
      let from = null, hasFile = false;
      const text = String(m.q ?? '').slice(0, 100)
        .replace(/\bfrom:(\S+)/i, (_, n) => { from = n.toLowerCase(); return ''; })
        .replace(/\bhas:file\b/i, () => { hasFile = true; return ''; });
      const words = text.match(/[\p{L}\p{N}_]+/gu) ?? [];
      if (!words.length && !from && !hasFile) return;
      let chans;
      if (m.ch) { const ch = chan(int(m.ch)); chans = canSee(ws, ch) ? [ch.id] : []; }
      else if (m.guild) chans = ws.guilds.has(int(m.guild)) ? q("select id from channels where guild = ? and kind = 'text'").all(int(m.guild)).map((r) => r.id) : [];
      else if (m.guild === 0) chans = q('select id from channels where guild = 0 and (id in (select ch from dms where a = ? or b = ?) or id in (select ch from dm_members where user = ?))').all(me, me, me).map((r) => r.id);
      else chans = q(`select id from channels where kind != 'voice' and (guild in (${inList([...ws.guilds, 0])}) and (guild != 0 or id in (select ch from dms where a = ? or b = ?) or id in (select ch from dm_members where user = ?)))`).all(...ws.guilds, 0, me, me, me).map((r) => r.id);
      const author = from ? q('select id from users where key = ?').get(from)?.id : null;
      let rows = [];
      if (chans.length && (!from || author)) {
        const sql = `select ${MSG_COLS.split(', ').map((x) => `m.${x}`).join(', ')} from messages m ${words.length ? 'join msg_fts on msg_fts.rowid = m.id' : ''}
          where m.ch in (${inList(chans)}) ${words.length ? 'and msg_fts match ?' : ''} ${author ? 'and m.user = ?' : ''} ${hasFile ? 'and exists (select 1 from files where msg = m.id)' : ''} order by m.id desc limit 40`;
        const args = [...chans, ...(words.length ? [words.map((w) => `"${w}"*`).join(' ')] : []), ...(author ? [author] : [])];
        rows = hydrate(q(sql).all(...args)).map((r) => ({ ...r, guild: chan(r.ch).guild }));
      }
      send(ws, { t: 'found', q: String(m.q ?? ''), rows, users: briefs([...new Set(rows.flatMap((r) => [r.user, r.ref?.user]).filter(Boolean))]) });
    },

    // ---- friends and group DMs ----
    friend(ws, m, { me, err }) {
      if (flood(ws)) return;
      const other = m.name !== undefined ? q('select id from users where key = ? and bot = 0').get(String(m.name).trim().toLowerCase())?.id : int(m.user);
      if (!other || other === me || !q('select 1 from users where id = ? and bot = 0').get(other)) return err('Пользователь не найден');
      const [a, b] = pair(me, other), f = q('select req, state from friends where a = ? and b = ?').get(a, b);
      if (f?.state === 'ok') return err('Вы уже друзья');
      if (f?.req === me) return err('Запрос уже отправлен');
      if (f) q("update friends set state = 'ok' where a = ? and b = ?").run(a, b); // they asked first: this accepts
      else {
        if (q("select count(*) n from friends where req = ? and state = 'pending'").get(me).n >= 50) return err('Слишком много неотвеченных запросов');
        q("insert into friends(a, b, req, state) values(?, ?, ?, 'pending')").run(a, b, me);
      }
      tellFriends(me, other);
    },
    fremove(ws, m, { me }) {
      const other = int(m.user);
      if (q('delete from friends where a = ? and b = ?').run(...pair(me, other)).changes) tellFriends(me, other);
    },
    gdm(ws, m, { me, err }) {
      const others = [...new Set((Array.isArray(m.users) ? m.users : []).map(int))].filter((u) => u && u !== me);
      if (others.length < 2 || others.length > 9) return err('В группе от 3 до 10 человек');
      if (!others.every((u) => q('select 1 from users where id = ? and bot = 0').get(u) && related(me, u))) return err('Добавлять можно друзей и тех, с кем общий сервер');
      if (q('select count(*) n from dm_members where user = ?').get(me).n >= 30) return err('Слишком много групповых чатов');
      const id = q("insert into channels(guild, name, kind, cat, topic) values(0, ?, 'gdm', '', ?)").run(`gdm-${randomBytes(6).toString('hex')}`, String(m.name ?? '').trim().slice(0, 32)).lastInsertRowid;
      for (const u of [me, ...others]) q('insert into dm_members(ch, user) values(?, ?)').run(id, u);
      syncUsers([me, ...others]);
      send(ws, { t: 'opened', ch: id });
    },
    gdmadd(ws, m, { me, err }) {
      const ch = chan(int(m.ch)), other = int(m.user);
      if (ch?.kind !== 'gdm' || !canSee(ws, ch)) return;
      if (!q('select 1 from users where id = ? and bot = 0').get(other) || !related(me, other)) return err('Добавлять можно друзей и тех, с кем общий сервер');
      const have = q('select user from dm_members where ch = ?').all(ch.id).map((r) => r.user);
      if (have.includes(other)) return err('Уже в чате');
      if (have.length >= 10) return err('В группе максимум 10 человек');
      q('insert into dm_members(ch, user) values(?, ?)').run(ch.id, other);
      syncUsers([...have, other]);
    },
    gdmleave(ws, m, { me }) {
      const ch = chan(int(m.ch));
      if (ch?.kind !== 'gdm' || !canSee(ws, ch)) return;
      q('delete from dm_members where ch = ? and user = ?').run(ch.id, me);
      const left = q('select user from dm_members where ch = ?').all(ch.id).map((r) => r.user);
      for (const s of ofUser(me)) if (s.voice === ch.id) { vleave(s); send(s, { t: 'vkick' }); }
      if (!left.length) dropChannel(ch); else voiceEvent(ch.id);
      syncUsers([me, ...left]);
    },

    // ---- webhooks: a channel-bound URL other programs can post to ----
    whcreate(ws, m, { me, err }) {
      const ch = chan(int(m.ch)), name = String(m.name ?? '').trim();
      if (ch?.kind !== 'text' || !ch.guild || !can(ch.guild, me, P.CHANNELS)) return err('Нужны права на управление каналами');
      if (!ROLE_RE.test(name)) return err('Имя вебхука: до 24 символов');
      if (q('select count(*) n from webhooks where ch = ?').get(ch.id).n >= 10) return err('Вебхуков уже 10');
      const token = randomBytes(20).toString('hex');
      const user = q("insert into users(name, key, hash, bot) values(?, ?, '*', 1)").run(name, `bot:${token}`).lastInsertRowid;
      q('insert into webhooks(token, ch, user, name) values(?, ?, ?, ?)').run(token, ch.id, user, name);
      send(ws, { t: 'webhooks', ch: ch.id, rows: q('select token, name from webhooks where ch = ?').all(ch.id) });
    },
    whlist(ws, m, { me }) {
      const ch = chan(int(m.ch));
      if (!ch?.guild || !can(ch.guild, me, P.CHANNELS)) return;
      send(ws, { t: 'webhooks', ch: ch.id, rows: q('select token, name from webhooks where ch = ?').all(ch.id) });
    },
    whdel(ws, m, { me }) {
      const w = q('select ch from webhooks where token = ?').get(String(m.token)), ch = w && chan(w.ch);
      if (!ch || !can(ch.guild, me, P.CHANNELS)) return;
      q('delete from webhooks where token = ?').run(String(m.token));
      send(ws, { t: 'webhooks', ch: ch.id, rows: q('select token, name from webhooks where ch = ?').all(ch.id) });
    },
  };

  // POST /hook/<token> with {"text": "..."}: posts into the channel as the webhook's bot user
  async function hook(req, res, token) {
    const done = (code, body) => void res.writeHead(code, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(body), () => req.destroy()); // the request body may be unread
    const w = HOOK_RE.test(token ?? '') && q('select ch, user from webhooks where token = ?').get(token);
    if (!w) return done(404, { e: 'Вебхук не найден' });
    const now = Date.now(), hits = (hookHits.get(token) ?? []).filter((t) => now - t < 10000);
    hits.push(now); hookHits.set(token, hits);
    if (hits.length > 30) return done(429, { e: 'Слишком часто' });
    const body = await new Promise((resolve) => {
      const chunks = []; let size = 0;
      req.on('data', (b) => { size += b.length; if (size > 16384) { req.pause(); resolve(null); } else chunks.push(b); });
      req.on('end', () => resolve(Buffer.concat(chunks).toString()));
      req.on('error', () => resolve(null));
    });
    let text = '';
    try { text = String(JSON.parse(body ?? '').text ?? '').trim().slice(0, 4000); } catch { /* answered below */ }
    if (!text) return done(400, { e: 'Нужен JSON {"text": "..."} до 16 КБ' });
    const ch = chan(w.ch);
    if (!ch) return done(404, { e: 'Канал удалён' });
    const id = q('insert into messages(ch, thread, user, text, ts, reply) values(?, null, ?, ?, ?, null)').run(ch.id, w.user, text, Date.now()).lastInsertRowid;
    emit(ch, { t: 'msg', m: hydrate([q(`select ${MSG_COLS} from messages where id = ?`).get(id)])[0], n: 0, u: brief(w.user) });
    res.writeHead(204).end();
  }

  // uploads that were never attached to anything (and are not an avatar or icon) go after an hour
  function sweep() {
    for (const f of q('select id from files where msg is null and ts < ? and id not in (select avatar from users where avatar is not null) and id not in (select icon from guilds where icon is not null)').all(Date.now() - 3600e3)) rmFile(f.id);
  }
  return { handlers, hook, sweep };
}
