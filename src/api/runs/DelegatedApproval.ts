import {
  DECISION_KINDS, type ApprovalJudge, type DecisionKind, type JudgeConfidence, type JudgeLean, type JudgeProblem, type JudgeResult, type JudgeTrouble,
} from './ApprovalJudge';
import type { DecisionMaterial } from './DecisionMaterial';

/**
 * How long the owner has to step in before the assistant's opinion counts.
 * A client that shows the request to an active owner may bring the moment
 * forward (`ATTENDED_WAIT_MS` for medium). Low confidence never decides alone.
 */
export const DECISION_WAIT_MS: Readonly<Record<JudgeConfidence, number | undefined>> = {
  high: 10_000, medium: 10 * 60_000, low: undefined,
};

/** Marks an approval whose `leaseExpiresAt` is the moment the assistant decides. Shared with LinX. */
export const ASSISTANT_DECISION_LEASE = 'linx:auto-judge';
/** Key of the state below in the JSON `context` of an approval. The fixed wording stays under `text`. */
export const ASSISTANT_DECISION_CONTEXT_KEY = 'assistantDecision';

/**
 * What the owner sees about one request, on any device:
 * - `judging`: no opinion yet; `switching` when the assistant's model did not answer and another is asked;
 * - `down`: no model answers. `problem` says what to fix; it is tried again by itself;
 * - `counting`: decides by itself at the approval's `leaseExpiresAt`;
 * - `asking`: waits for the owner, because it is unsure or the owner took this kind back;
 * - `decided`: the assistant decided.
 */
export interface AssistantDecisionState {
  readonly v: 1;
  readonly phase: 'judging' | 'switching' | 'down' | 'counting' | 'asking' | 'decided';
  readonly problem?: JudgeProblem;
  readonly question?: string;
  readonly why?: string;
  readonly action?: string;
  readonly kind?: DecisionKind;
  readonly kindLabel?: string;
  readonly lean?: JudgeLean;
  readonly confidence?: JudgeConfidence;
  readonly reason?: string;
  /** The model that gave this opinion. */
  readonly model?: string;
  /** The assistant's own model did not answer; another one judged. */
  readonly switched?: true;
  /** The owner said to always be asked about this kind. */
  readonly takenBack?: true;
  /** How it was decided: the wait ended, or the owner handed it over. */
  readonly how?: 'waited' | 'handed-over';
}

export interface DelegatedApprovalRow {
  /** False once anybody decided it, or it was closed. */
  readonly open: boolean;
  /** The owner handed this one request to the assistant. */
  readonly handedOver: boolean;
  /** What the assistant decided, when it was the one who did. */
  readonly assistantDecision?: JudgeLean;
  /** The moment the assistant decides, as last written by the device or brought forward by the owner's client. */
  readonly decideAt?: number;
}

/** The approval record of one request, as the device may read and write it. */
export interface ApprovalDelegation {
  read(approvalId: string, signal: AbortSignal): Promise<DelegatedApprovalRow | undefined>;
  /** Keeps what the request is decided on. Writing the same request again changes nothing. */
  record(approvalId: string, material: DecisionMaterial, signal: AbortSignal): Promise<void>;
  /** Writes only while the request is still open. */
  report(approvalId: string, state: AssistantDecisionState, decideAt: number | undefined, signal: AbortSignal): Promise<void>;
  /** Decides in the assistant's name. False when somebody else already did. */
  decide(approvalId: string, state: AssistantDecisionState & { lean: JudgeLean }, signal: AbortSignal): Promise<boolean>;
  /** Kinds the owner took back. Throws when they cannot be read: then nothing is decided. */
  takenBack(signal: AbortSignal): Promise<ReadonlySet<string>>;
}

export interface DelegatedApprovalOptions {
  judge: ApprovalJudge;
  goal: string;
  material: DecisionMaterial;
  approvalId: string;
  signal: AbortSignal;
  now?: () => number;
}

/**
 * One request while the owner may still answer it. `step` is called on every
 * poll after the owner's own decision was looked for, so the owner always wins.
 */
