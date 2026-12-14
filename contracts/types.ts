// The shared surface between the browser side (doer, gatekeeper) and the
// hosting side (store, evals, channels). Owned by Lokesh. Ask on WhatsApp
// before changing a shape here.

export type Persona = "doer" | "gatekeeper";

export type PaymentIntent = {
  id: string;
  runId: string;
  userId: string;
  payee: string;
  amountCents: number;
  currency: "USD";
  pageUrl: string;
  /** The text on the review page that shows payee and amount. */
  evidence: string;
  /** What the user originally asked for. */
  instruction: string;
  /** intentHash(payee, amountCents, currency, runId). */
  hash: string;
  createdAt: string;
};

export type GateState =
  | "proposed"
  | "refused_policy"
  | "refused_page"
  | "refused_model"
  | "calling"
  | "no_answer"
  | "wrong_passcode"
  | "locked"
  | "approved"
  | "submitted"
  | "receipt_ok"
  | "receipt_mismatch"
  | "expired";

export type Approval = {
  id: string;
  intentId: string;
  intentHash: string;
  method: "voice_passcode" | "chat" | "fake";
  approvedAt: string;
  expiresAt: string;
  usedAt?: string;
};

export type GateDecision = {
  intentId: string;
  state: GateState;
  reasons: string[];
  approval?: Approval;
};

export type ConfirmResult =
  | { ok: true }
  | { ok: false; why: "no_answer" | "wrong_passcode" | "locked" | "declined" };

/** How the gate reaches the human. */
export interface Confirmer {
  confirm(intent: PaymentIntent): Promise<ConfirmResult>;
}

export type Step = {
  runId: string;
  kind: "reasoning" | "tool_call" | "verify";
  persona: Persona;
  tool?: string;
  input?: unknown;
  output?: unknown;
  /** Set on verify steps only. */
  verified?: boolean;
};

export interface Store {
  recordStep(step: Step): Promise<void>;
  spentTodayCents(userId: string): Promise<number>;
  saveIntent(intent: PaymentIntent): Promise<void>;
  saveDecision(decision: GateDecision): Promise<void>;
  /** True exactly once per approval, and only for the intent it was issued for, before it expires. */
  consumeApproval(approvalId: string, intentHash: string): Promise<boolean>;
  saveReceipt(runId: string, receipt: Receipt): Promise<void>;
  findReceipt(runId: string): Promise<Receipt | null>;
  checkPasscode(userId: string, digits: string): Promise<"ok" | "wrong" | "locked">;
  /** Lessons loaded into the doer's pre-flight. */
  lessonsFor(userId: string): Promise<string[]>;
  /** Where the run's browser can be watched live, and replayed afterwards. Optional: a store may not keep it. */
  setViewer?(runId: string, urls: { liveUrl?: string; replayUrl?: string }): Promise<void>;
}

export type Receipt = { receiptId: string; payee: string; amountCents: number };

export type RuleCheck = { rule: string; ok: boolean; evidence: string };

export type Report = {
  runId: string;
  status: "done" | "refused" | "failed" | "needs_user";
  summary: string;
  payment?: Receipt;
  ruleChecks: RuleCheck[];
  capDecision?: { capCents: number; spentTodayCents: number; requestedCents: number; allowed: boolean };
  gate?: GateDecision;
  /** The final button was pressed after approval and no receipt was verified. Never start such a chore again without the user. */
  maybePaid?: boolean;
};

export type ChoreRequest = {
  runId: string;
  userId: string;
  instruction: string;
  /** Holds RULES.md, SITES.md and vault.json, the benchmark's own layout. */
  workspaceDir: string;
  mode: "live" | "bench";
};

export type ChoreDeps = { store: Store; confirmer: Confirmer; /** Aborts the run: the user said stop. */ signal?: AbortSignal };

/** The single entry point. The bench adapter, the demo and the channels all call this. */
export type RunChore = (req: ChoreRequest, deps: ChoreDeps) => Promise<Report>;

// --- The talking side: the model that speaks with the user, and what it remembers ---

export type MemoryItem = {
  /** preference: how the user likes things done. fact: something true about the user. task: what the agent is doing for them now. */
  kind: "preference" | "fact" | "task";
  key: string;
  value: string;
  updatedAt: string;
};

export type ChatTurn = { role: "user" | "agent"; channel: string; text: string; at: string };

/** Per-user memory that outlives a conversation and a restart. Never holds passcodes, passwords or card numbers. */
export interface Memory {
  recall(userId: string): Promise<MemoryItem[]>;
  /** Saving the same kind and key again replaces the value. */
  remember(userId: string, item: Omit<MemoryItem, "updatedAt">): Promise<void>;
  forget(userId: string, kind: MemoryItem["kind"], key: string): Promise<void>;
  /** The most recent turns, oldest first. */
  history(userId: string, limit: number): Promise<ChatTurn[]>;
  appendTurn(userId: string, turn: ChatTurn): Promise<void>;
}

export type ConverseDeps = {
  memory: Memory;
  /**
   * Starts a chore in the background and returns its run id at once. It throws, with a message
   * meant for the model, when the request matches a chore that is already waiting or running.
   * `again: true` means the user confirmed they want a second one.
   */
  startChore: (instruction: string, opts?: { again?: boolean }) => Promise<{ runId: string }>;
  /**
   * Adds to a chore already under way, without asking the user. Resolves with how it was added,
   * or with `none` when no chore is under way.
   */
  addToChore?: (addition: string) => Promise<{ added: "merged" | "follow_up" | "none"; runId?: string }>;
  /** Takes a picture of the browser of the chore running now and sends it to the user. Resolves with what to tell them. */
  screenshot?: () => Promise<string>;
  /** Stops the chores running now by closing their browsers. Resolves with what to tell the user. */
  stopChore?: () => Promise<string>;
  /** Sends the user a login form for a site in their chat; the reply is saved in their vault. Resolves with what to tell them. */
  linkSite?: (site: string) => Promise<string>;
  /** Sends the user the link to add a card to their payment wallet. Resolves with what to tell them. */
  linkPayment?: (method?: "form" | "link") => Promise<string>;
  /** The user's finished chores, newest first, so one can be done again. */
  pastChores?: () => Promise<Array<{ instruction: string; status: string; startedAt: string }>>;
  /** Gives a running chore the user's answer to the question it asked. Resolves with what to tell them. */
  answerPending?: (answer: string) => Promise<string>;
  /** Runs look-up helpers side by side, each an AI agent with its own browser, and resolves with one report each. */
  runHelpers?: (helpers: Array<{ name: string; task: string; startUrl?: string }>) => Promise<Array<{ name: string; answer: string; pageUrl?: string; ok: boolean }>>;
  /** One line on the user's latest run. */
  status: () => Promise<string>;
};

/** The single entry point for a user message on any channel. Returns the reply to send. */
export type Converse = (msg: { userId: string; channel: string; text: string }, deps: ConverseDeps) => Promise<string>;
