// Local start page of the desktop client: remembers the server address and opens the server's own web client.
const KEY = 'tavern-server';
const $ = (id) => document.getElementById(id);

function normalize(raw) {
  let s = raw.trim();
  if (!s) throw new Error('Введите адрес сервера');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Нужен адрес вида https://…');
  const hash = u.hash; // an invite link (#join=code) is kept for the first visit only
  u.hash = '';
  if (!u.pathname.endsWith('/')) u.pathname += '/'; // the web client resolves its websocket relative to this path
  return { url: u.href, hash };
}

async function reachable(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try { await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal }); return true; }
  catch { return false; } finally { clearTimeout(timer); }
}

function say(text, info = false) { $('err').textContent = text; $('err').className = info ? 'info' : ''; }

async function go(raw) {
  let target;
  try { target = normalize(raw); } catch (e) { return say(e.message); }
  $('go').disabled = true; say('Подключаюсь…', true);
  if (!(await reachable(target.url))) { $('go').disabled = false; return say('Сервер не отвечает: проверьте адрес и сеть'); }
  localStorage.setItem(KEY, target.url);
  location.replace(target.url + target.hash);
}

$('f').onsubmit = (e) => { e.preventDefault(); go($('url').value); };
const saved = localStorage.getItem(KEY) ?? '';
$('url').value = saved;
if (saved && !new URLSearchParams(location.search).has('change')) go(saved);
