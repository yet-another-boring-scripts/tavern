import { $, h } from './dom.js';
import { renderMd } from './md.js';
import { EMOJI } from './emoji.js';
import { createCall } from './call.js';

const S = {
  me: null, users: new Map(), guilds: [], channels: [], members: [], online: new Set(), voice: {}, unread: {}, ice: [],
  guild: 0, ch: 0, thread: 0, root: null, msgs: [], tmsgs: [], more: false, loadingMore: false, stick: true,
  typing: new Map(), reply: null, editing: 0, files: [], showMembers: localStorage.getItem('tavern-members') !== '0',
};
const last = JSON.parse(localStorage.getItem('tavern-last') ?? '{}'); // remembers the open guild/channel across restarts
let ws, token = localStorage.getItem('tavern-token'), mode = 'login', sending = false;

const send = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));
const nameOf = (id) => S.users.get(id)?.name ?? 'неизвестный';
const chan = (id) => S.channels.find((c) => c.id === id);
const guild = (id) => S.guilds.find((g) => g.id === id);
const isAdmin = (gid) => ['owner', 'admin'].includes(guild(gid)?.role);
const firstText = (g) => S.channels.find((c) => c.guild === g && c.kind !== 'voice')?.id ?? 0;
const ROLE = { owner: 'владелец', admin: 'админ', member: 'участник' };
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentionRe = () => new RegExp(`@(everyone|${esc(S.me.name)})(?![\\p{L}\\p{N}_.-])`, 'iu');
const mentionsMe = (m) => m.user !== S.me.id && mentionRe().test(m.text);
const fmt = (ts) => { const d = new Date(ts), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? `сегодня, ${t}` : `${d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: 'numeric' })} ${t}`; };
const hhmm = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const bytes = (n) => (n < 1024 ? `${n} Б` : n < 1 << 20 ? `${(n / 1024).toFixed(0)} КБ` : `${(n / (1 << 20)).toFixed(1)} МБ`);
const hue = (s) => [...s].reduce((a, c) => (a * 31 + c.codePointAt(0)) % 360, 7);
const ctx = {
  isUser: (n) => n.toLowerCase() === 'everyone' || [...S.users.values()].some((u) => u.name.toLowerCase() === n.toLowerCase()),
  isMe: (n) => ['everyone', S.me.name.toLowerCase()].includes(n.toLowerCase()),
};

function toast(t) {
  const el = $('toast');
  el.textContent = t; el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 4500);
}
const setStatus = (t) => { $('status').textContent = t; $('status').className = t ? '' : 'ok'; };
const btn = (text, onclick, className = '', title = '') => h('button', { type: 'button', textContent: text, onclick, className, title, 'aria-label': title || text });
function avatar(name, cls = '') {
  const a = h('span', { className: `avatar ${cls}`, textContent: [...name][0]?.toUpperCase() ?? '?' });
  a.style.backgroundColor = `hsl(${hue(name)} 30% 36%)`; // CSSOM, not a style attribute: allowed by the CSP
  return a;
}
const badge = (n) => (n ? h('span', { className: 'badge', textContent: n > 99 ? '99+' : n }) : '');

