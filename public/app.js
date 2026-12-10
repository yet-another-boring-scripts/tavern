import { $, h } from './dom.js';
import { renderMd } from './md.js';
import { createCall } from './call.js';
import {
  S, conn, hooks, send, user, nameOf, chan, guild, can, P, ROLE, STATUS, firstText, isDm, memberOf, reindex, muted, chanTitle, roleColor, presenceOf, mentionsMe, mdCtx, fmt, hhmm, bytes, fileUrl,
  prefs, savePrefs, toast, btn, ibtn, icon, setIcon, slider, badge, avatar, avatarOf, withDot, iconEl, paintName, uploadFile, closePop, openPop, openEmoji, contextMenu, popAt, menuItems,
} from './state.js';
import { openSettings, openServerSettings, openChannelSettings, openGroupDialog, renderFriends, profileCard, statusMenu, showPanel, hidePanel, onFound, onPins, onWebhooks, pendingFriends, refreshLive } from './dialogs.js';

const last = JSON.parse(localStorage.getItem('tavern-last') ?? '{}'); // remembers the open guild/channel across restarts
const saveLast = () => localStorage.setItem('tavern-last', JSON.stringify(last));
let mode = 'login', sending = false;
const JUMBO = /^(?:\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*\s*){1,5}$/u;

const setStatus = (t) => { $('status').textContent = t; $('status').className = t ? '' : 'ok'; };
const loading = (box) => box.replaceChildren(h('div', { className: 'empty', textContent: 'Загрузка…' }));
const toggleMute = (kind, id) => send({ t: 'mute', kind, id, on: !(kind === 'guild' ? S.mutes.guilds : S.mutes.chans).includes(id) });

// ---- connection ----
function connect() {
  const ws = conn.ws = new WebSocket(new URL('ws', location.href.replace(/^http/, 'ws')));
  ws.onopen = () => { idle = false; if (conn.token) send({ t: 'auth', token: conn.token }); else showLogin(); };
  ws.onmessage = (e) => on(JSON.parse(e.data));
  ws.onclose = () => { call.leave(false); setStatus('Нет связи с сервером, переподключаюсь…'); setTimeout(connect, 2000); };
}

function apply(m) {
  Object.assign(S, { me: m.me, pref: m.pref, ice: m.ice, guilds: m.guilds, channels: m.channels, members: m.members, roles: m.roles, friends: m.friends, voice: m.voice, unread: m.unread, mutes: m.mutes });
  for (const u of m.users) S.users.set(u.id, u);
  S.presence = new Map(Object.entries(m.presence).map(([id, st]) => [Number(id), st]));
  reindex();
}
const merge = (users) => { for (const u of users ?? []) S.users.set(u.id, u); };

function renderAll() {
  renderRail(); renderSide(); renderMembers(); renderTitle(); renderMe(); updateTitle();
  if (S.ch) renderMsgs(); else if (!S.guild) renderFriends($('friends'));
}

