// Linking a user's own accounts, asked for in a conversation on any channel:
//   channel -> talking model (link_site, link_payment) -> this runner (Notte primitives) -> store (memory)
// link_site: a private live browser on the user's own Notte profile. They sign in there themselves; the session is
//   saved to the profile, so later chores start signed in. No password passes through this process or a model.
// link_payment: Notte's payment wallet link (Stripe Link). They add the card on Notte's page; we never see it.
// Both links go straight to the user's Telegram or phone. The model is told only that a link was sent.
export type LinkDeps = {
  /** Message to the user's Telegram, or a text to their phone. False when they have neither. */
  send: (userId: string, text: string) => Promise<boolean>;
  /** The user's Notte profile id, created if missing. */
  profileFor: (userId: string) => Promise<string | undefined>;
  startLogin: (profileId: string, url: string) => Promise<{ sessionId: string; viewerUrl: string }>;
  stopSession: (sessionId: string) => Promise<unknown>;
  wallet: {
    status: () => Promise<{ status: string; connection_url?: string | null; connection_phrase?: string | null }>;
    connect: (mode: "test" | "live") => Promise<{ status: string; connection_url?: string | null; connection_phrase?: string | null }>;
  };
  /** Notte has one wallet per account, so one user owns it. */
  walletOwner: () => string;
  mode?: "test" | "live";
  /** Store: what was linked, so the talking model knows next time. */
  remember: (userId: string, key: string, value: string) => Promise<void>;
  now?: () => number;
};

const MAX_OPEN_MS = 14 * 60_000; // the Notte login session idles out at 15 minutes

export function createLinks(deps: LinkDeps) {
  const open = new Map<string, { sessionId: string; host: string; at: number }>();
  const now = deps.now ?? Date.now;

  async function linkSite(userId: string, site: string): Promise<string> {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`);
    } catch {
      return "That is not a website address. Ask them which site, for example chase.com.";
    }
    if (url.protocol !== "https:") return "Only https sites can be linked.";
    const profileId = await deps.profileFor(userId).catch(() => undefined);
    if (!profileId) return "This user has no browser profile yet, so nothing was sent. Tell them it could not be set up right now.";
    const old = open.get(userId);
    if (old) await deps.stopSession(old.sessionId).catch(() => {});
    const { sessionId, viewerUrl } = await deps.startLogin(profileId, url.href);
    const sent = await deps.send(userId, `Open this private link and sign in to ${url.host} yourself: ${viewerUrl}\nIt controls a browser that is only yours, so do not share it. When you see your signed-in page, reply DONE. It closes in 14 minutes.`);
    if (!sent) {
      await deps.stopSession(sessionId).catch(() => {});
      return "They have no Telegram chat or phone number to send the link to, so nothing was sent.";
    }
    open.set(userId, { sessionId, host: url.host, at: now() });
    return `A private sign-in link for ${url.host} was sent to their Telegram or phone. Tell them to open it, sign in themselves, and reply DONE.`;
  }

  async function linkPayment(userId: string): Promise<string> {
    if (userId !== deps.walletOwner())
      return "No card is stored for this user: the agent's card wallet is one per agent account and belongs to another user. Tell them that when a payment needs a card, they get a private live link at that moment and type the card themselves. Nothing was sent.";
    const have = await deps.wallet.status().catch(() => undefined);
    if (have?.status === "connected") return "Their payment wallet is already linked. Nothing was sent.";
    const w = have?.status === "awaiting_connection" && have.connection_url ? have : await deps.wallet.connect(deps.mode ?? "test");
    if (!w.connection_url) return `Notte gave no link (wallet status ${w.status}). Nothing was sent.`;
    const sent = await deps.send(userId, `Open this link to add your card to your payment wallet: ${w.connection_url}${w.connection_phrase ? `\nThe page should show this phrase: ${w.connection_phrase}` : ""}\nThe card is kept by the wallet, not by me. Every payment still needs your approval call and passcode.`);
    if (!sent) return "They have no Telegram chat or phone number to send the link to, so nothing was sent.";
    await deps.remember(userId, "payment wallet", `link sent (${deps.mode ?? "test"} mode)`).catch(() => {});
    return "The payment link was sent to their Telegram or phone. Tell them to open it and add their card there. Each payment still needs their approval call.";
  }

  /** Runs before any model: takes DONE or CANCEL while a sign-in link is open. */
  async function intercept(m: { userId: string; text: string }): Promise<{ consumed: boolean; reply?: string }> {
    const p = open.get(m.userId);
    if (!p) return { consumed: false };
    const word = /^\s*(done|cancel)\s*[.!]?\s*$/i.exec(m.text)?.[1].toLowerCase();
    if (!word) return { consumed: false };
    open.delete(m.userId);
    await deps.stopSession(p.sessionId).catch(() => {}); // stopping is what saves the sign-in to the profile
    if (word === "cancel") return { consumed: true, reply: `Closed. ${p.host} was not linked.` };
    if (now() - p.at > MAX_OPEN_MS) return { consumed: true, reply: `That link had already closed, so ${p.host} may not be saved. Ask me to link it again.` };
    await deps.remember(m.userId, `linked site ${p.host}`, "signed in by the user in their own browser profile").catch(() => {});
    return { consumed: true, reply: `Saved. I will start signed in to ${p.host} from now on.` };
  }

  return { linkSite, linkPayment, intercept };
}
