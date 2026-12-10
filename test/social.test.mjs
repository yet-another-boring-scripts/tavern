import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, signup, ch } from '../testkit.mjs';

const S = await boot();
test.after(() => S.app.close());
const su = (n) => signup(n, S);
const sync = (c, pred = () => true) => c.next((m) => m.t === 'sync' && pred(m));
const GENERAL = (c) => ch(c, 'general').id;

const owner = await su('Owner'), mod = await su('Mod'), pleb = await su('Pleb'), victim = await su('Victim');

test('profile: status, custom status and about reach others; invisible looks offline', async () => {
  owner.send({ t: 'profile', status: 'dnd', custom: 'в работе', about: 'я тут главный' });
  const u = await pleb.next((m) => m.t === 'user' && m.u.id === owner.me.id);
  assert.equal(u.u.custom, 'в работе');
  assert.equal(u.u.about, 'я тут главный');
  assert.equal((await pleb.next((m) => m.t === 'presence' && m.id === owner.me.id)).s, 'dnd');
  owner.send({ t: 'profile', status: 'invisible' });
  assert.equal((await pleb.next((m) => m.t === 'presence' && m.id === owner.me.id && m.s === 'offline')).s, 'offline');
  owner.send({ t: 'profile', status: 'online' });
  assert.equal((await pleb.next((m) => m.t === 'presence' && m.id === owner.me.id && m.s === 'online')).s, 'online');
  owner.send({ t: 'profile', status: 'nonsense' });
  await owner.none((m) => m.t === 'pref' && m.pref === 'nonsense');
  mod.send({ t: 'idle', on: true });
  assert.equal((await pleb.next((m) => m.t === 'presence' && m.id === mod.me.id && m.s === 'idle')).s, 'idle');
});

