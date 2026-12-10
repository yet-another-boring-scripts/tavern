import { $, h } from './dom.js';
import { renderMd } from './md.js';
import {
  S, hooks, send, user, nameOf, chan, guild, can, P, ROLE, PERM_NAMES, STATUS, isDm, chanTitle, presenceOf, mdCtx, fmt,
  prefs, savePrefs, toast, btn, avatar, avatarOf, withDot, iconEl, uploadFile, openPop, closePop, modal, field, slider,
} from './state.js';
import { openMic } from './call.js';

// widgets that must follow server pushes while a dialog is open (sync / user events call refreshLive)
const live = new Set();
export const refreshLive = () => { for (const f of live) f(); };
function track(dialog, fn) { live.add(fn); dialog.addEventListener('close', () => live.delete(fn)); fn(); }
const pick = (accept, onFile) => { const i = h('input', { type: 'file', accept, hidden: true, onchange: () => { if (i.files[0]) onFile(i.files[0]); i.remove(); } }); document.body.append(i); i.click(); };
const section = (title, ...kids) => h('section', { className: 'sect' }, h('h4', { textContent: title }), ...kids);
const friendOf = (id) => S.friends.find((f) => f.user === id)?.state;
export const pendingFriends = () => S.friends.filter((f) => f.state === 'in').length;

// ---- right-hand panel (search results, pins); shares its column with the thread ----
export function showPanel(kind, title, body) {
  hooks.closeThread?.();
  S.panel = kind;
  $('panel-title').textContent = title; $('panel-body').replaceChildren(...[].concat(body));
  $('panel').hidden = false; $('app').classList.add('thread-open');
}
export function hidePanel() {
  if (!S.panel) return;
  S.panel = null; $('panel').hidden = true;
  if (!S.thread) $('app').classList.remove('thread-open');
}
function resultRow(r, extra) {
  const c = chan(r.ch), where = !c ? '' : isDm(c) ? `@ ${chanTitle(c)}` : `# ${c.name}`;
  return h('div', { className: 'result' },
    h('div', { className: 'rhead' }, avatarOf(r.user, 'sm'), h('b', { textContent: nameOf(r.user) }), h('small', { textContent: `${where} · ${fmt(r.ts)}` })),
    h('div', { className: 'text' }, r.text ? renderMd(r.text, mdCtx) : h('i', { textContent: 'вложение' })),
    h('div', { className: 'rtools' }, btn('Перейти', () => hooks.jumpTo(r.ch, r.id), 'link'), extra ?? ''));
}
export function onFound(m) {
  if (S.panel !== 'search') return;
  $('panel-body').replaceChildren(...(m.rows.length ? m.rows.map((r) => resultRow(r))
    : [h('div', { className: 'empty', textContent: 'Ничего не найдено. Можно искать «слово from:имя has:file».' })]));
}
export function onPins(m) {
  if (S.panel !== 'pins' || m.ch !== S.ch) return;
  const c = chan(m.ch), canPin = c && (!c.guild || can(c.guild, P.MESSAGES));
  $('panel-body').replaceChildren(...(m.rows.length ? m.rows.map((r) => resultRow(r, canPin ? btn('Открепить', () => send({ t: 'pin', id: r.id, on: false }), 'link') : ''))
    : [h('div', { className: 'empty', textContent: 'Закреплённых сообщений нет.' })]));
}

