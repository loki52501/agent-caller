import { evalRaw, parseEvaluated } from "./page";

/** Pages sites often have but do not link from their menus (service stop/start, cancel, move, claims). */
export const COMMON_PATHS = [
  "/service", "/service/stop", "/service/start", "/cancel", "/cancel-service", "/move", "/account", "/settings",
  "/billing", "/autopay", "/cards", "/limits", "/security", "/lock", "/replace", "/plan", "/subscription", "/help", "/support", "/claims", "/dispute", "/report",
];

export type FoundPage = { path: string; title: string };

/**
 * Probe common paths on the current site from inside the page: same-origin GETs with the session's cookies, so
 * signed-in pages count. GET only, so nothing is changed. The site's /s/<name> prefix (proxied worlds) is kept.
 */
export const findPagesJs = (paths: string[]) => `(async () => {
  const m = location.pathname.match(/^\\/s\\/[^/]+/);
  const base = location.origin + (m ? m[0] : '');
  const out = [];
  for (const p of ${JSON.stringify(paths)}) {
    try {
      const r = await fetch(base + p, { credentials: 'include', redirect: 'follow' });
      if (!r.ok) continue;
      const html = await r.text();
      const t = (html.match(/<title>([^<]*)<\\/title>/i) || [])[1] || '';
      if (r.url.replace(/\\/$/, '') === base || /sign in|log in/i.test(t)) continue;
      out.push({ path: (m ? m[0] : '') + p, title: t.trim().slice(0, 80) });
    } catch (e) {}
  }
  return JSON.stringify(out);
})()`;

export async function findPages(sessionId: string, paths: string[] = COMMON_PATHS): Promise<FoundPage[]> {
  return parseEvaluated<FoundPage[]>(await evalRaw(sessionId, findPagesJs(paths))) ?? [];
}
