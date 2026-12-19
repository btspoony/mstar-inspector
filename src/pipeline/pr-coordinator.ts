import { DurableObject } from "cloudflare:workers";
import type {
  DurableObjectNamespace,
  DurableObjectState,
  DurableObjectStub,
  Queue,
  Workflow,
} from "@cloudflare/workers-types";
import type { ReviewJobPayload } from "../contracts/review-job";
import { createReviewBotsStore } from "../dashboard/apps-store";
import {
  getCheckProgressIntervalMs,
  getLivenessHeartbeatTimeoutMs,
} from "../dashboard/runtime-config-store";
import { writeWorkerLog } from "../observability/workers-log";
import { readCheckBudgets, type CheckBudgetsLog } from "./check-budgets-reader";
import { CHECK_SUMMARIES, type CheckLifecycle } from "./checks";
import { createProcessDeps, primeCheckAdapter } from "./consumer";
import {
  readMultiPushSettings,
  type MultiPushSettingsLog,
  type MultiPushSettingsRead,
} from "./multi-push-settings-reader";
import { preemptAttempt, type PreemptAttemptResult, type PreemptReason } from "./preempt";
import { attemptMarker, reviewAttemptSandbox } from "./review-attempt";
import {
  boundedBestEffort,
  type AttemptRef,
  type ConsumerLog,
  type PipelineEnv,
  type ProcessDeps,
} from "./review-attempt-execution";
import { RUNNER_SETTLED_EVENT } from "./sandbox";
import type { SandboxObservation } from "./sandbox-observation";

export type PrCoordKey = { installation_id: number; owner: string; repo: string; pr_number: number };

/** Canonical DO name; owner/repo fold to lower case like InflightKey. */
export function coordinatorName(key: PrCoordKey): string {
  return `${key.installation_id}:${key.owner.toLowerCase()}:${key.repo.toLowerCase()}:${key.pr_number}`;
}

/** The stub for one PR, or null when the binding is absent (unit tests, wrangler dev). */
export function coordinatorOf(
  env: { PR_COORDINATOR?: DurableObjectNamespace },
  key: PrCoordKey,
): DurableObjectStub | null {
  const namespace = env.PR_COORDINATOR;
  if (namespace === undefined) return null;
  return namespace.get(namespace.idFromName(coordinatorName(key)));
}

export type PushIntent = { payload: ReviewJobPayload; kind: "push" | "explicit"; receivedAtMs: number };
export type IngestReply = { generation: number; preempting: boolean };
export type CoordinatorEnv = PipelineEnv & {
  REVIEW_WORKFLOW: Workflow<AttemptRef>;
  REVIEW_QUEUE: Queue<ReviewJobPayload>;
};
export type RunnerSettledEvent =
  | { outcome: "settled"; source: "sandbox" | "watchdog" }
  | { outcome: "lost"; source: "sandbox"; cause: string }
  | {
      outcome: "preempted";
      reason: "generation" | "watchdog";
      supersededBy: { generation: number; headSha: string | null } | null;
    };

/** Test/host seams; runtime passes none and the shared factory builds production deps. */
export type CoordinatorOverrides = {
  getSandbox?: ProcessDeps["getSandbox"];
  selectPrHead?: ProcessDeps["selectPrHead"];
  createAppCommenter?: ProcessDeps["createAppCommenter"];
  checks?: { markProgress?: CheckLifecycle["markProgress"] };
};

export type PreemptionState = {
  reason: PreemptReason;
  supersededBy: { generation: number; headSha: string | null } | null;
};

type PrState = {
  generation: number;
  lastPushMs: number;
  pendingSinceMs: number | null;
  latest: { payload: ReviewJobPayload; kind: "push" | "explicit"; generation: number; enqueued: boolean } | null;
  active: {
    attemptId: string;
    generation: number;
    headSha: string;
    launchedMs: number;
    payload: ReviewJobPayload;
    usageWorkspaceId: string;
    preemptedAtMs: number | null;
    preemptReason: PreemptReason | null;
    lastOutputAtMs: number | null;
  } | null;
  lastCheckPatchMs: number;
  closed: boolean;
};

