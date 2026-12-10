import { $, h } from './dom.js';
import { EMOJI_GROUPS } from './emoji.js';

// Shared client state and the small helpers every part of the UI needs.
export const P = { CHANNELS: 1, MESSAGES: 2, KICK: 4, ROLES: 8, SERVER: 16 }; // same bits as the server
export const ROLE = { owner: 'владелец', admin: 'админ', member: 'участник' };
export const PERM_NAMES = [[P.CHANNELS, 'Управлять каналами'], [P.MESSAGES, 'Удалять чужие сообщения и закреплять'], [P.KICK, 'Исключать участников'], [P.ROLES, 'Управлять ролями'], [P.SERVER, 'Настройки сервера и приглашения']];
export const STATUS = { online: 'В сети', idle: 'Не активен', dnd: 'Не беспокоить', invisible: 'Невидимка' };

export const S = {
  me: null, pref: 'online', users: new Map(), guilds: [], channels: [], members: [], roles: [], friends: [], presence: new Map(), voice: {}, unread: {}, ice: [],
  mutes: { guilds: [], chans: [] }, idx: new Map(),
  guild: 0, ch: 0, thread: 0, root: null, msgs: [], tmsgs: [], more: false, newer: false, loadingMore: false, stick: true, jump: 0,
  typing: new Map(), reply: null, editing: 0, files: [], showMembers: localStorage.getItem('tavern-members') !== '0', panel: null,
};
export const conn = { ws: null, token: localStorage.getItem('tavern-token') };
export const hooks = {}; // functions app.js provides to the dialog code (selectChannel, jumpTo, ...)

export const send = (o) => conn.ws?.readyState === 1 && conn.ws.send(JSON.stringify(o));
export const user = (id) => S.users.get(id);
export const nameOf = (id) => S.users.get(id)?.name ?? 'неизвестный';
export const chan = (id) => S.channels.find((c) => c.id === id);
export const guild = (id) => S.guilds.find((g) => g.id === id);
export const can = (gid, bit) => ((guild(gid)?.perms ?? 0) & bit) === bit;
export const firstText = (g) => S.channels.find((c) => c.guild === g && c.kind === 'text')?.id ?? 0;
export const isDm = (c) => c?.kind === 'dm' || c?.kind === 'gdm';
export const memberOf = (gid, uid) => S.idx.get(`${gid}:${uid}`);
export const reindex = () => { S.idx = new Map(S.members.map((m) => [`${m.guild}:${m.user}`, m])); };
export const muted = (c) => !!c && (S.mutes.chans.includes(c.id) || (c.guild > 0 && S.mutes.guilds.includes(c.guild)));
export const chanTitle = (c) => (!c ? '' : c.kind === 'dm' ? nameOf(c.peer) : c.kind === 'gdm' ? c.name || c.peers.map(nameOf).join(', ') : c.name);

// colour of the highest role that has one (roles are listed oldest first = highest first)
export function roleColor(uid, gid) {
  const m = gid && memberOf(gid, uid);
  if (!m?.roles?.length) return '';
  return S.roles.find((r) => r.color && m.roles.includes(r.id))?.color ?? '';
}
export const presenceOf = (id) => (id === S.me?.id ? (S.pref === 'invisible' ? 'off' : S.pref) : (S.presence.get(id) ?? 'off')).replace('online', 'on');