// ---- friends ----
let tab = 'on';
export function renderFriends(box) {
  const tabs = [['on', 'В сети'], ['all', 'Все'], ['wait', 'Ожидание'], ['add', 'Добавить в друзья']];
  const pending = pendingFriends();
  const head = h('div', { className: 'ftabs' }, h('b', { textContent: 'Друзья' }), ...tabs.map(([k, label]) => h('button', { className: `${tab === k ? 'on' : ''}${k === 'add' ? ' primary' : ''}`, onclick: () => { tab = k; renderFriends(box); } }, label, k === 'wait' && pending ? h('span', { className: 'badge', textContent: pending }) : '')));
  const body = h('div', { className: 'flist' });
  if (tab === 'add') {
    const input = h('input', { placeholder: 'Имя пользователя', maxLength: 24, autocomplete: 'off', 'aria-label': 'Имя пользователя' });
    body.append(h('form', { className: 'fadd', onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) { send({ t: 'friend', name: input.value }); input.value = ''; toast('Запрос отправлен'); } } },
      h('p', { className: 'dim', textContent: 'Введите имя пользователя Tavern. Если он уже просил вас в друзья, вы подружитесь сразу.' }), input, h('button', { className: 'primary', textContent: 'Отправить запрос' })));
  } else {
    const rows = S.friends.filter((f) => (tab === 'wait' ? f.state !== 'ok' : f.state === 'ok' && (tab === 'all' || presenceOf(f.user) !== 'off')))
      .map((f) => ({ ...f, name: nameOf(f.user) })).sort((a, b) => a.name.localeCompare(b.name));
    body.append(h('div', { className: 'group', textContent: `${tabs.find(([k]) => k === tab)[1]} — ${rows.length}` }));
    if (!rows.length) body.append(h('div', { className: 'empty', textContent: tab === 'wait' ? 'Нет ожидающих запросов.' : tab === 'on' ? 'Сейчас никого из друзей нет в сети.' : 'Пока нет друзей. Добавьте кого-нибудь по имени.' }));
    for (const f of rows) {
      const u = user(f.user);
      body.append(h('div', { className: 'frow' }, h('button', { className: 'who', onclick: (e) => profileCard(f.user, e.currentTarget) }, withDot(f.user), h('span', { className: 'mtext' }, h('b', { textContent: f.name }), h('small', { textContent: f.state === 'in' ? 'Входящий запрос' : f.state === 'out' ? 'Исходящий запрос' : u?.custom || STATUS[presenceOf(f.user) === 'on' ? 'online' : presenceOf(f.user)] || 'Не в сети' }))),
        h('span', { className: 'ftools' },
          f.state === 'in' ? btn('Принять', () => send({ t: 'friend', user: f.user }), 'primary') : btn('Сообщение', () => send({ t: 'dm', user: f.user })),
          btn(f.state === 'ok' ? 'Удалить' : f.state === 'in' ? 'Отклонить' : 'Отменить', () => { if (f.state !== 'ok' || confirm(`Удалить ${f.name} из друзей?`)) send({ t: 'fremove', user: f.user }); }, f.state === 'ok' ? 'danger' : ''))));
    }
  }
  box.replaceChildren(head, body);
}

// ---- status menu under the avatar ----
export function statusMenu(anchor) {
  const custom = h('input', { placeholder: 'Свой статус', maxLength: 64, value: S.me.custom ?? '', 'aria-label': 'Свой статус' });
  custom.onkeydown = (e) => { if (e.key === 'Enter') { send({ t: 'profile', custom: custom.value }); closePop(); } };
  const dotOf = { online: 'on', idle: 'idle', dnd: 'dnd', invisible: 'off' };
  openPop(anchor, [
    ...Object.entries(STATUS).map(([k, label]) => {
      const b = btn('', () => { send({ t: 'profile', status: k }); closePop(); }, `statusbtn${S.pref === k ? ' on' : ''}`, label);
      b.replaceChildren(h('i', { className: `dot ${dotOf[k]}` }), label);
      return b;
    }),
    h('div', { className: 'pad' }, custom, h('small', { className: 'dim', textContent: 'Enter — сохранить' })),
  ]);
}

