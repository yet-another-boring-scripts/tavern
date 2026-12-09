import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WebSocket } from 'ws';
import { createApp } from '../server.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'tavern-'));
async function boot(opts = {}) {
  const dir = opts.dataDir ?? tmp();
  const app = createApp({ invite: 'sesame', dataDir: dir, ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  return { app, dir, http: `http://127.0.0.1:${port}`, url: `ws://127.0.0.1:${port}/ws` };
}
const S = await boot();
test.after(() => S.app.close());

async function client(url = S.url) {
  const ws = new WebSocket(url), inbox = [], waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw), i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
  });
  await new Promise((r) => ws.on('open', r));
  const f = (p) => (typeof p === 'string' ? (m) => m.t === p : p);
  return {
    ws, send: (o) => ws.send(JSON.stringify(o)),
    next(pred) {
      const fn = f(pred), i = inbox.findIndex(fn);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((res, rej) => { waiters.push({ pred: fn, res }); setTimeout(() => rej(new Error('timeout waiting for ' + pred)), 3000).unref(); });
    },
    async none(pred, ms = 300) { // nothing matching may arrive
      const fn = f(pred);
      await new Promise((r) => setTimeout(r, ms));
      assert.equal(inbox.some(fn), false, 'unexpected message ' + JSON.stringify(inbox.find(fn)));
    },
  };
}
const signup = async (name, srv = S) => {
  const c = await client(srv.url);
  c.send({ t: 'reg', name, pass: 'secret1', invite: 'sesame' });
  const r = await c.next('ready');
  return Object.assign(c, { me: r.me, snap: r });
};
const ch = (c, name) => c.snap.channels.find((x) => x.name === name);

test('registration needs the invite and a free name; new accounts land in the home guild', async () => {
  const c = await client();
  c.send({ t: 'reg', name: 'mallory', pass: 'secret1', invite: 'nope' });
  assert.equal((await c.next('autherr')).e, 'Неверный код приглашения');
  c.send({ t: 'reg', name: 'x', pass: 'secret1', invite: 'sesame' });
  assert.match((await c.next('autherr')).e, /Имя/);
  const alice = await signup('Alice');
  assert.equal(alice.snap.guilds[0].name, 'Tavern');
  assert.equal(alice.snap.guilds[0].role, 'owner'); // first account owns the fresh home guild
  assert.ok(alice.snap.guilds[0].invite);
  assert.deepEqual(alice.snap.channels.map((x) => x.name), ['general', 'random', 'Lobby']);
  c.send({ t: 'reg', name: 'alice', pass: 'secret1', invite: 'sesame' });
  assert.equal((await c.next('autherr')).e, 'Это имя уже занято');
});

test('login, resume by token, wrong password and throttle', async () => {
  const a = await client();
  a.send({ t: 'login', name: 'ALICE', pass: 'secret1' });
  const r = await a.next('ready');
  const b = await client();
  b.send({ t: 'auth', token: r.token });
  assert.equal((await b.next('ready')).me.name, 'Alice');
  const c = await client();
  for (let i = 0; i < 11; i++) { c.send({ t: 'login', name: 'alice', pass: 'wrong' }); await c.next('autherr'); }
  c.send({ t: 'login', name: 'alice', pass: 'secret1' });
  assert.match((await c.next('autherr')).e, /Слишком много/);
});

