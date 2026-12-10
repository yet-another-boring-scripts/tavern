// Browser end-to-end check: two real Chromium sessions talk through an in-process server.
// Run: npm run e2e   (CHROME=/path/to/chrome-or-headless-shell if Playwright's own browser is not installed)
import { chromium } from 'playwright-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';

const dataDir = mkdtempSync(join(tmpdir(), 'tavern-e2e-'));
const app = createApp({ invite: 'sesame', dataDir });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}/`;
const browser = await chromium.launch({
  executablePath: process.env.CHROME || undefined,
  args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
let failed = 0;
const ok = (c, msg) => { console.log(c ? 'PASS' : 'FAIL', msg); if (!c) failed++; };
const step = async (msg, fn) => { try { await fn(); ok(true, msg); } catch (e) { ok(false, `${msg}: ${e.message.split('\n').slice(0, 4).join(' | ')}`); } };
const T = { timeout: 6000 };

async function user(name) {
  const ctx = await browser.newContext({ permissions: ['microphone', 'camera'], acceptDownloads: true });
  ctx.setDefaultTimeout(8000);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => ok(false, `page error (${name}): ${e.message}`));
  page.on('dialog', (d) => d.accept());
  await page.addInitScript(() => {
    window.__pcs = [];
    const Orig = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Orig { constructor(...a) { super(...a); window.__pcs.push(this); } };
    // headless has no screen to capture: feed a canvas stream through the same getDisplayMedia call
    navigator.mediaDevices.getDisplayMedia = async () => {
      const c = document.createElement('canvas'); c.width = 320; c.height = 180;
      const g = c.getContext('2d'); setInterval(() => { g.fillStyle = `hsl(${Math.random() * 360} 60% 50%)`; g.fillRect(0, 0, 320, 180); }, 100);
      return c.captureStream(15);
    };
  });
  await page.goto(base);
  await page.click('#l-mode');
  await page.fill('#l-name', name); await page.fill('#l-pass', 'secret1'); await page.fill('#l-inv', 'sesame');
  await page.click('#l-go');
  await page.waitForSelector('#app:not([hidden])');
  return page;
}
const msg = (p, text) => p.locator('.msg', { hasText: text }).first();
const say = async (p, text) => { await p.fill('#text', text); await p.press('#text', 'Enter'); };
const tool = async (p, text, title) => { const m = msg(p, text); await m.hover(); await m.locator(`.tools button[title="${title}"]`).click(); };
const connected = (p) => p.evaluate(() => window.__pcs.length > 0 && window.__pcs.every((x) => x.connectionState === 'connected'));
const until = async (fn, ms = 12000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 250)); } return false; };

const alice = await user('alice'), bob = await user('bob');

await step('message with markdown and a mention reaches the other user', async () => {
  await say(alice, 'hello **bold** @bob and `code`');
  await msg(bob, 'hello').waitFor(T);
  if (!await msg(bob, 'hello').locator('strong:text("bold")').count()) throw new Error('no <strong>');
  if (!await msg(bob, 'hello').locator('code:text("code")').count()) throw new Error('no <code>');
  if (!await msg(bob, 'hello').locator('.mention-pill.me').count()) throw new Error('no mention pill');
  if (!await bob.locator('.msg.mention').count()) throw new Error('not highlighted');
});
await step('unread badge on a channel I am not looking at', async () => {
  await bob.click('.ch:has-text("random")');
  await say(alice, 'ping @bob');
  await bob.locator('.ch:has-text("general") .badge').waitFor(T);
  await bob.click('.ch:has-text("general")');
  await bob.waitForFunction(() => !document.querySelector('.ch .badge'), null, T);
});
await step('reaction is live for both and toggles off', async () => {
  await tool(bob, 'hello', 'Добавить реакцию'); await bob.click('#pop button[title="Жесты"]'); await bob.click('#pop button.emoji:text("👍")');
  await msg(alice, 'hello').locator('.pill:text("👍 1")').waitFor(T);
  await msg(bob, 'hello').locator('.pill:text("👍 1")').click();
  await msg(alice, 'hello').locator('.pill').waitFor({ state: 'detached', ...T });
});
await step('reply shows the quoted message', async () => {
  await tool(bob, 'hello', 'Ответить'); await say(bob, 'answer to you');
  await msg(alice, 'answer to you').locator('.ref:has-text("hello")').waitFor(T);
});
await step('edit and delete propagate', async () => {
  await tool(alice, 'ping @bob', 'Изменить');
  await alice.fill('textarea.edit', 'pong edited'); await alice.press('textarea.edit', 'Enter');
  await msg(bob, 'pong edited').locator('.edited').waitFor(T);
  await tool(alice, 'pong edited', 'Удалить');
  await msg(bob, 'pong edited').waitFor({ state: 'detached', ...T });
});
await step('thread: counter in channel, reply visible after reload', async () => {
  await tool(bob, 'hello', 'Ветка'); await bob.fill('#ttext', 'threaded'); await bob.press('#ttext', 'Enter');
  await msg(alice, 'hello').locator('.thread-link:has-text("1")').waitFor(T);
  await alice.reload(); await alice.locator('.thread-link:has-text("1")').click();
  await alice.locator('#tmsgs .msg', { hasText: 'threaded' }).waitFor(T);
  await alice.click('#t-close');
});
await step('image upload renders for the other side', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
  await bob.setInputFiles('#file', { name: 'dot.png', mimeType: 'image/png', buffer: png });
  await bob.locator('.chip:has-text("dot.png")').waitFor(T);
  await say(bob, 'see picture');
  await alice.locator('.msg:has-text("see picture") img').waitFor(T);
  const w = await alice.locator('.msg:has-text("see picture") img').evaluate((i) => i.complete && i.naturalWidth);
  if (w !== 1) throw new Error(`image did not load (${w})`);
});
await step('history pagination loads older messages on scroll', async () => {
  for (let i = 0; i < 60; i++) app.db.prepare('insert into messages(ch, user, text, ts) values(1, 1, ?, ?)').run(`old ${i}`, 1000 + i);
  await alice.reload(); await alice.locator('.msg:has-text("old 59")').waitFor(T);
  const n0 = await alice.locator('.msg').count();
  await alice.evaluate(() => { document.getElementById('msgs').scrollTop = 0; });
  if (!await until(async () => await alice.locator('.msg').count() > n0, 5000)) throw new Error('nothing was prepended');
});
await step('create a server, invite by code, join, create a voice channel', async () => {
  await bob.click('button[title="Создать или найти сервер"]');
  await bob.fill('#g-name', 'Club'); await bob.click('#g-create button.primary');
  await bob.locator('#rail button[title="Club"].on').waitFor(T);
  await bob.click('.guild-btn'); await bob.click('#pop button:text("Пригласить людей")');
  const code = await bob.inputValue('#inv-code');
  await bob.click('#inv-close');
  await alice.click('button[title="Создать или найти сервер"]');
  await alice.fill('#g-code', code); await alice.click('#g-join button.primary');
  await alice.locator('#rail button[title="Club"]').waitFor(T);
  await bob.click('.group:has-text("Голосовые") button'); await bob.fill('#mk-name', 'Talk'); await bob.selectOption('#mk-kind', 'voice'); await bob.click('#mk-form button.primary');
  await alice.click('#rail button[title="Club"]');
  await alice.locator('.ch:has-text("Talk")').waitFor(T);
});
await step('member list shows both, profile opens a DM', async () => {
  await alice.locator('#members .member:has-text("bob")').waitFor(T);
  await alice.click('#members .member:has-text("bob")'); await alice.click('#pop button:text("Написать")');
  await alice.locator('#title-text:has-text("bob")').waitFor(T);
  await say(alice, 'psst');
  await bob.locator('#rail button[title="Личные сообщения"] .badge').waitFor(T);
  await bob.click('#rail button[title="Личные сообщения"]'); await bob.click('.ch.dm:has-text("alice")');
  await msg(bob, 'psst').waitFor(T);
});
await step('voice: audio flows, camera and screen share appear remotely', async () => {
  await alice.click('#rail button[title="Club"]'); await bob.click('#rail button[title="Club"]');
  await alice.click('.ch:has-text("Talk")'); await bob.click('.ch:has-text("Talk")');
  if (!await until(async () => await connected(alice) && await connected(bob))) throw new Error('peer connections did not connect');
  const recv = await bob.evaluate(async () => { const r = await window.__pcs[0].getStats(); let n = 0; r.forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'audio') n = s.packetsReceived; }); return n; });
  if (!(recv > 0)) throw new Error('no audio packets');
  await alice.click('#k-cam'); await alice.click('#k-screen'); // the labelled buttons under the call tiles
  if (!await until(async () => await bob.locator('.tile:has-text("камера")').count() && await bob.locator('.tile:has-text("экран")').count())) throw new Error('remote camera/screen tiles missing');
  await bob.locator('.vm:has-text("alice")').waitFor(T);
  await alice.click('#b-mic');
  await bob.locator('.vm:has-text("alice") .state[title="Микрофон выключен"]').waitFor(T);
  // volumes: master + microphone from the call bar, one person from the tile
  const vols = () => bob.evaluate(() => [...document.querySelectorAll('#tiles video')].map((v) => v.volume));
  await bob.click('#k-vol');
  await bob.fill('#pop input[aria-label="Громкость звонков"]', '40');
  if (!await until(async () => (await vols()).includes(0.4))) throw new Error(`master volume not applied: ${await vols()}`);
  await bob.click('#k-vol');
  await bob.locator('.tile:has-text("alice") .vol').first().click();
  await bob.fill('#pop input[aria-label="Громкость"]', '50');
  if (!await until(async () => (await vols()).some((v) => Math.abs(v - 0.2) < 1e-9))) throw new Error(`per-person volume not applied: ${await vols()}`);
  await alice.click('#k-vol'); await alice.fill('#pop input[aria-label="Громкость микрофона"]', '150');
  if (await alice.evaluate(() => JSON.parse(localStorage.getItem('tavern-prefs')).micVol) !== 1.5) throw new Error('mic volume not saved');
  const heard = () => bob.evaluate(async () => { const r = await window.__pcs[0].getStats(); let n = 0; r.forEach((x) => { if (x.type === 'inbound-rtp' && x.kind === 'audio') n = x.packetsReceived; }); return n; });
  const before = await heard();
  if (!await until(async () => await heard() > before + 20, 8000)) throw new Error('audio stopped flowing after the mic volume change');
  await alice.click('#k-vol'); // closes the popover
  await alice.click('#c-leave');
  await bob.waitForFunction(() => document.querySelectorAll('#tiles .tile').length === 1, null, T);
});
await step('settings: status and about reach others, light theme applies', async () => {
  await alice.click('#b-settings');
  await alice.fill('.pane input[maxlength="64"]', 'на связи'); await alice.fill('.pane textarea', 'люблю чай');
  await alice.click('.pane button:text("Сохранить")');
  await bob.locator('#members .member:has-text("alice") small:text("на связи")').waitFor(T);
  await alice.click('.snav button:text("Внешний вид")'); await alice.selectOption('.pane select', 'light');
  if (await alice.evaluate(() => document.documentElement.dataset.theme) !== 'light') throw new Error('theme not applied');
  await alice.selectOption('.pane select', 'dark');
  // voice tab: mic test shows a level, the processing switches and the master volume are saved
  await alice.click('.snav button:text("Голос")');
  await alice.click('.pane button:text("Проверить микрофон")');
  await alice.waitForFunction(() => parseFloat(document.querySelector('.meter i').style.width) > 0, null, { timeout: 10000 });
  await alice.click('.pane button:text("Остановить проверку")');
  await alice.locator('.pane button:text("Проверить микрофон")').waitFor(T);
  await alice.uncheck('.pane label:has-text("Подавление эха") input'); await alice.fill('.pane input[aria-label="Громкость звонков"]', '70');
  const saved = await alice.evaluate(() => JSON.parse(localStorage.getItem('tavern-prefs')));
  if (saved.echo !== false || saved.outVol !== 0.7) throw new Error(`voice prefs not saved: ${JSON.stringify(saved)}`);
  await alice.click('dialog.wide button[title="Закрыть"]');
});
await step('search finds a message, jump lands on it, pin and unpin from the panel', async () => {
  await bob.click('.ch:has-text("general")'); await alice.click('.ch:has-text("general")');
  await say(alice, 'needle42 apples');
  await msg(bob, 'needle42').waitFor(T);
  await bob.fill('#search', 'needle42 from:alice'); await bob.press('#search', 'Enter');
  await bob.locator('#panel .result:has-text("needle42")').waitFor(T);
  await bob.click('#panel .result button:text("Перейти")');
  await bob.locator('.msg.flash:has-text("needle42")').waitFor(T);
  await tool(bob, 'needle42', 'Закрепить');
  await alice.locator('.msg.pin:has-text("needle42")').waitFor(T);
  await bob.click('#b-pins'); await bob.locator('#panel .result:has-text("needle42")').waitFor(T);
  await bob.click('#panel button:text("Открепить")');
  await alice.locator('.msg.pin').waitFor({ state: 'detached', ...T });
  await bob.click('#p-close');
});
await step('role colour paints the name', async () => {
  await bob.click('#rail button[title="Club"]', { button: 'right' }); await bob.click('#pop button:text("Настройки сервера")');
  await bob.click('dialog button:text("+ Новая роль")');
  await bob.click('details.rolebox summary');
  await bob.fill('details.rolebox input[type="color"]', '#ff0000'); await bob.click('details.rolebox button:text("Сохранить")');
  await bob.click('dialog.wide button[title="Закрыть"]');
  await bob.click('#members .member:has-text("alice")'); await bob.click('#pop button:text("Новая роль")');
  await alice.waitForFunction(() => { const w = [...document.querySelectorAll('.msg')].find((m) => m.textContent.includes('needle42'))?.querySelector('.who'); return w && getComputedStyle(w).color === 'rgb(255, 0, 0)'; }, null, T);
});
await step('friends: request, accept, both see each other', async () => {
  await alice.click('#rail button[title="Личные сообщения"]'); await bob.click('#rail button[title="Личные сообщения"]');
  await alice.click('.ftabs button:text("Добавить в друзья")'); await alice.fill('.fadd input', 'bob'); await alice.click('.fadd button.primary');
  await bob.locator('.ftabs button:has-text("Ожидание") .badge').waitFor(T);
  await bob.click('.ftabs button:has-text("Ожидание")'); await bob.click('.frow button:text("Принять")');
  await bob.click('.ftabs button:text("Все")'); await bob.locator('.frow:has-text("alice")').waitFor(T);
  await alice.click('.ftabs button:text("Все")'); await alice.locator('.frow:has-text("bob")').waitFor(T);
});
await step('DM call: ring, accept, inline call connects', async () => {
  if (await bob.locator('#callinfo').isVisible()) await bob.click('#c-leave'); // still in the Club voice channel from before
  await alice.click('.ch.dm:has-text("bob")'); await alice.click('#b-call');
  await bob.locator('#ring button:text("Принять")').click(T);
  const last = (p) => p.evaluate(() => window.__pcs.at(-1)?.connectionState === 'connected');
  if (!await until(async () => await last(alice) && await last(bob))) throw new Error('DM call did not connect');
  await bob.locator('#main.inline-call #tiles .tile').first().waitFor(T);
  await alice.click('#c-leave');
});
await step('logout then login again restores the session view', async () => {
  await alice.click('#b-settings'); await alice.click('.snav button:text("Аккаунт")'); await alice.click('.pane button:text("Выйти")');
  await alice.waitForSelector('#login:not([hidden])');
  await alice.fill('#l-name', 'alice'); await alice.fill('#l-pass', 'secret1'); await alice.click('#l-go');
  await alice.waitForSelector('#app:not([hidden])');
});

await browser.close(); app.close(); rmSync(dataDir, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