export class DelegatedApproval {
  private result?: JudgeResult;
  private trouble?: JudgeTrouble;
  private decideAt?: number;
  private takenBack = false;
  private written?: string;
  /** Sent to the Pod by this device. Its reply may have been lost, so the record tells whether it counted. */
  private attempted?: JudgeLean;

  public constructor(private readonly options: DelegatedApprovalOptions) {
    const { judge, goal, material, signal } = options;
    judge.judge({ goal, material }, signal, trouble => { this.trouble = trouble; })
      .then(result => { this.result = result; }, () => undefined);
  }

  /** What the assistant decided and wrote in this step, if anything. */
  public async step(delegation: ApprovalDelegation, signal: AbortSignal): Promise<JudgeLean | undefined> {
    const { approvalId, now = Date.now } = this.options;
    const { result } = this;
    if (!result) {
      await this.report(delegation, this.trouble ? { v: 1, phase: this.trouble.state,
        ...(this.trouble.state === 'down' && { problem: this.trouble.problem }) } : { v: 1, phase: 'judging' }, signal);
      return undefined;
    }
    const { opinion } = result;
    const opened: Omit<AssistantDecisionState, 'phase'> = {
      v: 1, question: opinion.question, why: opinion.why, action: opinion.action, kind: opinion.kind,
      kindLabel: DECISION_KINDS[opinion.kind].label, lean: opinion.lean, confidence: opinion.confidence, reason: opinion.reason, model: result.model,
      ...(result.switched && { switched: true as const }),
    };
    const row = await delegation.read(approvalId, signal);
    if (!row?.open) return this.attempted && row?.assistantDecision === this.attempted ? this.attempted : undefined;
    if (row.handedOver) {
      return this.decide(delegation, { ...opened, phase: 'decided', lean: opinion.lean, how: 'handed-over' }, signal);
    }
    const wait = DECISION_WAIT_MS[opinion.confidence];
    // Read when the countdown would start and again before deciding, so taking a kind back works at once.
    const due = this.decideAt !== undefined && now() >= Math.min(this.decideAt, row.decideAt ?? this.decideAt);
    if (wait !== undefined && !this.takenBack && (this.decideAt === undefined || due)) {
      this.takenBack = (await delegation.takenBack(signal)).has(opinion.kind);
    }
    if (wait === undefined || this.takenBack) {
      await this.report(delegation, { ...opened, phase: 'asking', ...(this.takenBack && { takenBack: true as const }) }, signal);
      return undefined;
    }
    if (due) {
      return this.decide(delegation, { ...opened, phase: 'decided', lean: opinion.lean, how: 'waited' }, signal);
    }
    const decideAt = this.decideAt ?? now() + wait;
    await this.report(delegation, { ...opened, phase: 'counting' }, signal, decideAt);
    // The wait only starts once the owner can see it.
    this.decideAt = decideAt;
    return undefined;
  }

  private async decide(delegation: ApprovalDelegation, state: AssistantDecisionState & { lean: JudgeLean }, signal: AbortSignal):
  Promise<JudgeLean | undefined> {
    this.attempted = state.lean;
    return await delegation.decide(this.options.approvalId, state, signal) ? state.lean : undefined;
  }

  private async report(delegation: ApprovalDelegation, state: AssistantDecisionState, signal: AbortSignal, decideAt?: number): Promise<void> {
    const text = JSON.stringify(state);
    if (this.written === text) return;
    await delegation.report(this.options.approvalId, state, decideAt, signal);
    this.written = text;
  }
}

/** Puts the state next to what the approval already said, which stays under `text` when it was plain wording. */
export function writeAssistantDecision(context: string | undefined, state: AssistantDecisionState): string {
  let kept: Record<string, unknown> = {};
  if (context) {
    try {
      const parsed: unknown = JSON.parse(context);
      kept = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : { text: context };
    } catch {
      kept = { text: context };
    }
  }
  return JSON.stringify({ ...kept, [ASSISTANT_DECISION_CONTEXT_KEY]: state });
}
