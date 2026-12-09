export const $ = (id) => document.getElementById(id);
// attribute-style keys (aria-*, data-*) go through setAttribute, everything else is a property; text is never parsed as HTML
export const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (k.includes('-')) e.setAttribute(k, v); else e[k] = v; }
  e.append(...kids);
  return e;
};