test('messages: threads, replies, edit, delete, pagination', async () => {
  const bob = await signup('Bob'), carol = await signup('Carol');
  const general = ch(bob, 'general').id;
  bob.send({ t: 'hist', ch: general });
  assert.deepEqual((await bob.next('hist')).rows, []);
  bob.send({ t: 'msg', ch: general, text: '  hello  ' });
  const root = (await carol.next((m) => m.t === 'msg' && m.m.text === 'hello')).m;
  carol.send({ t: 'msg', ch: general, text: 'reply', thread: root.id });
  const inThread = await bob.next((m) => m.t === 'msg' && m.m.thread === root.id);
  assert.equal(inThread.n, 1);
  carol.send({ t: 'msg', ch: ch(bob, 'random').id, text: 'wrong channel', thread: root.id });
  carol.send({ t: 'msg', ch: ch(bob, 'Lobby').id, text: 'voice channel has no text' });
  carol.send({ t: 'msg', ch: general, text: 'nested', thread: inThread.m.id });
  carol.send({ t: 'msg', ch: general, text: 'quoting', reply: root.id });
  const quoted = (await bob.next((m) => m.t === 'msg' && m.m.text === 'quoting')).m;
  assert.deepEqual(quoted.ref, { id: root.id, user: bob.me.id, text: 'hello' });
  bob.send({ t: 'hist', ch: general });
  assert.deepEqual((await bob.next('hist')).rows.map((r) => [r.text, r.n ?? 0]), [['hello', 1], ['quoting', 0]]);
  bob.send({ t: 'hist', ch: general, thread: root.id });
  assert.deepEqual((await bob.next('hist')).rows.map((r) => r.text), ['reply']);
  // editing: only the author
  carol.send({ t: 'edit', id: root.id, text: 'hijack' });
  bob.send({ t: 'edit', id: root.id, text: 'hello again' });
  const ed = await carol.next('edit');
  assert.deepEqual([ed.id, ed.text], [root.id, 'hello again']);
  assert.ok(ed.edited);
  // deleting a root removes its thread; a plain member cannot delete someone else's message
  carol.send({ t: 'del', id: root.id });
  await carol.none('del');
  bob.send({ t: 'del', id: root.id });
  assert.deepEqual((await carol.next('del')).ids.sort(), [root.id, inThread.m.id].sort());
  // pagination
  const ins = S.app.db.prepare('insert into messages(ch, user, text, ts) values(?, ?, ?, ?)'); // the per-socket flood guard would drop 55 fast sends
  for (let i = 0; i < 55; i++) ins.run(general, carol.me.id, `m${i}`, Date.now());
  carol.send({ t: 'hist', ch: general });
  const page = await carol.next('hist');
  assert.equal(page.rows.length, 50); assert.equal(page.more, true);
  carol.send({ t: 'hist', ch: general, before: page.rows[0].id });
  const older = await carol.next('hist');
  assert.ok(older.rows.length >= 6 && older.rows.every((r) => r.id < page.rows[0].id));
});

test('reactions toggle, emoji only, one per user per emoji', async () => {
  const a = await signup('Rea'), b = await signup('Ctor');
  const g = ch(a, 'general').id;
  a.send({ t: 'msg', ch: g, text: 'react to me' });
  const id = (await b.next((m) => m.t === 'msg' && m.m.text === 'react to me')).m.id;
  b.send({ t: 'react', id, emoji: '👍' });
  assert.deepEqual(await a.next('react').then((r) => [r.emoji, r.user, r.on]), ['👍', b.me.id, true]);
  b.send({ t: 'react', id, emoji: 'lol' }); // not an emoji: dropped
  b.send({ t: 'react', id, emoji: '👍' });
  assert.equal((await a.next('react')).on, false);
  b.send({ t: 'react', id, emoji: '🔥' });
  await a.next('react');
  a.send({ t: 'hist', ch: g });
  const row = (await a.next('hist')).rows.find((r) => r.id === id);
  assert.deepEqual(row.rx, { '🔥': [b.me.id] });
});