// ---- profile card ----
export function profileCard(uid, anchor) {
  const u = user(uid), gid = S.guild, mem = gid && S.members.find((x) => x.guild === gid && x.user === uid);
  if (!u) return;
  const st = presenceOf(uid), mine = uid === S.me.id;
  const roles = mem ? S.roles.filter((r) => r.guild === gid) : [];
  const nodes = [
    h('div', { className: 'prof' }, withDot(uid, 'lg'), h('div', {}, h('b', { textContent: u.name }), u.bot ? h('span', { className: 'bot-tag', textContent: 'БОТ' }) : '', h('div', { className: 'dim', textContent: u.custom || STATUS[st === 'on' ? 'online' : st] || 'Не в сети' }))),
    u.about ? h('p', { className: 'about', textContent: u.about }) : '',
  ];
  if (mem) {
    const chips = h('div', { className: 'chips' }, h('span', { className: 'rchip', textContent: ROLE[mem.role] }));
    for (const id of mem.roles) {
      const r = S.roles.find((x) => x.id === id);
      if (!r) continue;
      const chip = h('span', { className: 'rchip', textContent: r.name });
      if (r.color) chip.style.borderColor = r.color;
      chips.append(chip);
    }
    nodes.push(chips);
    if (can(gid, P.ROLES) && !mine && mem.role !== 'owner' && roles.length) {
      nodes.push(h('div', { className: 'group', textContent: 'Роли' }), ...roles.map((r) => {
        const has = mem.roles.includes(r.id);
        return btn(r.name, () => { send({ t: 'roleset', role: r.id, user: uid, on: !has }); closePop(); }, has ? 'on' : '');
      }));
    }
  }
  const acts = [];
  if (!mine && !u.bot) {
    acts.push(btn('Написать', () => { closePop(); send({ t: 'dm', user: uid }); }, 'primary'));
    const f = friendOf(uid);
    acts.push(f === 'ok' ? btn('Удалить из друзей', () => { closePop(); send({ t: 'fremove', user: uid }); }) : f === 'out' ? btn('Запрос отправлен', () => { closePop(); send({ t: 'fremove', user: uid }); }, '', 'Отменить запрос')
      : btn(f === 'in' ? 'Принять в друзья' : 'В друзья', () => { closePop(); send({ t: 'friend', user: uid }); }));
  }
  if (mem && S.guilds.find((g) => g.id === gid)?.role === 'owner' && !mine && mem.role !== 'owner') acts.push(btn(mem.role === 'admin' ? 'Снять админа' : 'Сделать админом', () => { closePop(); send({ t: 'role', guild: gid, user: uid, role: mem.role === 'admin' ? 'member' : 'admin' }); }));
  if (mem && !mine && mem.role !== 'owner' && can(gid, P.KICK)) acts.push(btn('Исключить', () => { closePop(); if (confirm(`Исключить ${u.name}?`)) send({ t: 'kick', guild: gid, user: uid }); }, 'danger'));
  if (acts.length) nodes.push(h('div', { className: 'acts' }, ...acts));
  openPop(anchor, nodes);
}

// ---- settings: profile, look, notifications, voice, account ----
export function openSettings({ logout, tab = 'Профиль' }) {
  const pane = h('div', { className: 'pane' });
  const tabs = {
    'Профиль': profileTab, 'Внешний вид': lookTab, 'Уведомления': notifyTab, 'Голос': voiceTab, 'Аккаунт': () => accountTab(logout),
  };
  const nav = h('nav', { className: 'snav' });
  const d = modal('Настройки', h('div', { className: 'settings' }, nav, pane), { wide: true });
  const show = (name) => {
    for (const b of nav.children) b.classList.toggle('on', b.textContent === name);
    pane.replaceChildren(...[].concat(tabs[name](d)));
  };
  nav.append(...Object.keys(tabs).map((k) => btn(k, () => show(k))));
  show(tab);
}

function profileTab(d) {
  const av = h('div', { className: 'av-edit' });
  track(d, () => av.replaceChildren(avatar(S.me, 'xl')));
  const about = h('textarea', { rows: 3, maxLength: 190, value: S.me.about ?? '', placeholder: 'Расскажите о себе' });
  const custom = h('input', { maxLength: 64, value: S.me.custom ?? '', placeholder: 'Что у вас сейчас?' });
  const status = h('select', {}, ...Object.entries(STATUS).map(([k, v]) => h('option', { value: k, textContent: v, selected: S.pref === k })));
  return [
    section('Аватар', h('div', { className: 'row' }, av, h('div', { className: 'col' },
      btn('Загрузить', () => pick('image/png,image/jpeg,image/gif,image/webp', async (f) => { try { send({ t: 'avatar', file: await uploadFile(f) }); } catch (e) { toast(e.message); } }), 'primary'),
      btn('Убрать', () => send({ t: 'avatar' }))), h('small', { className: 'dim', textContent: 'PNG, JPEG, GIF или WebP до 2 МБ' }))),
    section('О себе', h('form', { className: 'col', onsubmit: (e) => { e.preventDefault(); send({ t: 'profile', status: status.value, custom: custom.value, about: about.value }); toast('Сохранено'); } },
      field('Статус', status), field('Свой статус', custom), field('О себе', about), h('button', { className: 'primary', textContent: 'Сохранить' }))),
  ];
}

