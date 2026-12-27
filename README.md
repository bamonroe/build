# build

A looping harness that puts a **small, locally-hosted model** to work on a
problem far larger than one of its sessions — scaffolding and tooling built
around the [pi](https://pi.dev) coding agent
([earendil-works/pi](https://github.com/earendil-works/pi)).

## What this is

A 27B model quantised onto a single consumer GPU can write a correct function.
It cannot hold a project. Hand it *"rebuild the authentication system"* and it
will spend its window deliberating, run out of context somewhere in the middle,
and finish by reporting a success it has no way to back up.

The build is the scaffolding that stands between those two facts. Instead of one
heroic session, a broad goal is worked down — iteratively, by the model itself —
into units small enough that a narrow context window is enough, and each unit is
checked by something other than the model that produced it:

- **The queue lives on disk**, not in the conversation, so it survives the thing
  the loop does most often: throwing the context away.
- **One task per session.** Context is cleared by process exit or by session
  replacement, never by hoping the model forgets.
- **The plan grows as the work does.** A `plan` task is asked only *"what are
  the next few steps?"*, writes them into the queue, and comes back for another
  round once they ship. Nothing has to be broken down up front — drop a single
  broad item in the queue and the loop generates the rest against a repository
  that actually exists by the time it is asked.
- **A task closes on evidence, not on assertion.** The build and tests run
  first, and only then does a *different* model see the diff and the command
  output — never the worker's own account of what it did — and answer one narrow
  question: does this diff do what the task asked? Silence, an unparseable
  answer, or an empty diff all fail closed.
- **The harness manages the context the model cannot.** Bulky tool results are
  elided at a threshold, output is capped at both ends, compaction summaries are
  replaced with fields, and the task itself is pinned into the system prompt
  where no amount of pruning can lose it.

The constraint the whole design answers is scarcity — of VRAM, of context, and
of the model's willingness to stay on task. Everything here is either a way to
spend less of one, or a way to find out that a session wasted it. Nothing needs
a frontier model; the verifier can be a 9B, or the same model judging itself,
and the harness says plainly what each choice costs you.

It is not a general agent framework. It runs a queue, overnight, unattended, and
tells you in the morning which items it could prove it finished.

The reasoning behind each choice is in
[docs/design-notes.md](docs/design-notes.md); what changed after running it
against a real project is in [docs/findings.md](docs/findings.md).

## Install

Nothing to build. Node 22.18+ runs the TypeScript directly.

```bash
git clone https://github.com/bamonroe/build.git
cd your-project
node /path/to/build/src/cli.ts init      # or: /path/to/build/bin/build init
build doctor                                 # check models, VRAM, git and queue shape
```

`init` writes two files into your project:

- `build-queue.toml` — the queue, plus the build's own run state (`[run]`)
- `build.toml` — models and thresholds

Dev dependencies (`npm install`) are only needed to run `npx tsc` and are not
required to use the loop.

**If your project already keeps a backlog, skip `init` for the queue** — point
the loop at the real one instead. See
[Working an existing queue](#working-an-existing-queue).

## Working an existing queue

The loop is only worth running on the backlog you actually keep, so it reads
whichever of two schemas it finds rather than insisting on its own. With no
`--file`, an existing `TODO.toml` or `build-queue.toml` in the working directory is
adopted; `build status` names the file, the schema and the state file it settled
on, so a queue is never silently the wrong one. When a folder holds both — a project
`TODO.toml` and the `build-queue.toml` an interview wrote beside it — set `[loop] queue`
in `build.toml` to the one to work; `--file` and `BUILD_FILE` still win.

|                        | native                     | project                                        |
|------------------------|----------------------------|------------------------------------------------|
| prose field            | `detail`                   | `description`                                  |
| statuses               | `todo doing done blocked`  | `active in-progress blocked`, `finished`       |
| priority               | position in the file       | `urgency`, then `order`                        |
| finished work          | stays, marked `done`       | moves to the archive named in `[meta]`         |
| the loop's bookkeeping | on the task                | a sidecar beside the queue                     |

The project schema is recognised by its own markers — a `schema_version`, a
`[meta]` table, or a task carrying `description`/`urgency`/`order`/`category`.

Three rules govern every write to a queue in that shape, because the project's
own CLI owns the file and the two have to be able to hand it back and forth:

1. **Nothing is dropped.** Every field the loop has no opinion about — category,
   tags, created, your own per-task flags — is carried through verbatim, in its
   original position, and `created = 2026-09-12` stays a date rather than
   becoming a string in quotes. A full load and save of a queue and its archive
   is byte-for-byte identical.
2. **Nothing foreign is added.** Attempt counts, timings, verdicts and loop
   state go to `<queue>.build-state.toml` beside the queue. A project CLI
   that rewrites its file from a fixed field list would drop them, so they never
   go in it; claiming a task changes exactly one line of your queue, from
   `active` to `in-progress`. Delete the state file to forget every attempt
   count — nothing about the work itself is in there. Gitignore it if you would
   rather it did not travel with the repo.
3. **New rows look like old ones.** An item the loop adds during a round gets
   the same metadata every other row carries, including an `order` ten past the
   highest in use.

The archive is read as well as written. A plan whose children have
since shipped its children would otherwise look untouched, and the loop would
break it down a second time into duplicate children.

`blocked_by` on a task, where the schema has it, is honoured: a leaf whose
blockers have not shipped is skipped rather than handed out. See
[Work the loop should not start yet](#work-the-loop-should-not-start-yet).

`build status` hides archived work; `build status --all` includes it.
`build status --json` prints the same facts for a program to read rather than the tree:
`tasks` (each with `id`, `title`, `status`, `depth`, `parent`, `level`, `kind`,
`attempts`, `waiting_on`, `reason`, `not_yet_planned`, `too_coarse`, `archived`, and
`text`, the tree line after the id), `counts`, `queue` (`file`, `schema`, `archive`,
`state`), `loop` (`running`, `current`, `iterations`, `last_failure`) and `stuck`.
Fields are only ever added, never renamed; Buddy's loop rooms read it.

## Work the loop should not start yet

A task can be well written, correctly implemented and fully tested, and still be
worthless — because the state it addresses cannot be reached until some other
task ships. Verification will not catch it. The verifier is asked whether the
diff does what the task said, and it does; nobody is asked whether the task was
worth doing yet. Unattended, that is a whole night spent building something
correct for a program state that does not exist.

So a task may declare `blocked_by`, a list of ids that must be `done` first:

```toml
[[task]]
id = "colour-when-fully-constrained"
title = "Colour the sketch when it has no freedom left"
blocked_by = ["lock-a-point"]
```

- **A blocked leaf is skipped, not queued behind.** The loop moves to the next
  runnable task, so declaring a dependency reorders work rather than stopping
  it. Urgency does not override a gate: something that cannot be started is not
  more startable for being important.
- **A blocker that is not in the queue counts as unmet.** Treating an unknown id
  as "nothing in the way" turns one typo into a silently disabled guard.
  `build doctor` fails on it by name, because that task can never become ready.
- **Nothing runnable is reported as two different things.** A queue with work
  left that is only waiting on dependencies is *stuck*, and `build status` and
  `build doctor` both say so rather than letting it read as finished.

The loop never creates a dependency — it only refuses to ignore one. A schema
without the field simply never has any.

## Check the setup first

`build doctor` answers the questions that are cheaper to ask now than to discover
halfway through an overnight run: is each model reachable — pulled, if it runs on
Ollama, or backed by credentials pi holds, if it is hosted — is this a git
repository, and does the queue have a runnable leaf. Checks that only apply to a
local model are skipped for a hosted one, so a fully hosted pair does not report
a missing Ollama it never wanted. Add `--probe` to measure a real verifier round
trip.

## Where the verifier runs

`models.verifier` takes one of four shapes:

```toml
verifier = "opencode/qwen3.6-plus"     # hosted on OpenCode Zen (default)
verifier = "opencode-go/qwen3.8-flash" # hosted on OpenCode Go
verifier = "ollama/qwen3.5:9b"         # local, nothing leaves the machine
verifier = "openai-codex/gpt-6-luna"   # any other provider pi can use, asked through pi
```

The last shape covers every provider this driver has no endpoint for. Each verdict
runs `pi -p` once, with no tools and no session, on pi's own login — the way
to verify with a subscription such as `openai-codex`, which has no API key to
send. It costs a second or two of pi starting up per task. `build doctor` checks
that pi holds credentials for the provider (`src/picall.ts`).

Hosted keys are read from `OPENCODE_API_KEY`, or from whatever `pi` already
stored in `~/.pi/agent/auth.json`. If `pi auth check --provider opencode` says
`ready`, there is nothing else to configure. In-session, the extension resolves
the model through pi's own registry first and only falls back to calling the
provider directly.

The choice is a genuine trade, and `build doctor` states both sides of it.

**Local** keeps the diff on your machine, but the verifier has to share VRAM
with the worker:

```
! vram: 18.5GB needed but only 17.2GB available — every verification evicts the
  worker, so expect two model loads per task.
```

On a single GPU that is the dominant cost. A 27B worker and a 9B verifier do not
both fit in 16GB, so each verification swaps the worker out and the next task
swaps it back in. Measured here, a local verifier call that generates a hundred
tokens takes about 150 seconds, nearly all of it model load.

**Hosted** removes the contention entirely — the worker never leaves VRAM, and
the same call takes about six seconds. The price is that the task text, the
changed file list and the diff are sent to the provider on every verification,
and the call is metered. `doctor` says so out loud rather than leaving it
implicit:

```
! evidence leaves this machine: the task text, changed file list and diff go to
  OpenCode Zen on every verification, and the call is metered.
```

If neither suits, there are two cheaper local options:

- **Shrink the worker's context.** KV cache is real VRAM. Dropping the worker
  from a 52k to a 16k context variant can free enough for a small verifier to
  stay resident — and if acts are kept tight enough, 16k is plenty.
- **Use the same model as its own verifier.** Cheapest and weakest. It still
  catches empty diffs and failing tests, because those are answered by tooling
  before the model is asked anything, but it will wave through work that is
  merely adjacent to the task.

## Two ways to run it

### Shell driver

One `pi` process per task, so clearing the context is process exit rather than
session bookkeeping. Failures are loud and every iteration is a clean start.

```bash
build add api        "Build the health API"
build add api.route  "Add GET /health returning 200" --detail "JSON body with status and uptime."
build add api.test   "Cover /health with a test"

# or let the build do the breaking down:
build add auth "Rebuild the authentication system" --level plan

build run                 # drives the whole queue
build run --dry-run       # prints each prompt instead of calling a model
```

`--dry-run` walks the queue in memory and writes nothing — it will not mark
tasks done, and it will not commit.

`bin/build-loop.sh` is the same loop written as fifteen lines of bash, for when
you want to see exactly what is happening.

One thing to know if you write your own driver: pi's print mode waits for EOF on
stdin before it runs the prompt. Launch it with stdin closed (`</dev/null`, or
`stdio: ["ignore", ...]`) or it will sit there with the model loaded and idle,
looking exactly like a slow model.

Each worker runs as `pi -p --approve --mode json`, and the driver reads the
event stream rather than the text. Text mode prints the final message and
little else, which is enough to spot a `BLOCKED:` declaration and nothing else
at all: over a seven-hour run, ten sessions were killed for overrunning their
budget and the only thing recorded about any of them was that they had. The
driver now prints one line per tool call as it happens and a summary per
session:

```
  → bash ./gradlew assembleDebug
  → edit app/src/main/java/.../SystemEqualizer.kt
[build] session: 14 tool calls (bash×9, edit×5), 3 turns, 47k context / 12k out
```

and the same summary goes into the rejection a killed worker earns, so a
task promoted for running out of clock says whether it did too much or sat in
one wedged command:

```
worker exceeded its 1800000ms budget; stopping it — 2 tool calls (bash×2),
1 turn, 19k context / 400 out, still inside bash after 1764s
```

Output that is not an event stream is passed through unchanged, so a driver
pointed at an older `pi` still works — it just learns nothing.

### In-session extension

Keeps everything inside one pi process, replacing the session between tasks.
More capable, and where all the interesting footguns live.

```bash
pi -e /path/to/build/extension/index.ts
```

```
/build-run       start the build
/build-stop      stop after the current task
/build-status    show the queue
```

Three tools reach the model: `build_complete`, `build_block`, and `build_add` —
the last only while a plan is being worked.

To load it permanently, add it to `~/.pi/agent/settings.json` or drop a symlink
in `.pi/extensions/`.

## Reading the run log

Every line the driver prints carries the local time it was written, and each
iteration closes with where its time went:

```
[13:16:33] === [5/50] code — eq.equalizer-interface: EqualizerController ===
[13:16:41]   → treesitter_outline app/src/main/java/dev/bam/equalizer
[13:17:02]   → android_api android.media.audiofx.Equalizer#setBandLevel
...
[13:46:33] ✗ eq.equalizer-interface rejected (attempt 1/3) after 30m01s
           (worker 30m00s): Worker exceeded its 1800000ms budget.
```

The stamps are on the worker's own tool lines too, so the gap between two of
them is what that call cost — which is the only way to tell a session lost to
one enormous generation from one lost to two hundred small ones. Absolute time
rather than elapsed, because it is what lines the log up against `git log`, the
emulator and docker.

The closing line splits the iteration into `worker` and `verify`. A timed-out
act reports no `verify` phase at all rather than a zero: it never reached one.
Run 13's post-mortem had to reconstruct all of this from commit timestamps,
which exist only where a task was verified and committed — so every rejected
iteration, every timeout, and everything happening *inside* an iteration was
invisible.

## Waiting on a run from outside

The driver appends one JSON line per event to
`$TMPDIR/build-events-<project>-<hash>.jsonl`: `run-started`, `task-started`,
`task-passed`, `task-planned`, `task-rejected`, `task-blocked` and
`run-finished`. Each carries the time, the driver's pid, and where it applies
the task, the attempt and the reason; `run-finished` carries the exit code and
why the run ended (`stopped on request`, `queue empty`, `halted: … rejected 3
times; last: …`, an outage, the iteration cap).

`build wait` blocks on that log, for a script, a phone bridge or another agent
that should be woken and then decide what to do:

```
build wait                       # until the run ends; at once if it already has
build wait --for task            # until any task passes, is rejected or blocks
build wait --for any --json      # the next event of any kind, as JSON
build wait --timeout 30m         # give up after 30 minutes (exit 124)
```

It exits `0` for good news (a pass, a plan round, a stop or an empty queue),
`1` for anything to look at (a rejection, a block, a halt), and `124` on
timeout. Waiting for the end of a run that is already over answers at once
with how it ended, so a watcher that arrives late still learns the state. A
run whose process disappears without writing `run-finished` is reported as
killed rather than waited on forever.

## How a task closes

1. The worker calls `build_complete` with a one-line summary.
2. Tooling answers the mechanical questions first — the build and test commands
   from `build.toml` run, and a failure short-circuits before any model call.
   A failed command's output has its colour codes stripped and opens with the
   lines that name what failed (vitest `FAIL`, pytest `FAILED`, cargo panics,
   `…Error:` lines), so the rejection says which test broke before the tail of
   the run.
   An empty diff is also a hard failure, unless the worker said the task was
   [already done](#a-task-that-is-already-done). They are skipped, and reported as
   skipped, when every file in the diff is documentation: a task that edited
   only NOTES.md can neither break a build nor fix one, and failing it for a
   build that was already broken — or that has no project to run against yet —
   rejects work that was correct.
3. The verifier model gets the task text, the changed files, the diff, and the
   command output — plus, for any tool named in `verify.evidence_tools`, that
   tool's own output as it ran. Without that last channel a task whose proof is
   a tool result rather than a build log cannot be verified at all: the worker
   can only claim it, and a claim is not evidence. `build-queue.toml` and `build.toml` are excluded from that diff —
   the loop's own bookkeeping changes on every task, and showing it to the
   verifier makes a task that touched nothing else look like it did something. It does **not** get the conversation or the worker's summary.
   It answers one narrow question — does this diff do what the task asked? — as
   `{"pass": bool, "reason": string}`.
4. On a pass: the task is archived, the work is committed, and `/build-advance`
   replaces the session with a fresh one for the next task.
5. On a fail: the rejection lands in the worker's context *without* terminating
   the turn, so it continues where it is rather than starting cold. Three
   strikes and the task is marked `blocked` and the loop halts.

Rejections accumulate. A retry is shown **every** verdict the task has collected
so far, oldest first, not just the most recent one — a worker told only why the
last attempt failed has no way of knowing the one before it was rejected for the
opposite reason, and oscillating between two wrong answers is the characteristic
failure of a retry loop with no memory. `build reset <id>` clears the history
along with the attempt count.

A verifier that is unreachable, or that returns something unparseable, fails
closed. Silence is never a pass.

### A task that is already done

Sometimes an earlier task delivers a later one's work as well, or a task only
asks for a check that turns out to hold, and the right thing for the worker to
do is nothing, or only part of what the task lists. An empty diff used to be rejected
mechanically, so the worker was turned down three times for being right and
the loop halted (cadweb, 2026-12-07: two hours idle on a README row that was
already there). Now the worker can call `build_complete` with
`already_done: true` and a summary naming the commit that did it (with any
diff for the rest of the task). The build
and tests still run and still gate it. The verifier then gets the claim,
labelled as a claim, and the named commits as `git show` prints them, and
judges those commits together with the diff, if any. A summary that says in
words that something was *already* there counts as the claim too, flag or
not: the worker tends to say it rather than set it. A claim naming no commit in HEAD's
history shows the last three instead. Under the shell driver the claim reaches
the driver in a file beside the evidence file
(`$TMPDIR/build-evidence-<project>-<hash>.claim.json`), cleared when each task
starts.

A **planning round** skips steps 2 and 3
entirely. It runs no build and no tests (it changed no code, so there is nothing
to build), and asks no model. See
[How a planning round closes](#how-a-planning-round-closes).

## What the extension does to your context

| Hook | What it does | Why |
|---|---|---|
| `before_agent_start` | Pins the task into the system prompt | No amount of context surgery can then lose the one thing the worker must not forget |
| `context` | Elides old bulky tool results once past `prune_at_fraction` | A 400-line `read` squats in context for the rest of the task. Stubbing is deterministic, reversible, and the model can re-read |
| `tool_result` | Caps bash/grep/read output at `tool_output_max_bytes`, keeping both ends and spilling the rest to a temp file. The memory file (`plan.memory_file`) is exempt: a `read` of it, or a bare `cat` of it, always comes back whole | Pi's built-in 50KB limit is far too generous for a 27B; one end is not enough for either |
| `session_before_compact` | Replaces the prose summary with fields | Prose loses exactly the details a weak model needs to resume |
| `agent_settled` | Halts if a run ended without `build_complete` | A model that quietly gives up must never advance the queue |

Pruning is deliberately batched rather than per-turn: llama.cpp and Ollama reuse
the KV cache only across a matching prefix, so rewriting the middle of the
history forces a recompute of everything after the edit point. One large edit at
a threshold keeps the prefix stable on every other turn.

If compaction fires routinely inside a single task, the task is too coarse. The
loop notices — compaction is one of the two signals that mark a task as having
overrun its budget. See
[Keeping the bottom level atomic](#keeping-the-bottom-level-atomic).

## Writing a good queue

Order is priority order — the loop always takes the **first incomplete leaf**.
Parents are never handed to the model as work; a parent's work is its children,
and a parent rolls up to `done` on its own once every child is done.

(A queue in the [project schema](#working-an-existing-queue) states its priority
in fields instead, and states it flat, so the tree is rebuilt and walked
depth-first with siblings ranked by `urgency` then `order` — same rule, read from
a different place. Everything below applies to both.)

Hierarchy comes from an explicit `parent`, or from dotted ids when `parent` is
absent (`api.route` is a child of `api`). Both work, and they mix; the explicit
field wins. Use it when your ids are not hierarchical:

```toml
[[task]]
id = "rotate-secrets"
title = "Rotate the signing secrets on boot"
parent = "harden-auth"
status = "todo"
attempts = 0
```

### Levels — act and plan

`level` says what a session *does*, not how big the work is:

- **`act`** (the default) — one session, one diff, one verdict. The only level
  that writes. `kind` says what it produces: `code` (the default), `docs`, or
  `research` — which finds something out and appends it to `plan.memory_file`.
- **`plan`** — decides what the next few steps are and writes them to the queue.
  It touches no files; a non-empty diff rejects the round.

A plan may spawn either kind, so nesting is unbounded. You do not have to break
anything down up front: drop a single plan in the queue and the loop grows the
rest itself.

This replaced a fixed ladder — epic spawns scopes, scope spawns tasks — where
`level` encoded depth. That shape forced the first session to scope an entire
project before any of it existed. Across three real runs the model spent roughly
82% of its output tokens on that one up-front design, and never once used the
deferral level it was given. Old queues still load: `epic` and `scope` both read
as `plan`, `task` reads as `act`, and a file that spells it the old way is
written back out in its own words.

```toml
[[task]]
id = "auth"
title = "Rebuild authentication"
level = "plan"
status = "todo"
attempts = 0
```

### Plans are re-entrant

A plan is **not** finished by having children. Every time its whole batch is
done it becomes startable again, and the prompt hands it the last few things
that landed. It closes only when a round adds nothing — a planner saying there
is no next step. Roll-up deliberately refuses to close one on its children's
behalf, which would end the branch at round one.

So a plan is only ever asked *"what are the next few things?"*, never *"design
this project"*. It never spends a session guessing at code that does not exist
yet, because the code it needs to see is on disk by the time it is asked.

Termination stops coming from a depth cap and starts coming from planners
running out of next steps. `plan.max_depth` (default 8) remains only as a
backstop against a branch that plans forever without building.

### How a planning round closes

Nothing about it is a judgement call, so no model is asked and nothing leaves the
machine. `build_complete` on a plan checks:

- the round is within `plan.max_children` (default 5) — it is "what is next",
  not the whole project
- it lands **at least one act**. A round of nothing but plans is rejected:
  planning that spawns more planning always feels productive and never risks a
  failing build, so it is a gate rather than a request
- research is within allowance. A `research` act satisfies the rule above, but
  only `plan.research_budget` times per branch (default 2), and the remaining
  allowance is **inherited** by child plans rather than reset — otherwise a
  planner refills it by spawning a sub-planner to keep reading
- each child's title can stand on its own, and no cycles
- **the working tree is unchanged**

That last one is the same hard failure as an act's empty diff, inverted. "A plan
produces queue entries, not code" is enforced, not requested.

**Looking is budgeted too, in the session rather than at the gate.** A round is
told to look at the repository before deciding, and that instruction on its own
has no stopping condition in it — the first run under this design spent its
entire window on thirteen exploratory calls and added nothing. After
`plan.look_budget` inspection calls (default 6) every further tool result comes
back carrying the exit: *anything you still do not know is a research act; write
it down and move on*. The `build_*` tools are never counted, and acts are not metered
at all — an act is supposed to read the repository. The point is not to forbid
the next call but to give the unanswered question somewhere to go, where it
becomes budgeted, verifiable and readable by every round after it.

An empty round is legal *only* once the branch has delivered something; on the
first round it would close a project having built nothing.

Acts are inserted ahead of their plan siblings within a round. Without that the
at-least-one-act rule holds as a property of the data while delivering nothing:
depth-first through `[plan, plan, act]` leaves the act at the bottom of a subtree
for hours. Ordering it first is what makes the rule a heartbeat.

### Keeping acts atomic

An act has to fit in one session of a model with no memory of any other session.
The planning prompt states that as tests the model can actually apply rather than
an adjective — name the files it touches, count them against `atomic.max_files`,
no "and" in the description, self-contained detail, verifiable from the diff
alone. If it cannot name the files, it is still a plan.

Prompting alone would not hold that line, so the loop also measures it. Two
signals mark a task as having overrun its budget:

- **compaction fired inside a single task** — the worker ran out of room in work
  that was supposed to fit in one session, which is the loudest signal available
- **the diff touched more than `atomic.max_files` files**

Overflow is never a failure by itself: the work may be perfectly correct, and
only the size is in question. What happens next is `atomic.on_overflow`:

```toml
[atomic]
max_files = 5
on_overflow = "warn"      # or "promote", or "off"
```

`warn` (the default) records it on the task, and `build status` and `build doctor`
surface it:

```
! tasks that ran over budget: api.route (touched 11 files (budget 5)) — these
  were not atomic. Split them, or set atomic.on_overflow = "promote" to have the
  loop break them down itself.
```

`promote` closes the loop: an act that overran its budget **and** failed
verification is turned into a plan and re-decided on the next pass, instead of
spending two more attempts re-running the same oversized prompt. It only fires on
failure — oversized work that verified fine is left alone and merely flagged.

## Configuration

See `templates/build.toml` for every option with its default. The ones that
matter most:

- `models.worker` — the shell driver's model, as `provider/model`. Defaults to
  `openai-codex/gpt-6-luna`, which needs a ChatGPT Plus or Pro subscription
  logged in through pi's `/login`; `build doctor` fails loudly if pi holds no
  credentials for the provider. `build --provider <name>` and `build --model <id>`
  override it for a single run — either alone is enough, and a `--model` that
  carries its own `provider/` prefix decides both halves. Set it to `inherit` to
  use whatever pi is already configured with. An Ollama tag passes through as
  written — `ollama/qwen3.8-27b:52k` works, because pi tries the whole tag as a
  model id before reading a trailing `:suffix` as a thinking level, and does
  that only for level names like `:low` or `:high`. Register a local tag in
  `~/.pi/agent/models.json` with the context Ollama really loads it at; pi
  prunes against that number. The in-session extension still uses the active
  session model — it cannot set the model on a session it is in the middle of
  replacing — but `/build-run` now says so when the two disagree, rather than
  running the queue on a model the config claims it is not using.
- `models.verifier` — keep it different from the worker. A model judging its own
  output is the weakest version of this check, and the verify call is short
  enough that a small model is fine. Defaults to `opencode/qwen3.6-plus`; see
  [Where the verifier runs](#where-the-verifier-runs) for the local option and
  what each choice costs.
- `verify.test_command` / `verify.build_command` — the more tooling answers, the
  less the verifier has to. **Set at least one.** With both empty, a real run
  here passed code that would not start: the module imported `"./config"` in a
  project that imports `"./config.ts"` everywhere, and the verifier — which is
  told to judge intent, not resolve modules — passed it. One `build_command`
  turns that into a hard failure that short-circuits before the verifier is even
  called. `build doctor` warns when neither is set.
- `verify.max_attempts` — the cap that stops a slightly-too-strict verifier from
  becoming an unbounded token burn.
- `loop.checkpoint` — a ladder of strictness, each rung doing what the one below
  it does: `off` ignores git, `commit` auto-commits each verified task, and
  `require-clean` (default) commits *and* refuses to start a task while the tree
  is dirty. That is the default because the commit is `git add -A`: anything
  already uncommitted when the loop starts is swept into a commit named after a
  task that did not do it, and the diff the verifier judges is wrong by the same
  amount. Refusing to start costs one `git stash`.

  One exception, and it is the loop's own: an act that runs out of clock keeps
  its working tree, and the next attempt is allowed to start on it. A verifier
  rejection is a judgement that the work is wrong, so it is reverted; a timeout
  is a judgement about nothing — the model was still typing. Run 13 killed two
  iterations while the file they were writing was already compiling, and `git
  reset --hard` deleted it. On the last attempt there is no retry to carry it
  into, so the unfinished work is committed under an `incomplete` subject
  instead: nothing is lost, and the tree is clean for a promoted plan, whose
  round is rejected if the diff is not empty.
- `loop.on_silent_stop` — `halt` (default) or `retry`.
- `loop.outage_retry_ms` / `loop.outage_max_wait_ms` — what a run does when a
  model's provider turns a call away for now: a usage limit, a rate limit, an
  overloaded or unavailable service. That is not a task the model failed, so it
  spends no attempt. A refused worker puts its task back as `todo`, keeping
  whatever it wrote; a refused verifier leaves the work in place and is asked
  again. Either way the run probes the provider every `outage_retry_ms`
  (default ten minutes) and carries on once it answers, or halts with the task
  untouched after `outage_max_wait_ms` (default twelve hours; `0` halts at
  once). `build stop` ends the wait. Before this, a Codex subscription's usage
  limit read as "No file changes were made" three times, blocked a good task
  and halted a five-hour run.
- `loop.min_free_disk_mb` — the free space, in megabytes, that the project's
  disk, the home folder's, the temporary folder's and `/` must each have
  (default 5120; `0` turns the check off). A run looks before it starts a task,
  when an attempt fails and when the full check fails. Below the floor it
  rejects nothing, undoes nothing and spends no attempt: it keeps the work,
  looks again every `outage_retry_ms`, and halts after `outage_max_wait_ms`.
  Before this, a disk that filled overnight blocked a good task in three
  attempts and halted an eighteen-hour run.
- `plan.max_children` / `plan.research_budget` / `plan.look_budget` /
  `plan.max_depth` / `plan.memory_file` — the size of a round, how many rounds a
  branch may close with research alone, how many inspection calls a round may
  spend before the harness tells it to stop looking (default 6; `0` disables),
  the nesting backstop, and where research acts write what they find. See
  [How a planning round closes](#how-a-planning-round-closes).
- `loop.plan_timeout_ms` — wall-clock cap on a planning round specifically
  (`decompose_timeout_ms` is still read). A round that runs out of clock is
  judged on **what it landed**, not on the clock: its items go through the
  ordinary check, and if they pass they are kept and the plan comes back for
  the rest. Only a cut-off round that wrote nothing, or wrote something the
  check rejects, loses its half-batch. A timeout can never close a plan — an
  empty round means "no next step" when the planner says it, and means the
  stopwatch when the clock does.
- `verify.worker_check` — how the *worker* is told to check its own work.
  `build_command` and `test_command` are how the verifier checks the worker;
  pasting them into the worker's prompt conflates the two, and where the
  project has tools it is worse than that — the worker gets a shell command
  competing with a tool that does the same job better, and raw command output
  costs more context than the retry it saves. Set this to name the tools. Left
  empty, the commands are named instead, which is all a project without
  tooling has to go on. Either way the rule is the same and is the part that
  matters: you cannot compile in your head, and do not finish on a failing
  build.
- `[[verify.suites]]` and `verify.full_every` — checks chosen by path. With no
  suites, every task runs `build_command` and `test_command`. With suites, a
  task runs only the suites whose `paths` its diff touches (a trailing `/` is a
  directory, a slash-less glob such as `*.md` matches a name anywhere), and the
  two commands become the **full check**, run every `full_every` accepted acts
  (`0`: only at the end) and before a run ends on a stop or an empty queue. A
  full check that fails runs once more, to rule out a flaky test, and is then
  bisected over the commits since the last green one (`run.verified_commit`).
  The first failing commit's task is rejected with the failing output, and it
  and every commit after it are undone with `git reset --hard`; their tasks go
  back in the queue. A failure no loop commit can take halts the run with a
  `check-failed` event. The verifier is told which suites ran and that the full
  commands wait for the checkpoint. Measured in cadweb (2026-12-09): the full
  check was about 2½ minutes on every task, run twice (worker and verifier),
  against well under a minute of editing.
- `[deploy]` (`command`, `paths`, `timeout_ms`) — who puts work live. With a
  `command`, the driver runs it after each accepted act, once the full check has
  passed if one was due, and only when a file under `paths` changed since the
  commit that is live (`run.deployed_commit`; no `paths` means any file).
  Workers and planners are told not to deploy, and the verifier is told not to
  ask for it. When a failing full check undoes work, the driver deploys the
  branch it left. A deploy that fails is reported (`deploy-failed`) and tried
  again after the next accepted act; it does not end the run. It needs commits,
  so `checkpoint = "off"` deploys nothing. A worker's session has
  `BUILD_DRIVER=shell` in its environment and the driver's own deploy does not,
  so a deploy script can refuse the former. Only `build run` deploys. Before
  this, cadweb's workers followed the project's "deploy after pushing" and an
  item was live while its checks still ran.
- A killed attempt also hands its **reasoning** to its retry. The message being
  generated when the budget runs out never finishes, so it never reaches the
  session file; the driver reads the live event stream instead and keeps the
  last 2,000 bytes of it. The retry gets it quoted, framed as a report on ground
  already covered rather than a plan to resume — it is the thinking of a worker
  that was losing. Run 13's iterations 25, 26 and 27 spent four and a half hours
  each on the same dead end, because a retry begins from the task text and
  nothing else.
- `project.worker_tools` — how the worker is told to *read and change* code,
  as against `verify.worker_check`, which is how it is told to check the
  result. Same argument: nothing generic can name a project's tools, and a
  project whose `project.packages` include a structural editor wants the
  opposite advice from one with nothing but `read`, so the text is the
  project's own and the prompt only puts a heading on it. It is rendered into
  both prompts, and on the planning side it is rendered *before* the look
  budget is spent — a planner that hears about an outline tool after it has
  already grepped has heard about it too late. Empty renders nothing.
- `[env]` — variables every child of the loop inherits: the worker's pi session
  (and so every command the worker itself runs), the build and test commands,
  `setup_command` and `teardown_command`. This is how a project tells generic
  tooling where it is, which is the alternative to the tooling hardcoding a
  path and quietly becoming bespoke to one repository. It lives in the file
  rather than in the shell that started the run, because an overnight run
  launched from a job runner has no shell to have exported anything. Values are
  literal — nothing is expanded on the way in. `BUILD_DRIVER`,
  `BUILD_EVIDENCE_FILE` and `BUILD_CONFIG` belong to the driver: setting
  one is ignored, and `build doctor` says so rather than leaving the file
  looking like it took effect.
- `atomic.max_files` / `atomic.on_overflow` — the bottom-level size budget and
  what to do when a task blows through it. See
  [Keeping the bottom level atomic](#keeping-the-bottom-level-atomic).

## Commands

```
build init                      Write build.toml and build-queue.toml starters
build doctor [--probe]          Check models, VRAM, git and queue shape
build status [--all] [--json]   Show the queue (--all includes archived work; --json for programs)
build stop                      Stop a running build after the current task
build wait [--for finish|task|any] [--timeout 30m] [--json]
                                Block until the run ends, a task settles, or any event;
                                exit 0 good news, 1 look at it, 124 timeout
build next [--id]               Print the next task's prompt (exit 3 when empty)
build start                     Claim the next task and print its prompt
build add <id> <title...>       Append an item (--detail "...", --parent <id>, --level act|plan,
                                --kind code|docs|research,
                                --category <c>, --urgency <u> where the schema has them)
build done <id> [summary...]    Mark done without verifying
build block <id> <reason...>    Mark blocked
build reset <id>                Return a task to status todo and clear attempts
build verify [id]               Gather evidence and print the verdict as JSON
build complete <id> [summary]   Verify, then mark done or record the failure
build checkpoint [message...]   Commit everything in the working tree
build run [--max N] [--dry-run] Drive the queue with one pi process per task

Shared flags: --cwd <dir> --file <build-queue.toml> --config <build.toml>
              --provider <name> --model <id>   override the configured worker
```

With no `--file`, an existing `TODO.toml` or `build-queue.toml` in `--cwd` is adopted
and its schema read from the file — see
[Working an existing queue](#working-an-existing-queue).

Exit codes: `0` success, `1` error or halt, `3` queue empty, `4` verification
rejected.

## Tests

```bash
node --test test/      # 346 tests, no model required
npx tsc                # type-checks src, extension and tests
```

The suite covers the TOML round-trip, leaf selection and roll-up, prompt
rendering, git evidence collection against a real temporary repository, the
verdict parser against the shapes local models actually emit, queue-shape
auditing, provider resolution and credential lookup against a stub endpoint,
levels and the planning gate, and the CLI end to end in `--dry-run`.

There is also a live check that needs a running model:

```bash
node scripts/live-extension-check.ts        # add --keep to inspect the workspace
```

It drives the extension inside a real pi session over RPC with a mixed queue — a
plain act and a plan — which exercises the part the fakes cannot: that
`newSession` works from a command, that the `/build-advance` a tool queues is
actually dispatched, and that the tools reach the model at all. It reports any
`extension_error` pi emits.

The plan is there for a second reason. A fake API will accept a round no
real model would produce, so the check prints the children the model invents,
with their details, for you to read. **Whether a small model decomposes *well* is
not something the mechanical gate can answer** — it catches empty rounds,
code in a breakdown and illegal levels, but a well-formed and useless breakdown
passes. That is the same class of failure the model verifier exists to catch on
the implementation side, and it is the one assumption in the level design that is
still unvalidated. Read the output before leaving it alone with a project.

The extension is driven against a fake pi API, so the wiring that only exists at
runtime is covered too: which hook fires when, that a rejection resumes the
worker instead of ending the turn, that three rejections block the task, that a
run ending without `build_complete` halts rather than advancing, and that the
pruning, truncation and compaction hooks stay out of the way when the loop is
not running.

The level design has been exercised end to end against live models too: a 27B
(`qwen3.8-27b`, IQ3_XXS) broke a "add rate limiting to the HTTP API" epic into
two ordered tasks — a limiter module plus config, then the router wiring — both
naming their files, both inside the file budget, and both verified first time by
`qwen3.6-plus`. The breakdown quoted a helper that already existed in the file it
was going to edit, which is only knowable by having read it, so "investigate
first" does real work. See [docs/design-notes.md](docs/design-notes.md) for the
full run, including what it revealed about running without a `build_command`.

Separately, the verifier has been exercised against live models — `qwen3.5:9b`
on Ollama and `qwen3.6-plus` on OpenCode Zen. Given a diff that adds the
requested `/health` route both return `pass`; given a diff that adds a
`/version` route instead — plausible work that is not the task — both return
`fail` and name the gap. That is the discrimination the whole design rests on,
so it is worth re-running on your own models before trusting a long queue to it.

The round trip differs by two orders of magnitude. The hosted verifier answers
in about 3 seconds; the local one takes about 150, almost all of it evicting and
reloading the worker.