test('guilds: create, join by code, roles, kick, isolation between guilds', async () => {
  const owner = await signup('Owny'), guest = await signup('Guesty'), other = await signup('Other');
  owner.send({ t: 'gcreate', name: 'My Club' });
  const sync = await owner.next('sync');
  const g = sync.guilds.find((x) => x.name === 'My Club');
  assert.equal(g.role, 'owner');
  const general = sync.channels.find((c) => c.guild === g.id && c.name === 'general').id;
  guest.send({ t: 'hist', ch: general }); // not a member yet
  await guest.none('hist');
  guest.send({ t: 'gjoin', code: 'nope' });
  assert.equal((await guest.next('err')).e, 'Приглашение не найдено');
  guest.send({ t: 'gjoin', code: g.invite });
  const gs = await guest.next('sync');
  assert.equal(gs.guilds.find((x) => x.id === g.id).invite, undefined); // plain members never see the invite code
  assert.equal((await owner.next((m) => m.t === 'member' && m.user.id === guest.me.id)).role, 'member');
  guest.send({ t: 'mkch', guild: g.id, name: 'nope', kind: 'text' });
  assert.match((await guest.next('err')).e, /прав/);
  guest.send({ t: 'msg', ch: general, text: 'hi club' });
  await owner.next((m) => m.t === 'msg' && m.m.text === 'hi club');
  await other.none('msg');
  // promotion unlocks channel management; only the owner can promote
  await guest.next((m) => m.t === 'member' && m.guild === g.id); // its own join announcement
  guest.send({ t: 'role', guild: g.id, user: guest.me.id, role: 'admin' });
  await guest.none((m) => m.t === 'member' && m.guild === g.id);
  owner.send({ t: 'role', guild: g.id, user: guest.me.id, role: 'admin' });
  const promoted = await guest.next('sync');
  assert.ok(promoted.guilds.find((x) => x.id === g.id).invite); // admins do see it
  guest.send({ t: 'mkch', guild: g.id, name: 'Dev Talk', kind: 'text', cat: 'Work' });
  const made = (await owner.next('ch')).c;
  assert.deepEqual([made.name, made.cat], ['dev-talk', 'Work']);
  guest.send({ t: 'mkch', guild: g.id, name: 'dev talk', kind: 'text' });
  assert.equal((await guest.next('err')).e, 'Такой канал уже есть');
  guest.send({ t: 'mkch', guild: g.id, name: '<script>', kind: 'text' });
  assert.match((await guest.next('err')).e, /Название/);
  // an admin cannot kick the owner; the owner can kick the admin
  guest.send({ t: 'kick', guild: g.id, user: owner.me.id });
  await owner.none('memberleft');
  owner.send({ t: 'kick', guild: g.id, user: guest.me.id });
  const after = await guest.next('sync');
  assert.equal(after.guilds.some((x) => x.id === g.id), false);
  owner.send({ t: 'gleave', guild: g.id });
  assert.match((await owner.next('err')).e, /Владелец/);
  // deleting a channel also drops its messages
  owner.send({ t: 'delch', ch: made.id });
  assert.equal((await owner.next('chdel')).ch, made.id);
  owner.send({ t: 'delch', ch: general });
  assert.match((await owner.next('err')).e, /последний/);
});

test('direct messages are private and count as mentions in unread', async () => {
  const x = await signup('Dmx'), y = await signup('Dmy'), z = await signup('Dmz');
  x.send({ t: 'dm', user: y.me.id });
  const opened = await x.next('opened');
  const syncY = await y.next('sync');
  const dm = syncY.channels.find((c) => c.id === opened.ch);
  assert.deepEqual([dm.kind, dm.peer], ['dm', x.me.id]);
  x.send({ t: 'msg', ch: opened.ch, text: 'psst' });
  await y.next((m) => m.t === 'msg' && m.m.text === 'psst');
  await z.none('msg');
  z.send({ t: 'hist', ch: opened.ch });
  await z.none('hist');
  x.send({ t: 'dm', user: y.me.id }); // opening again reuses the same channel
  assert.equal((await x.next('opened')).ch, opened.ch);
  // y reconnects: the DM is unread, and so is an @mention of a hyphenated name in a guild channel
  const y2 = await client();
  y2.send({ t: 'auth', token: (await (async () => { const c = await client(); c.send({ t: 'login', name: 'Dmy', pass: 'secret1' }); return c.next('ready'); })()).token });
  const snap = await y2.next('ready');
  assert.deepEqual(snap.unread[opened.ch], { n: 1, m: 1 });
});

