// Reads a seat map in one call. A seat map is hundreds of small elements; reading it through observe takes many
// steps and the model has to guess which row is the back. This runs once in the page: finds the seat elements,
// groups them into rows by where they sit on screen, works out which side the screen is on, and returns the rows
// from the back with the free seats and a selector to click for each. Read only.
import { antiBot, notte, stopSession } from "../../notte";
import { evalRaw, parseEvaluated } from "./page";

export type Seat = { label: string; selector: string };
/** Rows are listed from the back. When any row has a free seat, only rows with free seats are listed, so the first one is the furthest-back row you can book. */
export type SeatRow = { row: string; free: number; taken: number; seats: Seat[] };
export type SeatMap = { found: boolean; screen: "top" | "bottom" | "unknown"; totalFree: number; rowsFromBack: SeatRow[]; note?: string };

/** The code that runs in the page. Exported so a test page can run the same thing. */
export const SEAT_MAP_JS = `(() => {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width >= 6 && r.height >= 6 && r.width <= 90 && r.height <= 90 && r.bottom > 0 ? r : null; };
  const sel = 'a,button,div,span,li,td,rect,circle,path,g,use,label,input';
  const looks = (e) => { const s = ((e.getAttribute('class') || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.id || '') + ' ' + (e.getAttribute('data-testid') || '') + ' ' + [...e.attributes].filter((a) => a.name.startsWith('data-')).map((a) => a.name).join(' ')).toLowerCase(); return /seat/.test(s) && !/seat-?(map|layout|container|wrapper|legend|plan|row|section|area|selection|picker|count|qty)\\b|select seats|(^|[\\s"'])seat-?map([\\s"']|$)/.test(s); };
  let els = [...document.querySelectorAll(sel)].filter((e) => looks(e) && vis(e));
  els = els.filter((e) => !els.some((o) => o !== e && e.contains(o)));
  if (els.length < 6) return JSON.stringify({ found: false, screen: 'unknown', totalFree: 0, rowsFromBack: [], note: 'No seat elements found in the page. The map may be drawn as a picture: look at it with send_screenshot or observe.' });
  const status = (e) => { const s = ((e.getAttribute('class') || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.getAttribute('title') || '') + ' ' + (e.getAttribute('data-status') || '') + ' ' + (e.getAttribute('data-state') || '')).toLowerCase(); if (e.disabled || e.getAttribute('aria-disabled') === 'true' || /sold|booked|taken|occupied|unavailable|not available|blocked|reserved|disabled|filled/.test(s)) return 'taken'; return 'free'; };
  const css = (e) => { if (e.id && document.querySelectorAll('#' + CSS.escape(e.id)).length === 1) return '#' + CSS.escape(e.id); const parts = []; let n = e; while (n && n.nodeType === 1 && n !== document.body) { if (n.id && document.querySelectorAll('#' + CSS.escape(n.id)).length === 1) { parts.unshift('#' + CSS.escape(n.id)); return parts.join(' > '); } const tag = n.tagName.toLowerCase(); const sib = [...n.parentElement.children].filter((c) => c.tagName === n.tagName); parts.unshift(sib.length > 1 ? tag + ':nth-of-type(' + (sib.indexOf(n) + 1) + ')' : tag); n = n.parentElement; } return 'body > ' + parts.join(' > '); };
  const label = (e) => (e.getAttribute('aria-label') || e.getAttribute('title') || e.getAttribute('data-seat') || e.getAttribute('data-seat-id') || (e.textContent || '').trim() || e.id || '').replace(/\\s+/g, ' ').slice(0, 40);
  const items = els.map((e) => { const r = e.getBoundingClientRect(); return { e, x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height, st: status(e), label: label(e) }; });
  const tol = Math.max(4, items.reduce((n, i) => n + i.h, 0) / items.length / 2);
  items.sort((a, b) => a.y - b.y);
  const rows = [];
  for (const it of items) { const last = rows[rows.length - 1]; if (last && Math.abs(last.y - it.y) <= tol) { last.items.push(it); last.y = (last.y * (last.items.length - 1) + it.y) / last.items.length; } else rows.push({ y: it.y, items: [it] }); }
  const real = rows.filter((r) => r.items.length >= 3);
  if (real.length === 0) return JSON.stringify({ found: false, screen: 'unknown', totalFree: 0, rowsFromBack: [], note: 'Seat elements were found but they do not form rows.' });
  const scr = [...document.querySelectorAll('div,span,p,text,h1,h2,h3,h4,svg text')].find((e) => /^\\s*(screen|stage|all eyes this way)/i.test((e.textContent || '').trim()) && (e.textContent || '').trim().length < 60 && e.getBoundingClientRect().width > 0);
  const top = real[0].y, bottom = real[real.length - 1].y;
  let screen = 'unknown';
  if (scr) { const sy = scr.getBoundingClientRect().top; screen = Math.abs(sy - top) <= Math.abs(sy - bottom) ? 'top' : 'bottom'; }
  const ordered = screen === 'bottom' ? real : [...real].reverse();
  const mid = (r) => r.items.reduce((n, i) => n + i.x, 0) / r.items.length;
  const rowName = (r) => { for (const i of r.items) { const m = /row\\s*([A-Za-z]{1,2}|\\d{1,2})\\b/i.exec(i.label) || /^([A-Za-z]{1,2})[-\\s]?\\d{1,3}$/.exec(i.label); if (m) return m[1].toUpperCase(); } return ''; };
  const out = ordered.map((r, idx) => { const free = r.items.filter((i) => i.st === 'free'); const c = mid(r); free.sort((a, b) => Math.abs(a.x - c) - Math.abs(b.x - c)); return { row: rowName(r) || ('row ' + (idx + 1) + ' from the back'), free: free.length, taken: r.items.length - free.length, seats: free.slice(0, 8).map((i) => ({ label: i.label, selector: css(i.e) })) }; });
  return JSON.stringify({ found: true, screen, totalFree: out.reduce((n, r) => n + r.free, 0), rowsFromBack: (() => { const withFree = out.filter((r) => r.free > 0); return (withFree.length ? withFree : out).slice(0, 6); })(), note: screen === 'unknown' ? 'No screen label was found, so the back was taken to be the bottom of the map. Check with a screenshot if it matters.' : undefined });
})()`;

