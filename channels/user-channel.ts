// One way for a running chore to reach its user, whatever channel they are on:
//   send a message, send a picture (a browser screenshot), or ask for the fields of a form.
// The agent process sets this up once; the doer's tools call userChannel().
// Never used for secrets: logins and passcodes have their own flows that keep them away from models.
export type FormField = { key: string; label: string };
export type AskResult = { answered: true; answers: Record<string, string> } | { answered: false; why: "no_channel" | "timeout" | "cancelled" };

export interface UserChannel {
  send(userId: string, text: string): Promise<boolean>;
  /** A PNG or JPEG. `via` says where it went; "none" means the user has no channel that takes pictures. */
  sendImage(userId: string, image: Uint8Array, caption?: string): Promise<{ sent: boolean; via: "telegram" | "sms" | "none" }>;
  /** Asks the user to fill in the fields and waits for the reply. */
  ask(userId: string, question: string, fields: FormField[], timeoutMs?: number): Promise<AskResult>;
}

type G = typeof globalThis & { __userChannel?: UserChannel };
export const setUserChannel = (c: UserChannel | undefined) => void ((globalThis as G).__userChannel = c);
export const userChannel = (): UserChannel | undefined => (globalThis as G).__userChannel;

const SECRET_FIELD = /pass(word|code)?|pin\b|cvv|cvc|card.?number|ssn|social.?security|security.?code/i;

/**
 * Does this field ask the user for a secret? A list of numbered options may mention a card or a pass ("2) United,
 * $270 per passenger"), so only the text before the first option is checked there. Without at least two numbered
 * options the whole label is checked, whatever the field is called.
 */
export function asksForSecret(question: string, field: FormField, secret: RegExp = SECRET_FIELD): boolean {
  const label = field.label ?? "";
  const firstOption = label.search(/(^|\s)1\s?[).:]\s/);
  const isOptions = firstOption >= 0 && /(^|\s)2\s?[).:]\s/.test(label.slice(firstOption));
  const checked = isOptions ? label.slice(0, firstOption) : label;
  return secret.test(field.key === "choice" ? "" : field.key) || secret.test(checked) || secret.test(question);
}

/** The message a user sees for a form, and how to read their reply. One field may be answered with a bare line. */
export function formMessage(question: string, fields: FormField[]): string {
  // One field: its label carries the detail (for a choice, the numbered options), so it is shown too.
  if (fields.length <= 1) {
    const label = fields[0]?.label?.trim() ?? "";
    return `${question}${label && !question.includes(label) ? `\n${label}` : ""}\nReply with your answer.`;
  }
  return `${question}\nReply in one message, one line each:\n${fields.map((f) => `${f.key}: (${f.label})`).join("\n")}\nOr reply CANCEL to stop.`;
}

export function parseFormReply(text: string, fields: FormField[]): Record<string, string> | undefined {
  const t = text.trim();
  if (!t) return undefined;
  if (fields.length === 1 && !/^[\w .-]{1,40}:\s/.test(t)) return { [fields[0].key]: t };
  const out: Record<string, string> = {};
  for (const line of t.split(/\r?\n/)) {
    const m = /^\s*([^:]{1,40}):\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = m[1].trim().toLowerCase();
    const f = fields.find((x) => x.key.toLowerCase() === name || x.label.toLowerCase() === name);
    if (f) out[f.key] = m[2];
  }
  return fields.every((f) => out[f.key]) ? out : undefined;
}

/**
 * Builds a UserChannel from plain senders. `intercept` must be called first on every inbound
 * message, like the other intercepts: it takes the reply to a pending form.
 */
export function createUserChannel(opts: {
  sendText: (userId: string, text: string) => Promise<boolean>;
  sendPhoto?: (userId: string, image: Uint8Array, caption?: string) => Promise<boolean>;
  /** A second way to put a question to the user, such as a phone call. True when it was placed. The question stays open if either way worked. */
  alsoAsk?: (userId: string, question: string) => Promise<boolean>;
}) {
  const pending = new Map<string, { fields: FormField[]; settle: (r: AskResult) => void; tries: number }>();

  const channel: UserChannel = {
    send: (userId, text) => opts.sendText(userId, text).catch(() => false),
    async sendImage(userId, image, caption) {
      if (opts.sendPhoto && (await opts.sendPhoto(userId, image, caption).catch(() => false))) return { sent: true, via: "telegram" };
      // A text cannot carry the picture, so say so instead of pretending.
      await opts.sendText(userId, `${caption ? `${caption} ` : ""}I have a screenshot for you, but I can only send pictures to Telegram. Connect Telegram and ask me again.`).catch(() => false);
      return { sent: false, via: "none" };
    },
    ask(userId, question, fields, timeoutMs = 5 * 60_000) {
      const bad = fields.find((f) => asksForSecret(question, f));
      if (bad) return Promise.resolve({ answered: false, why: "cancelled" } as AskResult);
      return new Promise<AskResult>((resolve) => {
        pending.get(userId)?.settle({ answered: false, why: "cancelled" });
        const timer = setTimeout(() => settle({ answered: false, why: "timeout" }), timeoutMs);
        const settle = (r: AskResult) => {
          if (pending.get(userId)?.settle !== settle) return;
          clearTimeout(timer);
          pending.delete(userId);
          resolve(r);
        };
        pending.set(userId, { fields, settle, tries: 0 });
        void (async () => {
          const [chat, other] = await Promise.all([
            opts.sendText(userId, formMessage(question, fields)).catch(() => false),
            opts.alsoAsk ? opts.alsoAsk(userId, formMessage(question, fields)).catch(() => false) : Promise.resolve(false),
          ]);
          if (!chat && !other) settle({ answered: false, why: "no_channel" });
        })();
      });
    },
  };

  async function intercept(m: { userId: string; text: string }): Promise<{ consumed: boolean; reply?: string }> {
    const p = pending.get(m.userId);
    if (!p) return { consumed: false };
    if (/^\s*(cancel|stop)\s*$/i.test(m.text)) {
      p.settle({ answered: false, why: "cancelled" });
      return { consumed: true, reply: "Cancelled. I will stop there." };
    }
    const answers = parseFormReply(m.text, p.fields);
    if (!answers) {
      p.tries += 1;
      if (p.tries >= 3) {
        p.settle({ answered: false, why: "cancelled" });
        return { consumed: true, reply: "I could not read that three times, so I stopped. Ask me again when you are ready." };
      }
      return { consumed: true, reply: `I could not read that. ${formMessage("Please send it again.", p.fields)}` };
    }
    p.settle({ answered: true, answers });
    return { consumed: true, reply: "Got it, thanks." };
  }

  return { channel, intercept };
}
