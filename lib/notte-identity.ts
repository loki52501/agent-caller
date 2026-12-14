// A user's own browser identity in Notte: a profile, a vault and (optionally) a persona. Only the ids are stored,
// in users.notte_*_id, read and written as the agent_rw role (SMOL_DATABASE_URL_AGENT).
//
// What the docs and the installed SDK (notte-sdk 1.10.35, notte-core 1.10.35) confirm:
// - Profile: client.profiles.create({ name }); a session started with profile { id, persist: true } saves cookies and
//   web storage when it stops; a later session on the profile starts signed in. persist:true also refreshes the saved
//   login. https://docs.notte.cc/docs/logins/profiles
// - Vault: client.Vault({ name }) is created lazily on the first API call; client.Vault({ vault_id }) opens one.
//   addCredentials(url, { username | email, password }) keys by root domain; hasCredential(url) never rejects;
//   listCredentials() never returns passwords. https://docs.notte.cc/docs/logins/vaults
// - Sign in without the caller holding the password: start the session with `vault_id`, then a `fill` whose value is a
//   placeholder (USERNAME, EMAIL or PASSWORD from notte_core.credentials) gets the real value inside the browser,
//   for the current site's root domain. The placeholder strings come from notte_core/credentials/__init__.py (1.10.35).
// - Persona: client.Persona({ create_phone_number, name }) or { persona_id }; .email, .emails(), .sms(), .info.phone.
//   https://docs.notte.cc/docs/logins/personas
import pg from "pg";
import { getRootDomain } from "notte-sdk";
import { notte } from "./notte";

export type NotteIdentity = { profileId?: string; vaultId?: string; personaId?: string };

/** What notte_core.credentials sends in a fill for the vault to swap (notte-core 1.10.35). */
export const PLACEHOLDER = { username: "cooljohnny1567", email: "user@example.org", password: "mycoolpassword" } as const; // pragma: allowlist secret

let pool: pg.Pool | undefined;
const db = () => {
  const url = process.env.SMOL_DATABASE_URL_AGENT;
  if (!url) throw new Error("SMOL_DATABASE_URL_AGENT is not set");
  return (pool ??= new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 4000 }));
};
export const closeIdentityDb = async () => { await pool?.end(); pool = undefined; };

async function readIds(userId: string): Promise<NotteIdentity | undefined> {
  const r = await db().query("select notte_profile_id, notte_vault_id, notte_persona_id from users where id = $1", [userId]);
  if (r.rowCount === 0) return undefined;
  const x = r.rows[0] as Record<string, string | null>;
  return {
    ...(x.notte_profile_id ? { profileId: x.notte_profile_id } : {}),
    ...(x.notte_vault_id ? { vaultId: x.notte_vault_id } : {}),
    ...(x.notte_persona_id ? { personaId: x.notte_persona_id } : {}),
  };
}

/** The ids stored for the user. Empty when the database is unreachable or the user has none: runs then behave as before. */
export async function loadIdentity(userId: string): Promise<NotteIdentity> {
  try {
    return (await readIds(userId)) ?? {};
  } catch {
    return {};
  }
}

/** Idempotent: reuses stored ids, creates only what is missing, stores the new ids. Throws when the user or database is missing. */
export async function createIdentity(userId: string, opts: { persona?: boolean } = {}): Promise<NotteIdentity> {
  const have = await readIds(userId);
  if (!have) throw new Error(`No user "${userId}" in the database.`);
  const out: NotteIdentity = { ...have };
  const save = (col: string, id: string) => db().query(`update users set ${col} = $2 where id = $1`, [userId, id]);
  if (!out.profileId) {
    out.profileId = (await notte().profiles.create({ name: `smol-${userId}` })).profile_id;
    await save("notte_profile_id", out.profileId);
  }
  if (!out.vaultId) {
    const vault = notte().Vault({ name: `smol-${userId}` });
    await vault.listCredentials(); // creates the vault lazily
    out.vaultId = vault.vaultId;
    await save("notte_vault_id", out.vaultId);
  }
  if (opts.persona && !out.personaId) {
    // A phone number needs a Notte admin grant (403 otherwise): fall back to an email-only persona.
    let persona = notte().Persona({ create_phone_number: true, name: `smol-${userId}` });
    try {
      await persona.start();
    } catch {
      persona = notte().Persona({ create_phone_number: false, name: `smol-${userId}` });
      await persona.start();
    }
    out.personaId = persona.personaId;
    await save("notte_persona_id", out.personaId);
  }
  return out;
}

/** What a persona can be reached at. */
export async function personaContact(personaId: string): Promise<{ email: string; phone?: string }> {
  const p = notte().Persona({ persona_id: personaId });
  const info = await p.get();
  const phone = (info as { phone_number?: string | null }).phone_number ?? undefined;
  return { email: info.email, ...(phone ? { phone } : {}) };
}

/** The persona's address and its recent emails and SMS (optionally only those after `since`), for sign-ups and one-time codes. */
export async function personaInbox(personaId: string, since?: string, limit = 5) {
  const p = notte().Persona({ persona_id: personaId });
  const [info, emails, sms] = await Promise.all([p.get(), p.emails({ limit }), p.sms({ limit })]);
  const fresh = <T extends { created_at: string }>(xs: T[]) => (since ? xs.filter((x) => x.created_at > since) : xs);
  const cut = (t: string | null | undefined) => (t ?? "").slice(0, 800);
  return {
    address: info.email,
    phone: (info as { phone_number?: string | null }).phone_number ?? null,
    emails: fresh(emails).map((e) => ({ from: e.sender_email, subject: e.subject, body: cut(e.text_content), at: e.created_at })),
    sms: fresh(sms).map((m) => ({ from: m.sender, body: cut(m.body), at: m.created_at })),
  };
}

/** One user's Notte vault, as the doer uses it. Passwords go in; they come back only inside the browser as placeholders. */
export type UserVault = {
  has(url: string): Promise<boolean>;
  /** Which placeholder fills this site's username field. */
  loginField(url: string): Promise<"username" | "email">;
  save(url: string, login: { username: string; password: string }): Promise<void>;
  sites(): Promise<string[]>;
  /** Stores the user's card in their vault. Notte types it into a checkout from placeholders; this process does not read it back. */
  saveCard(card: { holder: string; number: string; expiry: string; cvc: string }): Promise<void>;
  /** Whether a card is stored, and the name on it (the name is not a secret, and Notte does not fill it). */
  cardHolder(): Promise<string | undefined>;
};

export function userVault(vaultId: string): UserVault {
  const v = () => notte().Vault({ vault_id: vaultId });
  return {
    has: (url) => v().hasCredential(url),
    async loginField(url) {
      const root = getRootDomain(url);
      const hit = (await v().listCredentials()).find((c) => getRootDomain(c.url.includes("://") ? c.url : `https://${c.url}`) === root);
      return hit?.email && !hit.username ? "email" : "username";
    },
    async save(url, { username, password }) {
      await v().addCredentials(url, username.includes("@") ? { email: username, password } : { username, password });
    },
    async sites() {
      return (await v().listCredentials()).map((c) => c.url);
    },
    async saveCard({ holder, number, expiry, cvc }) {
      await notte().vaults.creditCardSet(vaultId, { credit_card: { card_holder_name: holder, card_number: number, card_cvv: cvc, card_full_expiration: expiry } } as never);
    },
    async cardHolder() {
      try {
        const r = (await notte().vaults.creditCardGet(vaultId)) as { credit_card?: { card_holder_name?: string } };
        return r.credit_card?.card_holder_name || undefined;
      } catch {
        return undefined; // no card in the vault
      }
    },
  };
}
