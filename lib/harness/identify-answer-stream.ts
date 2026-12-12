import { finalizationCheckKey, planIdentifyFinalization } from "./identify-finalization";
import { parsePartialJsonObject } from "./partial-identify";
import type { ToolContext } from "./types";

/** Hold an unverified draft; release normal reports as soon as their candidate header is stable. */
export class IdentifyAnswerStream {
  private pending: string[] = [];
  private raw = "";
  private published = false;

  constructor(private readonly options: {
    ctx: ToolContext;
    attemptedChecks: ReadonlySet<string>;
    canCompleteEvidence: () => boolean;
    emit: (delta: string) => void;
  }) {}

  get hasPublished(): boolean { return this.published; }

  push(delta: string): void {
    if (!delta) return;
    if (this.published) { this.options.emit(delta); return; }
    this.pending.push(delta);
    this.raw += delta;
    if (this.ready()) this.accept();
  }

  /** A failed attempt must not leave its JSON prefix attached to a retry. */
  resetAttempt(): void {
    if (!this.published) this.discard();
  }

  discard(): void { this.pending = []; this.raw = ""; }

  /** The runner accepted this final answer, including legacy body-first JSON. */
  accept(): void {
    const chunks = this.pending;
    this.discard();
    if (chunks.length) this.published = true;
    chunks.forEach(this.options.emit);
  }

  private ready(): boolean {
    // A prose-only answer can impersonate a tool result, even on a budget-limited turn.
    if (!this.raw.trimStart().startsWith("{")) return false;
    const complete = new Set<string>();
    const value = parsePartialJsonObject(this.raw, complete);
    if (!value || !complete.has("status")) return false;
    if (value.status === "needs_more_info" || value.status === "not_organism") return true;
    if (value.status !== "identified") return false;
    if (!["category", "common_name", "scientific_name", "confidence"].every(key => complete.has(`identification.${key}`))) return false;
    if (!this.options.canCompleteEvidence()) return true;
    const identification = value.identification as Record<string, unknown>;
    if (identification.evidence_reuse !== undefined && !complete.has("identification.evidence_reuse")) return false;
    const plan = planIdentifyFinalization(JSON.stringify(value), this.options.ctx, this.options.attemptedChecks);
    return !plan?.calls.some(call => !this.options.attemptedChecks.has(finalizationCheckKey(call)));
  }
}
