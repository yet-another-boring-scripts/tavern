'use strict';
const $ = (id) => document.getElementById(id);
const h = (tag, props = {}, ...kids) => { const e = document.createElement(tag); Object.assign(e, props); e.append(...kids); return e; };
const S = { me: null, users: new Map(), channels: [], online: new Set(), voice: {}, ch: 0, thread: 0, msgs: [], tmsgs: [], unread: new Set(), ice: [] };
const call = { ch: 0, mic: null, screen: null, peers: new Map(), tiles: new Map() };
let ws, token = localStorage.getItem('tavern-token'), mode = 'login';

const send = (o) => ws?.readyState === 1 && ws.send(JSON.stringify(o));
const nameOf = (id) => S.users.get(id)?.name ?? '?';
const chan = (id) => S.channels.find((c) => c.id === id);
const firstText = () => (S.channels.find((c) => c.kind === 'text') ?? S.channels[0]).id;
const loading = (box) => box.replaceChildren(h('div', { className: 'empty', textContent: 'Загрузка…' }));
const toast = (t) => { const el = $('toast'); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, 4500); };
const setStatus = (t) => { const el = $('status'); el.textContent = t; el.className = t ? '' : 'ok'; };
const fmt = (ts) => { const d = new Date(ts), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { day: '2-digit', month: '2-digit' })} ${t}`; };
const linkify = (t) => t.split(/(https?:\/\/[^\s<]+)/).map((s, i) => (i % 2 ? h('a', { href: s, textContent: s, target: '_blank', rel: 'noopener noreferrer' }) : s));

// ---- connection ----
function connect() {
  ws = new WebSocket(new URL('ws', location.href.replace(/^http/, 'ws')));
  ws.onopen = () => { if (token) send({ t: 'auth', token }); else showLogin(); };
  ws.onmessage = (e) => on(JSON.parse(e.data));
  ws.onclose = () => { leaveCall(false); setStatus('Нет связи с сервером, переподключаюсь…'); setTimeout(connect, 2000); };
}

function on(m) {
  switch (m.t) {
    case 'ready': {
      token = m.token; localStorage.setItem('tavern-token', token);
      S.me = m.me; S.ice = m.ice; S.users = new Map(m.users.map((u) => [u.id, u]));
      S.channels = m.channels; S.online = new Set(m.online); S.voice = m.voice;
      $('login').hidden = true; $('app').hidden = false; $('me-name').textContent = m.me.name; setStatus('');
      $('l-pass').value = '';
      selectChannel(chan(S.ch)?.kind === 'text' ? S.ch : firstText(), true);
      break;
    }
    case 'autherr':
      if (token) { token = null; localStorage.removeItem('tavern-token'); }
      showLogin(m.e); break;
    case 'err': toast(m.e); break;
    case 'user': S.users.set(m.u.id, m.u); renderChannels(); break;
    case 'online': m.on ? S.online.add(m.id) : S.online.delete(m.id); break;
    case 'ch': S.channels.push(m.c); renderChannels(); break;
    case 'hist':
      if (m.thread && m.thread === S.thread) { S.tmsgs = m.rows; renderThread(); }
      else if (!m.thread && m.ch === S.ch) { S.msgs = m.rows; renderMsgs(); }
      break;
    case 'msg': onMsg(m); break;
    case 'voice': onVoice(m); break;
    case 'vpeers': m.peers.forEach(makePeer); break;
    case 'vkick': leaveCall(false); toast('Вы зашли в звонок с другого устройства'); break;
    case 'sig': onSig(m.from, m.d); break;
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

// ---- channels and messages ----
function renderChannels() {
  const nav = $('chans'); nav.replaceChildren();
  for (const [kind, title] of [['text', 'Текстовые'], ['voice', 'Голосовые']]) {
    nav.append(h('div', { className: 'group' }, title, h('button', { textContent: '+', title: 'Создать канал', 'aria-label': `Создать канал: ${title}`, onclick: () => openMk(kind) })));
    for (const c of S.channels.filter((x) => x.kind === kind)) {
      nav.append(h('button', { className: `ch${c.id === S.ch ? ' on' : ''}${S.unread.has(c.id) ? ' unread' : ''}`, textContent: `${kind === 'text' ? '#' : '🔊'} ${c.name}`, onclick: () => (kind === 'voice' ? joinCall(c.id) : selectChannel(c.id)) }));
      for (const id of S.voice[c.id] ?? []) nav.append(h('div', { className: 'vm', textContent: nameOf(id) }));
    }
  }
}

function selectChannel(id, force) {
  if (id === S.ch && !force) return;
  S.ch = id; S.unread.delete(id); closeThread(); S.msgs = [];
  const c = chan(id), voice = c.kind === 'voice';
  $('title').textContent = `${voice ? '🔊' : '#'} ${c.name}`;
  $('msgs').hidden = $('composer').hidden = voice; $('call').hidden = !voice;
  renderChannels();
  if (!voice) { loading($('msgs')); send({ t: 'hist', ch: id }); $('text').focus(); }
}

function msgEl(m, inThread) {
  const d = h('div', { className: 'msg' },
    h('div', { className: 'meta' }, h('b', { textContent: nameOf(m.user) }), h('time', { textContent: fmt(m.ts) })),
    h('div', { className: 'text' }, ...linkify(m.text)));
  if (!inThread) d.append(h('button', { className: 'link', textContent: m.n ? `Ветка: ${m.n}` : 'Ответить в ветке', onclick: () => openThread(m) }));
  return d;
}
function fill(box, list, inThread, empty) {
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren(...(list.length ? list.map((m) => msgEl(m, inThread)) : [h('div', { className: 'empty', textContent: empty })]));
  if (stick) box.scrollTop = box.scrollHeight;
}
const renderMsgs = () => fill($('msgs'), S.msgs, false, 'Пока пусто. Напишите первым.');
const renderThread = () => fill($('tmsgs'), S.tmsgs, true, 'Ответов пока нет.');

function onMsg({ m, n }) {
  if (m.ch === S.ch && !m.thread) { S.msgs.push({ ...m, n: 0 }); renderMsgs(); }
  else if (m.ch === S.ch && m.thread) {
    const p = S.msgs.find((x) => x.id === m.thread);
    if (p) { p.n = n; renderMsgs(); }
    if (m.thread === S.thread) { S.tmsgs.push(m); renderThread(); }
  } else if (!m.thread && m.user !== S.me.id) { S.unread.add(m.ch); renderChannels(); }
}

function openThread(root) {
  S.thread = root.id; S.tmsgs = [];
  $('thread').hidden = false; loading($('tmsgs')); send({ t: 'hist', ch: S.ch, thread: root.id }); $('ttext').focus();
}
function closeThread() { S.thread = 0; $('thread').hidden = true; }
$('t-close').onclick = closeThread;

function composer(form, area, extra) {
  const go = () => { const text = area.value.trim(); if (text) { send({ t: 'msg', ch: S.ch, text, ...extra() }); area.value = ''; } };
  area.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); go(); } };
  form.onsubmit = (e) => { e.preventDefault(); go(); };
}
composer($('composer'), $('text'), () => ({}));
composer($('tcomposer'), $('ttext'), () => ({ thread: S.thread }));

function openMk(kind) { $('mk').returnValue = ''; $('mk-kind').value = kind; $('mk-name').value = ''; $('mk').showModal(); $('mk-name').focus(); }
$('mk').onclose = () => { if ($('mk').returnValue === 'ok') send({ t: 'mkch', name: $('mk-name').value, kind: $('mk-kind').value }); };

// ---- voice and screen sharing (WebRTC mesh, "perfect negotiation") ----
async function joinCall(ch) {
  if (call.ch === ch) return selectChannel(ch, true);
  leaveCall();
  if (navigator.mediaDevices?.getUserMedia) {
    try { call.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { toast('Нет доступа к микрофону: вы будете только слушать'); }
  } else toast('Микрофон доступен только по HTTPS: вы будете только слушать');
  call.ch = ch;
  send({ t: 'vjoin', ch });
  $('callinfo').hidden = false; $('callname').textContent = `В звонке: ${chan(ch).name}`;
  setCallButtons(); selectChannel(ch, true);
}

function leaveCall(notify = true) {
  if (notify && call.ch) send({ t: 'vleave' });
  stopScreen();
  call.mic?.getTracks().forEach((t) => t.stop()); call.mic = null;
  for (const id of [...call.peers.keys()]) dropPeer(id);
  call.ch = 0; $('callinfo').hidden = true;
}

function setCallButtons() {
  const off = !call.mic || !call.mic.getAudioTracks().some((t) => t.enabled);
  $('b-mic').className = off ? 'off' : ''; $('b-mic').textContent = off ? 'Микрофон выкл.' : 'Микрофон';
  $('b-screen').className = call.screen ? 'on' : ''; $('b-screen').textContent = call.screen ? 'Остановить показ' : 'Экран';
}
$('b-mic').onclick = () => { call.mic?.getAudioTracks().forEach((t) => { t.enabled = !t.enabled; }); setCallButtons(); };
$('b-screen').onclick = () => (call.screen ? stopScreen() : startScreen());
$('b-leave').onclick = () => { leaveCall(); if (chan(S.ch)?.kind === 'voice') selectChannel(firstText()); };

function onVoice({ ch, users }) {
  if (users.length) S.voice[ch] = users; else delete S.voice[ch];
  renderChannels();
  if (ch === call.ch) for (const id of [...call.peers.keys()]) if (!users.includes(id)) dropPeer(id);
}

function makePeer(id) {
  const pc = new RTCPeerConnection({ iceServers: S.ice });
  const p = { pc, polite: S.me.id < id, making: false, ignore: false, senders: [] };
  call.peers.set(id, p);
  if (call.mic) call.mic.getTracks().forEach((t) => pc.addTrack(t, call.mic));
  else pc.addTransceiver('audio', { direction: 'recvonly' }); // listener without a mic still needs an m-line to get audio
  if (call.screen) call.screen.getTracks().forEach((t) => p.senders.push(pc.addTrack(t, call.screen)));
  pc.onnegotiationneeded = async () => {
    try { p.making = true; await pc.setLocalDescription(); send({ t: 'sig', to: id, d: { sdp: pc.localDescription } }); }
    catch (e) { console.warn(e); } finally { p.making = false; }
  };
  pc.onicecandidate = ({ candidate }) => { if (candidate) send({ t: 'sig', to: id, d: { ice: candidate } }); };
  pc.ontrack = ({ streams: [st] }) => { if (st) addTile(st.id, id, st); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') pc.restartIce(); };
  return p;
}

async function onSig(from, d) {
  if (!call.ch) return;
  const p = call.peers.get(from) ?? makePeer(from), { pc } = p;
  try {
    if (d.sdp) {
      p.ignore = !p.polite && d.sdp.type === 'offer' && (p.making || pc.signalingState !== 'stable');
      if (p.ignore) return;
      await pc.setRemoteDescription(d.sdp);
      if (d.sdp.type === 'offer') { await pc.setLocalDescription(); send({ t: 'sig', to: from, d: { sdp: pc.localDescription } }); }
    } else if (d.ice) {
      try { await pc.addIceCandidate(d.ice); } catch (e) { if (!p.ignore) throw e; }
    }
  } catch (e) { console.warn(e); }
}

function dropPeer(id) {
  call.peers.get(id)?.pc.close(); call.peers.delete(id);
  for (const [sid, t] of call.tiles) if (t.owner === id) removeTile(sid);
}

function addTile(sid, owner, st, label, local) {
  let t = call.tiles.get(sid);
  if (!t) {
    const video = h('video', { autoplay: true, playsInline: true, muted: !!local, srcObject: st });
    t = { owner, el: h('div', { className: 'tile', onclick: () => t.el.requestFullscreen?.() }, video, h('div', { className: 'avatar', textContent: nameOf(owner)[0]?.toUpperCase() ?? '?' }), h('div', { className: 'label', textContent: label ?? nameOf(owner) })) };
    call.tiles.set(sid, t); $('tiles').append(t.el);
    st.onremovetrack = () => { if (!st.getTracks().length) removeTile(sid); else addTile(sid, owner, st); };
  }
  t.el.classList.toggle('audio', !st.getVideoTracks().length); // audio-only stream (a mic): show an avatar instead of a black box
}
function removeTile(sid) { call.tiles.get(sid)?.el.remove(); call.tiles.delete(sid); }

async function startScreen() {
  if (!call.ch) return;
  try { call.screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true }); }
  catch { return toast('Показ экрана не запущен (нужен HTTPS и разрешение браузера)'); }
  call.screen.getVideoTracks()[0].onended = stopScreen;
  for (const p of call.peers.values()) call.screen.getTracks().forEach((t) => p.senders.push(p.pc.addTrack(t, call.screen)));
  addTile(call.screen.id, S.me.id, call.screen, 'Ваш экран', true);
  setCallButtons();
}
function stopScreen() {
  if (!call.screen) return;
  const sid = call.screen.id;
  call.screen.getTracks().forEach((t) => t.stop());
  for (const p of call.peers.values()) { p.senders.forEach((s) => p.pc.removeTrack(s)); p.senders = []; }
  call.screen = null; removeTile(sid); setCallButtons();
}

connect();
