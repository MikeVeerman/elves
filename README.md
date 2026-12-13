# Elves

**Your backlog gets done while you sleep.**

Elves runs coding agents for you. A **loop elf** takes the next task from a backlog, does it, and
goes back for more; when the backlog is empty, it naps and checks again later. A **timed elf** runs
its prompt on a schedule, like a cron job: a report every weekday morning, a dependency check on the
1st of the month.

![The Elves web interface](docs/screenshot.png)

## How an elf works

Every elf drives a coding agent: [pi](https://github.com/badlogic/pi-mono),
[Claude Code](https://docs.claude.com/en/docs/claude-code), [Codex](https://github.com/openai/codex)
or [opencode](https://opencode.ai).

### Loop elves (green hat)

```
forever:
  run the agent once, with the elf's prompt, in the elf's directory
  save the run (status, exit code, output)
  if the agent did a task:  run again straight away
  otherwise:                nap, then check again
```

Elves doesn't keep a backlog itself. The **prompt** tells the agent where the backlog lives and how
to pick the next item. That can be GitHub issues, a Notion board, a Markdown file, or anything else
the agent can reach. For example:

> Take the oldest open GitHub issue labeled `elves`, implement it, open a PR and comment on the issue.

To know when to nap, Elves adds one line to a loop elf's prompt: if there is no task, the agent must
end its reply with `NO_TASK_AVAILABLE`.

### Timed elves (blue hat)

```
forever:
  wait for the next time on the schedule
  run the agent once, with the elf's prompt, in the elf's directory
  save the run
```

The prompt is sent exactly as written. If a run is still going when the next time comes, that time is
skipped, so runs never overlap.

Setting a schedule doesn't need cron knowledge: pick **Every few minutes**, **Every hour**, **Every
day**, **Every weekday**, **Every week** or **Every month**, and fill in the time. The form shows the
schedule in words ("At 07:45, Monday through Friday") and the next three run times. **Custom** takes
any five-part cron expression (`minute hour day month weekday`) for anything else. Times are in the
server's time zone.

## Features

- **Loop or timed**: work through a backlog, or run on a schedule with an easy schedule picker.
- **Any of four agents**: pi, Claude Code, Codex or opencode, picked per elf.
- **Sandboxed agents**: every agent runs in a sandbox that limits what it can write and
  which hosts it can reach. See Safety below.
- **Model dropdown** filled from each agent's own model list (`pi --list-models`, `opencode models`,
  `~/.codex/models_cache.json`; Claude has a fixed list).
- **Live output**: watch a running agent's tool calls and messages as they happen.
- **Run history**: every run is saved with its status, exit code and full output.
- **Max run time**: a run that takes too long is stopped, along with every command it started.
- **Stop or Force stop**: Stop lets the current run finish; Force stop ends it right away.
- **Wake up**: rattle a napping elf into one run now, instead of waiting for its nap or its next
  scheduled time to end.
- **Login** with a username and password, safe to share over a tailnet.
- **Survives restarts**: elves that were working start again when the server comes back up.
- **Pixel-art elves** that hammer while working, snooze while napping, go grey when stopped, and
  frown when you wake one up.
  Loop elves wear green hats, timed elves blue ones.

## Settings per elf

| Setting | Meaning |
|---|---|
| Name | Shown in the list |
| Type | **Loop** (works through a backlog) or **Timed** (runs on a schedule) |
| Schedule | Timed elves only: when to run, picked from simple choices or as a cron expression |
| Agent | `pi`, `claude`, `codex` or `opencode` |
| Model | One of the agent's models, or "agent default" |
| Working directory | Where the agent runs. `~` works |
| Wait when there's nothing to do | Loop elves only: minutes to nap before checking again (default 30), and the cap on a failed run's backoff |
| Precheck command | Loop elves only, optional: a cheap shell command run before the agent, inside the same sandbox. Exit 0 means “run the agent”; any other exit means “nothing to do”, so the elf naps without spending a model call. Handy when the backlog is often empty |
| Max run time | Minutes one run may take before it's stopped and marked failed (default 60) |
| Allowed hosts | Extra hosts the agent may reach, one per line. URLs are cut down to their host, `*.example.com` allows every subdomain. For GitHub issues: `github.com` and `api.github.com` |
| Local ports | Off by default. When on, the sandbox may bind ports and connect to any service on `localhost`, so an elf can run and reach its own local stack — e.g. a Postgres it started in a container for itself. The outside internet stays limited to the allowed hosts |
| Unix sockets | Absolute paths of local unix sockets the agent may use, one per line (macOS only) — e.g. a Docker daemon's socket, so the elf can start containers |
| Prompt | Loop elves: where the backlog is and how to pick the next item. Timed elves: what to do each time |

## Getting started

You need **Node 24 or newer**, plus at least one of the agents installed and logged in.

On Linux, the sandbox also needs [bubblewrap](https://github.com/containers/bubblewrap): install the
`bubblewrap` package (`bwrap` must be on your `PATH`). macOS has the sandbox it needs built in.

```sh
npm install
ELVES_USERNAME=me ELVES_PASSWORD='something long' npm start    # http://localhost:3000
```

Log in, click **+ New elf**, fill in the form, and press **Start**.

Environment variables:

| Variable  | Default      | Meaning |
|-----------|--------------|---------|
| `ELVES_USERNAME` | (required) | Username for the web interface |
| `ELVES_PASSWORD` | (required) | Password for the web interface |
| `HOST`    | `127.0.0.1`  | Address to listen on |
| `PORT`    | `3000`       | Web interface port |
| `DB_PATH` | `factory.db` | SQLite file with elves and runs |

The server won't start without a username and password. Restarting it logs you out.

After the first login, an elf pops up with a warning about what agents can do (see Safety below).
It keeps showing up until someone presses **I understand**.

### Reaching Elves from your tailnet

Keep Elves on localhost and let [Tailscale Serve](https://tailscale.com/kb/1312/serve) share it
with your tailnet over HTTPS:

```sh
tailscale serve --bg 3000      # https://<machine>.<tailnet>.ts.net
```

Or listen on the machine's tailnet address directly with `HOST=<tailscale-ip>` (plain HTTP, but
Tailscale encrypts the traffic between your devices).

## ⚠️ Safety

- **Every agent runs in an [srt](https://github.com/anthropic-experimental/sandbox-runtime)
  sandbox.** It can write only to the elf's working directory, its own settings folder and the temp
  folder. Network access is limited to the hosts it needs, plus the elf's own **Allowed hosts**:
  Anthropic's API for Claude, OpenAI's for Codex, and the hosts in pi's `models.json` and opencode's
  config for pi and opencode. Sandboxing uses bubblewrap on Linux and `sandbox-exec` on macOS. Apple
  has deprecated `sandbox-exec`, so it may stop working in a future macOS release.
- **Codex's own sandbox is off**, because srt is its sandbox (macOS can't start a sandbox inside
  another one).
- **On macOS, the sandbox can reach the system's trust service** (`com.apple.trustd.agent`, srt's
  `enableWeakerNetworkIsolation`). Codex and Go programs such as `gh` check TLS certificates through
  it and can't make any HTTPS request without it. srt warns that this service could be used to send
  data out of the sandbox, past the host list.
- **Nobody is asked for permission.** Claude also gets `--dangerously-skip-permissions`, because
  nobody is there to answer its prompts inside the sandbox. Only point elves at directories and
  backlogs you trust: whoever can write to the backlog can tell the agent what to do.
- **Anyone who can log in can make agents do anything.** Pick a strong password, and don't expose
  Elves to the open internet.
- **Other websites can't use your session.** The session cookie is signed and `SameSite=Lax`, so the
  browser leaves it off form posts from other sites, and requests that the browser marks as
  cross-site are refused. A random web page you visit can't create or start an elf.

## Good to know

- **Stopping an elf** lets its current run finish first; meanwhile it shows as "stopping" with a
  **Force stop** button that kills the agent right away (the run is marked `interrupted`).
  Stopping a napping elf takes effect at once.
- **Firing (deleting) an elf** is only possible once it's stopped.
- **The max run time** first asks the agent to stop; if it's still running 5 seconds later, it's killed.
- **A run that ends without a final message** counts as failed, so the elf naps instead of retrying
  in a tight loop.
- **A failed run backs off instead of napping for the full wait**: it retries soon (30 s at first,
  doubling each time, capped at the elf's wait time), so a transient error like a shared-sign-in race
  doesn't put the elf to bed for hours. A run with nothing to do still naps for the full wait.
- **Runs record a rough failure reason** (`auth`, `timeout`, `model` or `agent`) and the agent's final
  message, shown in the run history so you can see what's going wrong at a glance.
- **Two elves that share a working folder take turns** instead of running at the same time and getting
  in each other's way (the page still shows a warning as well).
- **Run history is pruned** to the latest 1,000 runs per elf on startup, dropping idle runs first so
  useful history survives while the database stays bounded.
- **Wait and max run time** go up to one week.
- **The elf page** shows the latest 50 runs, and warns when another elf works in the same folder.
- **Stopping the server** (Ctrl-C) also stops any agent that is still running. A run that gets cut
  off shows as `interrupted`.
- **Changing a timed elf's schedule** takes effect right away, even while it's waiting.
- **Starting a timed elf** doesn't run it straight away; it waits for the next time on its schedule.
- **Wake up** ends the wait and starts one run now. Nothing else changes: a timed elf still runs at
  its next scheduled time, which makes it the way to try a timed elf out. Note that the run is a
  real one — the agent does its work for real, inside its sandbox. And if that run is still going
  when the scheduled time arrives, that time is skipped, as always.
- **Model lists** are read once at startup. Restart the server to pick up new models.

## Development

```sh
npm test           # unit tests
npm run coverage   # tests + coverage report in coverage/index.html
npm run typecheck
```

There's no build step: Node runs the TypeScript directly and uses its built-in `node:sqlite`.

| File | What it does |
|---|---|
| `src/server.ts` | Starts everything |
| `src/auth.ts` | Login, session cookie, cross-site check |
| `src/supervisor.ts` | The loops: run, record, nap (loop elves) or wait for the schedule (timed elves) |
| `src/schedule.ts` | Schedule choices ↔ cron expressions, descriptions and next run times |
| `src/agents.ts` | The command line for each agent |
| `src/runner.ts` | Runs an agent process, with the max run time and force stop |
| `src/parsers.ts` | Turns each agent's JSON output into a readable log |
| `src/live.ts` | Passes live output to whoever is watching |
| `src/models.ts` | Reads each agent's model list |
| `src/store.ts` | SQLite storage for elves, runs and settings |
| `src/app.ts` | The web routes |
| `src/form.ts` | The elf settings form and its validation |
| `src/form-scripts.ts` | Browser scripts for the form: model list and schedule preview |
| `src/layout.ts` | The page shell and CSS |
| `src/elves.ts` | The pixel-art elves |

In the code, an elf is called a *factory*.

## License

[MIT](LICENSE) © 2026 Mike Veerman
