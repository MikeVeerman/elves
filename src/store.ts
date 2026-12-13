import { DatabaseSync } from "node:sqlite";
import type { AgentName } from "./agents.ts";

/** How many runs (at most) to keep per factory. Older idle runs are pruned first. */
export const KEEP_RUNS_PER_FACTORY = 1000;

export type Factory = {
  id: number;
  name: string;
  prompt: string;
  directory: string;
  /** A loop elf works through a backlog; a timed elf runs on its cron schedule. */
  kind: ElfKind;
  /** Cron expression for a timed elf; empty for a loop elf. */
  schedule: string;
  agent: AgentName;
  /** Empty means: the agent's own default model. */
  model: string;
  /** How long to nap when there was nothing to do; also the cap on a failed run's backoff. */
  idleMinutes: number;
  /** A run that takes longer than this gets killed and marked failed. */
  maxRunMinutes: number;
  /** Extra hosts the sandboxed agent may reach, on top of the ones it needs for its own API. */
  allowedHosts: string[];
  /** Whether the sandbox may bind local ports and connect to localhost, so the elf can run and reach its own local services (a dockerized Postgres, say). */
  localBinding: boolean;
  /** Absolute paths of local unix sockets the sandbox may reach, e.g. a Docker daemon's socket. */
  unixSockets: string[];
  /** Optional cheap command a loop elf runs before spawning the agent, to skip the expensive call when there's no backlog. Empty means: always run the agent. */
  precheck: string;
  enabled: boolean;
};

export type FactoryInput = Omit<Factory, "id" | "enabled">;

export type ElfKind = "loop" | "timed";

export type RunStatus = "running" | "done" | "idle" | "failed" | "interrupted";

/** Why a failed run failed. `null` for runs that didn't fail. */
export type RunStatusDetail = "auth" | "timeout" | "model" | "agent" | null;

export type Run = {
  id: number;
  factoryId: number;
  status: RunStatus;
  exitCode: number | null;
  output: string;
  /** The agent's final message, used to spot the "no task" marker. */
  finalText: string;
  /** When the run failed, a rough reason. */
  statusDetail: RunStatusDetail;
  startedAt: string;
  finishedAt: string | null;
};