type StoredTask = { due_ms: number; payload?: unknown };
type PreemptTaskPayload = {
  attemptId: string;
  generation: number;
  payload: ReviewJobPayload;
  usageWorkspaceId: string;
  reason: PreemptReason;
};
type DrainTaskPayload = {
  attemptId: string;
  generation: number;
  payload: ReviewJobPayload;
  usageWorkspaceId: string;
  tries: number;
  reason: PreemptReason;
};

const DRAIN_BACKOFF_SECONDS = [15, 30, 60, 120, 240] as const;
const DRAIN_MAX_TRIES = 5;
const QUEUE_SEND_RETRY_MS = 5_000;

const consumerLog: ConsumerLog = {
  info: (fields, msg) => writeWorkerLog("info", fields, msg),
  warn: (fields, msg) => writeWorkerLog("warn", fields, msg),
  error: (fields, msg) => writeWorkerLog("error", fields, msg),
};
const settingsLog: MultiPushSettingsLog = {
  warn: (fields, msg) => writeWorkerLog("warn", fields, msg),
};
const budgetsLog: CheckBudgetsLog = {
  warn: (fields, msg) => writeWorkerLog("warn", fields, msg),
};

function emptyState(): PrState {
  return {
    generation: 0,
    lastPushMs: 0,
    pendingSinceMs: null,
    latest: null,
    active: null,
    lastCheckPatchMs: 0,
    closed: false,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class PrReviewCoordinator extends DurableObject<CoordinatorEnv> {
  private readonly overrides: CoordinatorOverrides;

  constructor(ctx: DurableObjectState, env: CoordinatorEnv, overrides: CoordinatorOverrides = {}) {
    super(ctx, env);
    this.overrides = overrides;
  }

  async ingestPush(intent: PushIntent): Promise<IngestReply> {
    const state = await this.load();
    state.generation += 1;
    state.lastPushMs = intent.receivedAtMs;
    state.latest = { payload: intent.payload, kind: intent.kind, generation: state.generation, enqueued: false };
    state.closed = false;
    if (state.active !== null && state.pendingSinceMs === null) state.pendingSinceMs = intent.receivedAtMs;
    await this.save(state);
    await this.putTask("debounce", intent.receivedAtMs);
    await this.arm();
    return { generation: state.generation, preempting: state.active !== null };
  }

  async runnerLaunched(args: {
    attemptId: string;
    generation: number;
    headSha: string;
    startedAtMs: number;
    payload: ReviewJobPayload;
    usageWorkspaceId: string;
  }): Promise<void> {
    const [heartbeat, progress] = await Promise.all([
      getLivenessHeartbeatTimeoutMs(this.env.DB),
      getCheckProgressIntervalMs(this.env.DB),
    ]);
    const applied = await this.updateState((fresh) => {
      if (args.generation < fresh.generation) return false;
      fresh.active = {
        attemptId: args.attemptId,
        generation: args.generation,
        headSha: args.headSha,
        launchedMs: args.startedAtMs,
        payload: args.payload,
        usageWorkspaceId: args.usageWorkspaceId,
        preemptedAtMs: null,
        preemptReason: null,
        lastOutputAtMs: null,
      };
      return true;
    });
    if (!applied) {
      const fresh = await this.load();
      if (fresh.active === null || fresh.active.attemptId !== args.attemptId) {
        await this.putTask(`preempt:${args.attemptId}`, Date.now(), {
          attemptId: args.attemptId,
          generation: args.generation,
          payload: args.payload,
          usageWorkspaceId: args.usageWorkspaceId,
          reason: "generation",
        } satisfies PreemptTaskPayload);
        await this.arm();
      }
      return;
    }
    await this.putTask(`watchdog:${args.attemptId}`, args.startedAtMs + heartbeat.heartbeatTimeoutMs);
    await this.putTask(`progress:${args.attemptId}`, args.startedAtMs + progress.progressIntervalMs);
    await this.arm();
  }

  async isCurrent(args: { attemptId: string; generation: number }): Promise<boolean> {
    const state = await this.load();
    return state.generation === args.generation;
  }

  /**
   * Why this attempt was stopped, when the Coordinator stopped it. The Workflow
   * reads this after a runner-settled wake that beat the preempted event, so
   * the classification does not depend on which wake arrived first.
   */
  async preemptionState(args: { attemptId: string; generation: number }): Promise<PreemptionState | null> {
    const state = await this.load();
    const active = state.active;
    if (active !== null && active.attemptId === args.attemptId && active.preemptedAtMs !== null) {
      const reason: PreemptReason =
        active.preemptReason ?? (state.generation !== active.generation ? "generation" : "watchdog");
      return {
        reason,
        supersededBy:
          reason === "generation"
            ? { generation: state.generation, headSha: state.latest?.payload.head_sha ?? null }
            : null,
      };
    }
    if (state.generation !== args.generation) {
      return {
        reason: "generation",
        supersededBy: { generation: state.generation, headSha: state.latest?.payload.head_sha ?? null },
      };
    }
    return null;
  }

  async attemptFinished(args: { attemptId: string; generation: number }): Promise<void> {
    const state = await this.load();
    if (state.active?.attemptId === args.attemptId && state.active.generation === args.generation) {
      state.active = null;
      await this.deleteTask(`watchdog:${args.attemptId}`);
      await this.deleteTask(`progress:${args.attemptId}`);
      await this.deleteTask(`drain:${args.attemptId}`);
      await this.deleteTask(`preempt:${args.attemptId}`);
    }
    if (state.closed && state.active === null) {
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.save(state);
    if (state.latest !== null && !state.latest.enqueued) {
      await this.putTask("debounce", Date.now());
    }
    await this.arm();
  }

  async prClosed(): Promise<void> {
    const state = await this.load();
    state.closed = true;
    await this.deleteTask("debounce");
    if (state.active === null) {
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.save(state);
    await this.arm();
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    try {
      const tasks = await this.ctx.storage.list<StoredTask>({ prefix: "task:" });
      for (const [key, task] of tasks) {
        if (task.due_ms > now) continue;
        await this.ctx.storage.delete(key);
        const name = key.slice("task:".length);
        try {
          await this.dispatch(name, task.payload, now);
        } catch (err) {
          writeWorkerLog("warn", { event: "coordinator_task_failed", task: name, cause: errorMessage(err) });
        }
      }
    } catch (err) {
      writeWorkerLog("warn", { event: "coordinator_alarm_failed", cause: errorMessage(err) });
    } finally {
      try {
        await this.arm();
      } catch (err) {
        writeWorkerLog("warn", { event: "coordinator_arm_failed", cause: errorMessage(err) });
      }
    }
  }

  private async load(): Promise<PrState> {
    return (await this.ctx.storage.get<PrState>("state")) ?? emptyState();
  }

  private async save(state: PrState): Promise<void> {
    await this.ctx.storage.put("state", state);
  }

  /** Load, mutate synchronously, save. External I/O must happen before calling this. */
  private async updateState<T>(mutate: (state: PrState) => T): Promise<T> {
    const state = await this.load();
    const result = mutate(state);
    await this.save(state);
    return result;
  }

  private async putTask(name: string, dueMs: number, payload?: unknown): Promise<void> {
    await this.ctx.storage.put(
      `task:${name}`,
      payload === undefined ? { due_ms: dueMs } : { due_ms: dueMs, payload },
    );
  }

  private async deleteTask(name: string): Promise<void> {
    await this.ctx.storage.delete(`task:${name}`);
  }

  private async arm(): Promise<void> {
    const tasks = await this.ctx.storage.list<StoredTask>({ prefix: "task:" });
    let min: number | null = null;
    for (const task of tasks.values()) {
      if (min === null || task.due_ms < min) min = task.due_ms;
    }
    if (min === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(min);
  }

  private processDeps(): ProcessDeps {
    const overrides = this.overrides;
    return createProcessDeps(this.env, consumerLog, {
      ...(overrides.getSandbox === undefined ? {} : { getSandbox: overrides.getSandbox }),
      ...(overrides.selectPrHead === undefined ? {} : { selectPrHead: overrides.selectPrHead }),
      ...(overrides.createAppCommenter === undefined ? {} : { createAppCommenter: overrides.createAppCommenter }),
      ...(overrides.checks === undefined ? {} : { checks: overrides.checks as never }),
    });
  }

  private async dispatch(name: string, payload: unknown, now: number): Promise<void> {
    if (name === "debounce") return this.dispatchDebounce(now);
    if (name === "preempt" || name.startsWith("preempt:")) {
      return this.dispatchPreempt(payload as PreemptTaskPayload, now);
    }
    if (name.startsWith("watchdog:")) return this.dispatchWatchdog(name.slice("watchdog:".length), now);
    if (name.startsWith("progress:")) return this.dispatchProgress(name.slice("progress:".length), now);
    if (name.startsWith("drain:")) return this.dispatchDrain(payload as DrainTaskPayload, now);
  }

  private async dispatchDebounce(now: number): Promise<void> {
    const state = await this.load();
    const latest = state.latest;
    if (latest === null || latest.enqueued) return;
    const generation = latest.generation;

    const deps = this.processDeps();
    const db = deps.env.DB;
    let workspaceId = "";
    try {
      const row = await createReviewBotsStore(db).getAppById(latest.payload.botRef.appId);
      if (row !== null) workspaceId = row.workspace_id;
    } catch (err) {
      writeWorkerLog("warn", { event: "coordinator_settings_lookup_failed", cause: errorMessage(err) });
    }
    const settings = await readMultiPushSettings(db, workspaceId, settingsLog);

    if (latest.kind === "explicit") {
      let payload = latest.payload;
      try {
        const live = await deps.selectPrHead({
          targetId: latest.payload.targetId,
          owner: latest.payload.owner,
          repo: latest.payload.repo,
          prNumber: latest.payload.pr_number,
        });
        if (live?.headSha) {
          payload = {
            ...payload,
            head_sha: live.headSha,
            head_at: live.headAt ?? payload.head_at,
          };
        }
      } catch (err) {
        writeWorkerLog("warn", { event: "coordinator_explicit_head_failed", cause: errorMessage(err) });
      }
      await this.fire(generation, payload, settings, now, true);
      return;
    }

    const decision = await this.updateState((fresh) => {
      const freshLatest = fresh.latest;
      if (freshLatest === null || freshLatest.generation !== generation || freshLatest.enqueued) {
        return { kind: "skip" as const };
      }
      if (fresh.active !== null && settings.strategy === "coalesce_wait") return { kind: "skip" as const };
      const due = Math.min(
        fresh.lastPushMs + settings.debounceMs,
        (fresh.pendingSinceMs ?? fresh.lastPushMs) + 4 * settings.debounceMs,
      );
      if (fresh.active === null || due <= now) {
        return { kind: "fire" as const, payload: freshLatest.payload };
      }
      return { kind: "defer" as const, due };
    });
    if (decision.kind === "skip") return;
    if (decision.kind === "defer") {
      await this.putTask("debounce", decision.due);
      await this.arm();
      return;
    }
    await this.fire(generation, decision.payload, settings, now, false);
  }

  private async fire(
    generation: number,
    payload: ReviewJobPayload,
    settings: MultiPushSettingsRead,
    at: number,
    preemptAlways: boolean,
  ): Promise<void> {
    const current = await this.load();
    if (current.latest === null || current.latest.generation !== generation || current.latest.enqueued) {
      return;
    }
    try {
      await this.env.REVIEW_QUEUE.send({ ...payload, generation });
    } catch (err) {
      // Nothing is recorded as enqueued yet: re-arm the debounce so the next
      // alarm retries the same generation instead of dropping the push.
      const sameGeneration = await this.updateState(
        (fresh) =>
          fresh.latest !== null && fresh.latest.generation === generation && !fresh.latest.enqueued,
      );
      if (sameGeneration) {
        await this.putTask("debounce", at + QUEUE_SEND_RETRY_MS);
        await this.arm();
      }
      throw err;
    }
    const recorded = await this.updateState((fresh) => {
      if (fresh.latest === null || fresh.latest.generation !== generation) return null;
      fresh.latest = { ...fresh.latest, payload, enqueued: true };
      fresh.pendingSinceMs = null;
      const active = fresh.active;
      const preempting = active !== null && (preemptAlways || settings.strategy === "preempt");
      const preemptTask =
        active !== null && preempting
          ? ({
              attemptId: active.attemptId,
              generation: active.generation,
              payload: active.payload,
              usageWorkspaceId: active.usageWorkspaceId,
              reason: "generation",
            } satisfies PreemptTaskPayload)
          : null;
      return { preempting, preemptTask };
    });
    if (recorded === null) return;
    if (recorded.preemptTask !== null) {
      await this.putTask(`preempt:${recorded.preemptTask.attemptId}`, at, recorded.preemptTask);
    }
    await this.arm();
    writeWorkerLog("info", {
      event: "coordinator_generation_enqueued",
      generation,
      head_sha: payload.head_sha,
      preempting: recorded.preempting,
    });
  }

  private preempt(
    deps: ProcessDeps,
    ref: { attemptId: string; payload: ReviewJobPayload; usageWorkspaceId: string },
    reason: PreemptReason,
  ) {
    return preemptAttempt(deps, ref, { reason });
  }

  private async dispatchPreempt(payload: PreemptTaskPayload, now: number): Promise<void> {
    const claimed = await this.updateState((fresh) => {
      if (fresh.active !== null && fresh.active.attemptId === payload.attemptId) {
        if (fresh.active.preemptedAtMs !== null) return false;
        fresh.active.preemptedAtMs = now;
        fresh.active.preemptReason = payload.reason;
        return true;
      }
      // A rejected runner is not the tracked active attempt: stop it only when
      // a newer generation has superseded its task, and never touch active.
      return payload.generation < fresh.generation;
    });
    if (!claimed) return;
    await this.deleteTask(`watchdog:${payload.attemptId}`);
    await this.deleteTask(`progress:${payload.attemptId}`);
    await this.putTask(`drain:${payload.attemptId}`, now + 15_000, {
      attemptId: payload.attemptId,
      generation: payload.generation,
      payload: payload.payload,
      usageWorkspaceId: payload.usageWorkspaceId,
      tries: 1,
      reason: payload.reason,
    } satisfies DrainTaskPayload);
    await this.arm();

    const deps = this.processDeps();
    let result: PreemptAttemptResult;
    try {
      result = await this.preempt(
        deps,
        { attemptId: payload.attemptId, payload: payload.payload, usageWorkspaceId: payload.usageWorkspaceId },
        payload.reason,
      );
    } catch (err) {
      writeWorkerLog("warn", {
        event: "coordinator_preempt_failed",
        attempt_id: payload.attemptId,
        reason: payload.reason,
        cause: errorMessage(err),
      });
      return;
    }
    if (result.kind === "settled" || result.kind === "stopped-unusable") {
      await this.deleteTask(`drain:${payload.attemptId}`);
      await this.arm();
    }
    const latest = await this.load();
    await this.sendRunnerSettled(
      payload.attemptId,
      {
        outcome: "preempted",
        reason: payload.reason,
        supersededBy:
          payload.reason === "generation"
            ? { generation: latest.generation, headSha: latest.latest?.payload.head_sha ?? null }
            : null,
      },
      "coordinator_preempt_event_failed",
    );
  }

  private async dispatchWatchdog(attemptId: string, now: number): Promise<void> {
    const state = await this.load();
    const active = state.active;
    if (active === null || active.attemptId !== attemptId || active.preemptedAtMs !== null) return;
    const heartbeat = await getLivenessHeartbeatTimeoutMs(this.env.DB);
    const period = heartbeat.heartbeatTimeoutMs;
    const stillActive = () =>
      this.updateState(
        (fresh) =>
          fresh.active !== null && fresh.active.attemptId === attemptId && fresh.active.preemptedAtMs === null,
      );
    let observed: SandboxObservation;
    try {
      const deps = this.processDeps();
      const sandbox = await reviewAttemptSandbox(deps, attemptId);
      observed = await sandbox.observeProcess(attemptMarker(attemptId), attemptId, {
        deadlineEpochMs: now + 10_000,
      });
    } catch (err) {
      writeWorkerLog("warn", {
        event: "coordinator_watchdog_observe_failed",
        attempt_id: attemptId,
        cause: errorMessage(err),
      });
      if (await stillActive()) {
        await this.putTask(`watchdog:${attemptId}`, now + period);
        await this.arm();
      }
      return;
    }
    if (observed.state === "unavailable") {
      if (await stillActive()) {
        await this.putTask(`watchdog:${attemptId}`, now + period);
        await this.arm();
      }
      return;
    }
    if (observed.state === "exited" || observed.state === "lost") {
      await this.sendRunnerSettled(
        attemptId,
        { outcome: "settled", source: "watchdog" },
        "coordinator_watchdog_event_failed",
      );
      if (await stillActive()) {
        await this.putTask(`watchdog:${attemptId}`, now + period);
        await this.arm();
      }
      return;
    }
    if (observed.lastOutputAtMs !== null && now - observed.lastOutputAtMs > period) {
      const preemptTask = await this.updateState((fresh) => {
        const freshActive = fresh.active;
        if (
          freshActive === null ||
          freshActive.attemptId !== attemptId ||
          freshActive.preemptedAtMs !== null
        ) {
          return null;
        }
        return {
          attemptId,
          generation: freshActive.generation,
          payload: freshActive.payload,
          usageWorkspaceId: freshActive.usageWorkspaceId,
          reason: "watchdog",
        } satisfies PreemptTaskPayload;
      });
      if (preemptTask !== null) {
        await this.putTask(`preempt:${attemptId}`, now, preemptTask);
        await this.arm();
      }
      return;
    }
    const updated = await this.updateState((fresh) => {
      const freshActive = fresh.active;
      if (
        freshActive === null ||
        freshActive.attemptId !== attemptId ||
        freshActive.preemptedAtMs !== null
      ) {
        return false;
      }
      freshActive.lastOutputAtMs = observed.lastOutputAtMs;
      return true;
    });
    if (!updated) return;
    await this.putTask(`watchdog:${attemptId}`, now + period);
    await this.arm();
  }

  private async dispatchProgress(attemptId: string, now: number): Promise<void> {
    const state = await this.load();
    const active = state.active;
    if (active === null || active.attemptId !== attemptId || active.preemptedAtMs !== null) return;
    const progress = await getCheckProgressIntervalMs(this.env.DB);
    const interval = progress.progressIntervalMs;
    const plan = await this.updateState((fresh) => {
      const freshActive = fresh.active;
      if (
        freshActive === null ||
        freshActive.attemptId !== attemptId ||
        freshActive.preemptedAtMs !== null
      ) {
        return null;
      }
      if (now - fresh.lastCheckPatchMs < interval) return "defer" as const;
      return {
        headSha: freshActive.headSha,
        launchedMs: freshActive.launchedMs,
        payload: freshActive.payload,
      };
    });
    if (plan === null) return;
    if (plan === "defer") {
      await this.putTask(`progress:${attemptId}`, now + interval);
      await this.arm();
      return;
    }
    const summary = CHECK_SUMMARIES.progress(plan.headSha.slice(0, 7), now - plan.launchedMs);
    const deps = this.processDeps();
    const budgets = await readCheckBudgets(this.env.DB, budgetsLog);
    const checks = deps.checks as Partial<CheckLifecycle> | undefined;
    const step = Promise.resolve().then(async () => {
      if (this.overrides.checks === undefined) await primeCheckAdapter(deps, plan.payload);
      return (
        checks?.markProgress?.({
          scope: {
            appId: plan.payload.botRef.appId,
            installationId: plan.payload.installation_id,
            owner: plan.payload.owner,
            repo: plan.payload.repo,
            prNumber: plan.payload.pr_number,
          },
          headSha: plan.headSha,
          attachDeliveryId: plan.payload.attachDeliveryId,
          summary,
          updateBudgetMs: budgets.updateMs,
          warn: (detail) => {
            writeWorkerLog("warn", {
              event: "coordinator_check_progress_failed",
              attempt_id: attemptId,
              detail,
            });
          },
        }) ?? Promise.resolve(false)
      );
    });
    try {
      await boundedBestEffort(step, budgets.updateMs);
    } catch (err) {
      writeWorkerLog("warn", {
        event: "coordinator_check_progress_failed",
        attempt_id: attemptId,
        cause: errorMessage(err),
      });
    }
    const updated = await this.updateState((fresh) => {
      const freshActive = fresh.active;
      if (
        freshActive === null ||
        freshActive.attemptId !== attemptId ||
        freshActive.preemptedAtMs !== null
      ) {
        return false;
      }
      fresh.lastCheckPatchMs = now;
      return true;
    });
    if (!updated) return;
    await this.putTask(`progress:${attemptId}`, now + interval);
    await this.arm();
  }

  private async dispatchDrain(payload: DrainTaskPayload, now: number): Promise<void> {
    let observed: SandboxObservation;
    try {
      const deps = this.processDeps();
      const sandbox = await reviewAttemptSandbox(deps, payload.attemptId);
      observed = await sandbox.observeProcess(attemptMarker(payload.attemptId), payload.attemptId, {
        deadlineEpochMs: now + 10_000,
      });
    } catch (err) {
      writeWorkerLog("warn", {
        event: "coordinator_drain_observe_failed",
        attempt_id: payload.attemptId,
        cause: errorMessage(err),
      });
      await this.deleteTask(`drain:${payload.attemptId}`);
      await this.arm();
      return;
    }
    if (observed.state === "unavailable" || observed.state === "exited" || observed.state === "lost") {
      await this.deleteTask(`drain:${payload.attemptId}`);
      await this.arm();
      return;
    }
    if (payload.tries < DRAIN_MAX_TRIES) {
      try {
        const deps = this.processDeps();
        await this.preempt(
          deps,
          { attemptId: payload.attemptId, payload: payload.payload, usageWorkspaceId: payload.usageWorkspaceId },
          payload.reason,
        );
      } catch (err) {
        writeWorkerLog("warn", {
          event: "coordinator_drain_preempt_failed",
          attempt_id: payload.attemptId,
          cause: errorMessage(err),
        });
      }
      const delaySeconds = DRAIN_BACKOFF_SECONDS[payload.tries] ?? DRAIN_BACKOFF_SECONDS[DRAIN_BACKOFF_SECONDS.length - 1]!;
      await this.putTask(`drain:${payload.attemptId}`, now + delaySeconds * 1_000, {
        ...payload,
        tries: payload.tries + 1,
      } satisfies DrainTaskPayload);
      await this.arm();
      return;
    }
    await this.deleteTask(`drain:${payload.attemptId}`);
    await this.arm();
    writeWorkerLog("warn", { event: "coordinator_drain_exhausted", attempt_id: payload.attemptId });
  }

  private async sendRunnerSettled(
    attemptId: string,
    event: RunnerSettledEvent,
    failureEvent: string,
  ): Promise<void> {
    try {
      const instance = await this.env.REVIEW_WORKFLOW.get(attemptId);
      await instance.sendEvent({ type: RUNNER_SETTLED_EVENT, payload: event });
    } catch (err) {
      // The event is only a wake-up: the workflow's waitForEvent timeout and the
      // watchdog's re-send cover a lost event. A finished instance and a transient
      // fault are indistinguishable here, so both are swallowed after one warn.
      writeWorkerLog("warn", { event: failureEvent, attempt_id: attemptId, cause: errorMessage(err) });
    }
  }
}
