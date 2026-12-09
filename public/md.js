import { h } from './dom.js';

// **bold** __underline__ *italic* _italic_ ~~strike~~ ||spoiler|| `code` links @mentions #channels, and ``` blocks, > quotes. Builds DOM nodes, never HTML.
const INLINE = /`([^`\n]+)`|\*\*(.+?)\*\*|__(.+?)__|\*(?!\s)(.+?)(?<!\s)\*|(?<![\p{L}\p{N}])_(?!\s)(.+?)(?<!\s)_(?![\p{L}\p{N}])|~~(.+?)~~|\|\|(.+?)\|\||(https?:\/\/[^\s<]*[^\s<.,;:!?)\]])|(@everyone|@[\p{L}\p{N}_.-]{2,24})|(?<![\p{L}\p{N}&#])#([\p{L}\p{N}_-]{1,32})/gsu;

function inline(s, ctx) {
  const out = [];
  let i = 0;
  for (const m of s.matchAll(INLINE)) {
    if (m.index > i) out.push(s.slice(i, m.index));
    i = m.index + m[0].length;
    const [, code, bold, under, ital, ital2, strike, spoil, url, men, chname] = m;
    if (code != null) out.push(h('code', { textContent: code }));
    else if (bold != null) out.push(h('strong', {}, ...inline(bold, ctx)));
    else if (under != null) out.push(h('u', {}, ...inline(under, ctx)));
    else if (ital != null || ital2 != null) out.push(h('em', {}, ...inline(ital ?? ital2, ctx)));
    else if (strike != null) out.push(h('s', {}, ...inline(strike, ctx)));
    else if (spoil != null) out.push(h('span', { className: 'spoiler', onclick: (e) => e.currentTarget.classList.add('shown') }, ...inline(spoil, ctx)));
    else if (url != null) out.push(h('a', { href: url, textContent: url, target: '_blank', rel: 'noopener noreferrer' }));
    else if (chname != null) {
      const c = ctx.channel(chname);
      if (c) out.push(h('a', { className: 'chan-mention', href: '#', textContent: `#${c.name}`, onclick: (e) => { e.preventDefault(); ctx.open(c); } }));
      else out.push(m[0]);
    } else {
      const core = men.replace(/[.-]+$/, ''); // "@bob." is a mention of bob followed by a full stop
      const name = core.slice(1);
      if (ctx.isUser(name)) out.push(h('span', { className: `mention-pill${ctx.isMe(name) ? ' me' : ''}`, textContent: core }), men.slice(core.length));
      else out.push(men);
    }
  }
  if (i < s.length) out.push(s.slice(i));
  return out;
}

export function renderMd(text, ctx) {
  const frag = document.createDocumentFragment();
  const parts = text.split(/```([\s\S]*?)```/);
  parts.forEach((part, i) => {
    if (i % 2) return void frag.append(h('pre', {}, h('code', { textContent: part.replace(/^[\w+-]*\n/, '').replace(/\n$/, '') })));
    if (i > 0) part = part.replace(/^\n/, '');
    if (i < parts.length - 1) part = part.replace(/\n$/, '');
    const lines = part.split('\n');
    lines.forEach((line, j) => {
      if (line.startsWith('> ')) return void frag.append(h('blockquote', {}, ...inline(line.slice(2), ctx)));
      frag.append(...inline(line, ctx));
      if (j < lines.length - 1) frag.append('\n');
    });
  });
  return frag;
}