function on(m) {
  switch (m.t) {
    case 'ready': {
      conn.token = m.token; localStorage.setItem('tavern-token', conn.token);
      apply(m);
      $('login').hidden = true; $('app').hidden = false; setStatus('');
      const code = /#join=([0-9a-f]+)/.exec(location.hash)?.[1];
      if (code) { history.replaceState(null, '', location.pathname + location.search); S.joining = true; send({ t: 'gjoin', code }); }
      const cur = last.cur;
      selectGuild(cur && (cur.guild === 0 || guild(cur.guild)) ? cur.guild : (S.guilds[0]?.id ?? 0), cur?.ch);
      renderMe(); renderCall();
      if (prefs.notify && window.Notification?.permission === 'default') Notification.requestPermission();
      break;
    }
    case 'sync': {
      const known = new Set(S.guilds.map((g) => g.id));
      apply(m);
      const fresh = S.joining && S.guilds.find((g) => !known.has(g.id));
      if (fresh) { S.joining = false; selectGuild(fresh.id); }
      if (S.guild && !guild(S.guild)) return selectGuild(S.guilds[0]?.id ?? 0);
      if (S.ch && !chan(S.ch)) selectChannel(S.guild ? firstText(S.guild) : 0, true);
      renderAll(); refreshLive();
      break;
    }
    case 'autherr':
      if (conn.token) { conn.token = null; localStorage.removeItem('tavern-token'); }
      showLogin(m.e); break;
    case 'err': S.joining = false; toast(m.e); break;
    case 'toast': toast(m.e); break;
    case 'presence': if (m.s === 'offline') S.presence.delete(m.id); else S.presence.set(m.id, m.s); renderMembers(); renderSide(); renderMe(); if (!S.guild && !S.ch) renderFriends($('friends')); break;
    case 'user': S.users.set(m.u.id, m.u); if (m.u.id === S.me.id) S.me = m.u; renderAll(); refreshLive(); break;
    case 'pref': S.pref = m.pref; renderMe(); break;
    case 'friend': {
      S.users.set(m.u.id, m.u);
      S.friends = S.friends.filter((f) => f.user !== m.u.id);
      if (m.state) S.friends.push({ user: m.u.id, state: m.state });
      renderRail(); renderSide(); if (!S.guild && !S.ch) renderFriends($('friends'));
      break;
    }
    case 'member':
      S.users.set(m.user.id, m.user);
      S.members = S.members.filter((x) => !(x.guild === m.guild && x.user === m.user.id)).concat({ guild: m.guild, user: m.user.id, role: m.role, roles: [] });
      reindex(); renderMembers(); break;
    case 'memberleft': S.members = S.members.filter((x) => !(x.guild === m.guild && x.user === m.user)); reindex(); renderMembers(); break;
    case 'ch': S.channels.push(m.c); renderSide(); break;
    case 'chdel':
      S.channels = S.channels.filter((c) => c.id !== m.ch);
      if (S.ch === m.ch) selectChannel(firstText(S.guild), true); else renderSide();
      break;
    case 'opened': selectGuild(0, m.ch); break;
    case 'hist': onHist(m); break;
    case 'msg': merge([m.u]); onMsg(m); break;
    case 'edit': patch(m.id, (x) => { x.text = m.text; x.edited = m.edited; }); break;
    case 'del': onDel(m); break;
    case 'pin': patch(m.id, (x) => { x.pinned = m.on ? 1 : 0; }); if (S.panel === 'pins') send({ t: 'pins', ch: S.ch }); break;
    case 'react': patch(m.id, (x) => {
      const list = (x.rx[m.emoji] ??= []).filter((u) => u !== m.user);
      if (m.on) list.push(m.user);
      if (list.length) x.rx[m.emoji] = list; else delete x.rx[m.emoji];
    }); break;
    case 'typing': onTyping(m); break;
    case 'found': merge(m.users); onFound(m); break;
    case 'pins': merge(m.users); onPins(m); break;
    case 'webhooks': onWebhooks(m); break;
    case 'voice':
      if (m.users.length) S.voice[m.ch] = m.users; else delete S.voice[m.ch];
      call.onVoice(m.ch, m.users); renderSide(); break;
    case 'ring': ring(m); break;
    case 'vpeers': call.state.ice = m.ice ?? call.state.ice; call.onPeers(m.peers); break;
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
const logout = () => { send({ t: 'logout', token: conn.token }); localStorage.removeItem('tavern-token'); location.reload(); };

// ---- navigation ----
function selectGuild(g, ch) {
  S.guild = g;
  const list = S.channels.filter((c) => (g ? c.guild === g && c.kind === 'text' : isDm(c)));
  const want = list.find((c) => c.id === ch) ?? (g ? list.find((c) => c.id === last[g]) ?? list[0] : null); // home opens the friends list unless a DM is asked for
  renderRail(); renderMembers();
  selectChannel(want?.id ?? 0, true);
}
hooks.openChannel = (g, ch) => { if (g !== S.guild) selectGuild(g, ch); else selectChannel(ch); };

function selectChannel(id, force, around = 0) {
  if (id === S.ch && !force) return;
  Object.assign(S, { ch: id, msgs: [], more: false, newer: false, loadingMore: false, stick: true, reply: null, editing: 0, files: [], jump: around });
  closeThread();
  if (!around) hidePanel();
  const c = chan(id);
  if (c) last[S.guild] = id;
  last.cur = { guild: S.guild, ch: id }; saveLast();
  layout(); renderTitle(); renderSide(); renderTyping(); renderReply(); renderChips();
  const text = c && c.kind !== 'voice';
  if (!c) {
    if (S.guild) $('msgs').replaceChildren(h('div', { className: 'empty', textContent: 'На сервере пока нет текстовых каналов.' }));
    else renderFriends($('friends'));
  } else if (text) { loading($('msgs')); send({ t: 'hist', ch: id, around: around || undefined }); markRead(); $('text').focus(); }
  updateTitle();
}

function layout() {
  const c = chan(S.ch), voice = c?.kind === 'voice', text = !!c && !voice, friendsView = !S.guild && !c;
  const inCall = !!call.state.ch && call.state.ch === S.ch;
  $('friends').hidden = !friendsView;
  $('composer').hidden = $('typing').hidden = !text;
  $('msgs').hidden = voice || friendsView;
  $('call').hidden = !(voice || (text && inCall));
  $('main').classList.toggle('inline-call', text && inCall);
  $('jump').hidden = !(text && S.newer);
}

function jumpTo(chId, id) {
  const c = chan(chId);
  if (!c) return;
  if (c.guild !== S.guild) { S.guild = c.guild; renderRail(); renderMembers(); selectChannel(chId, true, id); } else if (S.ch !== chId) selectChannel(chId, true, id);
  else { S.jump = id; send({ t: 'hist', ch: chId, around: id }); }
}
hooks.jumpTo = jumpTo;
$('jump').onclick = () => selectChannel(S.ch, true);

function markRead() {
  const c = chan(S.ch);
  if (!c || c.kind === 'voice') return;
  if (S.unread[S.ch]) { delete S.unread[S.ch]; renderSide(); renderRail(); updateTitle(); }
  send({ t: 'read', ch: S.ch });
}
window.addEventListener('focus', markRead);

function updateTitle() {
  const n = S.channels.filter((c) => !muted(c)).reduce((a, c) => a + (S.unread[c.id]?.m ?? 0), 0) + pendingFriends();
  document.title = n ? `(${n}) Tavern` : 'Tavern';
}

// ---- rendering: rail, sidebar, title, members ----
const unreadSum = (pred) => S.channels.filter((c) => pred(c) && !muted(c)).reduce((a, c) => { const u = S.unread[c.id]; return { n: a.n + (u?.n ?? 0), m: a.m + (u?.m ?? 0) }; }, { n: 0, m: 0 });

function railBtn(title, content, on, click, u, extra = '') {
  return h('button', { className: `rail-btn${on ? ' on' : ''}${u?.n && !u.m ? ' dot' : ''}${extra}`, title, 'aria-label': title, onclick: click }, content, u?.m ? badge(u.m) : '');
}
function renderRail() {
  const home = unreadSum((c) => isDm(c));
  home.m += pendingFriends();
  const rail = $('rail');
  rail.replaceChildren(
    railBtn('Личные сообщения', h('img', { src: 'icon-192.png', alt: '' }), S.guild === 0, () => selectGuild(0), home, ' home'),
    h('hr'),
    ...S.guilds.map((g) => {
      const b = railBtn(g.name, iconEl(g), S.guild === g.id, () => selectGuild(g.id), unreadSum((c) => c.guild === g.id), S.mutes.guilds.includes(g.id) ? ' muted' : '');
      contextMenu(b, () => guildItems(g));
      return b;
    }),
    railBtn('Создать или найти сервер', icon('plus'), false, () => $('gd').showModal()),
  );
}

function guildItems(g) {
  return [
    g.perms & P.SERVER ? ['Пригласить людей', () => invite(g)] : null,
    g.perms & (P.SERVER | P.ROLES) ? ['Настройки сервера', () => openServerSettings(g.id)] : null,
    g.perms & P.CHANNELS ? ['Создать канал', () => openMk('', g.id)] : null,
    ['Отметить прочитанным', () => send({ t: 'readall', guild: g.id })],
    [S.mutes.guilds.includes(g.id) ? 'Включить уведомления' : 'Отключить уведомления', () => toggleMute('guild', g.id)],
    g.role !== 'owner' ? ['Покинуть сервер', () => { if (confirm(`Покинуть сервер «${g.name}»?`)) send({ t: 'gleave', guild: g.id }); }, 'danger'] : null,
  ];
}
function invite(g) { $('inv-code').value = g.invite; $('inv-link').value = `${location.origin}${location.pathname}#join=${g.invite}`; $('inv').showModal(); }

function chanItems(c) {
  return [
    ['Отметить прочитанным', () => send({ t: 'read', ch: c.id }) || (delete S.unread[c.id], renderSide(), renderRail(), updateTitle())],
    [muted(c) && S.mutes.chans.includes(c.id) ? 'Включить уведомления' : 'Отключить уведомления', () => toggleMute('chan', c.id)],
    c.guild && can(c.guild, P.CHANNELS) ? ['Настройки канала', () => openChannelSettings(c.id)] : null,
    c.kind === 'gdm' ? ['Покинуть группу', () => { if (confirm('Покинуть этот чат?')) send({ t: 'gdmleave', ch: c.id }); }, 'danger'] : null,
  ];
}

function renderSide() {
  const head = $('side-head'), box = $('chans');
  const keep = box.scrollTop;
  box.replaceChildren();
  if (!S.guild) {
    head.replaceChildren(h('span', { textContent: 'Личные сообщения' }));
    box.append(h('button', { className: `ch friends${!S.ch ? ' on' : ''}`, onclick: () => selectChannel(0, true) }, icon('users', 'hash'), 'Друзья', badge(pendingFriends())));
    box.append(h('div', { className: 'group' }, h('span', { textContent: 'Личные сообщения' }), ibtn('plus', openGroupDialog, 'Создать группу', 'mini')));
    for (const c of S.channels.filter(isDm)) {
      const dm = c.kind === 'dm', u = S.unread[c.id];
      const row = h('button', { className: `ch dm${c.id === S.ch ? ' on' : ''}${u && !muted(c) ? ' unread' : ''}${muted(c) ? ' muted' : ''}`, onclick: () => selectChannel(c.id) },
        dm ? withDot(c.peer) : h('span', { className: 'avatar sm group' }, icon('users')),
        h('span', { className: 'cname' }, chanTitle(c), dm && user(c.peer)?.custom ? h('small', { textContent: user(c.peer).custom }) : ''), muted(c) ? '' : badge(u?.m));
      contextMenu(row, () => chanItems(c));
      box.append(row);
    }
    box.scrollTop = keep;
    return;
  }
  const g = guild(S.guild);
  head.replaceChildren(h('button', { className: 'guild-btn', onclick: (e) => openPop(e.currentTarget, menuItems(guildItems(g))) }, h('span', { textContent: g.name }), icon('chevron-down')));
  const chans = S.channels.filter((c) => c.guild === S.guild);
  for (const cat of [...new Set(chans.map((c) => c.cat))]) {
    box.append(h('div', { className: 'group' }, h('span', { textContent: cat }), can(S.guild, P.CHANNELS) ? ibtn('plus', () => openMk(cat, S.guild), `Создать канал в «${cat}»`, 'mini') : ''));
    for (const c of chans.filter((x) => x.cat === cat)) {
      const u = S.unread[c.id], mt = muted(c);
      const row = h('div', { className: `chrow${c.id === S.ch ? ' on' : ''}${u && !mt ? ' unread' : ''}${mt ? ' muted' : ''}`, title: c.topic || '' },
        h('button', { className: 'ch', onclick: () => (c.kind === 'voice' ? joinVoice(c.id) : selectChannel(c.id)) }, icon(c.kind === 'voice' ? 'volume-2' : 'hash', 'hash'), h('span', { className: 'cname', textContent: c.name }), mt ? '' : badge(u?.m)),
        can(S.guild, P.CHANNELS) ? ibtn('settings', () => openChannelSettings(c.id), `Настройки канала ${c.name}`, 'mini cfg') : '');
      contextMenu(row, () => chanItems(c));
      box.append(row);
      if (c.kind === 'voice') for (const v of S.voice[c.id] ?? []) {
        const vm = h('button', { className: `vm${call.state.speaking?.has(v.id) ? ' speaking' : ''}`, 'data-uid': v.id, onclick: (e) => v.id !== S.me.id && volumePop(e.currentTarget, v.id) },
          avatarOf(v.id, 'sm'), h('span', { textContent: nameOf(v.id) }), v.deaf ? Object.assign(icon('headphone-off', 'state'), { title: 'Звук отключён' }) : v.mute ? Object.assign(icon('mic-off', 'state'), { title: 'Микрофон выключен' }) : '');
        box.append(vm);
      }
    }
  }
  box.scrollTop = keep;
}

function volumePop(anchor, uid) {
  openPop(anchor, [h('div', { className: 'prof' }, avatarOf(uid), h('b', { textContent: nameOf(uid) })),
    h('div', { className: 'pad' }, slider('Громкость', Math.round((prefs.vol[uid] ?? 1) * 100), 100, (v) => { prefs.vol[uid] = v; savePrefs(); call.refreshOutput(); }))]);
}
// the call volume button: microphone and master volume without opening the settings
function callVolumePop(anchor) {
  openPop(anchor, [h('div', { className: 'pad' },
    slider('Громкость микрофона', Math.round(prefs.micVol * 100), 200, (v) => { prefs.micVol = v; savePrefs(); call.refreshMic(); }),
    slider('Громкость звонков', Math.round(prefs.outVol * 100), 100, (v) => { prefs.outVol = v; savePrefs(); call.refreshOutput(); })),
  btn('Все настройки звука', () => { closePop(); openSettings({ logout, tab: 'Голос' }); }, 'link')]);
}

function renderTitle() {
  const c = chan(S.ch), voice = c?.kind === 'voice', inCall = !!c && call.state.ch === c.id;
  $('title-text').replaceChildren(...(!c ? (S.guild ? [] : [icon('users'), 'Друзья']) : isDm(c) ? [icon('at-sign'), chanTitle(c)] : [icon(voice ? 'volume-2' : 'hash'), c.name]));
  $('topic').textContent = c?.topic ?? '';
  $('b-call').hidden = !isDm(c); setIcon($('b-call').firstElementChild, inCall ? 'phone-off' : 'phone'); $('b-call').title = inCall ? 'Выйти из звонка' : 'Позвонить';
  $('b-gdm').hidden = c?.kind !== 'gdm';
  $('b-pins').hidden = $('search-box').hidden = !c || voice;
  $('b-members').hidden = !S.guild;
  $('b-members').setAttribute('aria-pressed', String(S.showMembers));
}
$('b-members').onclick = () => { S.showMembers = !S.showMembers; localStorage.setItem('tavern-members', S.showMembers ? '1' : '0'); renderMembers(); renderTitle(); };
$('b-call').onclick = () => { const c = chan(S.ch); if (call.state.ch === c.id) call.leave(); else joinVoice(c.id); };
$('b-gdm').onclick = (e) => openGroupDialog(S.ch, e);
$('b-pins').onclick = () => { if (S.panel === 'pins') hidePanel(); else { showPanel('pins', 'Закреплённые', h('div', { className: 'empty', textContent: 'Загрузка…' })); send({ t: 'pins', ch: S.ch }); } };
$('p-close').onclick = hidePanel;
$('search').onkeydown = (e) => {
  if (e.key !== 'Enter' || !$('search').value.trim()) return;
  showPanel('search', `Поиск: ${$('search').value.trim()}`, h('div', { className: 'empty', textContent: 'Ищу…' }));
  send({ t: 'search', q: $('search').value.trim(), guild: S.guild });
};

function renderMe() {
  if (!S.me) return;
  $('me-av').replaceChildren(withDot(S.me.id, 'sm'));
  $('me-name').textContent = S.me.name;
  $('me-status').textContent = S.me.custom || STATUS[S.pref];
}
$('me-card').onclick = (e) => statusMenu(e.currentTarget);
$('b-settings').onclick = () => openSettings({ logout });

function renderMembers() {
  const box = $('members');
  $('app').classList.toggle('no-members', !S.guild || !S.showMembers);
  box.replaceChildren();
  if (!S.guild) return;
  const rank = { owner: 0, admin: 1, member: 2 };
  const ms = S.members.filter((m) => m.guild === S.guild).map((m) => ({ ...m, name: nameOf(m.user), st: presenceOf(m.user) }))
    .sort((a, b) => rank[a.role] - rank[b.role] || a.name.localeCompare(b.name));
  const used = new Set(), groups = [];
  for (const r of S.roles.filter((x) => x.guild === S.guild && x.hoist)) {
    const list = ms.filter((m) => m.st !== 'off' && !used.has(m.user) && m.roles.includes(r.id));
    list.forEach((m) => used.add(m.user));
    groups.push([r.name, list]);
  }
  groups.push(['В сети', ms.filter((m) => m.st !== 'off' && !used.has(m.user))], ['Не в сети', ms.filter((m) => m.st === 'off')]);
  for (const [title, list] of groups) {
    if (!list.length) continue;
    box.append(h('div', { className: 'group' }, `${title} — ${list.length}`));
    for (const m of list) {
      const u = user(m.user);
      box.append(h('button', { className: `member${m.st === 'off' ? ' off' : ''}`, onclick: (e) => profileCard(m.user, e.currentTarget) },
        withDot(m.user), h('span', { className: 'mtext' }, paintName(h('span', { className: 'mname', textContent: m.name }), m.user, S.guild), u?.custom ? h('small', { textContent: u.custom }) : ''),
        u?.bot ? h('span', { className: 'bot-tag', textContent: 'БОТ' }) : m.role === 'member' ? '' : h('span', { className: 'role', textContent: ROLE[m.role], title: ROLE[m.role] })));
    }
  }
}
hooks.profile = profileCard;
hooks.refreshOutput = () => call.refreshOutput();
hooks.refreshMic = () => call.refreshMic();

// ---- dialogs: servers, channels, invite ----
$('g-close').onclick = () => $('gd').close();
$('g-create').onsubmit = (e) => { e.preventDefault(); S.joining = true; send({ t: 'gcreate', name: $('g-name').value }); $('g-name').value = ''; $('gd').close(); };
$('g-join').onsubmit = (e) => { e.preventDefault(); S.joining = true; send({ t: 'gjoin', code: $('g-code').value.replace(/^.*join=/, '') }); $('g-code').value = ''; $('gd').close(); };
function openMk(cat = '', gid = S.guild) { $('mk').returnValue = ''; $('mk').dataset.guild = gid; $('mk-name').value = ''; $('mk-cat').value = cat; $('mk').showModal(); $('mk-name').focus(); }
$('mk').onclose = () => { if ($('mk').returnValue === 'ok') send({ t: 'mkch', guild: Number($('mk').dataset.guild), name: $('mk-name').value, kind: $('mk-kind').value, cat: $('mk-cat').value }); };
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
  const url = fileUrl(f.id, f.name);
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
  const c = chan(m.ch), gid = c?.guild ?? 0, u = user(m.user);
  const body = h('div', { className: 'body' });
  if (m.ref) body.append(h('button', { className: 'ref', title: 'Перейти к сообщению', onclick: () => jumpTo(m.ch, m.ref.id) }, icon('corner-up-right'), h('b', { textContent: nameOf(m.ref.user) }), ` ${m.ref.text}`));
  if (!grouped) body.append(h('div', { className: 'head' },
    paintName(h('b', { className: 'who', textContent: nameOf(m.user), onclick: (e) => profileCard(m.user, e.currentTarget) }), m.user, gid),
    u?.bot ? h('span', { className: 'bot-tag', textContent: 'БОТ' }) : '', h('time', { textContent: fmt(m.ts) }), m.pinned ? icon('pin', 'pinned') : ''));
  if (S.editing === m.id) body.append(editBox(m));
  else if (m.text) body.append(h('div', { className: `text${JUMBO.test(m.text) ? ' jumbo' : ''}` }, renderMd(m.text, mdCtx), m.edited ? h('span', { className: 'edited', textContent: ' (изменено)', title: fmt(m.edited) }) : ''));
  for (const f of m.files ?? []) body.append(fileEl(f));
  const rx = Object.entries(m.rx ?? {});
  if (rx.length) body.append(h('div', { className: 'rx' }, ...rx.map(([e, users]) => h('button', { className: `pill${users.includes(S.me.id) ? ' mine' : ''}`, title: users.map(nameOf).join(', '), textContent: `${e} ${users.length}`, onclick: () => send({ t: 'react', id: m.id, emoji: e }) }))));
  if (!inThread && m.n) body.append(h('button', { type: 'button', className: 'thread-link', onclick: () => openThread(m) }, icon('messages-square'), `${m.n} ${m.n === 1 ? 'ответ' : 'ответов'} в ветке`));
  const canPin = c && (!gid || can(gid, P.MESSAGES));
  const tools = h('div', { className: 'tools' },
    ibtn('smile-plus', (e) => openEmoji(e.currentTarget, (em) => send({ t: 'react', id: m.id, emoji: em })), 'Добавить реакцию'),
    inThread ? '' : ibtn('reply', () => { S.reply = m; renderReply(); $('text').focus(); }, 'Ответить'),
    inThread ? '' : ibtn('messages-square', () => openThread(m), 'Ветка'),
    canPin ? ibtn(m.pinned ? 'pin-off' : 'pin', () => send({ t: 'pin', id: m.id, on: !m.pinned }), m.pinned ? 'Открепить' : 'Закрепить') : '',
    m.user === S.me.id ? ibtn('pencil', () => { S.editing = m.id; rerender(); }, 'Изменить') : '',
    m.user === S.me.id || (gid && can(gid, P.MESSAGES)) ? ibtn('trash-2', () => { if (confirm('Удалить сообщение?')) send({ t: 'del', id: m.id }); }, 'Удалить', 'danger') : '');
  return h('div', { className: `msg${grouped ? ' grouped' : ''}${mentionsMe(m) ? ' mention' : ''}${m.pinned ? ' pin' : ''}`, 'data-id': m.id },
    grouped ? h('time', { className: 'gutter', textContent: hhmm(m.ts) }) : h('span', { className: 'gutter' }, avatarOf(m.user)), body, tools);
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
  box.replaceChildren(...(S.msgs.length ? msgNodes(S.msgs, false) : [h('div', { className: 'empty', textContent: isDm(chan(S.ch)) ? 'Это начало вашей переписки.' : 'Здесь пока тихо. Напишите первым.' })]));
  if (stick) box.scrollTop = box.scrollHeight;
}
function renderThread() {
  const box = $('tmsgs'), root = findMsg(S.thread) ?? S.root, stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.replaceChildren(...msgNodes(root ? [root, ...S.tmsgs] : S.tmsgs, true));
  if (stick) box.scrollTop = box.scrollHeight;
}
$('msgs').onscroll = (e) => {
  const box = e.currentTarget;
  S.stick = !S.newer && box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  if (S.loadingMore || !S.msgs.length) return;
  if (box.scrollTop < 60 && S.more) { S.loadingMore = true; send({ t: 'hist', ch: S.ch, before: S.msgs[0].id }); }
  else if (S.newer && box.scrollHeight - box.scrollTop - box.clientHeight < 200) { S.loadingMore = true; send({ t: 'hist', ch: S.ch, after: S.msgs.at(-1).id }); }
};

function onHist(m) {
  merge(m.users);
  if (m.thread) { if (m.thread === S.thread) { S.tmsgs = m.rows; renderThread(); } return; }
  if (m.ch !== S.ch) return;
  const box = $('msgs');
  S.loadingMore = false;
  if (m.before) {
    const before = box.scrollHeight - box.scrollTop;
    S.msgs = [...m.rows, ...S.msgs]; S.more = m.more;
    const stick = S.stick; S.stick = false;
    renderMsgs(); S.stick = stick;
    box.scrollTop = box.scrollHeight - before; // keep the message the reader was looking at in place
  } else if (m.after) {
    const top = box.scrollTop;
    S.msgs = [...S.msgs, ...m.rows]; S.newer = m.newer; S.stick = false;
    renderMsgs(); box.scrollTop = top;
  } else if (m.around) {
    S.msgs = m.rows; S.more = m.more; S.newer = m.newer; S.stick = false;
    renderMsgs();
    const el = box.querySelector(`[data-id="${m.around}"]`);
    el?.scrollIntoView({ block: 'center' });
    el?.classList.add('flash');
  } else {
    S.msgs = m.rows; S.more = m.more; S.newer = false; S.stick = true;
    renderMsgs();
  }
  layout();
}

let ac;
function beep() {
  if (!prefs.sound) return;
  try {
    ac ??= new AudioContext();
    const o = ac.createOscillator(), g = ac.createGain();
    o.frequency.value = 880; g.gain.value = 0.05;
    o.connect(g).connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.12);
  } catch (e) { console.warn(e); }
}
function notify(title, body, open) {
  beep();
  if (!prefs.notify || window.Notification?.permission !== 'granted') return;
  const n = new Notification(title, { body, icon: 'icon-192.png' });
  n.onclick = () => { window.focus(); open(); };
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
  const viewing = m.ch === S.ch && !S.newer; // a reader who jumped back in time does not get new messages appended
  if (viewing) {
    S.msgs.push(m); renderMsgs();
    if (!mine && document.hasFocus()) markRead();
  }
  if (mine || (viewing && document.hasFocus())) return;
  const u = (S.unread[m.ch] ??= { n: 0, m: 0 });
  u.n++;
  const pinged = isDm(c) || mentionsMe(m);
  if (pinged) u.m++;
  renderSide(); renderRail(); updateTitle();
  if (pinged && !muted(c) && S.pref !== 'dnd' && !document.hasFocus()) notify(`${nameOf(m.user)}${isDm(c) ? '' : ` · #${c.name}`}`, m.text.slice(0, 140) || 'Вложение', () => hooks.openChannel(c.guild, c.id));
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
function onTyping({ ch, user: uid }) {
  if (uid === S.me.id) return;
  const m = S.typing.get(ch) ?? S.typing.set(ch, new Map()).get(ch);
  clearTimeout(m.get(uid));
  m.set(uid, setTimeout(() => stopTyping(ch, uid), 5000));
  if (ch === S.ch) renderTyping();
}
function stopTyping(ch, uid) {
  const m = S.typing.get(ch);
  if (!m?.has(uid)) return;
  clearTimeout(m.get(uid)); m.delete(uid);
  if (ch === S.ch) renderTyping();
}
function renderTyping() {
  const names = [...(S.typing.get(S.ch)?.keys() ?? [])].map(nameOf);
  $('typing').textContent = !names.length ? '' : names.length === 1 ? `${names[0]} печатает…` : names.length === 2 ? `${names[0]} и ${names[1]} печатают…` : 'Несколько человек печатают…';
}

// ---- threads ----
function openThread(root) {
  hidePanel();
  S.thread = root.id; S.root = root; S.tmsgs = [];
  $('app').classList.add('thread-open'); $('thread').hidden = false;
  loading($('tmsgs')); send({ t: 'hist', ch: S.ch, thread: root.id }); $('ttext').focus();
}
function closeThread() { S.thread = 0; S.root = null; $('thread').hidden = true; if (!S.panel) $('app').classList.remove('thread-open'); }
$('t-close').onclick = closeThread;
hooks.closeThread = closeThread;

// ---- composer: text, files, replies, emoji ----
const area = $('text');
const autosize = (a) => { a.style.height = 'auto'; a.style.height = `${Math.min(a.scrollHeight, 200)}px`; };

function addFiles(list) {
  for (const f of list) { if (f.size > 8 << 20) toast(`«${f.name}» больше 8 МБ`); else if (S.files.length < 10) S.files.push(f); }
  renderChips();
}
function renderChips() {
  $('chips').replaceChildren(...S.files.map((f, i) => h('span', { className: 'chip' }, `${f.name} · ${bytes(f.size)}`, ibtn('x', () => { S.files.splice(i, 1); renderChips(); }, `Убрать ${f.name}`, 'mini'))));
}
function renderReply() {
  const bar = $('replybar');
  bar.hidden = !S.reply;
  bar.replaceChildren(...(S.reply ? [h('span', {}, 'Ответ для ', h('b', { textContent: nameOf(S.reply.user) })), ibtn('x', () => { S.reply = null; renderReply(); }, 'Отменить ответ', 'mini')] : []));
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

// ---- voice and calls ----
const call = createCall({
  send, tilesEl: $('tiles'), nameOf, notify: toast, prefs, onVolume: (uid, anchor) => volumePop(anchor, uid),
  onChange: () => { renderCall(); layout(); renderTitle(); if (!call.state.ch && chan(S.ch)?.kind === 'voice') selectChannel(firstText(S.guild), true); },
  onSpeaking: (uid, on) => {
    call.state.speaking ??= new Set();
    if (on) call.state.speaking.add(uid); else call.state.speaking.delete(uid);
    for (const el of document.querySelectorAll(`.vm[data-uid="${uid}"]`)) el.classList.toggle('speaking', on);
  },
});
function joinVoice(id) {
  if (call.state.ch !== id) call.join(id, S.me.id, S.ice);
  const c = chan(id);
  if (c.kind === 'voice') selectChannel(id, true); else { layout(); renderTitle(); }
}
function renderCall() {
  const st = call.state, c = chan(st.ch);
  $('callinfo').hidden = !st.ch;
  if (st.ch) { $('callname').textContent = `${isDm(c) ? 'Звонок' : 'Голос'}: ${chanTitle(c)}`; $('callname').onclick = () => hooks.openChannel(c.guild, c.id); }
  $('c-cam').classList.toggle('on', !!st.cam); $('c-screen').classList.toggle('on', !!st.screen);
  setIcon($('c-cam').firstElementChild, st.cam ? 'video-off' : 'video'); setIcon($('c-screen').firstElementChild, st.screen ? 'monitor-off' : 'monitor-up');
  $('b-mic').classList.toggle('off', st.mute || st.deaf); $('b-deaf').classList.toggle('off', st.deaf);
  setIcon($('b-mic').firstElementChild, st.mute || st.deaf ? 'mic-off' : 'mic'); setIcon($('b-deaf').firstElementChild, st.deaf ? 'headphone-off' : 'headphones');
  $('b-mic').setAttribute('aria-pressed', String(!(st.mute || st.deaf))); $('b-deaf').setAttribute('aria-pressed', String(!st.deaf));
  // the control bar under the call tiles mirrors the sidebar buttons, with words, so screen sharing is easy to find
  for (const [side, bar, off, on] of [['b-mic', 'k-mic', 'Микрофон', 'Микрофон'], ['b-deaf', 'k-deaf', 'Звук', 'Звук'], ['c-cam', 'k-cam', 'Камера', 'Выключить камеру'], ['c-screen', 'k-screen', 'Показать экран', 'Остановить показ']]) {
    for (const k of ['on', 'off']) $(bar).classList.toggle(k, $(side).classList.contains(k));
    setIcon($(bar).firstElementChild, $(side).firstElementChild.dataset.i);
    $(bar).lastElementChild.textContent = $(side).classList.contains('on') ? on : off;
  }
}
$('b-mic').onclick = () => call.toggleMute();
$('b-deaf').onclick = () => call.toggleDeaf();
$('c-cam').onclick = () => call.toggleCam();
$('c-screen').onclick = () => call.toggleScreen();
$('c-leave').onclick = () => call.leave();
for (const [id, fn] of [['k-mic', 'toggleMute'], ['k-deaf', 'toggleDeaf'], ['k-cam', 'toggleCam'], ['k-screen', 'toggleScreen'], ['k-leave', 'leave']]) $(id).onclick = () => call[fn]();
$('k-vol').onclick = (e) => callVolumePop(e.currentTarget);

// an incoming call in a DM or group: a banner with accept / decline
let ringTimer;
function ring({ ch, from }) {
  const c = chan(ch);
  if (!c || from === S.me.id || call.state.ch === ch || S.pref === 'dnd' || muted(c)) return;
  const bar = $('ring');
  bar.hidden = false;
  bar.replaceChildren(h('span', {}, icon('phone-incoming'), h('b', { textContent: nameOf(from) }), ` звонит${c.kind === 'gdm' ? ` в «${chanTitle(c)}»` : ''}`),
    btn('Принять', () => { bar.hidden = true; hooks.openChannel(0, ch); joinVoice(ch); }, 'primary'), btn('Отклонить', () => { bar.hidden = true; }));
  clearTimeout(ringTimer);
  ringTimer = setTimeout(() => { bar.hidden = true; }, 30000);
  notify(`${nameOf(from)} звонит`, chanTitle(c), () => hooks.openChannel(0, ch));
}

// ---- presence: idle after five minutes without input ----
let lastInput = Date.now(), idle = false;
for (const ev of ['keydown', 'pointerdown', 'pointermove']) addEventListener(ev, () => { lastInput = Date.now(); if (idle) { idle = false; send({ t: 'idle', on: false }); } }, { passive: true });
setInterval(() => { if (!idle && S.me && !call.state.ch && Date.now() - lastInput > 300000) { idle = true; send({ t: 'idle', on: true }); } }, 30000);

connect();