// ---- popovers (menus, emoji picker, profile cards) ----
const pop = $('pop');
function closePop() { pop.hidden = true; pop.anchor = null; }
function openPop(anchor, nodes) {
  if (!pop.hidden && pop.anchor === anchor) return closePop();
  pop.replaceChildren(...nodes); pop.hidden = false; pop.anchor = anchor;
  const r = anchor.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8))}px`;
  pop.style.top = `${r.bottom + 6 + pop.offsetHeight > innerHeight ? Math.max(8, r.top - pop.offsetHeight - 6) : r.bottom + 6}px`;
}
document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && !pop.anchor?.contains(e.target)) closePop(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });
const openEmoji = (anchor, pick) => openPop(anchor, [h('div', { className: 'emoji-grid' }, ...EMOJI.map((e) => btn(e, () => { closePop(); pick(e); }, 'emoji')))]);

// ---- connection ----
function connect() {
  ws = new WebSocket(new URL('ws', location.href.replace(/^http/, 'ws')));
  ws.onopen = () => { if (token) send({ t: 'auth', token }); else showLogin(); };
  ws.onmessage = (e) => on(JSON.parse(e.data));
  ws.onclose = () => { call.leave(false); setStatus('Нет связи с сервером, переподключаюсь…'); setTimeout(connect, 2000); };
}

function apply(m) {
  Object.assign(S, { me: m.me, ice: m.ice, guilds: m.guilds, channels: m.channels, members: m.members, voice: m.voice, unread: m.unread });
  S.users = new Map(m.users.map((u) => [u.id, u]));
  S.online = new Set(m.online);
}

function on(m) {
  switch (m.t) {
    case 'ready': {
      token = m.token; localStorage.setItem('tavern-token', token);
      apply(m);
      $('login').hidden = true; $('app').hidden = false; setStatus('');
      $('me-name').textContent = m.me.name; $('me-av').replaceChildren(avatar(m.me.name, 'sm'));
      const code = /#join=([0-9a-f]+)/.exec(location.hash)?.[1];
      if (code) { history.replaceState(null, '', location.pathname + location.search); S.joining = true; send({ t: 'gjoin', code }); }
      const cur = last.cur;
      selectGuild(cur && (cur.guild === 0 || guild(cur.guild)) ? cur.guild : (S.guilds[0]?.id ?? 0), cur?.ch);
      renderCall();
      if (window.Notification?.permission === 'default') Notification.requestPermission();
      break;
    }
    case 'sync': {
      const known = new Set(S.guilds.map((g) => g.id));
      apply(m);
      const fresh = S.joining && S.guilds.find((g) => !known.has(g.id));
      if (fresh) { S.joining = false; selectGuild(fresh.id); }
      if (S.guild && !guild(S.guild)) return selectGuild(S.guilds[0]?.id ?? 0);
      if (S.ch && !chan(S.ch)) selectChannel(firstText(S.guild), true);
      renderRail(); renderSide(); renderMembers(); renderTitle(); updateTitle();
      break;
    }
    case 'autherr':
      if (token) { token = null; localStorage.removeItem('tavern-token'); }
      showLogin(m.e); break;
    case 'err': S.joining = false; toast(m.e); break;
    case 'kicked': toast('Вас исключили с сервера'); break;
    case 'online': if (m.on) S.online.add(m.id); else S.online.delete(m.id); renderMembers(); renderSide(); break;
    case 'member': {
      S.users.set(m.user.id, m.user);
      S.members = S.members.filter((x) => !(x.guild === m.guild && x.user === m.user.id)).concat({ guild: m.guild, user: m.user.id, role: m.role });
      renderMembers(); break;
    }
    case 'memberleft': S.members = S.members.filter((x) => !(x.guild === m.guild && x.user === m.user)); renderMembers(); break;
    case 'ch': S.channels.push(m.c); renderSide(); break;
    case 'chdel':
      S.channels = S.channels.filter((c) => c.id !== m.ch);
      if (S.ch === m.ch) selectChannel(firstText(S.guild), true); else renderSide();
      break;
    case 'opened': selectGuild(0, m.ch); break;
    case 'hist': onHist(m); break;
    case 'msg': onMsg(m); break;
    case 'edit': patch(m.id, (x) => { x.text = m.text; x.edited = m.edited; }); break;
    case 'del': onDel(m); break;
    case 'react': patch(m.id, (x) => {
      const list = (x.rx[m.emoji] ??= []).filter((u) => u !== m.user);
      if (m.on) list.push(m.user);
      if (list.length) x.rx[m.emoji] = list; else delete x.rx[m.emoji];
    }); break;
    case 'typing': onTyping(m); break;
    case 'voice':
      if (m.users.length) S.voice[m.ch] = m.users; else delete S.voice[m.ch];
      call.onVoice(m.ch, m.users); renderSide(); break;
    case 'vpeers': call.onPeers(m.peers); break;
    case 'vkick': call.leave(false); toast('Вы зашли в звонок с другого устройства'); break;
    case 'sig': call.onSig(m.from, m.d); break;
  }
}

// ---- login ----
function showLogin(err = '') {
  setStatus(''); $('app').hidden = true; $('login').hidden = false; $('l-err').textContent = err; $('l-go').disabled = false;
}
$('l-mode').onclick = () => {
  mode = mode === 'login' ? 'reg' : 'login';
  $('l-inv-row').hidden = mode === 'login';
  $('l-go').textContent = mode === 'login' ? 'Войти' : 'Зарегистрироваться';
  $('l-mode').textContent = mode === 'login' ? 'Создать аккаунт' : 'У меня уже есть аккаунт';
  $('l-pass').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
};
$('login').onsubmit = (e) => {
  e.preventDefault(); $('l-err').textContent = ''; $('l-go').disabled = true;
  send({ t: mode, name: $('l-name').value.trim(), pass: $('l-pass').value, invite: $('l-inv').value.trim() });
};
$('b-logout').onclick = () => { send({ t: 'logout', token }); localStorage.removeItem('tavern-token'); location.reload(); };

// ---- navigation ----
function selectGuild(g, ch) {
  S.guild = g;
  const list = S.channels.filter((c) => c.guild === g && c.kind !== 'voice');
  const want = list.find((c) => c.id === ch) ?? list.find((c) => c.id === last[g]) ?? list[0];
  renderRail(); renderMembers();
  selectChannel(want?.id ?? 0, true);
}

function selectChannel(id, force) {
  if (id === S.ch && !force) return;
  Object.assign(S, { ch: id, msgs: [], more: false, loadingMore: false, stick: true, reply: null, editing: 0, files: [] });
  closeThread();
  const c = chan(id), voice = c?.kind === 'voice';
  $('composer').hidden = $('typing').hidden = voice || !c;
  $('msgs').hidden = voice; $('call').hidden = !voice;
  if (c) { last[S.guild] = id; last.cur = { guild: S.guild, ch: id }; localStorage.setItem('tavern-last', JSON.stringify(last)); }
  renderTitle(); renderSide(); renderTyping(); renderReply(); renderChips();
  if (!c) $('msgs').replaceChildren(h('div', { className: 'empty', textContent: S.guild ? 'На сервере пока нет текстовых каналов.' : 'Личных сообщений пока нет. Откройте профиль участника сервера и нажмите «Написать».' }));
  else if (!voice) { loading($('msgs')); send({ t: 'hist', ch: id }); markRead(); $('text').focus(); }
  updateTitle();
}
const loading = (box) => box.replaceChildren(h('div', { className: 'empty', textContent: 'Загрузка…' }));

function markRead() {
  const c = chan(S.ch);
  if (!c || c.kind === 'voice') return;
  if (S.unread[S.ch]) { delete S.unread[S.ch]; renderSide(); renderRail(); updateTitle(); }
  send({ t: 'read', ch: S.ch });
}
window.addEventListener('focus', markRead);

function updateTitle() {
  const n = Object.values(S.unread).reduce((a, u) => a + u.m, 0);
  document.title = n ? `(${n}) Tavern` : 'Tavern';
}

// ---- rendering: rail, sidebar, title, members ----
const unreadSum = (pred) => S.channels.filter(pred).reduce((a, c) => { const u = S.unread[c.id]; return { n: a.n + (u?.n ?? 0), m: a.m + (u?.m ?? 0) }; }, { n: 0, m: 0 });

function railBtn(title, content, on, click, u) {
  return h('button', { className: `rail-btn${on ? ' on' : ''}${u?.n && !u.m ? ' dot' : ''}`, title, 'aria-label': title, onclick: click }, content, u?.m ? badge(u.m) : '');
}
function renderRail() {
  const rail = $('rail');
  rail.replaceChildren(
    railBtn('Личные сообщения', h('img', { src: 'icon-192.png', alt: '' }), S.guild === 0, () => selectGuild(0), unreadSum((c) => c.kind === 'dm')),
    h('hr'),
    ...S.guilds.map((g) => railBtn(g.name, [...g.name][0].toUpperCase(), S.guild === g.id, () => selectGuild(g.id), unreadSum((c) => c.guild === g.id))),
    railBtn('Создать или найти сервер', '+', false, () => $('gd').showModal()),
  );
}

function renderSide() {
  const head = $('side-head'), box = $('chans');
  box.replaceChildren();
  if (!S.guild) {
    head.replaceChildren(h('span', { textContent: 'Личные сообщения' }));
    for (const c of S.channels.filter((x) => x.kind === 'dm')) {
      const name = nameOf(c.peer);
      box.append(h('button', { className: `ch dm${c.id === S.ch ? ' on' : ''}${S.unread[c.id] ? ' unread' : ''}`, onclick: () => selectChannel(c.id) },
        h('span', { className: 'av-wrap' }, avatar(name, 'sm'), h('i', { className: `dot${S.online.has(c.peer) ? ' on' : ''}` })), name, badge(S.unread[c.id]?.m)));
    }
    return;
  }
  const g = guild(S.guild);
  head.replaceChildren(h('button', { className: 'guild-btn', onclick: (e) => guildMenu(e.currentTarget, g) }, h('span', { textContent: g.name }), h('span', { textContent: '▾' })));
  const chans = S.channels.filter((c) => c.guild === S.guild);
  for (const cat of [...new Set(chans.map((c) => c.cat))]) {
    box.append(h('div', { className: 'group' }, h('span', { textContent: cat }), isAdmin(S.guild) ? btn('+', () => openMk(cat), 'mini', `Создать канал в «${cat}»`) : ''));
    for (const c of chans.filter((x) => x.cat === cat)) {
      const u = S.unread[c.id];
      const row = h('div', { className: `chrow${c.id === S.ch ? ' on' : ''}${u ? ' unread' : ''}` },
        h('button', { className: 'ch', onclick: () => (c.kind === 'voice' ? joinVoice(c.id) : selectChannel(c.id)) }, h('span', { className: 'hash', textContent: c.kind === 'voice' ? '🔊' : '#' }), c.name, badge(u?.m)),
        isAdmin(S.guild) ? btn('×', () => { if (confirm(`Удалить канал «${c.name}» со всеми сообщениями?`)) send({ t: 'delch', ch: c.id }); }, 'mini del', `Удалить канал ${c.name}`) : '');
      box.append(row);
      if (c.kind === 'voice') for (const v of S.voice[c.id] ?? []) {
        box.append(h('div', { className: `vm${call.state.speaking?.has(v.id) ? ' speaking' : ''}`, 'data-uid': v.id }, avatar(nameOf(v.id), 'sm'), h('span', { textContent: nameOf(v.id) }), v.deaf ? h('i', { textContent: '🙉', title: 'Звук отключён' }) : v.mute ? h('i', { textContent: '🔇', title: 'Микрофон выключен' }) : ''));
      }
    }
  }
}

function renderTitle() {
  const c = chan(S.ch);
  $('title-text').textContent = !c ? '' : c.kind === 'dm' ? `@ ${nameOf(c.peer)}` : `${c.kind === 'voice' ? '🔊' : '#'} ${c.name}`;
  $('b-members').hidden = !S.guild;
  $('b-members').setAttribute('aria-pressed', String(S.showMembers));
}
$('b-members').onclick = () => { S.showMembers = !S.showMembers; localStorage.setItem('tavern-members', S.showMembers ? '1' : '0'); renderMembers(); renderTitle(); };

function renderMembers() {
  const box = $('members');
  $('app').classList.toggle('no-members', !S.guild || !S.showMembers);
  box.replaceChildren();
  if (!S.guild) return;
  const rank = { owner: 0, admin: 1, member: 2 };
  const ms = S.members.filter((m) => m.guild === S.guild).map((m) => ({ ...m, name: nameOf(m.user), on: S.online.has(m.user) }))
    .sort((a, b) => rank[a.role] - rank[b.role] || a.name.localeCompare(b.name));
  for (const [title, list] of [['В сети', ms.filter((m) => m.on)], ['Не в сети', ms.filter((m) => !m.on)]]) {
    if (!list.length) continue;
    box.append(h('div', { className: 'group' }, `${title} — ${list.length}`));
    for (const m of list) {
      box.append(h('button', { className: `member${m.on ? '' : ' off'}`, onclick: (e) => openProfile(m.user, e.currentTarget) },
        h('span', { className: 'av-wrap' }, avatar(m.name, 'sm'), h('i', { className: `dot${m.on ? ' on' : ''}` })), h('span', { className: 'mname', textContent: m.name }),
        m.role === 'member' ? '' : h('span', { className: 'role', textContent: ROLE[m.role], title: ROLE[m.role] })));
    }
  }
}

function openProfile(uid, anchor) {
  const u = S.users.get(uid);
  if (!u) return;
  const m = S.members.find((x) => x.guild === S.guild && x.user === uid);
  const mine = guild(S.guild)?.role;
  const nodes = [h('div', { className: 'prof' }, avatar(u.name), h('div', {}, h('b', { textContent: u.name }), h('div', { className: 'dim', textContent: `${S.online.has(uid) ? 'в сети' : 'не в сети'}${m ? ` · ${ROLE[m.role]}` : ''}` })))];
  if (uid !== S.me.id) nodes.push(btn('Написать', () => { closePop(); send({ t: 'dm', user: uid }); }));
  if (m && uid !== S.me.id) {
    if (mine === 'owner') nodes.push(btn(m.role === 'admin' ? 'Снять права админа' : 'Сделать админом', () => { closePop(); send({ t: 'role', guild: S.guild, user: uid, role: m.role === 'admin' ? 'member' : 'admin' }); }));
    if (mine === 'owner' || (mine === 'admin' && m.role === 'member')) nodes.push(btn('Исключить', () => { closePop(); if (confirm(`Исключить ${u.name} с сервера?`)) send({ t: 'kick', guild: S.guild, user: uid }); }, 'danger'));
  }
  openPop(anchor, nodes);
}

function guildMenu(anchor, g) {
  const nodes = [];
  if (isAdmin(g.id)) {
    nodes.push(btn('Пригласить людей', () => { closePop(); $('inv-code').value = g.invite; $('inv-link').value = `${location.origin}${location.pathname}#join=${g.invite}`; $('inv').showModal(); }));
    nodes.push(btn('Создать канал', () => { closePop(); openMk(); }));
  }
  if (g.role !== 'owner') nodes.push(btn('Покинуть сервер', () => { closePop(); if (confirm(`Покинуть сервер «${g.name}»?`)) send({ t: 'gleave', guild: g.id }); }, 'danger'));
  openPop(anchor, nodes.length ? nodes : [h('div', { className: 'dim', textContent: 'Нет доступных действий' })]);
}

