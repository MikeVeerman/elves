import { resolve } from "node:path";
import type { Store, RunResult, RunStatusDetail } from "./store.ts";
import type { RunAgent, PrecheckRequest } from "./agents.ts";
import { runPrecheck } from "./agents.ts";
import type { RunResult as AgentResult } from "./runner.ts";
import { expandHome } from "./runner.ts";
import type { LiveRuns } from "./live.ts";
import { nextRuns } from "./schedule.ts";

export const NO_TASK_MARKER = "NO_TASK_AVAILABLE";

export function buildPrompt(factoryPrompt: string): string {
  return `${factoryPrompt}

If there is no task to pick up, do nothing and end your reply with exactly ${NO_TASK_MARKER} on its own line.`;
}

export function classify(result: Pick<AgentResult, "exitCode" | "finalText">): RunResult["status"] {
  const finalText = result.finalText.trim();
  // No final message means something went wrong, even with exit code 0. Counting that as
  // "done" would make the elf run again straight away, over and over.
  if (result.exitCode !== 0 || !finalText) return "failed";
  return finalText.endsWith(NO_TASK_MARKER) ? "idle" : "done";
}

/** A rough reason a failed run failed, shown in the run history so you can triage at a glance. */
export function classifyFailure(run: Pick<AgentResult, "output" | "timedOut">): RunStatusDetail {
  if (run.timedOut) return "timeout";
  const out = (run.output ?? "").toLowerCase();
  // Sign-in / token races (e.g. two agents sharing one login while one refreshes the token).
  if (/(sign.?in|signin|token|credential|authenticat|authoriz)/.test(out)) return "auth";
  // A missing or rate-limited model.
  if (/(model[s]?[^.\n]*(not found|unavailable|does not exist|not.*support)|no model|unknown model|rate.?limit|too many requests|quota|\b429\b)/.test(out)) {
    return "model";
  }
  return "agent";
}

export type Status =
  | { state: "stopped" }
  | { state: "working" }
  | { state: "stopping" }
  | { state: "sleeping"; until: Date };

type Options = {
  store: Store;
  live: LiveRuns;
  runAgent: RunAgent;
  /** Injectable so tests can skip the real (sandbox-spawning) precheck. */
  precheck?: (request: PrecheckRequest) => Promise<boolean>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The clock, in ms. Tests pass a fake one. */
  now?: () => number;
};

// Timers can't wait longer than ~24.8 days, and long waits drift. Timed elves sleep a day at most at a time.
const MAX_SLEEP_MS = 24 * 60 * 60_000;

// A failed run backs off: retry soon after the first failure, then double, capped so a persistent
// problem doesn't hammer the API forever and never naps longer than the elf's own wait time.
const FAILURE_BACKOFF_BASE_MS = 30_000;
const FAILURE_BACKOFF_MAX_MS = 30 * 60_000;

type LoopState = { phase: "working"; abort: AbortController } | { phase: "sleeping"; until: Date; wake: AbortController };

/**
 * Serializes runs that share a working folder, so two agents don't work the same checkout at the
 * same time and get in each other's way (the previous behaviour only *warned* about neighbours).
 */
class FolderLocks {
  private tails = new Map<string, Promise<void>>();

