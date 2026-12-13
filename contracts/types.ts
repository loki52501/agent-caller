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
};

export type ChoreRequest = {
  runId: string;
  userId: string;
  instruction: string;
  /** Holds RULES.md, SITES.md and vault.json, the benchmark's own layout. */
  workspaceDir: string;
  mode: "live" | "bench";
};

export type ChoreDeps = { store: Store; confirmer: Confirmer };

/** The single entry point. The bench adapter, the demo and the channels all call this. */
export type RunChore = (req: ChoreRequest, deps: ChoreDeps) => Promise<Report>;