// ---- dialogs: servers, channels, invite ----
$('g-close').onclick = () => $('gd').close();
$('g-create').onsubmit = (e) => { e.preventDefault(); S.joining = true; send({ t: 'gcreate', name: $('g-name').value }); $('g-name').value = ''; $('gd').close(); };
$('g-join').onsubmit = (e) => { e.preventDefault(); S.joining = true; send({ t: 'gjoin', code: $('g-code').value.replace(/^.*join=/, '') }); $('g-code').value = ''; $('gd').close(); };
function openMk(cat = '') { $('mk').returnValue = ''; $('mk-name').value = ''; $('mk-cat').value = cat; $('mk').showModal(); $('mk-name').focus(); }
$('mk').onclose = () => { if ($('mk').returnValue === 'ok') send({ t: 'mkch', guild: S.guild, name: $('mk-name').value, kind: $('mk-kind').value, cat: $('mk-cat').value }); };
$('inv-close').onclick = () => $('inv').close();
$('inv-copy').onclick = async () => { try { await navigator.clipboard.writeText($('inv-link').value); toast('Ссылка скопирована'); } catch { $('inv-link').select(); toast('Скопируйте ссылку вручную'); } };

// ---- messages ----
const dayKey = (ts) => new Date(ts).toDateString();
const dayLabel = (ts) => new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
const rerender = () => { renderMsgs(); if (S.thread) renderThread(); };
const findMsg = (id) => S.msgs.find((x) => x.id === id) ?? S.tmsgs.find((x) => x.id === id) ?? (S.root?.id === id ? S.root : null);
function patch(id, fn) {
  const m = findMsg(id);
  if (!m) return;
  fn(m); rerender();
}