  async with<T>(directory: string, fn: () => Promise<T>): Promise<T> {
    const key = resolve(expandHome(directory));
    const tail = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    this.tails.set(key, tail.then(() => gate));
    await tail;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/**
 * Runs one loop per enabled factory.
 * Loop elves: run the agent, record the run, nap when there was nothing to do.
 * Timed elves: wait for the next time on the schedule, run once, repeat.
 */
export class Supervisor {
  private loops = new Map<number, LoopState>();
  private folders = new FolderLocks();
  /** Consecutive failed runs per factory, for the failure backoff. Reset on any success. */
  private failureCount = new Map<number, number>();
  /** Elves woken early. The flag is used up by the run it starts. */
  private kicks = new Set<number>();
  private options: Options;
  private precheck: (request: PrecheckRequest) => Promise<boolean>;

  constructor(options: Options) {
    this.options = options;
    this.precheck = options.precheck ?? runPrecheck;
  }

  /** On server start: clean up runs from the last process and restart enabled factories. */
  resume(): void {
    this.options.store.markUnfinishedRunsInterrupted();
    this.options.store.pruneRuns();
    for (const factory of this.options.store.listFactories()) {
      if (factory.enabled) this.start(factory.id);
    }
  }

  start(factoryId: number): void {
    this.options.store.setEnabled(factoryId, true);
    if (!this.loops.has(factoryId)) void this.loop(factoryId);
  }

  stop(factoryId: number): void {
    this.options.store.setEnabled(factoryId, false);
    this.kicks.delete(factoryId);
    const state = this.loops.get(factoryId);
    if (state?.phase === "sleeping") state.wake.abort();
  }

  /**
   * Rattle the elf: end its nap and start a run now. A loop elf goes back to the backlog; a timed
   * elf runs once and then waits for its next scheduled time as if nothing had happened, which is
   * how you try a timed elf out without waiting for the morning. Only a sleeping elf can be woken.
   */
  kick(factoryId: number): boolean {
    const state = this.loops.get(factoryId);
    if (!state || state.phase !== "sleeping" || !this.isEnabled(factoryId)) return false;
    this.kicks.add(factoryId);
    state.wake.abort();
    return true;
  }

  /** Stop now: kills the agent of the current run instead of letting it finish. */
  forceStop(factoryId: number): void {
    this.stop(factoryId);
    const state = this.loops.get(factoryId);
    if (state?.phase === "working") state.abort.abort();
  }

  /** A timed elf that is waiting recalculates its next run, so a new schedule applies right away. */
  settingsChanged(factoryId: number): void {
    const state = this.loops.get(factoryId);
    if (state?.phase === "sleeping" && this.options.store.getFactory(factoryId)?.kind === "timed") state.wake.abort();
  }

  status(factoryId: number): Status {
    const state = this.loops.get(factoryId);
    if (!state) return { state: "stopped" };
    if (state.phase === "sleeping") return { state: "sleeping", until: state.until };
    return this.isEnabled(factoryId) ? { state: "working" } : { state: "stopping" };
  }

  private async loop(factoryId: number): Promise<void> {
    const { store, sleep } = this.options;

    while (this.isEnabled(factoryId)) {
      const factory = store.getFactory(factoryId)!;

      if (factory.kind === "timed") {
        const due = nextRuns(factory.schedule, 1, new Date(this.now()))[0];
        // The time came, or the elf was woken: either way it works now. Other aborts (a stop, a new
        // schedule) just recalculate the wait below.
        if (await this.sleepUntil(factoryId, due)) await this.work(factoryId);
        else if (this.kicks.has(factoryId) && this.isEnabled(factoryId)) await this.work(factoryId);
        continue;
      }

      const status = await this.work(factoryId);
      if (status === "done") {
        this.failureCount.delete(factoryId);
        continue; // Straight back to the backlog.
      }
      if (this.isEnabled(factoryId)) {
        // A failed run backs off and tries again soon. Nothing to do naps for the full idle delay,
        // so an empty backlog doesn't burn a run every nap.
        const delayMs =
          status === "failed" ? this.failureDelay(factoryId) : factory.idleMinutes * 60_000;
        if (status === "failed") this.failureCount.set(factoryId, (this.failureCount.get(factoryId) ?? 0) + 1);
        else this.failureCount.delete(factoryId);
        const wake = new AbortController();
        this.loops.set(factoryId, { phase: "sleeping", until: new Date(this.now() + delayMs), wake });
        await sleep(delayMs, wake.signal);
      }
    }

    this.loops.delete(factoryId);
  }

  private work(factoryId: number): Promise<RunResult["status"]> {
    this.kicks.delete(factoryId);
    const abort = new AbortController();
    this.loops.set(factoryId, { phase: "working", abort });
    const directory = this.options.store.getFactory(factoryId)!.directory;
    return this.folders.with(directory, async () => {
      // Force-stopped while waiting for another elf to free this folder: don't start a run at all.
      if (abort.signal.aborted) return "interrupted";
      const factory = this.options.store.getFactory(factoryId)!;
      if (factory.kind === "loop" && factory.precheck && this.isEnabled(factoryId)) {
        if (!(await this.precheck({ command: factory.precheck, directory, agent: factory.agent, allowedHosts: factory.allowedHosts, localBinding: factory.localBinding, unixSockets: factory.unixSockets, signal: abort.signal }))) {
          // The precheck found nothing to do: nap without spending the expensive agent call.
          return "idle";
        }
      }
      return this.runOnce(factoryId, abort.signal);
    });
  }

  private failureDelay(factoryId: number): number {
    const factory = this.options.store.getFactory(factoryId)!;
    const failures = (this.failureCount.get(factoryId) ?? 0) + 1;
    return Math.min(
      FAILURE_BACKOFF_BASE_MS * 2 ** (failures - 1),
      FAILURE_BACKOFF_MAX_MS,
      factory.idleMinutes * 60_000,
    );
  }

  /** True when the time came; false when the elf was stopped or woken early (e.g. a new schedule). */
  private async sleepUntil(factoryId: number, due: Date): Promise<boolean> {
    while (this.isEnabled(factoryId)) {
      const left = due.getTime() - this.now();
      if (left <= 0) return true;
      const wake = new AbortController();
      this.loops.set(factoryId, { phase: "sleeping", until: due, wake });
      await this.options.sleep(Math.min(left, MAX_SLEEP_MS), wake.signal);
      if (wake.signal.aborted) return false;
    }
    return false;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async runOnce(factoryId: number, signal: AbortSignal): Promise<RunResult["status"]> {
    const { store, live, runAgent } = this.options;
    const factory = store.getFactory(factoryId)!;
    const runId = store.startRun(factoryId);
    live.start(runId);

    let result: RunResult;
    try {
      const run = await runAgent({
        agent: factory.agent,
        model: factory.model,
        // A timed elf isn't working through a backlog, so it doesn't need the "no task" instruction.
        prompt: factory.kind === "loop" ? buildPrompt(factory.prompt) : factory.prompt,
        directory: factory.directory,
        timeoutMs: factory.maxRunMinutes * 60_000,
        allowedHosts: factory.allowedHosts,
        localBinding: factory.localBinding,
        unixSockets: factory.unixSockets,
        signal,
        onOutput: (text) => live.append(runId, text),
      });
      const status = signal.aborted ? "interrupted" : classify(run);
      result = {
        status,
        exitCode: run.exitCode,
        output: run.output,
        finalText: run.finalText,
        statusDetail: status === "failed" ? classifyFailure(run) : null,
      };
    } catch (error) {
      result = {
        status: "failed",
        exitCode: null,
        output: (error as Error).message,
        finalText: "",
        statusDetail: "agent",
      };
    }

    // Save first, so a watcher that reloads on "end" finds the finished run.
    store.finishRun(runId, result);
    live.finish(runId);
    return result.status;
  }

  private isEnabled(factoryId: number): boolean {
    return this.options.store.getFactory(factoryId)?.enabled ?? false;
  }
}
