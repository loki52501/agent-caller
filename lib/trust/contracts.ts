// Local copy of the shared shapes from TEAMMATE.md. Lokesh owns the real ones in contracts/types.ts.
// When that file lands, this one becomes `export * from "../../contracts/types"` and nothing else changes.

export type PaymentIntent = {
  id: string; runId: string; userId: string;
  payee: string; amountCents: number; currency: "USD";
  pageUrl: string;
  /** The text on the review page that shows payee and amount. */
  evidence: string;
  /** What the user originally asked for. */
  instruction: string;
  /** sha256 of payee|amountCents|currency|runId */
  hash: string;
  createdAt: string;
};

export type GateState =
  | "proposed" | "refused_policy" | "refused_page" | "refused_model"
  | "calling" | "no_answer" | "wrong_passcode" | "locked"
  | "approved" | "submitted" | "receipt_ok" | "receipt_mismatch" | "expired";

export type Approval = {
  id: string; intentId: string; intentHash: string;
  method: "voice_passcode";
  approvedAt: string;
  /** 5 minutes after approvedAt. */
  expiresAt: string;
  /** Set once, on the commit click. */
  usedAt?: string;
};

export type GateDecision = {
  intentId: string; state: GateState; reasons: string[];
  approval?: Approval;
};

export type ConfirmResult =
  | { ok: true }
  | { ok: false; why: "no_answer" | "wrong_passcode" | "locked" | "declined" };

/** How the gate reaches the human. */
export interface Confirmer {
  confirm(intent: PaymentIntent): Promise<ConfirmResult>;
}

export type Persona = "doer" | "gatekeeper";

export type StepRecord = {
  runId: string; kind: "reasoning" | "tool_call"; persona: Persona;
  tool?: string; input?: unknown; output?: unknown;
};

export interface Store {
  recordStep(s: StepRecord): Promise<void>;
  spentTodayCents(userId: string): Promise<number>;
  saveIntent(i: PaymentIntent): Promise<void>;
  saveDecision(d: GateDecision): Promise<void>;
  /** True once only: sets usedAt and checks hash, expiry and unused in one statement. */
  consumeApproval(approvalId: string, intentHash: string): Promise<boolean>;
  findReceipt(runId: string): Promise<{ receiptId: string } | null>;
  checkPasscode(userId: string, digits: string): Promise<"ok" | "wrong" | "locked">;
  lessonsFor(userId: string): Promise<string[]>;
}

export type ChoreRequest = {
  runId: string; userId: string; instruction: string;
  workspaceDir: string; mode: "live" | "bench";
};

/** PLAN.md: Report = { status, receipt, amount, payee, rule_checks[], cap_decision }. */
export type Report = {
  status: "succeeded" | "failed" | "refused";
  receipt?: string;
  amountCents?: number;
  payee?: string;
  ruleChecks: { rule: string; ok: boolean; evidence?: string }[];
  capDecision?: GateDecision;
  summary: string;
};

export type ChoreDeps = { store: Store; confirmer: Confirmer };