function fileEl(f) {
  const url = `files/${f.id}/${encodeURIComponent(f.name)}`;
  if (/^image\/(png|jpeg|gif|webp)$/.test(f.mime)) return h('a', { href: url, target: '_blank', rel: 'noopener', className: 'att', title: f.name }, h('img', { src: url, alt: f.name, loading: 'lazy', onload: () => { if (S.stick) $('msgs').scrollTop = $('msgs').scrollHeight; } }));
  if (/^video\/(mp4|webm)$/.test(f.mime)) return h('video', { src: url, controls: true, preload: 'metadata', className: 'att' });
  if (/^audio\/(mpeg|ogg|webm|wav)$/.test(f.mime)) return h('audio', { src: url, controls: true, className: 'att' });
  return h('a', { href: url, download: f.name, className: 'file', textContent: `${f.name} · ${bytes(f.size)}` });
}

function editBox(m) {
  const ta = h('textarea', { className: 'edit', value: m.text, rows: 2 });
  const done = () => { S.editing = 0; rerender(); };
  ta.onkeydown = (e) => {
    if (e.key === 'Escape') return done();
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    const text = ta.value.trim();
    if (text && text !== m.text) send({ t: 'edit', id: m.id, text });
    done();
  };
  setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
  return h('div', {}, ta, h('div', { className: 'hint', textContent: 'Enter — сохранить, Esc — отмена' }));
}