test('unread counts mentions, including names with dashes, and clear on read', async () => {
  const a = await signup('Ann-Marie'), b = await signup('Sender');
  const g = ch(b, 'general').id;
  a.ws.close();
  await new Promise((r) => setTimeout(r, 100));
  b.send({ t: 'msg', ch: g, text: 'plain' });
  b.send({ t: 'msg', ch: g, text: 'hey @ann-marie look' });
  b.send({ t: 'msg', ch: g, text: '@ann-marieX is someone else' });
  await new Promise((r) => setTimeout(r, 200));
  const c = await client();
  c.send({ t: 'login', name: 'ann-marie', pass: 'secret1' });
  const snap = await c.next('ready');
  assert.deepEqual(snap.unread[g], { n: 3, m: 1 });
  c.send({ t: 'read', ch: g });
  const d = await client();
  d.send({ t: 'auth', token: snap.token });
  assert.equal((await d.next('ready')).unread[g], undefined);
});

test('typing is relayed to the channel, throttled', async () => {
  const a = await signup('Typa'), b = await signup('Typb');
  const g = ch(a, 'general').id;
  a.send({ t: 'typing', ch: g }); a.send({ t: 'typing', ch: g });
  assert.equal((await b.next('typing')).user, a.me.id);
  await b.none('typing');
});

test('voice: peers, mute state, signalling stays inside the channel, leave and second tab', async () => {
  const f = await signup('Fay'), g = await signup('Gus'), h = await signup('Hal');
  const lobby = ch(f, 'Lobby').id;
  f.send({ t: 'vjoin', ch: lobby });
  assert.deepEqual((await f.next('vpeers')).peers, []);
  g.send({ t: 'vjoin', ch: lobby, mute: true });
  assert.deepEqual((await g.next('vpeers')).peers, [f.me.id]);
  const v = await f.next((m) => m.t === 'voice' && m.users.length === 2);
  assert.deepEqual(v.users.find((u) => u.id === g.me.id), { id: g.me.id, mute: true, deaf: false });
  g.send({ t: 'vstate', mute: false, deaf: true });
  assert.deepEqual((await f.next((m) => m.t === 'voice' && m.users.some((u) => u.deaf))).users.find((u) => u.id === g.me.id).mute, false);
  g.send({ t: 'sig', to: f.me.id, d: { sdp: { type: 'offer', sdp: 'x' } } });
  assert.equal((await f.next('sig')).from, g.me.id);
  h.send({ t: 'sig', to: f.me.id, d: { ice: {} } }); // Hal is not in the call
  f.send({ t: 'sig', to: g.me.id, d: { ice: { c: 1 } } });
  assert.deepEqual((await g.next('sig')).d, { ice: { c: 1 } });
  g.ws.close();
  assert.equal((await f.next((m) => m.t === 'voice' && m.users.length === 1)).ch, lobby);
  const tab2 = await client();
  tab2.send({ t: 'login', name: 'Fay', pass: 'secret1' });
  await tab2.next('ready');
  tab2.send({ t: 'vjoin', ch: lobby });
  await f.next('vkick');
  assert.deepEqual((await tab2.next('vpeers')).peers, []);
});