function lookTab() {
  const theme = h('select', { onchange: () => { prefs.theme = theme.value; savePrefs(); } }, h('option', { value: 'dark', textContent: 'Тёмная', selected: prefs.theme === 'dark' }), h('option', { value: 'light', textContent: 'Светлая', selected: prefs.theme === 'light' }));
  const compact = h('input', { type: 'checkbox', checked: prefs.compact, onchange: () => { prefs.compact = compact.checked; savePrefs(); } });
  return section('Внешний вид', field('Тема', theme), h('label', { className: 'check' }, compact, 'Компактные сообщения'));
}

function notifyTab() {
  const n = h('input', { type: 'checkbox', checked: prefs.notify, onchange: () => { prefs.notify = n.checked; savePrefs(); if (n.checked && window.Notification?.permission === 'default') Notification.requestPermission(); } });
  const s = h('input', { type: 'checkbox', checked: prefs.sound, onchange: () => { prefs.sound = s.checked; savePrefs(); } });
  return section('Уведомления',
    h('label', { className: 'check' }, n, 'Уведомления на рабочем столе (упоминания и личные сообщения, пока вкладка не в фокусе)'),
    h('label', { className: 'check' }, s, 'Звук'),
    h('small', { className: 'dim', textContent: !window.Notification ? 'Этот браузер не умеет показывать уведомления.' : Notification.permission === 'denied' ? 'Браузер запретил уведомления для этого сайта — разрешите их в его настройках.' : 'Каналы и серверы можно заглушить правой кнопкой мыши.' }));
}

