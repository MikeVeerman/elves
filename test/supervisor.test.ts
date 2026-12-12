import { describe, it, expect, beforeEach, vi } from "vitest";
import { Store } from "../src/store.ts";
import { LiveRuns } from "../src/live.ts";
import { Supervisor, buildPrompt, classify, classifyFailure, NO_TASK_MARKER } from "../src/supervisor.ts";
import type { AgentRequest } from "../src/agents.ts";
import type { RunResult as PiResult } from "../src/runner.ts";
import { factoryInput } from "./helpers.ts";
import { nextRuns } from "../src/schedule.ts";

/** A promise we can resolve from the test. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("buildPrompt", () => {
  it("appends the no-task instruction to the factory prompt", () => {
    const prompt = buildPrompt("Pick the next GitHub issue.");

    expect(prompt.startsWith("Pick the next GitHub issue.")).toBe(true);
    expect(prompt).toContain(NO_TASK_MARKER);
  });
});

describe("classify", () => {
  it("is 'done' when pi exits 0 without the marker", () => {
    expect(classify({ exitCode: 0, finalText: "Implemented #12" })).toBe("done");
  });

  it("is 'idle' when pi exits 0 and its final message ends with the marker", () => {
    expect(classify({ exitCode: 0, finalText: `Nothing open.\n${NO_TASK_MARKER}\n` })).toBe("idle");
  });

  it("is 'done' when the marker only shows up earlier in the log, not in the final message", () => {
    expect(classify({ exitCode: 0, finalText: "Picked up issue #3 and fixed it." })).toBe("done");
  });

  it("is 'failed' when pi exits non-zero", () => {
    expect(classify({ exitCode: 1, finalText: NO_TASK_MARKER })).toBe("failed");
  });

  it("is 'failed' when the agent exits 0 without a final message, so the elf waits instead of looping", () => {
    expect(classify({ exitCode: 0, finalText: "" })).toBe("failed");
    expect(classify({ exitCode: 0, finalText: "  \n" })).toBe("failed");
  });

  it("is 'failed' when pi was killed (no exit code)", () => {
    expect(classify({ exitCode: null, finalText: "" })).toBe("failed");
  });
});

describe("classifyFailure", () => {
  it("is 'auth' for a sign-in or token race", () => {
    expect(
      classifyFailure({
        output: "Claude Code couldn't verify your sign-in with Anthropic yet (its sign-in token was still being refreshed",
        timedOut: false,
      }),
    ).toBe("auth");
  });

  it("is 'timeout' when the run was killed for taking too long", () => {
    expect(classifyFailure({ output: "[killed: the run took longer than the max run time]", timedOut: true })).toBe("timeout");
  });

  it("is 'model' for a missing or rate-limited model", () => {
    expect(classifyFailure({ output: "Error: no model found matching claude-opus-5-5", timedOut: false })).toBe("model");
    expect(classifyFailure({ output: "429 Too Many Requests", timedOut: false })).toBe("model");
  });

  it("is 'agent' for anything else", () => {
    expect(classifyFailure({ output: "python crashed", timedOut: false })).toBe("agent");
  });
});

const idle: PiResult = { exitCode: 0, output: NO_TASK_MARKER, finalText: NO_TASK_MARKER };
const did = (text: string): PiResult => ({ exitCode: 0, output: text, finalText: text });

describe("Supervisor", () => {
  const IDLE_MS = 2 * 60_000;
  let store: Store;
  let factoryId: number;
  let piCalls: AgentRequest[];
  let piResults: Array<PiResult | Error>;
  let sleeps: Array<{ ms: number; signal: AbortSignal; done: () => void }>;
  let supervisor: Supervisor;
  let live: LiveRuns;

  beforeEach(() => {
    live = new LiveRuns();
    store = new Store(":memory:");
    factoryId = store.createFactory(
      factoryInput({ prompt: "Do work", directory: "/work", agent: "claude", model: "claude-opus-5-5", idleMinutes: 2, maxRunMinutes: 15, allowedHosts: ["github.com"] }),
    );
    piCalls = [];
    piResults = [];
    sleeps = [];

    supervisor = new Supervisor({
      store,
      live,
      runAgent: async (request) => {
        piCalls.push(request);
        const next = piResults.shift() ?? idle;
        if (next instanceof Error) throw next;
        return next;
      },
      // Sleeps never end by themselves; the test ends them, or an abort does.
      sleep: (ms, signal) => {
        const { promise, resolve } = deferred();
        sleeps.push({ ms, signal, done: resolve });
        signal.addEventListener("abort", () => resolve());
        return promise;
      },
    });
  });

  it("runs the factory's agent and model with its prompt, directory, max run time and allowed hosts", async () => {
    supervisor.start(factoryId);

    await vi.waitFor(() => expect(piCalls).toHaveLength(1));
    expect(piCalls[0]).toMatchObject({
      agent: "claude",
      model: "claude-opus-5-5",
      prompt: buildPrompt("Do work"),
      directory: "/work",
      timeoutMs: 15 * 60_000,
      allowedHosts: ["github.com"],
    });
  });

  it("records each run in the store", async () => {
    piResults.push(did("did a task"));
    supervisor.start(factoryId);

    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    const [idleRun, doneRun] = store.listRuns(factoryId);
    expect(doneRun).toMatchObject({ status: "done", exitCode: 0, output: "did a task" });
    expect(idleRun).toMatchObject({ status: "idle" });
  });

  it("runs again straight away after a task was done", async () => {
    piResults.push(did("task 1"), did("task 2"));
    supervisor.start(factoryId);

    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    expect(piCalls).toHaveLength(3);
  });

  it("sleeps for the idle delay when there is no task, then runs again", async () => {
    supervisor.start(factoryId);

    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    expect(sleeps[0].ms).toBe(IDLE_MS);
    expect(piCalls).toHaveLength(1);

    sleeps[0].done();
    await vi.waitFor(() => expect(piCalls).toHaveLength(2));
  });

  it("wakes a napping elf and puts it straight back on the backlog", async () => {
    supervisor.start(factoryId);
    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    expect(piCalls).toHaveLength(1);

    expect(supervisor.kick(factoryId)).toBe(true);

    await vi.waitFor(() => expect(piCalls).toHaveLength(2));
  });

  it("won't wake an elf that has no nap to end", async () => {
    expect(supervisor.kick(factoryId)).toBe(false); // stopped

    supervisor.start(factoryId);
    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    supervisor.stop(factoryId);
    await vi.waitFor(() => expect(supervisor.status(factoryId)).toEqual({ state: "stopped" }));

    expect(supervisor.kick(factoryId)).toBe(false); // on its way out
  });

  it("sleeps after a failed run", async () => {
    piResults.push({ exitCode: 1, output: "crash", finalText: "" });
    supervisor.start(factoryId);

    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    expect(store.listRuns(factoryId)[0]).toMatchObject({ status: "failed", exitCode: 1 });
  });

  it("records a failed run when pi cannot be started", async () => {
    piResults.push(new Error("spawn pi ENOENT"));
    supervisor.start(factoryId);

    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    expect(store.listRuns(factoryId)[0]).toMatchObject({
      status: "failed",
      exitCode: null,
      output: "spawn pi ENOENT",
    });
  });

  it("streams pi's output to live watchers while the run is going", async () => {
    const pi = deferred<PiResult>();
    let onOutput: (text: string) => void = () => {};
    let calls = 0;
    supervisor = new Supervisor({
      store,
      live,
      // The first run waits for the test; later runs never finish, so the loop doesn't spin.
      runAgent: (request) => {
        if (calls++ > 0) return new Promise(() => {});
        onOutput = request.onOutput!;
        return pi.promise;
      },
      sleep: () => new Promise(() => {}),
    });
    supervisor.start(factoryId);
    await vi.waitFor(() => expect(store.listRuns(factoryId).length).toBeGreaterThan(0));
    const runId = store.listRuns(factoryId)[0].id;
    const seen: string[] = [];
    let ended = false;
    live.watch(runId, (text) => seen.push(text), () => (ended = true));

    onOutput("working on it");
    expect(seen).toEqual(["working on it"]);

    pi.resolve(did("done"));
    await vi.waitFor(() => expect(ended).toBe(true));
    expect(store.getRun(runId)?.status).toBe("done");
  });

  it("ends the live run when pi cannot be started", async () => {
    piResults.push(new Error("nope"));
    supervisor.start(factoryId);

    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    const runId = store.listRuns(factoryId)[0].id;
    expect(live.watch(runId, () => {}, () => {})).toBeUndefined();
  });

  it("uses the latest prompt on each run", async () => {
    supervisor.start(factoryId);
    await vi.waitFor(() => expect(sleeps).toHaveLength(1));

    store.updateFactory(factoryId, { ...store.getFactory(factoryId)!, prompt: "New prompt" });
    sleeps[0].done();

    await vi.waitFor(() => expect(piCalls).toHaveLength(2));
    expect(piCalls[1].prompt).toBe(buildPrompt("New prompt"));
  });

  it("marks the factory as enabled when started", () => {
    supervisor.start(factoryId);

    expect(store.getFactory(factoryId)?.enabled).toBe(true);
  });

  it("does not start a second loop for a running factory", async () => {
    supervisor.start(factoryId);
    supervisor.start(factoryId);

    await vi.waitFor(() => expect(sleeps).toHaveLength(1));
    expect(piCalls).toHaveLength(1);
  });

  describe("status", () => {
    it("is 'stopped' for a factory that was never started", () => {
      expect(supervisor.status(factoryId)).toEqual({ state: "stopped" });
    });

    it("is 'working' while pi runs", async () => {
      const pi = deferred<PiResult>();
      supervisor = new Supervisor({
        store,
        live,
        runAgent: () => pi.promise,
        sleep: () => new Promise(() => {}),
      });

      supervisor.start(factoryId);

      expect(supervisor.status(factoryId)).toEqual({ state: "working" });
    });

    it("is 'sleeping' with a wake-up time while waiting", async () => {
      const before = Date.now();
      supervisor.start(factoryId);

      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      const status = supervisor.status(factoryId);
      expect(status.state).toBe("sleeping");
      expect(status.state === "sleeping" && status.until.getTime()).toBeGreaterThanOrEqual(before + IDLE_MS);
    });
  });

  describe("stop", () => {
    it("wakes a sleeping factory and ends its loop", async () => {
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));

      supervisor.stop(factoryId);

      await vi.waitFor(() => expect(supervisor.status(factoryId)).toEqual({ state: "stopped" }));
      expect(sleeps[0].signal.aborted).toBe(true);
      expect(piCalls).toHaveLength(1);
      expect(store.getFactory(factoryId)?.enabled).toBe(false);
    });

    it("lets the current run finish, then stops", async () => {
      const pi = deferred<PiResult>();
      supervisor = new Supervisor({
        store,
        live,
        runAgent: () => pi.promise,
        sleep: () => new Promise(() => {}),
      });
      supervisor.start(factoryId);

      supervisor.stop(factoryId);
      expect(supervisor.status(factoryId)).toEqual({ state: "stopping" });

      pi.resolve(did("finished task"));
      await vi.waitFor(() => expect(supervisor.status(factoryId)).toEqual({ state: "stopped" }));
      expect(store.listRuns(factoryId)[0]).toMatchObject({ status: "done", output: "finished task" });
    });

    it("can be started again after stopping", async () => {
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      supervisor.stop(factoryId);
      await vi.waitFor(() => expect(supervisor.status(factoryId)).toEqual({ state: "stopped" }));

      supervisor.start(factoryId);

      await vi.waitFor(() => expect(piCalls).toHaveLength(2));
    });
  });

  describe("timed elves", () => {
    const DAY = 24 * 60 * 60_000;
    let clock: number;
    let timedId: number;

    beforeEach(() => {
      clock = new Date(2026, 10, 27, 12, 0).getTime(); // Friday 12:00
      supervisor = new Supervisor({
        store,
        live,
        now: () => clock,
        runAgent: async (request) => {
          piCalls.push(request);
          // The timed elf reports; a loop elf finds nothing to do (so it naps instead of spinning).
          return request.prompt === "Write the daily report." ? did("Wrote the report.") : idle;
        },
        sleep: (ms, signal) => {
          const { promise, resolve } = deferred();
          sleeps.push({ ms, signal, done: resolve });
          signal.addEventListener("abort", () => resolve());
          return promise;
        },
      });
      timedId = store.createFactory(
        factoryInput({ name: "Reporter", kind: "timed", schedule: "0 13 * * *", prompt: "Write the daily report." }),
      );
    });

    it("waits for the next scheduled time instead of running right away", async () => {
      supervisor.start(timedId);

      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      expect(piCalls).toHaveLength(0);
      expect(sleeps[0].ms).toBe(60 * 60_000);
      expect(supervisor.status(timedId)).toEqual({ state: "sleeping", until: new Date(2026, 10, 27, 13, 0) });
    });

    it("runs the prompt as written when the time comes, then waits for the next time", async () => {
      supervisor.start(timedId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));

      clock = new Date(2026, 10, 27, 13, 0).getTime();
      sleeps[0].done();

      await vi.waitFor(() => expect(sleeps).toHaveLength(2));
      expect(piCalls).toHaveLength(1);
      expect(piCalls[0].prompt).toBe("Write the daily report.");
      expect(store.listRuns(timedId)[0]).toMatchObject({ status: "done" });
      expect(supervisor.status(timedId)).toEqual({ state: "sleeping", until: new Date(2026, 10, 28, 13, 0) });
    });

    it("runs a woken elf now, and still at its next scheduled time", async () => {
      supervisor.start(timedId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));

      expect(supervisor.kick(timedId)).toBe(true);

      await vi.waitFor(() => expect(sleeps).toHaveLength(2));
      expect(piCalls).toHaveLength(1);
      expect(store.listRuns(timedId)[0]).toMatchObject({ status: "done" });
      // The wait was cut short, but today's 13:00 is still when it runs next.
      expect(supervisor.status(timedId)).toEqual({ state: "sleeping", until: new Date(2026, 10, 27, 13, 0) });
      expect(sleeps[1].ms).toBe(60 * 60_000);

      clock = new Date(2026, 10, 27, 13, 0).getTime();
      sleeps[1].done();

      await vi.waitFor(() => expect(piCalls).toHaveLength(2));
    });

    it("doesn't run a woken elf that was stopped before it woke", async () => {
      supervisor.start(timedId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));

      supervisor.kick(timedId);
      supervisor.stop(timedId);

      await vi.waitFor(() => expect(supervisor.status(timedId)).toEqual({ state: "stopped" }));
      expect(piCalls).toHaveLength(0);
    });

    it("waits in chunks of at most a day, and doesn't run before the time", async () => {
      store.updateFactory(timedId, { ...store.getFactory(timedId)!, schedule: "0 9 1 * *" }); // 1st of the month
      supervisor.start(timedId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      expect(sleeps[0].ms).toBe(DAY);

      clock += DAY;
      sleeps[0].done();

      await vi.waitFor(() => expect(sleeps).toHaveLength(2));
      expect(piCalls).toHaveLength(0);
      expect(supervisor.status(timedId)).toMatchObject({ until: nextRuns("0 9 1 * *", 1, new Date(clock - DAY))[0] });
    });

    it("picks up a new schedule right away when its settings change", async () => {
      supervisor.start(timedId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));

      store.updateFactory(timedId, { ...store.getFactory(timedId)!, schedule: "30 12 * * *" });
      supervisor.settingsChanged(timedId);

      await vi.waitFor(() => expect(sleeps).toHaveLength(2));
      expect(piCalls).toHaveLength(0);
      expect(sleeps[1].ms).toBe(30 * 60_000);
    });

    it("stops while waiting", async () => {
      supervisor.start(timedId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));

      supervisor.stop(timedId);

      await vi.waitFor(() => expect(supervisor.status(timedId)).toEqual({ state: "stopped" }));
      expect(piCalls).toHaveLength(0);
    });

    it("leaves a napping loop elf alone when its settings change", async () => {
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(piCalls).toHaveLength(1));
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));

      supervisor.settingsChanged(factoryId);

      expect(sleeps[0].signal.aborted).toBe(false);
    });
  });

  describe("forceStop", () => {
    it("kills the current run right away and marks it interrupted", async () => {
      let signal: AbortSignal | undefined;
      supervisor = new Supervisor({
        store,
        live,
        // Like the real runner: ends when its signal is aborted.
        runAgent: (request) => {
          signal = request.signal;
          return new Promise((resolve) =>
            request.signal!.addEventListener("abort", () =>
              resolve({ exitCode: null, output: "[force stopped]", finalText: "" }),
            ),
          );
        },
        sleep: () => new Promise(() => {}),
      });
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(signal).toBeDefined());
      supervisor.stop(factoryId);
      expect(supervisor.status(factoryId)).toEqual({ state: "stopping" });

      supervisor.forceStop(factoryId);

      expect(signal?.aborted).toBe(true);
      await vi.waitFor(() => expect(supervisor.status(factoryId)).toEqual({ state: "stopped" }));
      expect(store.listRuns(factoryId)[0]).toMatchObject({ status: "interrupted", output: "[force stopped]" });
      expect(store.getFactory(factoryId)?.enabled).toBe(false);
    });

    it("stops a sleeping elf like a normal stop", async () => {
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));

      supervisor.forceStop(factoryId);

      await vi.waitFor(() => expect(supervisor.status(factoryId)).toEqual({ state: "stopped" }));
      expect(piCalls).toHaveLength(1);
    });
  });

  describe("resume", () => {
    it("starts every enabled factory and marks leftover runs interrupted", async () => {
      const leftover = store.startRun(factoryId);
      store.setEnabled(factoryId, true);
      const disabledId = store.createFactory(factoryInput({ name: "b", prompt: "p", directory: "/b" }));

      supervisor.resume();

      await vi.waitFor(() => expect(piCalls).toHaveLength(1));
      expect(piCalls[0].directory).toBe("/work");
      expect(store.getRun(leftover)?.status).toBe("interrupted");
      expect(supervisor.status(disabledId)).toEqual({ state: "stopped" });
    });
  });

  describe("failure backoff", () => {
    it("backs off a failed run instead of napping for the full idle delay", async () => {
      piResults.push({ exitCode: 1, output: "boom", finalText: "" });
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      expect(sleeps[0].ms).toBe(30_000);
    });

    it("doubles the backoff on a second consecutive failure", async () => {
      piResults.push({ exitCode: 1, output: "boom", finalText: "" }, { exitCode: 1, output: "boom", finalText: "" });
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      expect(sleeps[0].ms).toBe(30_000);
      sleeps[0].done();
      await vi.waitFor(() => expect(sleeps).toHaveLength(2));
      expect(sleeps[1].ms).toBe(60_000);
    });

    it("naps for the full idle delay again once a run is successful", async () => {
      piResults.push({ exitCode: 1, output: "boom", finalText: "" }, idle, did("ok"));
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      expect(sleeps[0].ms).toBe(30_000);
      sleeps[0].done(); // retry -> the 'idle' result
      await vi.waitFor(() => expect(sleeps).toHaveLength(2));
      expect(sleeps[1].ms).toBe(IDLE_MS);
    });
  });

  describe("folder lock", () => {
    function gatedSupervisor() {
      const gates: Array<{ resolve: (r: PiResult) => void; promise: Promise<PiResult> }> = [];
      const sup = new Supervisor({
        store,
        live,
        runAgent: () => {
          const d = deferred<PiResult>();
          gates.push(d);
          return d.promise;
        },
        sleep: () => new Promise(() => {}),
      });
      return { gates, sup };
    }

    it("serializes two factories that share a folder", async () => {
      const { gates, sup } = gatedSupervisor();
      const b = store.createFactory(factoryInput({ name: "b", prompt: "p", directory: "/work" }));
      sup.start(factoryId);
      await vi.waitFor(() => expect(gates).toHaveLength(1));

      sup.start(b);
      await new Promise((r) => setTimeout(r, 20));
      expect(gates).toHaveLength(1); // b waits while a holds the folder

      gates[0].resolve(idle); // a is done and naps, releasing the folder
      await vi.waitFor(() => expect(gates).toHaveLength(2)); // b runs now
    });

    it("does not block factories in different folders", async () => {
      const { gates, sup } = gatedSupervisor();
      const b = store.createFactory(factoryInput({ name: "b", prompt: "p", directory: "/elsewhere" }));
      sup.start(factoryId);
      await vi.waitFor(() => expect(gates).toHaveLength(1));

      sup.start(b);
      await vi.waitFor(() => expect(gates).toHaveLength(2));
    });
  });

  describe("precheck", () => {
    function recordedSleep() {
      const sleeps: Array<{ ms: number; signal: AbortSignal; done: () => void }> = [];
      const sleep = (ms: number, signal: AbortSignal) => {
        const { promise, resolve } = deferred();
        sleeps.push({ ms, signal, done: resolve });
        signal.addEventListener("abort", () => resolve());
        return promise;
      };
      return { sleeps, sleep };
    }

    it("naps without calling the agent when the precheck finds no work", async () => {
      const { sleeps, sleep } = recordedSleep();
      let precheckCalls = 0;
      let agentCalls = 0;
      store.updateFactory(factoryId, { ...store.getFactory(factoryId)!, precheck: "gh issue list" });
      const sup = new Supervisor({
        store,
        live,
        precheck: async () => {
          precheckCalls++;
          return false;
        },
        runAgent: async () => {
          agentCalls++;
          return idle;
        },
        sleep,
      });

      sup.start(factoryId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      expect(precheckCalls).toBe(1);
      expect(agentCalls).toBe(0);
      expect(sleeps[0].ms).toBe(IDLE_MS);
      expect(store.countRuns(factoryId)).toBe(0); // nothing recorded
    });

    it("runs the agent when the precheck finds work, and naps once it's idle", async () => {
      const { sleep } = recordedSleep();
      let calls = 0;
      let agentCalls = 0;
      store.updateFactory(factoryId, { ...store.getFactory(factoryId)!, precheck: "gh issue list" });
      const sup = new Supervisor({
        store,
        live,
        precheck: async () => true,
        runAgent: async () => {
          agentCalls++;
          return calls++ === 0 ? did("work") : idle;
        },
        sleep,
      });

      sup.start(factoryId);
      await vi.waitFor(() => expect(agentCalls).toBe(2));
      expect(store.listRuns(factoryId).find((r) => r.status === "done")).toBeTruthy();
    });
  });

  describe("run records", () => {
    it("stores a failure reason on a failed run", async () => {
      piResults.push({
        exitCode: 1,
        output: "Claude Code couldn't verify your sign-in with Anthropic yet (its sign-in token was still being refreshed",
        finalText: "",
      });
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(sleeps).toHaveLength(1));
      const run = store.listRuns(factoryId)[0];
      expect(run.status).toBe("failed");
      expect(run.statusDetail).toBe("auth");
    });

    it("stores the agent's final message", async () => {
      piResults.push(did("Implemented #12"));
      supervisor.start(factoryId);
      await vi.waitFor(() => expect(store.listRuns(factoryId).some((r) => r.status === "done")).toBe(true));
      expect(store.listRuns(factoryId).find((r) => r.status === "done")?.finalText).toBe("Implemented #12");
    });
  });
});