test('files: upload needs login, attach, download is safe, deleting the message deletes the file', async () => {
  const u = await signup('Upl');
  const png = Buffer.from('iVBORw0KGgo=', 'base64');
  const up = (body, token, type, name = 'pic.png') => fetch(`${S.http}/upload?name=${encodeURIComponent(name)}`, { method: 'POST', body, headers: { authorization: `Bearer ${token}`, 'content-type': type } });
  assert.equal((await up(png, 'bad', 'image/png')).status, 401);
  const f1 = await (await up(png, u.snap.token, 'image/png')).json();
  const f2 = await (await up('<script>alert(1)</script>', u.snap.token, 'text/html', 'x.html')).json();
  assert.equal((await up(Buffer.alloc(9 << 20), u.snap.token, 'image/png')).status, 413);
  assert.equal((await up(png, u.snap.token, 'image/png')).status, 200); // and the next request still works
  const g = ch(u, 'general').id;
  u.send({ t: 'msg', ch: g, text: '', files: [f1.id, f2.id, 'f'.repeat(32)] });
  const m = (await u.next('msg')).m;
  assert.deepEqual(m.files.map((f) => f.name).sort(), ['pic.png', 'x.html']);
  const img = await fetch(`${S.http}/files/${f1.id}/pic.png`);
  assert.deepEqual([img.status, img.headers.get('content-type')], [200, 'image/png']);
  const html = await fetch(`${S.http}/files/${f2.id}/x.html`);
  assert.equal(html.headers.get('content-type'), 'application/octet-stream'); // never served as a page
  assert.match(html.headers.get('content-disposition'), /^attachment/);
  assert.equal((await fetch(`${S.http}/files/${'0'.repeat(32)}/x`)).status, 404);
  u.send({ t: 'del', id: m.id });
  await u.next('del');
  assert.equal((await fetch(`${S.http}/files/${f1.id}/pic.png`)).status, 404);
  assert.equal(existsSync(join(S.dir, 'files', f1.id)), false);
});

test('an old single-server database is migrated without losing anything', async () => {
  const dir = tmp();
  const old = new DatabaseSync(join(dir, 'tavern.db'));
  old.exec(`
    create table users(id integer primary key, name text not null, key text not null unique, hash text not null);
    create table sessions(token text primary key, user integer not null);
    create table channels(id integer primary key, name text not null unique, kind text not null);
    create table messages(id integer primary key, ch integer not null, thread integer, user integer not null, text text not null, ts integer not null);
    insert into users values (1, 'Legacy', 'legacy', 'aa:bb'), (2, 'Second', 'second', 'aa:bb');
    insert into sessions values ('tok', 1);
    insert into channels values (1, 'general', 'text'), (2, 'Lobby', 'voice');
    insert into messages values (1, 1, null, 1, 'from the past', 1000);
  `);
  old.close();
  const M = await boot({ dataDir: dir });
  try {
    const c = await client(M.url);
    c.send({ t: 'auth', token: 'tok' });
    const r = await c.next('ready');
    assert.deepEqual(r.guilds.map((g) => [g.id, g.name, g.role]), [[1, 'Tavern', 'owner']]);
    assert.deepEqual(r.channels.map((x) => [x.id, x.guild, x.name, x.cat]), [[1, 1, 'general', 'Текстовые каналы'], [2, 1, 'Lobby', 'Голосовые каналы']]);
    assert.deepEqual(r.members.map((m) => [m.user, m.role]), [[1, 'owner'], [2, 'member']]);
    c.send({ t: 'hist', ch: 1 });
    assert.deepEqual((await c.next('hist')).rows.map((x) => x.text), ['from the past']);
    c.send({ t: 'msg', ch: 1, text: 'and now' });
    assert.equal((await c.next('msg')).m.text, 'and now');
  } finally { M.app.close(); }
  const again = await boot({ dataDir: dir }); // second start: migration must be a no-op
  again.app.close();
});

test('serves the client with a CSP and 404s unknown paths', async () => {
  const idx = await fetch(`${S.http}/`);
  assert.equal(idx.status, 200);
  assert.match(idx.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${S.http}/../server.mjs`)).status, 404);
  assert.equal((await fetch(`${S.http}/server.mjs`)).status, 404);
  assert.equal((await fetch(`${S.http}/icon-192.png`)).headers.get('content-type'), 'image/png');
});