export const mdCtx = { // what the markdown renderer needs to know about people and channels
  isUser: (n) => n.toLowerCase() === 'everyone' || [...S.users.values()].some((u) => u.name.toLowerCase() === n.toLowerCase()),
  isMe: (n) => ['everyone', S.me.name.toLowerCase()].includes(n.toLowerCase()),
  channel: (n) => S.channels.find((c) => c.guild === S.guild && c.guild > 0 && c.kind === 'text' && c.name === n.toLowerCase()),
  open: (c) => hooks.openChannel(c.guild, c.id),
};
export const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const mentionsMe = (m) => m.user !== S.me.id && new RegExp(`@(everyone|${esc(S.me.name)})(?![\\p{L}\\p{N}_.-])`, 'iu').test(m.text);
const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const hhmm = time;
export const fmt = (ts) => (new Date(ts).toDateString() === new Date().toDateString() ? `сегодня, ${time(ts)}` : `${new Date(ts).toLocaleDateString([], { day: '2-digit', month: '2-digit', year: 'numeric' })} ${time(ts)}`);
export const bytes = (n) => (n < 1024 ? `${n} Б` : n < 1 << 20 ? `${(n / 1024).toFixed(0)} КБ` : `${(n / (1 << 20)).toFixed(1)} МБ`);
const hue = (s) => [...s].reduce((a, c) => (a * 31 + c.codePointAt(0)) % 360, 7);
export const fileUrl = (id, name) => `files/${id}/${encodeURIComponent(name)}`;

// ---- preferences kept on this device ----
const KEY = 'tavern-prefs';
export const prefs = { theme: 'dark', compact: false, notify: true, sound: true, mic: '', speaker: '', vol: {}, micVol: 1, outVol: 1, echo: true, noise: true, agc: true, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
export function applyPrefs() {
  document.documentElement.dataset.theme = prefs.theme;
  document.documentElement.classList.toggle('compact', prefs.compact);
}
export function savePrefs() { localStorage.setItem(KEY, JSON.stringify(prefs)); applyPrefs(); }
applyPrefs();

// ---- small widgets ----
export function toast(t) {
  const el = $('toast');
  el.textContent = t; el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 4500);
}
// Lucide icons (public/icons/<name>.svg, all of them are shipped) painted as a CSS mask, so they take the text colour
export function setIcon(el, name) {
  el.dataset.i = name;
  el.style.maskImage = el.style.webkitMaskImage = `url("icons/${name}.svg")`; // CSSOM, not a style attribute: allowed by the CSP
  return el;
}
export const icon = (name, cls = '') => setIcon(h('span', { className: `ic ${cls}`.trim(), 'aria-hidden': 'true' }), name);
export const ibtn = (name, onclick, title, cls = '') => h('button', { type: 'button', className: `ib ${cls}`.trim(), onclick, title, 'aria-label': title }, icon(name));
for (const el of document.querySelectorAll('[data-i]')) setIcon(el, el.dataset.i);
export const btn = (text, onclick, className = '', title = '') => h('button', { type: 'button', textContent: text, onclick, className, title, 'aria-label': title || text });
export const badge = (n) => (n ? h('span', { className: 'badge', textContent: n > 99 ? '99+' : n }) : '');

export function avatar(who, cls = '') {
  const u = typeof who === 'string' ? { name: who } : who ?? { name: '?' };
  if (u.avatar) return h('img', { className: `avatar ${cls}`, src: fileUrl(u.avatar, 'avatar'), alt: '', loading: 'lazy' });
  const a = h('span', { className: `avatar ${cls}`, textContent: [...u.name][0]?.toUpperCase() ?? '?' });
  a.style.backgroundColor = `hsl(${hue(u.name)} 30% 36%)`; // CSSOM, not a style attribute: allowed by the CSP
  return a;
}
export const avatarOf = (id, cls = '') => avatar(user(id) ?? 'неизвестный', cls);
export const withDot = (id, cls = 'sm') => h('span', { className: 'av-wrap' }, avatarOf(id, cls), h('i', { className: `dot ${presenceOf(id)}` }));
export function iconEl(g, cls = '') { // a server's picture, or its first letter
  return g.icon ? h('img', { className: `gicon ${cls}`, src: fileUrl(g.icon, 'icon'), alt: '' }) : h('span', { className: `gicon ${cls}`, textContent: [...g.name][0].toUpperCase() });
}
export function paintName(el, uid, gid) { const c = roleColor(uid, gid); if (c) el.style.color = c; return el; }