async function upload(c, name, mime, body) {
  const r = await (await fetch(`${S.http}/upload?name=${name}`, { method: 'POST', headers: { authorization: `Bearer ${c.snap.token}`, 'content-type': mime }, body })).json();
  assert.ok(r.id, JSON.stringify(r));
  return r.id;
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

test('avatar must be an own unattached image; replacing it removes the old file', async () => {
  const id = await upload(pleb, 'me.png', 'image/png', PNG);
  pleb.send({ t: 'avatar', file: id });
  assert.equal((await owner.next((m) => m.t === 'user' && m.u.id === pleb.me.id)).u.avatar, id);
  const txt = await upload(pleb, 'a.txt', 'text/plain', 'hello');
  pleb.send({ t: 'avatar', file: txt });
  assert.match((await pleb.next('err')).e, /картинка/);
  owner.send({ t: 'avatar', file: id }); // somebody else's file
  assert.match((await owner.next('err')).e, /картинка/);
  const id2 = await upload(pleb, 'me2.png', 'image/png', PNG);
  pleb.send({ t: 'avatar', file: id2 });
  await owner.next((m) => m.t === 'user' && m.u.avatar === id2);
  assert.equal((await fetch(`${S.http}/files/${id}/me.png`)).status, 404);
  assert.equal((await fetch(`${S.http}/files/${id2}/me2.png`)).status, 200);
});

test('byte ranges for media downloads', async () => {
  const id = await upload(owner, 'a.mp3', 'audio/mpeg', Buffer.from('0123456789'));
  const url = `${S.http}/files/${id}/a.mp3`;
  const r = await fetch(url, { headers: { range: 'bytes=2-5' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await r.text(), '2345');
  assert.equal(await (await fetch(url, { headers: { range: 'bytes=-3' } })).text(), '789');
  assert.equal(await (await fetch(url, { headers: { range: 'bytes=7-' } })).text(), '789');
  assert.equal((await fetch(url, { headers: { range: 'bytes=50-60' } })).status, 416);
  assert.equal((await fetch(url)).headers.get('accept-ranges'), 'bytes');
});

test('roles: colours, permissions, assignment and no privilege escalation', async () => {
  owner.send({ t: 'rolenew', guild: 1, name: 'Мод', color: '#ff0000', perms: 6, hoist: true }); // messages + kick
  const s = await sync(owner, (m) => m.roles.length === 1);
  const role = s.roles[0];
  assert.deepEqual([role.name, role.color, role.perms, role.hoist], ['Мод', '#ff0000', 6, 1]);
  owner.send({ t: 'roleset', guild: 1, user: mod.me.id, role: role.id, on: true });
  const s2 = await sync(mod, (m) => m.members.some((x) => x.user === mod.me.id && x.roles.includes(role.id)));
  assert.equal(s2.guilds[0].perms, 6);
  assert.equal(s2.guilds[0].invite, undefined); // no SERVER permission: no invite code
  // may delete other people's messages
  pleb.send({ t: 'msg', ch: GENERAL(pleb), text: 'spam' });
  const posted = await mod.next((m) => m.t === 'msg' && m.m.text === 'spam');
  mod.send({ t: 'del', id: posted.m.id });
  await pleb.next((m) => m.t === 'del' && m.ids.includes(posted.m.id));
  // but not manage channels or roles
  mod.send({ t: 'mkch', guild: 1, name: 'nope', kind: 'text' });
  assert.match((await mod.next('err')).e, /каналами/);
  mod.send({ t: 'rolenew', guild: 1, name: 'X', perms: 0 });
  assert.match((await mod.next('err')).e, /ролями/);
  // may kick a plain member, not the owner
  mod.send({ t: 'kick', guild: 1, user: owner.me.id });
  await mod.none((m) => m.t === 'memberleft');
  mod.send({ t: 'kick', guild: 1, user: victim.me.id });
  await victim.next((m) => m.t === 'sync' && !m.guilds.length);
  // a role editor cannot hand out permissions they do not hold
  owner.send({ t: 'roleedit', id: role.id, perms: 14 }); // + manage roles
  await sync(mod, (m) => m.guilds[0].perms === 14);
  mod.send({ t: 'rolenew', guild: 1, name: 'Boss', perms: 31 });
  assert.match((await mod.next('err')).e, /больше прав/);
  mod.send({ t: 'rolenew', guild: 1, name: 'Helper', color: 'red' });
  assert.match((await mod.next('err')).e, /Цвет/);
  mod.send({ t: 'rolenew', guild: 1, name: 'Helper', color: '#00ff00', perms: 2 });
  await sync(mod, (m) => m.roles.length === 2);
  owner.send({ t: 'roledel', id: role.id });
  await sync(mod, (m) => m.roles.length === 1 && m.guilds[0].perms === 0);
});

test('server settings: rename, icon, new invite, channel topic, delete', async () => {
  pleb.send({ t: 'gedit', guild: 1, name: 'Hacked' });
  assert.match((await pleb.next('err')).e, /прав/);
  owner.send({ t: 'gedit', guild: 1, name: 'Таверна' });
  await sync(pleb, (m) => m.guilds[0].name === 'Таверна');
  const before = owner.snap.guilds[0].invite;
  owner.send({ t: 'ginvite', guild: 1 });
  const s = await sync(owner, (m) => m.guilds[0].invite && m.guilds[0].invite !== before);
  assert.match(s.guilds[0].invite, /^[0-9a-f]{10}$/);
  owner.send({ t: 'chedit', ch: GENERAL(owner), topic: 'Всё обо всём' });
  await sync(pleb, (m) => m.channels.find((c) => c.name === 'general')?.topic === 'Всё обо всём');
  owner.send({ t: 'chedit', ch: GENERAL(owner), name: 'random' });
  assert.match((await owner.next('err')).e, /уже есть/);
  owner.send({ t: 'gdelete', guild: 1 });
  assert.match((await owner.next('err')).e, /Главный/);
  pleb.send({ t: 'gcreate', name: 'Клуб' });
  const g = (await sync(pleb, (m) => m.guilds.length === 2)).guilds[1];
  owner.send({ t: 'gdelete', guild: g.id });
  await owner.none((m) => m.t === 'sync' && m.guilds.length === 0);
  pleb.send({ t: 'gdelete', guild: g.id });
  await new Promise((r) => setTimeout(r, 200)); // stale syncs in the inbox would satisfy a wait, so look at the database
  assert.equal(S.app.db.prepare('select count(*) n from channels where guild = ?').get(g.id).n, 0);
});

test('pins, search and jumping to a message', async () => {
  const c = GENERAL(owner);
  for (const text of ['Привет мир', 'Съешь ещё этих мягких булок', 'hello wide world']) {
    owner.send({ t: 'msg', ch: c, text });
    await owner.next((m) => m.t === 'msg' && m.m.text === text);
  }
  pleb.send({ t: 'msg', ch: c, text: 'ПРИВЕТ от pleb' });
  const last = await owner.next((m) => m.t === 'msg' && m.m.text === 'ПРИВЕТ от pleb');
  // pins need the messages permission
  pleb.send({ t: 'pin', id: last.m.id, on: true });
  await pleb.none((m) => m.t === 'pin');
  owner.send({ t: 'pin', id: last.m.id, on: true });
  assert.equal((await pleb.next('pin')).on, true);
  owner.send({ t: 'pins', ch: c });
  assert.deepEqual((await owner.next('pins')).rows.map((r) => r.text), ['ПРИВЕТ от pleb']);
  // word-prefix search, case-insensitive for Cyrillic too
  owner.send({ t: 'search', q: 'прив', guild: 1 });
  assert.deepEqual((await owner.next('found')).rows.map((r) => r.text), ['ПРИВЕТ от pleb', 'Привет мир']);
  owner.send({ t: 'search', q: 'привет from:pleb', guild: 1 });
  const f = await owner.next('found');
  assert.deepEqual(f.rows.map((r) => r.text), ['ПРИВЕТ от pleb']);
  assert.ok(f.users.some((u) => u.name === 'Pleb'));
  owner.send({ t: 'search', q: 'мир from:nobody' });
  assert.deepEqual((await owner.next('found')).rows, []);
  // somebody outside the guild finds nothing there
  const out = await su('Outsider');
  out.send({ t: 'gleave', guild: 1 });
  await sync(out, (m) => !m.guilds.length);
  out.send({ t: 'search', q: 'привет' });
  assert.deepEqual((await out.next('found')).rows, []);
  // around / after
  const all = S.app.db.prepare('select id from messages where ch = ? order by id').all(c).map((r) => r.id);
  owner.send({ t: 'hist', ch: c, around: all[1] });
  const h = await owner.next((m) => m.t === 'hist' && m.around);
  assert.ok(h.rows.some((r) => r.id === all[1]));
  assert.equal(h.newer, false);
  owner.send({ t: 'hist', ch: c, after: all[0] });
  assert.equal((await owner.next((m) => m.t === 'hist' && m.after)).rows[0].id, all[1]);
});

test('friends: request, accept, remove; DMs need a shared server or friendship', async () => {
  const a = await su('Anna'), b = await su('Boris');
  b.send({ t: 'gleave', guild: 1 });
  await sync(b, (m) => !m.guilds.length);
  a.send({ t: 'gleave', guild: 1 });
  await sync(a, (m) => !m.guilds.length);
  a.send({ t: 'dm', user: b.me.id });
  assert.match((await a.next('err')).e, /общий сервер/);
  a.send({ t: 'friend', name: 'boris' });
  assert.equal((await a.next('friend')).state, 'out');
  assert.equal((await b.next('friend')).state, 'in');
  a.send({ t: 'friend', name: 'boris' });
  assert.match((await a.next('err')).e, /уже отправлен/);
  b.send({ t: 'friend', user: a.me.id });
  assert.equal((await a.next('friend')).state, 'ok');
  assert.equal((await b.next('friend')).state, 'ok');
  a.send({ t: 'dm', user: b.me.id });
  assert.ok((await a.next('opened')).ch);
  a.send({ t: 'friend', name: 'ghost' });
  assert.match((await a.next('err')).e, /не найден/);
  b.send({ t: 'fremove', user: a.me.id });
  assert.equal((await a.next('friend')).state, null);
});

test('group DMs: members only, adding, leaving, and a call rings the others', async () => {
  const [x, y, z, w] = [await su('Gx'), await su('Gy'), await su('Gz'), await su('Gw')];
  x.send({ t: 'gdm', users: [y.me.id] });
  assert.match((await x.next('err')).e, /от 3 до 10/);
  x.send({ t: 'gdm', users: [y.me.id, z.me.id], name: 'Своя компания' });
  const g = (await x.next('opened')).ch;
  const sy = await sync(y, (m) => m.channels.some((c) => c.id === g));
  const ginfo = sy.channels.find((c) => c.id === g);
  assert.equal(ginfo.kind, 'gdm');
  assert.equal(ginfo.name, 'Своя компания');
  assert.deepEqual(ginfo.peers.sort(), [x.me.id, z.me.id].sort());
  x.send({ t: 'msg', ch: g, text: 'всем привет' });
  assert.equal((await z.next((m) => m.t === 'msg')).m.text, 'всем привет');
  await w.none((m) => m.t === 'msg');
  w.send({ t: 'hist', ch: g });
  await w.none('hist');
  // call: the first one in rings the rest
  x.send({ t: 'vjoin', ch: g });
  assert.equal((await y.next('ring')).from, x.me.id);
  assert.equal((await z.next('ring')).from, x.me.id);
  y.send({ t: 'vjoin', ch: g });
  assert.deepEqual((await y.next('vpeers')).peers, [x.me.id]);
  await z.none('ring'); // joining a call that is already running does not ring again
  w.send({ t: 'vjoin', ch: g });
  await w.none('vpeers');
  x.send({ t: 'gdmadd', ch: g, user: w.me.id });
  await sync(w, (m) => m.channels.some((c) => c.id === g));
  x.send({ t: 'gdmleave', ch: g });
  await sync(x, (m) => !m.channels.some((c) => c.id === g));
  await sync(y, (m) => m.channels.find((c) => c.id === g)?.peers.length === 2);
});

test('webhooks post as a bot; only channel managers can create them', async () => {
  pleb.send({ t: 'whcreate', ch: GENERAL(pleb), name: 'ci' });
  assert.match((await pleb.next('err')).e, /прав/);
  owner.send({ t: 'whcreate', ch: GENERAL(owner), name: 'ci-bot' });
  const { rows } = await owner.next('webhooks');
  assert.equal(rows.length, 1);
  const url = `${S.http}/hook/${rows[0].token}`;
  const post = (body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ text: 'build passed' })).status, 204);
  const got = await pleb.next((m) => m.t === 'msg' && m.m.text === 'build passed');
  assert.equal(got.u.name, 'ci-bot');
  assert.equal(got.u.bot, 1);
  assert.equal((await post({ nope: 1 })).status, 400);
  assert.equal((await fetch(`${S.http}/hook/${'0'.repeat(40)}`, { method: 'POST', body: '{}' })).status, 404);
  const anon = await client(S.url);
  anon.send({ t: 'login', name: `bot:${rows[0].token}`, pass: 'x' });
  assert.match((await anon.next('autherr')).e, /Неверное/); // a bot account can never log in
  owner.send({ t: 'whdel', token: rows[0].token });
  assert.deepEqual((await owner.next('webhooks')).rows, []);
  assert.equal((await post({ text: 'again' })).status, 404);
});

