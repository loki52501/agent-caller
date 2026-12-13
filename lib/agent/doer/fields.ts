// Form controls straight from the DOM (copied from lib/agent/tools.ts). Notte's observe can miss bare <input>s.
// Values of passwords and of fields code filled read as dots.
import { valueJs, type PageMask } from "../../trust/credentials/mask";

export const listFieldsJs = (mask?: PageMask) => `(() => {
  ${valueJs(mask)}
  const path = (e) => { const p = []; for (; e && e.nodeType === 1 && e !== document.body; e = e.parentElement) {
    let i = 1, s = e; while ((s = s.previousElementSibling)) if (s.tagName === e.tagName) i++;
    p.unshift(e.tagName.toLowerCase() + ':nth-of-type(' + i + ')'); } return 'body > ' + p.join(' > '); };
  const q = (v) => JSON.stringify(String(v));
  return [...document.querySelectorAll('input:not([type=hidden]),select,textarea,button,[role=button]')]
    .filter((e) => e.getClientRects().length).slice(0, 60).map((e) => {
      const tag = e.tagName.toLowerCase(), type = (e.getAttribute('type') || '').toLowerCase();
      const isBtn = tag === 'button' || type === 'button' || type === 'submit' || e.getAttribute('role') === 'button';
      const selector = e.id ? '#' + CSS.escape(e.id) : e.name ? tag + '[name=' + q(e.name) + ']' : isBtn && e.value ? tag + '[value=' + q(e.value) + ']' : path(e);
      const label = (e.getAttribute('aria-label') || (e.labels && e.labels[0] && e.labels[0].innerText) || e.placeholder
        || (isBtn ? e.value || e.innerText : '') || (e.closest('tr,li,p,div') || e).innerText.split('\\n')[0] || e.name || '').trim();
      const value = tag === 'select' ? 'options: ' + [...e.options].map((o) => o.text).slice(0, 8).join(' | ')
        : (e.type === 'checkbox' || e.type === 'radio') ? (e.checked ? '[ticked] ' : '[not ticked] ') + String(e.value || '') : String(val(e) || '');
      return { selector, type: isBtn ? 'button' : tag === 'select' ? 'select' : 'input', label: label.slice(0, 80), value: value.slice(0, 60) };
    });
})()`;