export async function readSeatMap(sessionId: string): Promise<SeatMap> {
  const raw = await evalRaw(sessionId, SEAT_MAP_JS);
  return parseEvaluated<SeatMap>(raw) ?? { found: false, screen: "unknown", totalFree: 0, rowsFromBack: [], note: "The page could not be read." };
}

export type ShowSeats = { name: string; url: string; found: boolean; screen?: SeatMap["screen"]; totalFree?: number; backRow?: { row: string; free: number; seats: Seat[] }; rowsFromBack?: Array<{ row: string; free: number }>; note?: string };

/**
 * Seat maps of several showtimes at once. Each address opens in its own short-lived browser, all at the same time,
 * so four showtimes take as long as one. Read only: nothing is clicked. At most MAX_PARALLEL_MAPS pages.
 */
export const MAX_PARALLEL_MAPS = 4;
export async function readSeatMapsAt(pages: Array<{ name: string; url: string }>, settleMs = 4000): Promise<ShowSeats[]> {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return Promise.all(
    pages.slice(0, MAX_PARALLEL_MAPS).map(async ({ name, url }): Promise<ShowSeats> => {
      let sessionId: string | undefined;
      try {
        const s = await notte().sessions.start({ ...antiBot(), viewport_width: 1280, viewport_height: 800, idle_timeout_minutes: 3, max_duration_minutes: 5, tags: { purpose: "seat-map" } });
        sessionId = s.session_id;
        const g = await notte().sessions.execute(sessionId, { type: "goto", url });
        if (!g.success) return { name, url, found: false, note: `The page did not open: ${String(g.message).slice(0, 120)}` };
        await wait(settleMs);
        let m = await readSeatMap(sessionId);
        if (!m.found) {
          await wait(3000); // seat maps often draw a moment after the page loads
          m = await readSeatMap(sessionId);
        }
        if (!m.found) return { name, url, found: false, note: m.note ?? "No seat map on that page. It may need a ticket count or a sign-in first: open it in your own browser." };
        const back = m.rowsFromBack.find((r) => r.free > 0);
        return { name, url, found: true, screen: m.screen, totalFree: m.totalFree, ...(back ? { backRow: { row: back.row, free: back.free, seats: back.seats.slice(0, 4) } } : {}), rowsFromBack: m.rowsFromBack.slice(0, 4).map((r) => ({ row: r.row, free: r.free })), ...(m.note ? { note: m.note } : {}) };
      } catch (e) {
        return { name, url, found: false, note: `Could not read it: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
      } finally {
        if (sessionId) await stopSession(sessionId);
      }
    }),
  );
}
