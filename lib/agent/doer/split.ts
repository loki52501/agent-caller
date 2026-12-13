// Shared-cost arithmetic done by code, not in the model's head (Magentic-One hands derived facts to code the same way).
export type SplitInput = {
  people: string[];
  costs: { paidBy: string; amount: number; what?: string }[];
  alreadySent?: { from: string; to: string; amount: number }[];
};
export type SplitResult = { total: number; share: number; balances: Record<string, number>; transfers: { from: string; to: string; amount: number }[] } | { error: string };

const cents = (n: number) => Math.round(n * 100);

/** Equal split. balances: positive = is owed, negative = owes. transfers: who should still pay whom, in dollars. */
export function splitCosts(i: SplitInput): SplitResult {
  const people = [...new Set(i.people.map((p) => p.trim()))].filter(Boolean);
  if (people.length < 2) return { error: "List at least two people, the user included." };
  const known = (p: string) => people.includes(p.trim());
  const bad = [...i.costs.map((c) => c.paidBy), ...(i.alreadySent ?? []).flatMap((t) => [t.from, t.to])].find((p) => !known(p));
  if (bad !== undefined) return { error: `"${bad}" is not in people. Use the exact same names.` };
  const total = i.costs.reduce((a, c) => a + cents(c.amount), 0);
  const share = Math.round(total / people.length);
  const bal: Record<string, number> = Object.fromEntries(people.map((p) => [p, -share]));
  for (const c of i.costs) bal[c.paidBy.trim()] += cents(c.amount);
  for (const t of i.alreadySent ?? []) { bal[t.from.trim()] += cents(t.amount); bal[t.to.trim()] -= cents(t.amount); }
  const debt = people.filter((p) => bal[p] < 0).map((p) => ({ p, c: -bal[p] }));
  const cred = people.filter((p) => bal[p] > 0).map((p) => ({ p, c: bal[p] }));
  const transfers: { from: string; to: string; amount: number }[] = [];
  for (const d of debt)
    for (const k of cred) {
      const x = Math.min(d.c, k.c);
      if (x <= 0) continue;
      transfers.push({ from: d.p, to: k.p, amount: x / 100 });
      d.c -= x; k.c -= x;
    }
  return { total: total / 100, share: share / 100, balances: Object.fromEntries(people.map((p) => [p, bal[p] / 100])), transfers };
}