export type RunResult = {
  status: Exclude<RunStatus, "running">;
  exitCode: number | null;
  output: string;
  finalText?: string;
  statusDetail?: RunStatusDetail;
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS factories (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    directory TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY,
    factory_id INTEGER NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    exit_code INTEGER,
    output TEXT NOT NULL DEFAULT '',
    final_text TEXT NOT NULL DEFAULT '',
    status_detail TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS runs_by_factory ON runs (factory_id, id);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

// Settings added after the first version. Added to existing databases on startup.
const ADDED_FACTORY_COLUMNS = {
  agent: "TEXT NOT NULL DEFAULT 'pi'",
  model: "TEXT NOT NULL DEFAULT ''",
  idle_minutes: "INTEGER NOT NULL DEFAULT 30",
  max_run_minutes: "INTEGER NOT NULL DEFAULT 60",
  kind: "TEXT NOT NULL DEFAULT 'loop'",
  schedule: "TEXT NOT NULL DEFAULT ''",
  allowed_hosts: "TEXT NOT NULL DEFAULT ''",
  local_binding: "INTEGER NOT NULL DEFAULT 0",
  unix_sockets: "TEXT NOT NULL DEFAULT ''",
  precheck: "TEXT NOT NULL DEFAULT ''",
};

const ADDED_RUN_COLUMNS = {
  final_text: "TEXT NOT NULL DEFAULT ''",
  status_detail: "TEXT",
};

const RUN_COLUMNS = `id, factory_id AS factoryId, status, exit_code AS exitCode, output,
  final_text AS finalText, status_detail AS statusDetail,
  started_at AS startedAt, finished_at AS finishedAt`;

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.addMissingColumns();
  }

  private addMissingColumns(): void {
    const factoryColumns = new Set(this.db.prepare("PRAGMA table_info(factories)").all().map((c) => c.name));
    for (const [column, definition] of Object.entries(ADDED_FACTORY_COLUMNS)) {
      if (!factoryColumns.has(column)) this.db.exec(`ALTER TABLE factories ADD COLUMN ${column} ${definition}`);
    }
    const runColumns = new Set(this.db.prepare("PRAGMA table_info(runs)").all().map((c) => c.name));
    for (const [column, definition] of Object.entries(ADDED_RUN_COLUMNS)) {
      if (!runColumns.has(column)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${column} ${definition}`);
    }
  }

  createFactory(input: FactoryInput): number {
    const result = this.db
      .prepare(
        `INSERT INTO factories (name, prompt, directory, agent, model, idle_minutes, max_run_minutes, kind, schedule, allowed_hosts, local_binding, unix_sockets, precheck)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...factoryValues(input));
    return Number(result.lastInsertRowid);
  }

  getFactory(id: number): Factory | undefined {
    const row = this.db.prepare("SELECT * FROM factories WHERE id = ?").get(id);
    return row ? toFactory(row) : undefined;
  }

  listFactories(): Factory[] {
    return this.db.prepare("SELECT * FROM factories ORDER BY id").all().map(toFactory);
  }

  updateFactory(id: number, input: FactoryInput): void {
    this.db
      .prepare(
        `UPDATE factories SET name = ?, prompt = ?, directory = ?, agent = ?, model = ?,
         idle_minutes = ?, max_run_minutes = ?, kind = ?, schedule = ?, allowed_hosts = ?, local_binding = ?, unix_sockets = ?, precheck = ? WHERE id = ?`,
      )
      .run(...factoryValues(input), id);
  }

  setEnabled(id: number, enabled: boolean): void {
    this.db.prepare("UPDATE factories SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  }

  deleteFactory(id: number): void {
    this.db.prepare("DELETE FROM factories WHERE id = ?").run(id);
  }

  startRun(factoryId: number): number {
    const result = this.db
      .prepare("INSERT INTO runs (factory_id, status, started_at) VALUES (?, 'running', ?)")
      .run(factoryId, now());
    return Number(result.lastInsertRowid);
  }

  finishRun(id: number, result: RunResult): void {
    this.db
      .prepare(
        `UPDATE runs SET status = ?, exit_code = ?, output = ?, final_text = ?, status_detail = ?, finished_at = ? WHERE id = ?`,
      )
      .run(result.status, result.exitCode, result.output, result.finalText ?? "", result.statusDetail ?? null, now(), id);
  }

  getRun(id: number): Run | undefined {
    return this.db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(id) as Run | undefined;
  }

  /** The newest runs first. An idle elf adds a run every wait period, so the list is capped. */
  listRuns(factoryId: number, limit = 50): Run[] {
    return this.db
      .prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE factory_id = ? ORDER BY id DESC LIMIT ?`)
      .all(factoryId, limit) as Run[];
  }

  countRuns(factoryId: number): number {
    return this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE factory_id = ?").get(factoryId)!.n as number;
  }

  /**
   * Bounds the runs table: drops the oldest runs over the per-factory cap, preferring pure-idle
   * ones so useful history (done/failed) survives the cap. Called on startup. Returns the number
   * of runs deleted.
   */
  pruneRuns(keepPerFactory = KEEP_RUNS_PER_FACTORY): number {
    let deleted = 0;
    for (const factory of this.listFactories()) {
      const excess = this.countRuns(factory.id) - keepPerFactory;
      if (excess <= 0) continue;
      const surplus = this.db
        .prepare("SELECT id FROM runs WHERE factory_id = ? ORDER BY (status = 'idle') DESC, id ASC LIMIT ?")
        .all(factory.id, excess);
      for (const row of surplus) {
        this.db.prepare("DELETE FROM runs WHERE id = ?").run(row.id);
        deleted++;
      }
    }
    return deleted;
  }

  /** Whether someone pressed "I understand" on the permissions warning. */
  isWarningAcknowledged(): boolean {
    return this.db.prepare("SELECT 1 FROM settings WHERE key = 'warning_acknowledged'").get() !== undefined;
  }

  acknowledgeWarning(): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('warning_acknowledged', ?)").run(now());
  }

  markUnfinishedRunsInterrupted(): void {
    this.db
      .prepare("UPDATE runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'")
      .run(now());
  }
}

function factoryValues(input: FactoryInput) {
  return [
    input.name,
    input.prompt,
    input.directory,
    input.agent,
    input.model,
    input.idleMinutes,
    input.maxRunMinutes,
    input.kind,
    input.schedule,
    input.allowedHosts.join("\n"),
    input.localBinding ? 1 : 0,
    input.unixSockets.join("\n"),
    input.precheck,
  ];
}

function toFactory(row: Record<string, unknown>): Factory {
  return {
    id: row.id as number,
    name: row.name as string,
    prompt: row.prompt as string,
    directory: row.directory as string,
    kind: row.kind as ElfKind,
    schedule: row.schedule as string,
    agent: row.agent as AgentName,
    model: row.model as string,
    idleMinutes: row.idle_minutes as number,
    maxRunMinutes: row.max_run_minutes as number,
    allowedHosts: (row.allowed_hosts as string).split("\n").filter(Boolean),
    localBinding: row.local_binding === 1,
    unixSockets: (row.unix_sockets as string).split("\n").filter(Boolean),
    precheck: row.precheck as string,
    enabled: row.enabled === 1,
  };
}

function now(): string {
  return new Date().toISOString();
}