// The gatekeeper's own read of the page. Read-only: no click, no fill.
import { notte } from "../../notte";

const SNAPSHOT = `(() => {
  const vals = [...document.querySelectorAll('input:not([type=hidden]):not([type=password]),select,textarea')].map((e) =>
    e.tagName === 'SELECT' ? (e.options[e.selectedIndex] || {}).text :
    (e.type === 'radio' || e.type === 'checkbox') ? (e.checked ? 'CHECKED: ' + (((e.labels && e.labels[0]) || {}).innerText || e.value) : '') : e.value);
  return JSON.stringify(document.body.innerText + '\\n' + vals.filter(Boolean).join('\\n'));
})()`;

export async function pageSnapshot(sessionId: string): Promise<string> {
  const r = await notte().sessions.execute(sessionId, { type: "evaluate_js", code: SNAPSHOT });
  const raw = (r.data as { markdown?: string } | undefined)?.markdown ?? "";
  try {
    let v: unknown = JSON.parse(raw);
    if (typeof v === "string" && v.startsWith('"')) v = JSON.parse(v);
    return String(v);
  } catch {
    return raw;
  }
}