function msgEl(m, prev, inThread) {
  const grouped = prev && prev.user === m.user && !m.ref && m.ts - prev.ts < 300000;
  const c = chan(m.ch);
  const body = h('div', { className: 'body' });
  if (m.ref) body.append(h('div', { className: 'ref' }, h('b', { textContent: nameOf(m.ref.user) }), ` ${m.ref.text}`));
  if (!grouped) body.append(h('div', { className: 'head' }, h('b', { className: 'who', textContent: nameOf(m.user), onclick: (e) => openProfile(m.user, e.currentTarget) }), h('time', { textContent: fmt(m.ts) })));
  if (S.editing === m.id) body.append(editBox(m));
  else if (m.text) body.append(h('div', { className: 'text' }, renderMd(m.text, ctx), m.edited ? h('span', { className: 'edited', textContent: ' (изменено)', title: fmt(m.edited) }) : ''));
  for (const f of m.files ?? []) body.append(fileEl(f));
  const rx = Object.entries(m.rx ?? {});
  if (rx.length) body.append(h('div', { className: 'rx' }, ...rx.map(([e, users]) => h('button', { className: `pill${users.includes(S.me.id) ? ' mine' : ''}`, title: users.map(nameOf).join(', '), textContent: `${e} ${users.length}`, onclick: () => send({ t: 'react', id: m.id, emoji: e }) }))));
  if (!inThread && m.n) body.append(btn(`Ветка: ${m.n}`, () => openThread(m), 'link thread-link'));
  const tools = h('div', { className: 'tools' },
    btn('🙂', (e) => openEmoji(e.currentTarget, (em) => send({ t: 'react', id: m.id, emoji: em })), '', 'Добавить реакцию'),
    inThread ? '' : btn('↩', () => { S.reply = m; renderReply(); $('text').focus(); }, '', 'Ответить'),
    inThread ? '' : btn('🧵', () => openThread(m), '', 'Ветка'),
    m.user === S.me.id ? btn('✎', () => { S.editing = m.id; rerender(); }, '', 'Изменить') : '',
    m.user === S.me.id || (c?.guild && isAdmin(c.guild)) ? btn('🗑', () => { if (confirm('Удалить сообщение?')) send({ t: 'del', id: m.id }); }, '', 'Удалить') : '');
  return h('div', { className: `msg${grouped ? ' grouped' : ''}${mentionsMe(m) ? ' mention' : ''}`, 'data-id': m.id },
    grouped ? h('time', { className: 'gutter', textContent: hhmm(m.ts) }) : h('span', { className: 'gutter' }, avatar(nameOf(m.user))), body, tools);
}