test('mutes, mark all read and password change', async () => {
  const c = GENERAL(owner);
  pleb.send({ t: 'mute', kind: 'chan', id: ch(pleb, 'random').id, on: true });
  const s = await sync(pleb, (m) => m.mutes.chans.length === 1);
  assert.deepEqual(s.mutes, { guilds: [], chans: [ch(pleb, 'random').id] });
  pleb.send({ t: 'mute', kind: 'guild', id: 1, on: true });
  await sync(pleb, (m) => m.mutes.guilds.length === 1);
  pleb.send({ t: 'mute', kind: 'guild', id: 999, on: true }); // not a member
  await pleb.none((m) => m.t === 'sync' && m.mutes.guilds.includes(999));
  owner.send({ t: 'msg', ch: c, text: 'unread one' });
  await pleb.next((m) => m.t === 'msg' && m.m.text === 'unread one');
  pleb.send({ t: 'readall', guild: 1 });
  assert.equal((await sync(pleb, (m) => !m.unread[c])).unread[c], undefined);
  pleb.send({ t: 'passwd', old: 'wrong', next: 'newsecret1' });
  assert.match((await pleb.next('err')).e, /неверен/);
  pleb.send({ t: 'passwd', old: 'secret1', next: 'new' });
  assert.match((await pleb.next('err')).e, /минимум 6/);
  pleb.send({ t: 'passwd', old: 'secret1', next: 'newsecret1' });
  assert.equal((await pleb.next('toast')).e, 'Пароль изменён');
  const again = await client(S.url);
  again.send({ t: 'login', name: 'pleb', pass: 'newsecret1' });
  assert.equal((await again.next('ready')).me.name, 'Pleb');
});

test('turn: every snapshot and call join carries expiring HMAC credentials', async () => {
  const { createHmac } = await import('node:crypto');
  const T = await boot({ turn: { urls: ['turn:203.0.113.5:3478?transport=udp'], secret: 's3cret' } });
  try {
    const a = await signup('Turner', T);
    const t = a.snap.ice.find((x) => x.username);
    assert.deepEqual(t.urls, ['turn:203.0.113.5:3478?transport=udp']);
    assert.ok(Number(t.username) > Date.now() / 1000 + 80000);
    assert.equal(t.credential, createHmac('sha1', 's3cret').update(t.username).digest('base64'));
    a.send({ t: 'vjoin', ch: a.snap.channels.find((c) => c.kind === 'voice').id });
    assert.ok((await a.next('vpeers')).ice.some((x) => x.username));
    assert.ok(!(await su('Plain')).snap.ice.some((x) => x.username), 'no TURN entry when it is not configured');
  } finally { T.app.close(); }
});
