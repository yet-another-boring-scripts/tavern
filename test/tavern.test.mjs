import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createApp } from '../server.mjs';

const app = createApp({ invite: 'sesame' });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const url = `ws://127.0.0.1:${app.server.address().port}/ws`;
test.after(() => app.close());

async function client() {
  const ws = new WebSocket(url), inbox = [], waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw), i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
  });
  await new Promise((r) => ws.on('open', r));
  return {
    ws, send: (o) => ws.send(JSON.stringify(o)),
    next(pred) {
      const f = typeof pred === 'string' ? (m) => m.t === pred : pred, i = inbox.findIndex(f);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((res, rej) => { const w = { pred: f, res }; waiters.push(w); setTimeout(() => rej(new Error('timeout')), 3000).unref(); });
    },
  };
}
const join = async (name) => { const c = await client(); c.send({ t: 'reg', name, pass: 'secret1', invite: 'sesame' }); c.me = (await c.next('ready')).me; return c; };

test('registration needs the invite and a free name', async () => {
  const c = await client();
  c.send({ t: 'reg', name: 'mallory', pass: 'secret1', invite: 'nope' });
  assert.equal((await c.next('autherr')).e, 'Неверный код приглашения');
  c.send({ t: 'reg', name: 'x', pass: 'secret1', invite: 'sesame' });
  assert.match((await c.next('autherr')).e, /Имя/);
  await join('Alice');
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
  c.send({ t: 'login', name: 'alice', pass: 'wrong' });
  assert.equal((await c.next('autherr')).e, 'Неверное имя или пароль');
  for (let i = 0; i < 10; i++) { c.send({ t: 'login', name: 'alice', pass: 'wrong' }); await c.next('autherr'); }
  c.send({ t: 'login', name: 'alice', pass: 'secret1' });
  assert.match((await c.next('autherr')).e, /Слишком много/);
});

test('messages, threads and history', async () => {
  const bob = await join('Bob'), carol = await join('Carol');
  bob.send({ t: 'hist', ch: 1 });
  assert.deepEqual((await bob.next('hist')).rows, []);
  bob.send({ t: 'msg', ch: 1, text: '  hello  ' });
  const root = (await carol.next((m) => m.t === 'msg' && m.m.text === 'hello')).m;
  assert.equal(root.thread, null);
  carol.send({ t: 'msg', ch: 1, text: 'reply', thread: root.id });
  const reply = await bob.next((m) => m.t === 'msg' && m.m.thread === root.id);
  assert.equal(reply.n, 1);
  carol.send({ t: 'msg', ch: 2, text: 'wrong channel', thread: root.id }); // parent lives in another channel: dropped
  carol.send({ t: 'msg', ch: 3, text: 'voice channel has no text' });
  carol.send({ t: 'msg', ch: 1, text: 'nested', thread: reply.m.id }); // threads are one level deep: dropped
  bob.send({ t: 'hist', ch: 1 });
  const hist = await bob.next('hist');
  assert.deepEqual(hist.rows.map((r) => [r.text, r.n]), [['hello', 1]]);
  bob.send({ t: 'hist', ch: 1, thread: root.id });
  assert.deepEqual((await bob.next('hist')).rows.map((r) => r.text), ['reply']);
});

test('channels: validation, duplicates, broadcast', async () => {
  const dave = await join('Dave'), erin = await join('Erin');
  dave.send({ t: 'mkch', name: 'Dev Talk', kind: 'text' });
  assert.deepEqual((await erin.next('ch')).c.name, 'dev-talk');
  dave.send({ t: 'mkch', name: 'dev talk', kind: 'text' });
  assert.equal((await dave.next('err')).e, 'Такой канал уже есть');
  dave.send({ t: 'mkch', name: '<script>', kind: 'text' });
  assert.match((await dave.next('err')).e, /Название канала/);
});

test('voice: peers list, signalling stays inside the channel, leave cleans up', async () => {
  const f = await join('Fay'), g = await join('Gus'), h = await join('Hal');
  f.send({ t: 'vjoin', ch: 3 });
  assert.deepEqual((await f.next('vpeers')).peers, []);
  g.send({ t: 'vjoin', ch: 3 });
  assert.deepEqual((await g.next('vpeers')).peers, [f.me.id]);
  g.send({ t: 'sig', to: f.me.id, d: { sdp: { type: 'offer', sdp: 'x' } } });
  const sig = await f.next('sig');
  assert.equal(sig.from, g.me.id);
  h.send({ t: 'sig', to: f.me.id, d: { ice: {} } }); // Hal is not in the call: must not reach Fay
  f.send({ t: 'sig', to: g.me.id, d: { ice: { c: 1 } } });
  assert.deepEqual((await g.next('sig')).d, { ice: { c: 1 } });
  g.ws.close();
  const left = await f.next((m) => m.t === 'voice' && m.users.length === 1 && m.users[0] === f.me.id);
  assert.equal(left.ch, 3);
});

test('voice: the same account in a second tab kicks the first', async () => {
  const i = await join('Ivy'), tab2 = await client();
  tab2.send({ t: 'login', name: 'Ivy', pass: 'secret1' });
  await tab2.next('ready');
  i.send({ t: 'mkch', name: 'Ivy room', kind: 'voice' }); // own room: earlier tests leave people in Lobby
  const ch = (await i.next('ch')).c.id;
  i.send({ t: 'vjoin', ch });
  await i.next('vpeers');
  tab2.send({ t: 'vjoin', ch });
  await i.next('vkick');
  assert.deepEqual((await tab2.next('vpeers')).peers, []);
});

test('serves the client with a CSP and 404s unknown paths', async () => {
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const idx = await fetch(`${base}/`);
  assert.equal(idx.status, 200);
  assert.match(idx.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${base}/../server.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/server.mjs`)).status, 404);
});