function msgNodes(list, inThread) {
  const out = [];
  let prev = null;
  for (const m of list) {
    const same = prev && dayKey(prev.ts) === dayKey(m.ts);
    if (!same) out.push(h('div', { className: 'day', textContent: dayLabel(m.ts) }));
    out.push(msgEl(m, same ? prev : null, inThread));
    prev = m;
  }
  return out;
}
function renderMsgs() {
  const box = $('msgs'), stick = S.stick;
  box.replaceChildren(...(S.msgs.length ? msgNodes(S.msgs, false) : [h('div', { className: 'empty', textContent: chan(S.ch)?.kind === 'dm' ? 'Это начало вашей переписки.' : 'Здесь пока тихо. Напишите первым.' })]));
  if (stick) box.scrollTop = box.scrollHeight;
}
function renderThread() {
  const box = $('tmsgs'), root = findMsg(S.thread) ?? S.root, stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren(...msgNodes(root ? [root, ...S.tmsgs] : S.tmsgs, true));
  if (stick) box.scrollTop = box.scrollHeight;
}
$('msgs').onscroll = (e) => {
  const box = e.currentTarget;
  S.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  if (box.scrollTop < 60 && S.more && !S.loadingMore && S.msgs.length) { S.loadingMore = true; send({ t: 'hist', ch: S.ch, before: S.msgs[0].id }); }
};