function voiceTab(d) {
  const mic = h('select', {}), spk = h('select', {});
  const meter = h('div', { className: 'meter', role: 'meter', 'aria-label': 'Уровень микрофона', 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('i'));
  const go = btn('Проверить микрофон', () => (test ? stopTest() : startTest()));
  let test = null; // the running mic test: the opened microphone and the meter timer
  const stopTest = () => {
    if (!test) return;
    clearInterval(test.timer); test.pipe.stop(); test = null;
    meter.firstChild.style.width = '0'; go.textContent = 'Проверить микрофон';
  };
  const startTest = async () => {
    go.disabled = true;
    try {
      const pipe = await openMic(prefs);
      go.textContent = 'Остановить проверку';
      test = { pipe, timer: setInterval(() => { if (!meter.isConnected) return stopTest(); const v = Math.round(pipe.level() * 100); meter.firstChild.style.width = `${v}%`; meter.setAttribute('aria-valuenow', v); }, 60) };
    } catch { toast('Нет доступа к микрофону'); }
    go.disabled = false;
  };
  d.addEventListener('close', stopTest);
  const pct = (v) => Math.round(v * 100);
  const micChanged = () => { savePrefs(); hooks.refreshMic?.(); test?.pipe.apply(); };
  const toggle = (key, label, hint) => {
    const i = h('input', { type: 'checkbox', checked: prefs[key], onchange: () => { prefs[key] = i.checked; micChanged(); } });
    return h('label', { className: 'check' }, i, h('span', { className: 'opt' }, label, h('small', { className: 'dim', textContent: hint })));
  };
  mic.onchange = () => { prefs.mic = mic.value; savePrefs(); stopTest(); };
  spk.onchange = () => { prefs.speaker = spk.value; savePrefs(); hooks.refreshOutput?.(); };
  navigator.mediaDevices?.enumerateDevices().then((list) => {
    const fill = (sel, kind, cur) => sel.replaceChildren(h('option', { value: '', textContent: 'По умолчанию' }), ...list.filter((x) => x.kind === kind && x.deviceId && x.deviceId !== 'default').map((x, i) => h('option', { value: x.deviceId, textContent: x.label || `Устройство ${i + 1}`, selected: x.deviceId === cur })));
    fill(mic, 'audioinput', prefs.mic); fill(spk, 'audiooutput', prefs.speaker);
  }).catch(() => {});
  return [
    section('Устройства', field('Микрофон', mic), window.HTMLMediaElement?.prototype.setSinkId ? field('Динамики', spk) : h('small', { className: 'dim', textContent: 'Выбор динамиков этот браузер не поддерживает.' }),
      h('small', { className: 'dim', textContent: 'Другой микрофон применится при следующем входе в звонок.' })),
    section('Громкость',
      slider('Громкость микрофона', pct(prefs.micVol), 200, (v) => { prefs.micVol = v; micChanged(); }),
      slider('Громкость звонков', pct(prefs.outVol), 100, (v) => { prefs.outVol = v; savePrefs(); hooks.refreshOutput?.(); }),
      h('div', { className: 'row' }, go, meter),
      h('small', { className: 'dim', textContent: 'Громкость каждого человека — кнопка с динамиком на его плитке в звонке или клик по нему в голосовом канале.' })),
    section('Обработка звука',
      toggle('echo', 'Подавление эха', 'Не пускает ваши колонки обратно в микрофон. Если слушаете в наушниках, можно выключить.'),
      toggle('noise', 'Шумоподавление', 'Убирает клавиатуру, вентилятор и фон.'),
      toggle('agc', 'Автоматическая громкость', 'Браузер сам подтягивает тихую речь и сдерживает громкую.')),
  ];
}

function accountTab(logout) {
  const old = h('input', { type: 'password', autocomplete: 'current-password', required: true }), next = h('input', { type: 'password', autocomplete: 'new-password', required: true, minLength: 6 });
  return [
    section('Аккаунт', h('p', {}, 'Вы вошли как ', h('b', { textContent: S.me.name })), btn('Выйти', logout, 'danger')),
    section('Сменить пароль', h('form', { className: 'col', onsubmit: (e) => { e.preventDefault(); send({ t: 'passwd', old: old.value, next: next.value }); old.value = next.value = ''; } },
      field('Текущий пароль', old), field('Новый пароль (от 6 символов)', next), h('button', { className: 'primary', textContent: 'Сменить' }), h('small', { className: 'dim', textContent: 'На других устройствах придётся войти заново.' }))),
  ];
}

// ---- server settings ----
export function openServerSettings(gid) {
  const g = guild(gid);
  if (!g) return;
  const body = h('div', { className: 'settings-one' });
  const d = modal(`Сервер «${g.name}»`, body, { wide: true });
  const name = h('input', { maxLength: 32, value: g.name, minLength: 2 });
  const canServer = can(gid, P.SERVER), canRoles = can(gid, P.ROLES);
  const icon = h('div', { className: 'av-edit' }), code = h('input', { readOnly: true });
  track(d, () => { const cur = guild(gid); if (!cur) return d.close(); icon.replaceChildren(iconEl(cur, 'xl')); if (document.activeElement !== code) code.value = cur.invite ?? ''; });
  if (canServer) body.append(
    section('Обзор', h('form', { className: 'col', onsubmit: (e) => { e.preventDefault(); send({ t: 'gedit', guild: gid, name: name.value }); } }, field('Название', name), h('button', { className: 'primary', textContent: 'Сохранить' })),
      h('div', { className: 'row' }, icon, h('div', { className: 'col' },
        btn('Загрузить значок', () => pick('image/png,image/jpeg,image/gif,image/webp', async (f) => { try { send({ t: 'gedit', guild: gid, icon: await uploadFile(f) }); } catch (e) { toast(e.message); } }), 'primary'),
        btn('Убрать значок', () => send({ t: 'gedit', guild: gid, icon: '' })))), h('small', { className: 'dim', textContent: 'Значок до 1 МБ' })),
    section('Приглашение', field('Код', code), h('div', { className: 'row' },
      btn('Скопировать ссылку', async () => { try { await navigator.clipboard.writeText(`${location.origin}${location.pathname}#join=${code.value}`); toast('Ссылка скопирована'); } catch { toast('Скопируйте код вручную'); } }, 'primary'),
      btn('Новый код', () => { if (confirm('Старый код перестанет работать. Продолжить?')) send({ t: 'ginvite', guild: gid }); }))));
  if (canRoles) body.append(section('Роли', rolesEditor(d, gid)));
  if (g.role === 'owner' && gid !== 1) body.append(section('Опасная зона', btn('Удалить сервер', () => { if (prompt(`Чтобы удалить сервер, введите его название:\n${g.name}`) === g.name) { send({ t: 'gdelete', guild: gid }); d.close(); } }, 'danger')));
  if (!body.children.length) body.append(h('p', { className: 'dim', textContent: 'Нет доступных настроек.' }));
}

function rolesEditor(d, gid) {
  const box = h('div', { className: 'roles' });
  let sig = '';
  track(d, () => {
    const roles = S.roles.filter((r) => r.guild === gid), next = JSON.stringify(roles);
    if (next === sig) return; // an unrelated sync must not wipe edits in progress
    sig = next;
    const mine = guild(gid)?.perms ?? 0;
    box.replaceChildren(...roles.map((r) => roleRow(r, mine)), btn('+ Новая роль', () => send({ t: 'rolenew', guild: gid, name: 'Новая роль', color: '#99aab5', perms: 0, hoist: 0 }), 'primary'),
      h('small', { className: 'dim', textContent: 'Роль выше в списке красит имя. «Отдельно» показывает участников с этой ролью отдельной группой. Дать роль человеку — в его карточке.' }));
  });
  return box;
}
function roleRow(r, mine) {
  const name = h('input', { value: r.name, maxLength: 24, 'aria-label': 'Название роли' });
  const color = h('input', { type: 'color', value: r.color || '#99aab5', 'aria-label': 'Цвет' });
  const none = h('input', { type: 'checkbox', checked: !r.color }), hoist = h('input', { type: 'checkbox', checked: !!r.hoist });
  const bits = PERM_NAMES.map(([bit, label]) => ({ bit, label, el: h('input', { type: 'checkbox', checked: !!(r.perms & bit), disabled: !(mine & bit) }) }));
  const save = () => send({ t: 'roleedit', id: r.id, name: name.value, color: none.checked ? '' : color.value, hoist: hoist.checked, perms: bits.reduce((a, x) => a | (x.el.checked ? x.bit : 0), 0) });
  const sw = h('span', { className: 'swatch' });
  if (r.color) sw.style.background = r.color;
  return h('details', { className: 'rolebox' },
    h('summary', {}, sw, r.name),
    h('div', { className: 'col' },
      field('Название', name), h('div', { className: 'row' }, field('Цвет', color), h('label', { className: 'check' }, none, 'без цвета'), h('label', { className: 'check' }, hoist, 'Отдельно в списке')),
      ...bits.map((x) => h('label', { className: 'check' }, x.el, x.label)),
      h('div', { className: 'row' }, btn('Сохранить', save, 'primary'), btn('Удалить роль', () => { if (confirm(`Удалить роль «${r.name}»?`)) send({ t: 'roledel', id: r.id }); }, 'danger'))));
}

// ---- channel settings and webhooks ----
let whView = null;
export function onWebhooks(m) { if (whView?.ch === m.ch) whView.show(m.rows); }
export function openChannelSettings(chId) {
  const c = chan(chId);
  if (!c?.guild) return;
  const name = h('input', { value: c.name, maxLength: 32 }), topic = h('input', { value: c.topic ?? '', maxLength: 120, placeholder: 'О чём этот канал' });
  const body = h('div', { className: 'settings-one' });
  const d = modal(`${c.kind === 'voice' ? 'Голосовой' : 'Текстовый'} канал · ${c.name}`, body, { wide: true });
  body.append(section('Канал', h('form', { className: 'col', onsubmit: (e) => { e.preventDefault(); send({ t: 'chedit', ch: chId, name: name.value, topic: topic.value }); toast('Сохранено'); } },
    field('Название', name), c.kind === 'text' ? field('Тема', topic) : '', h('button', { className: 'primary', textContent: 'Сохранить' }))));
  if (c.kind === 'text') {
    const list = h('div', { className: 'col' }), wn = h('input', { maxLength: 24, placeholder: 'Имя вебхука', 'aria-label': 'Имя вебхука' });
    const url = (t) => `${location.origin}${location.pathname}hook/${t}`;
    const show = (rows) => list.replaceChildren(...rows.map((w) => h('div', { className: 'wh' }, h('b', { textContent: w.name }),
      btn('Скопировать URL', async () => { try { await navigator.clipboard.writeText(url(w.token)); toast('URL скопирован'); } catch { toast('Не удалось скопировать'); } }),
      btn('Удалить', () => send({ t: 'whdel', token: w.token }), 'danger'))));
    whView = { ch: chId, show };
    d.addEventListener('close', () => { if (whView?.show === show) whView = null; });
    send({ t: 'whlist', ch: chId });
    body.append(section('Вебхуки', h('small', { className: 'dim', textContent: 'Программы могут писать в канал: POST на URL с телом {"text": "…"}, не чаще 30 запросов за 10 секунд. URL — секрет.' }), list,
      h('form', { className: 'row', onsubmit: (e) => { e.preventDefault(); if (wn.value.trim()) { send({ t: 'whcreate', ch: chId, name: wn.value }); wn.value = ''; } } }, wn, h('button', { className: 'primary', textContent: 'Создать' }))));
  }
  body.append(section('Опасная зона', btn('Удалить канал', () => { if (confirm(`Удалить канал «${c.name}» вместе с сообщениями?`)) { send({ t: 'delch', ch: chId }); d.close(); } }, 'danger')));
}

// ---- group chats: create, or manage an existing one ----
function candidates() {
  const ids = new Set(S.friends.filter((f) => f.state === 'ok').map((f) => f.user));
  const friends = new Set(ids);
  for (const m of S.members) if (S.guilds.some((g) => g.id === m.guild)) ids.add(m.user);
  ids.delete(S.me.id);
  return [...ids].filter((id) => !user(id)?.bot).map((id) => ({ id, name: nameOf(id), friend: friends.has(id) })).sort((a, b) => b.friend - a.friend || a.name.localeCompare(b.name));
}
export function openGroupDialog(chId) {
  const c = typeof chId === 'number' ? chan(chId) : null;
  const filter = h('input', { type: 'search', placeholder: 'Найти человека', 'aria-label': 'Найти человека' });
  const list = h('div', { className: 'pick' }), name = h('input', { maxLength: 32, placeholder: 'Название группы (необязательно)' });
  const chosen = new Set();
  const have = new Set(c ? [S.me.id, ...c.peers] : []);
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    list.replaceChildren(...candidates().filter((x) => !have.has(x.id) && x.name.toLowerCase().includes(q)).map((x) => {
      const cb = h('input', { type: 'checkbox', checked: chosen.has(x.id), onchange: () => { if (cb.checked) { if (c) { send({ t: 'gdmadd', ch: c.id, user: x.id }); d.close(); return; } chosen.add(x.id); } else chosen.delete(x.id); } });
      return h('label', { className: 'check' }, cb, avatarOf(x.id, 'sm'), x.name, x.friend ? h('small', { className: 'dim', textContent: 'друг' }) : '');
    }));
    if (!list.children.length) list.append(h('div', { className: 'empty', textContent: 'Некого добавить: можно звать друзей и тех, с кем у вас общий сервер.' }));
  };
  filter.oninput = draw;
  const kids = [];
  if (c) kids.push(section('Участники', h('div', { className: 'col' }, ...[S.me.id, ...c.peers].map((id) => h('div', { className: 'frow' }, withDot(id), h('b', { textContent: nameOf(id) }))))), section('Добавить', filter, list),
    btn('Покинуть группу', () => { if (confirm('Покинуть этот чат?')) { send({ t: 'gdmleave', ch: c.id }); d.close(); } }, 'danger'));
  else kids.push(h('p', { className: 'dim', textContent: 'Выберите от 2 до 9 человек.' }), filter, list, name,
    btn('Создать группу', () => { if (chosen.size < 2) return toast('Выберите хотя бы двоих'); send({ t: 'gdm', users: [...chosen], name: name.value }); d.close(); }, 'primary'));
  const d = modal(c ? `Группа «${chanTitle(c)}»` : 'Новая группа', kids);
  draw();
}
