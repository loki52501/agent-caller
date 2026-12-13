// In-memory stand-ins for Store and Confirmer. Use them in tests and until
// the Postgres store lands. They hold the same rules the real ones must hold.
import { createHash } from "node:crypto";
import type {
  Approval,
  ConfirmResult,
  ChatTurn,
  Confirmer,
  GateDecision,
  Memory,
  MemoryItem,
  PaymentIntent,
  Receipt,
  Step,
  Store,
} from "./types";

export function intentHash(payee: string, amountCents: number, currency: string, runId: string): string {
  return createHash("sha256").update([payee.trim().toLowerCase(), amountCents, currency, runId].join("|")).digest("hex");
}

export class FakeConfirmer implements Confirmer {
  calls: PaymentIntent[] = [];
  constructor(private answer: ConfirmResult = { ok: true }) {}
  async confirm(intent: PaymentIntent): Promise<ConfirmResult> {
    this.calls.push(intent);
    return this.answer;
  }
}

export class MemoryStore implements Store {
  steps: Step[] = [];
  intents = new Map<string, PaymentIntent>();
  decisions: GateDecision[] = [];
  approvals = new Map<string, Approval>();
  receipts = new Map<string, Receipt>();
  spent = new Map<string, number>();
  passcodes = new Map<string, string>();
  wrongTries = new Map<string, number>();
  lessons = new Map<string, string[]>();
  now: () => Date = () => new Date();

  async recordStep(step: Step) {
    this.steps.push(step);
  }
  async spentTodayCents(userId: string) {
    return this.spent.get(userId) ?? 0;
  }
  async saveIntent(intent: PaymentIntent) {
    this.intents.set(intent.id, intent);
  }
  async saveDecision(decision: GateDecision) {
    this.decisions.push(decision);
    if (decision.approval) this.approvals.set(decision.approval.id, { ...decision.approval });
  }
  async consumeApproval(approvalId: string, hash: string) {
    const a = this.approvals.get(approvalId);
    if (!a || a.usedAt || a.intentHash !== hash) return false;
    if (new Date(a.expiresAt).getTime() <= this.now().getTime()) return false;
    a.usedAt = this.now().toISOString();
    return true;
  }
  async saveReceipt(runId: string, receipt: Receipt) {
    this.receipts.set(runId, receipt);
  }
  async findReceipt(runId: string) {
    return this.receipts.get(runId) ?? null;
  }
  async checkPasscode(userId: string, digits: string) {
    if ((this.wrongTries.get(userId) ?? 0) >= 3) return "locked" as const;
    if (this.passcodes.get(userId) === digits) {
      this.wrongTries.set(userId, 0);
      return "ok" as const;
    }
    const tries = (this.wrongTries.get(userId) ?? 0) + 1;
    this.wrongTries.set(userId, tries);
    return tries >= 3 ? ("locked" as const) : ("wrong" as const);
  }
  async lessonsFor(userId: string) {
    return this.lessons.get(userId) ?? [];
  }
}

export class MemoryMemory implements Memory {
  items = new Map<string, MemoryItem[]>();
  turns = new Map<string, ChatTurn[]>();
  now: () => Date = () => new Date();

  async recall(userId: string) {
    return [...(this.items.get(userId) ?? [])];
  }
  async remember(userId: string, item: Omit<MemoryItem, "updatedAt">) {
    const rest = (this.items.get(userId) ?? []).filter((i) => !(i.kind === item.kind && i.key === item.key));
    this.items.set(userId, [...rest, { ...item, updatedAt: this.now().toISOString() }]);
  }
  async forget(userId: string, kind: MemoryItem["kind"], key: string) {
    this.items.set(userId, (this.items.get(userId) ?? []).filter((i) => !(i.kind === kind && i.key === key)));
  }
  async history(userId: string, limit: number) {
    return (this.turns.get(userId) ?? []).slice(-limit);
  }
  async appendTurn(userId: string, turn: ChatTurn) {
    this.turns.set(userId, [...(this.turns.get(userId) ?? []), turn]);
  }
}