export async function uploadFile(file) {
  if (file.size > 8 << 20) throw new Error(`«${file.name}» больше 8 МБ`);
  let r;
  try {
    r = await fetch(new URL(`upload?name=${encodeURIComponent(file.name)}`, location.href), { method: 'POST', headers: { authorization: `Bearer ${conn.token}`, 'content-type': file.type || 'application/octet-stream' }, body: file });
  } catch { throw new Error(`Не удалось загрузить «${file.name}»`); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.e ?? `Не удалось загрузить «${file.name}»`);
  return j.id;
}

// ---- popovers: menus, emoji picker, profile cards ----
const pop = $('pop');
export function closePop() { pop.hidden = true; pop.anchor = null; }
function place(x, y, below) {
  pop.style.left = `${Math.max(8, Math.min(x, innerWidth - pop.offsetWidth - 8))}px`;
  pop.style.top = `${y + pop.offsetHeight > innerHeight ? Math.max(8, below - pop.offsetHeight - 6) : y}px`;
}
export function openPop(anchor, nodes) {
  if (!pop.hidden && pop.anchor === anchor) return closePop();
  pop.replaceChildren(...nodes); pop.hidden = false; pop.anchor = anchor;
  const r = anchor.getBoundingClientRect();
  place(r.left, r.bottom + 6, r.top);
}
export function popAt(x, y, nodes) { // context menus
  pop.replaceChildren(...nodes); pop.hidden = false; pop.anchor = null;
  place(x, y, y);
}
// items: [label, fn, 'danger'?] or null for a separator
export const menuItems = (items) => items.filter(Boolean).map(([label, fn, cls = '']) => btn(label, () => { closePop(); fn(); }, cls));
export function contextMenu(el, build) {
  el.addEventListener('contextmenu', (e) => { const items = build(); if (items.length) { e.preventDefault(); popAt(e.clientX, e.clientY, menuItems(items)); } });
}
document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !pop.contains(e.target) && !pop.anchor?.contains(e.target)) closePop(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });

const TAB_ICONS = { 'Смайлы': 'smile', 'Жесты': 'hand', 'Сердца': 'heart', 'Животные': 'paw-print', 'Еда': 'utensils', 'Предметы': 'lightbulb', 'Символы': 'shapes' };
export function openEmoji(anchor, pick) {
  const grid = h('div', { className: 'emoji-grid' });
  const show = (name) => grid.replaceChildren(...EMOJI_GROUPS[name].map((e) => btn(e, () => { closePop(); pick(e); }, 'emoji')));
  const tabs = h('div', { className: 'emoji-tabs' }, ...Object.keys(EMOJI_GROUPS).map((name) => h('button', { type: 'button', className: 'ib', title: name, 'aria-label': name, onclick: () => show(name) }, icon(TAB_ICONS[name]))));
  show(Object.keys(EMOJI_GROUPS)[0]);
  openPop(anchor, [tabs, grid]);
}

// ---- modal dialogs built on demand ----
export function modal(title, body, { wide = false } = {}) {
  const d = h('dialog', { className: wide ? 'wide' : '' });
  const close = () => d.close();
  d.append(h('header', { className: 'dhead' }, h('h3', { textContent: title }), ibtn('x', close, 'Закрыть')), ...[].concat(body));
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  d.close2 = close;
  return d;
}
export const field = (label, input) => h('label', {}, label, input);

// a labelled range with a live percentage; `value` and `max` are percent, `oninput` gets 0..max/100
export function slider(label, value, max, oninput) {
  const out = h('output', { textContent: `${value}%` });
  const r = h('input', { type: 'range', min: 0, max, step: 1, value, 'aria-label': label, oninput: () => { out.textContent = `${r.value}%`; oninput(r.value / 100); } });
  return h('label', { className: 'slider' }, h('span', {}, label, out), r);
}