function onHist(m) {
  if (m.thread) { if (m.thread === S.thread) { S.tmsgs = m.rows; renderThread(); } return; }
  if (m.ch !== S.ch) return;
  const box = $('msgs');
  if (m.before) {
    const before = box.scrollHeight - box.scrollTop;
    S.msgs = [...m.rows, ...S.msgs];
    S.loadingMore = false; S.more = m.more;
    const stick = S.stick; S.stick = false;
    renderMsgs(); S.stick = stick;
    box.scrollTop = box.scrollHeight - before; // keep the message the reader was looking at in place
  } else {
    S.msgs = m.rows; S.more = m.more; S.stick = true;
    renderMsgs();
  }
}

function onMsg({ m, n }) {
  const c = chan(m.ch);
  if (!c) return;
  if (m.thread) {
    if (m.ch !== S.ch) return;
    const p = S.msgs.find((x) => x.id === m.thread);
    if (p) p.n = n;
    if (m.thread === S.thread) S.tmsgs.push(m);
    rerender();
    return;
  }
  const mine = m.user === S.me.id;
  if (!mine) stopTyping(m.ch, m.user);
  if (m.ch === S.ch) {
    S.msgs.push(m); renderMsgs();
    if (!mine && document.hasFocus()) markRead();
  }
  if (mine || (m.ch === S.ch && document.hasFocus())) return;
  const u = (S.unread[m.ch] ??= { n: 0, m: 0 });
  u.n++;
  const pinged = c.kind === 'dm' || mentionsMe(m);
  if (pinged) u.m++;
  renderSide(); renderRail(); updateTitle();
  if (pinged && window.Notification?.permission === 'granted' && !document.hasFocus()) {
    const note = new Notification(`${nameOf(m.user)}${c.kind === 'dm' ? '' : ` · #${c.name}`}`, { body: m.text.slice(0, 140) || 'Вложение', icon: 'icon-192.png' });
    note.onclick = () => { window.focus(); if (c.guild !== S.guild) selectGuild(c.guild, c.id); else selectChannel(c.id); };
  }
}

function onDel(m) {
  const gone = new Set(m.ids);
  if (m.thread) { const p = S.msgs.find((x) => x.id === m.thread); if (p) p.n = Math.max(0, (p.n ?? 0) - m.ids.length); }
  S.msgs = S.msgs.filter((x) => !gone.has(x.id));
  S.tmsgs = S.tmsgs.filter((x) => !gone.has(x.id));
  if (gone.has(S.thread)) closeThread();
  rerender();
}

// ---- typing indicator ----
function onTyping({ ch, user }) {
  if (user === S.me.id) return;
  const m = S.typing.get(ch) ?? S.typing.set(ch, new Map()).get(ch);
  clearTimeout(m.get(user));
  m.set(user, setTimeout(() => stopTyping(ch, user), 5000));
  if (ch === S.ch) renderTyping();
}
function stopTyping(ch, user) {
  const m = S.typing.get(ch);
  if (!m?.has(user)) return;
  clearTimeout(m.get(user)); m.delete(user);
  if (ch === S.ch) renderTyping();
}
function renderTyping() {
  const names = [...(S.typing.get(S.ch)?.keys() ?? [])].map(nameOf);
  $('typing').textContent = !names.length ? '' : names.length === 1 ? `${names[0]} печатает…` : names.length === 2 ? `${names[0]} и ${names[1]} печатают…` : 'Несколько человек печатают…';
}

// ---- threads ----
function openThread(root) {
  S.thread = root.id; S.root = root; S.tmsgs = [];
  $('app').classList.add('thread-open'); $('thread').hidden = false;
  loading($('tmsgs')); send({ t: 'hist', ch: S.ch, thread: root.id }); $('ttext').focus();
}
function closeThread() { S.thread = 0; S.root = null; $('thread').hidden = true; $('app').classList.remove('thread-open'); }
$('t-close').onclick = closeThread;

// ---- composer: text, files, replies, emoji ----
const area = $('text');
const autosize = (a) => { a.style.height = 'auto'; a.style.height = `${Math.min(a.scrollHeight, 200)}px`; };

async function uploadFile(file) {
  if (file.size > 8 << 20) throw new Error(`«${file.name}» больше 8 МБ`);
  let r;
  try {
    r = await fetch(new URL(`upload?name=${encodeURIComponent(file.name)}`, location.href), { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': file.type || 'application/octet-stream' }, body: file });
  } catch { throw new Error(`Не удалось загрузить «${file.name}»`); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.e ?? `Не удалось загрузить «${file.name}»`);
  return j.id;
}
function addFiles(list) {
  for (const f of list) { if (f.size > 8 << 20) toast(`«${f.name}» больше 8 МБ`); else if (S.files.length < 10) S.files.push(f); }
  renderChips();
}
function renderChips() {
  $('chips').replaceChildren(...S.files.map((f, i) => h('span', { className: 'chip' }, `${f.name} · ${bytes(f.size)}`, btn('×', () => { S.files.splice(i, 1); renderChips(); }, 'mini', `Убрать ${f.name}`))));
}
function renderReply() {
  const bar = $('replybar');
  bar.hidden = !S.reply;
  bar.replaceChildren(...(S.reply ? [h('span', {}, 'Ответ для ', h('b', { textContent: nameOf(S.reply.user) })), btn('×', () => { S.reply = null; renderReply(); }, 'mini', 'Отменить ответ')] : []));
}

async function sendMain() {
  const text = area.value.trim();
  if ((!text && !S.files.length) || sending || !S.ch) return;
  sending = true; $('composer').classList.add('busy');
  try {
    const files = [];
    for (const f of S.files) files.push(await uploadFile(f));
    send({ t: 'msg', ch: S.ch, text, files, reply: S.reply?.id });
    area.value = ''; autosize(area); S.files = []; S.reply = null; renderChips(); renderReply();
  } catch (e) { toast(e.message); } finally { sending = false; $('composer').classList.remove('busy'); }
}
let typedAt = 0;
area.oninput = () => { autosize(area); if (area.value && Date.now() - typedAt > 3000) { typedAt = Date.now(); send({ t: 'typing', ch: S.ch }); } };
area.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMain(); } };
area.onpaste = (e) => { const fs = [...(e.clipboardData?.files ?? [])]; if (fs.length) { e.preventDefault(); addFiles(fs); } };
$('composer').onsubmit = (e) => { e.preventDefault(); sendMain(); };
$('b-attach').onclick = () => $('file').click();
$('file').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
$('b-emoji').onclick = (e) => openEmoji(e.currentTarget, (em) => { area.setRangeText(em, area.selectionStart, area.selectionEnd, 'end'); area.focus(); });
$('main').ondragover = (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); };
$('main').ondrop = (e) => { if (e.dataTransfer?.files.length && !$('composer').hidden) { e.preventDefault(); addFiles(e.dataTransfer.files); } };

