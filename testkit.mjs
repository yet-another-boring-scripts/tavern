// Helpers for the server tests: an app on a random port and a websocket client with an inbox.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createApp } from './server.mjs';

export async function boot(opts = {}) {
  const dir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'tavern-'));
  const app = createApp({ invite: 'sesame', dataDir: dir, ...opts });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  return { app, dir, http: `http://127.0.0.1:${port}`, url: `ws://127.0.0.1:${port}/ws` };
}

export async function client(url) {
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

export async function signup(name, srv) {
  const c = await client(srv.url);
  c.send({ t: 'reg', name, pass: 'secret1', invite: 'sesame' });
  const r = await c.next('ready');
  return Object.assign(c, { me: r.me, snap: r });
}
export const ch = (c, name) => c.snap.channels.find((x) => x.name === name);
