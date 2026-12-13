// The gatekeeper's own read of the page. Read-only: no click, no fill.
import { notte } from "../../notte";
import { hide, valueJs, type PageMask } from "../../trust/credentials/mask";

const snapshotJs = (mask?: PageMask) => `(() => {
  ${valueJs(mask)}
  const vals = [...document.querySelectorAll('input:not([type=hidden]):not([type=password]),select,textarea')].map((e) =>
    e.tagName === 'SELECT' ? (e.options[e.selectedIndex] || {}).text :
    (e.type === 'radio' || e.type === 'checkbox') ? (e.checked ? 'CHECKED: ' + (((e.labels && e.labels[0]) || {}).innerText || e.value) : '') : val(e));
  return JSON.stringify(document.body.innerText + '\\n' + vals.filter(Boolean).join('\\n'));
})()`;

export async function pageSnapshot(sessionId: string, mask?: PageMask): Promise<string> {
  const r = await notte().sessions.execute(sessionId, { type: "evaluate_js", code: snapshotJs(mask) });
  const raw = (r.data as { markdown?: string } | undefined)?.markdown ?? "";
  try {
    let v: unknown = JSON.parse(raw);
    if (typeof v === "string" && v.startsWith('"')) v = JSON.parse(v);
    return hide(mask, String(v));
  } catch {
    return hide(mask, raw);
  }
}