$('ttext').onkeydown = (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  const text = $('ttext').value.trim();
  if (text) { send({ t: 'msg', ch: S.ch, text, thread: S.thread }); $('ttext').value = ''; }
};

// ---- voice ----
const call = createCall({
  send, tilesEl: $('tiles'), nameOf, notify: toast,
  onChange: () => { renderCall(); if (!call.state.ch && chan(S.ch)?.kind === 'voice') selectChannel(firstText(S.guild), true); },
  onSpeaking: (uid, on) => {
    call.state.speaking ??= new Set();
    if (on) call.state.speaking.add(uid); else call.state.speaking.delete(uid);
    for (const el of document.querySelectorAll(`.vm[data-uid="${uid}"]`)) el.classList.toggle('speaking', on);
  },
});
function joinVoice(id) {
  if (call.state.ch !== id) call.join(id, S.me.id, S.ice);
  selectChannel(id, true);
}
function renderCall() {
  const st = call.state;
  $('callinfo').hidden = !st.ch;
  if (st.ch) $('callname').textContent = `Голос: ${chan(st.ch)?.name ?? ''}`;
  $('c-cam').className = st.cam ? 'on' : ''; $('c-screen').className = st.screen ? 'on' : '';
  $('b-mic').className = st.mute || st.deaf ? 'off' : ''; $('b-deaf').className = st.deaf ? 'off' : '';
  $('b-mic').setAttribute('aria-pressed', String(!(st.mute || st.deaf))); $('b-deaf').setAttribute('aria-pressed', String(!st.deaf));
}
$('b-mic').onclick = () => call.toggleMute();
$('b-deaf').onclick = () => call.toggleDeaf();
$('c-cam').onclick = () => call.toggleCam();
$('c-screen').onclick = () => call.toggleScreen();
$('c-leave').onclick = () => call.leave();

connect();
