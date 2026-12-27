import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { noteOverflow, stopRequested, treeDisposition, workerArgs } from "../src/cli.ts";
import { evidenceFilePath } from "../src/evidence.ts";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.ts";
import { loadStore, type Task } from "../src/store.ts";

const run = promisify(execFile);
const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");

let workspace: string;

async function build(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await run("node", ["--experimental-strip-types", cli, ...args, "--cwd", workspace], {
			cwd: workspace,
		});
		return { code: 0, stdout, stderr };
	} catch (error) {
		const err = error as { code?: number; stdout?: string; stderr?: string };
		return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
	}
}

before(() => {
	workspace = fs.mkdtempSync(path.join(os.tmpdir(), "build-test-"));
});

after(() => {
	fs.rmSync(workspace, { recursive: true, force: true });
});

test("init writes both files", async () => {
	const result = await build("init");
	assert.equal(result.code, 0);
	assert.ok(fs.existsSync(path.join(workspace, "build.toml")));
	assert.ok(fs.existsSync(path.join(workspace, "build-queue.toml")));

	// Turn off git and the model call for the rest of the run.
	const config = fs.readFileSync(path.join(workspace, "build.toml"), "utf8");
	fs.writeFileSync(
		path.join(workspace, "build.toml"),
		config.replace("enabled = true", "enabled = false").replace('checkpoint = "commit"', 'checkpoint = "off"'),
	);
	fs.writeFileSync(path.join(workspace, "build-queue.toml"), '[run]\nrunning = false\n');
});

test("add, status and next", async () => {
	assert.equal((await build("add", "api", "Build the API")).code, 0);
	assert.equal((await build("add", "api.health", "Add a health endpoint", "--detail", "Return 200.")).code, 0);
	assert.equal((await build("add", "api.metrics", "Add metrics")).code, 0);

	const status = await build("status");
	assert.match(status.stdout, /api: Build the API/);
	assert.match(status.stdout, /3 todo/);

	const json = JSON.parse((await build("status", "--json")).stdout);
	assert.deepEqual(
		json.tasks.map((t: { id: string; depth: number; status: string }) => `${t.id}:${t.depth}:${t.status}`),
		["api:0:todo", "api.health:1:todo", "api.metrics:1:todo"],
	);
	assert.equal(json.tasks[1].parent, "api");
	assert.equal(json.tasks[0].text, "Build the API");
	assert.equal(json.counts.todo, 3);
	assert.equal(json.queue.file, "build-queue.toml");
	assert.equal(json.loop.running, false);
	assert.equal(json.stuck, false);

	const next = await build("next", "--id");
	assert.equal(next.stdout.trim(), "api.health");

	const prompt = await build("next");
	assert.match(prompt.stdout, /Working within: api: Build the API/);
	assert.match(prompt.stdout, /Return 200\./);
});

test("duplicate ids are rejected", async () => {
	const result = await build("add", "api.health", "Again");
	assert.equal(result.code, 1);
	assert.match(result.stderr, /already exists/);
});

test("start claims the leftmost leaf", async () => {
	assert.equal((await build("start")).code, 0);
	const store = loadStore(path.join(workspace, "build-queue.toml"));
	assert.equal(store.run.current, "api.health");
	assert.equal(store.tasks[1].status, "doing");
});

test("complete closes the task and rolls the parent up", async () => {
	assert.equal((await build("complete", "api.health", "added", "/health")).code, 0);
	assert.equal((await build("complete", "api.metrics", "added", "metrics")).code, 0);
	const store = loadStore(path.join(workspace, "build-queue.toml"));
	assert.equal(store.tasks[0].status, "done");
	assert.equal(store.tasks[1].summary, "added /health");
});

test("next exits 3 when the queue is empty", async () => {
	const result = await build("next");
	assert.equal(result.code, 3);
});

test("block then reset", async () => {
	await build("add", "docs", "Write the README");
	assert.equal((await build("block", "docs", "needs", "a", "spec")).code, 0);
	assert.equal((await build("next")).code, 3);
	assert.equal((await build("reset", "docs")).code, 0);
	assert.equal((await build("next", "--id")).stdout.trim(), "docs");
});

test("run --dry-run drives the queue without launching a model", async () => {
	const before = loadStore(path.join(workspace, "build-queue.toml"));
	const result = await build("run", "--dry-run", "--max", "5");
	assert.equal(result.code, 0);
	assert.match(result.stdout, /would run pi \(.+\) with prompt/);
	assert.match(result.stdout, /queue empty/);

	// A dry run prints prompts. It used to also mark every task done, which made
	// previewing a queue destroy it — and would commit a dirty tree on the way.
	const after = loadStore(path.join(workspace, "build-queue.toml"));
	assert.deepEqual(
		after.tasks.map((task) => `${task.id}=${task.status}`),
		before.tasks.map((task) => `${task.id}=${task.status}`),
	);
	assert.equal(after.run.running, before.run.running);
});

test("a dry run names the model the real run would use", async () => {
	// Which model the loop is about to spend tokens on is otherwise invisible
	// until it has spent them.
	const configured = await build("run", "--dry-run", "--max", "1");
	assert.match(configured.stdout, /would run pi \(openai-codex\/gpt-6-luna\) with prompt/);

	const overridden = await build("run", "--dry-run", "--max", "1", "--model", "ollama/qwen3.8-27b");
	assert.match(overridden.stdout, /would run pi \(ollama\/qwen3\.8-27b\) with prompt/);

	// --provider alone re-points the configured model at another host.
	const rehosted = await build("run", "--dry-run", "--max", "1", "--provider", "opencode");
	assert.match(rehosted.stdout, /would run pi \(opencode\/gpt-6-luna\) with prompt/);
});

test("--dry-run previews a planning round as a planning round", async () => {
	assert.equal((await build("add", "auth", "Rebuild the authentication system", "--level", "plan")).code, 0);
	// The plan is last in the queue, so the dry run has to walk to it.
	const result = await build("run", "--dry-run", "--max", "20");
	assert.match(result.stdout, /plan next steps for — auth/);
	assert.match(result.stdout, /You are \*\*not\*\* implementing this/);
	// Still untouched afterwards.
	assert.equal(loadStore(path.join(workspace, "build-queue.toml")).tasks.at(-1)?.status, "todo");
});

test("complete on a plan reopens it after a round that added work and closes it after an empty one", async () => {
	const queue = path.join(workspace, "build-queue.toml");
	const planRow = () => loadStore(queue).tasks.find((task) => task.id === "auth");
	assert.equal((await build("add", "auth.tokens", "Issue signed session tokens", "--parent", "auth")).code, 0);
	const round = await build("complete", "auth", "added", "the", "token", "work");
	assert.equal(round.code, 0, round.stderr);
	assert.match(round.stdout, /auth planned/);
	assert.equal(planRow()?.status, "todo", "a round that added work sends the plan back, as run does");

	assert.equal((await build("done", "auth.tokens", "issued")).code, 0);
	const closing = await build("complete", "auth", "nothing", "left");
	assert.equal(closing.code, 0, closing.stderr);
	assert.match(closing.stdout, /auth verified and closed/);
	// Checking a plan reloads the queue; the reloaded row is the one marked done.
	assert.equal(planRow()?.status, "done");
});

test("unknown commands report usage", async () => {
	const result = await build("frobnicate");
	assert.equal(result.code, 1);
	assert.match(result.stderr, /unknown command/);
});

test("a BLOCKED declaration is recognised in the worker's output", async () => {
	const { findBlockMarker } = await import("../src/cli.ts");
	assert.equal(
		findBlockMarker("I looked at the code.\nBLOCKED: the spec contradicts the existing schema"),
		"the spec contradicts the existing schema",
	);
	assert.equal(findBlockMarker("**BLOCKED**: no such module"), "no such module");
	assert.equal(findBlockMarker("Added greet.ts and a test. All good."), undefined);
	assert.equal(findBlockMarker("It is not blocked: everything worked"), undefined);
	// The last declaration wins, so a worker that changes its mind is honoured.
	assert.equal(findBlockMarker("BLOCKED: first guess\nActually:\nBLOCKED: the real reason"), "the real reason");
});

test("stop halts the loop between tasks", async () => {
	const store = path.join(workspace, "build-queue.toml");
	fs.writeFileSync(store, fs.readFileSync(store, "utf8").replace("running = false", "running = true"));
	assert.equal((await build("stop")).code, 0);
	assert.equal(loadStore(store).run.running, false);
});

test("the worker is launched with project-local files trusted", () => {
	// Without --approve, pi falls back to defaultProjectTrust and *silently*
	// skips the project's own .pi/settings.json. On a small local window that
	// file is what keeps compaction from retaining more than its own trigger
	// threshold, so losing it is a loop that compacts forever.
	const inherited = workerArgs({ ...DEFAULT_CONFIG, models: { ...DEFAULT_CONFIG.models, worker: "inherit" } }, "p");
	assert.ok(inherited.args.includes("--approve"));
	assert.deepEqual(inherited.args, ["-p", "--approve", "--mode", "json", "--", "p"]);

	const pinned = workerArgs(parseConfig('[models]\nworker = "ollama/qwen3.8-27b"\n'), "p");
	assert.deepEqual(pinned.args, ["-p", "--approve", "--mode", "json", "--provider", "ollama", "--model", "qwen3.8-27b", "--", "p"]);
	assert.equal(pinned.model, "ollama/qwen3.8-27b");
});

test("the worker is launched in JSON mode, whichever model it uses", () => {
	// Text mode printed the final message and nothing else, which is why run 13
	// could report that ten sessions overran but not what any of them did.
	for (const config of [DEFAULT_CONFIG, parseConfig('[models]\nworker = "ollama/qwen3.8-27b"\n')]) {
		const { args } = workerArgs(config, "p");
		assert.equal(args[args.indexOf("--mode") + 1], "json");
		assert.ok(args.indexOf("--mode") < args.indexOf("--"), "before the prompt separator, like every other flag");
	}
});

test("the prompt stays behind the -- separator, whatever it starts with", () => {
	// A prompt beginning with a dash must never be read as a flag.
	const { args } = workerArgs(DEFAULT_CONFIG, "--version");
	assert.equal(args[args.length - 1], "--version");
	assert.equal(args[args.length - 2], "--");
});

/**
 * A real planning round, driven end to end with a fake `pi` on PATH.
 *
 * Everything above this either dry-runs (which never calls the verifier) or
 * tests the store directly, and both miss the whole of the accept path. A
 * planning round's check reloads the store from disk to see the rows the
 * worker just wrote, and anything the caller was still holding across that
 * call is a detached object whose mutations go nowhere.
 */
async function planningRound(
	script: string,
	options: { loop?: string; extraTasks?: string; atomic?: string; verify?: string } = {},
): Promise<{ store: ReturnType<typeof loadStore>; stdout: string; stderr: string }> {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "build-round-"));
	const bin = path.join(repo, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(repo, "build.toml"),
		`[models]\nworker = "ollama/fake"\nverifier = "ollama/fake"\n\n[loop]\ncheckpoint = "off"\n${options.loop ?? ""}${options.atomic ?? ""}${options.verify ?? ""}`,
	);
	fs.writeFileSync(
		path.join(repo, "build-queue.toml"),
		`[run]\nrunning = false\ncurrent = ""\niterations = 0\n\n[[task]]\nid = "eq"\ntitle = "Build the equalizer"\nlevel = "plan"\nstatus = "todo"\nattempts = 0\n${options.extraTasks ?? ""}`,
	);
	// The fake worker writes this round's items exactly as a real one would.
	fs.writeFileSync(path.join(bin, "pi"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

	const result = await run(
		"node",
		["--experimental-strip-types", cli, "run", "--max", "1", "--cwd", repo],
		{ cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
	).catch((error: { stdout?: string; stderr?: string }) => error);

	return { store: loadStore(path.join(repo, "build-queue.toml")), stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** The lines a real pi emits in `--mode json`, for a fake one to echo. */
function jsonSession(...events: unknown[]): string {
	const lines = [{ type: "session", version: 3, id: "fake", timestamp: "now", cwd: "." }, { type: "agent_start" }, { type: "turn_start" }, ...events, { type: "agent_end" }]
		.map((event) => JSON.stringify(event))
		.join("\n");
	return `cat <<'PIJSON'\n${lines}\nPIJSON`;
}

test("the driver reads a JSON session, and logs what it cost", async () => {
	const { store, stdout, stderr } = await planningRound(
		jsonSession(
			{ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "./gradlew assembleDebug" } },
			{ type: "tool_execution_end", toolCallId: "a", toolName: "bash", isError: false, result: "BUILD SUCCESSFUL" },
			{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Wired the screen to the engine." }], usage: { input: 31_000, output: 900 } } },
		),
		{
			extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen to the engine"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
		},
	);

	// Run 13 recorded nothing but "exceeded its budget" for ten killed sessions.
	// An ordinary session's cost is what makes an overrun legible at all.
	assert.match(stdout, /\[build\] session: 1 tool call \(bash×1\), 1 turn, 31k context \/ 900 out/);
	assert.match(stdout, /→ bash \.\/gradlew assembleDebug/, "the tool calls stream as they happen");
	assert.doesNotMatch(stdout, /"type":"tool_execution_start"/, "and the raw events do not");
	assert.notEqual(store.tasks.find((t) => t.id === "eq.wire")?.status, "blocked");
	assert.doesNotMatch(stderr, /blocked by the worker/);
});

test("BLOCKED counts when the worker says it, not when a tool result contains it", async () => {
	// Text mode handed the whole stream to the regex, so a grep hit or a diff
	// line was indistinguishable from a refusal — and a false positive halts the
	// entire run, not just the task.
	const { store, stderr } = await planningRound(
		jsonSession(
			{ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "grep -rn BLOCKED ." } },
			{ type: "tool_execution_end", toolCallId: "a", toolName: "bash", isError: false, result: "NOTES.md:9:BLOCKED: an old note about a task we finished" },
			{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Nothing to change; the note is stale." }] } },
		),
		{ extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n` },
	);

	assert.notEqual(store.tasks.find((t) => t.id === "eq.wire")?.status, "blocked");
	assert.doesNotMatch(stderr, /blocked by the worker/);
});

test("a BLOCKED declaration in an assistant message still halts the run", async () => {
	const { store, stderr } = await planningRound(
		jsonSession({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "BLOCKED: an unprivileged app cannot equalize system audio" }] },
		}),
		{ extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n` },
	);

	const act = store.tasks.find((t) => t.id === "eq.wire");
	assert.equal(act?.status, "blocked");
	assert.match(stderr, /blocked by the worker: an unprivileged app cannot equalize system audio/);
});

test("the last thing a worker said counts even without its closing newline", async () => {
	// A killed session's stdout ends mid-stream, and the last line is exactly
	// the one worth having. Without the flush at close it is dropped, and a
	// refusal the worker did make reads as a worker that said nothing.
	const last = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"BLOCKED: the emulator never booted"}]}}';
	const { store, stderr } = await planningRound(`printf '%s\\n%s' '{"type":"agent_start"}' '${last}'`, {
		extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
	});

	assert.equal(store.tasks.find((t) => t.id === "eq.wire")?.status, "blocked");
	assert.match(stderr, /blocked by the worker: the emulator never booted/);
});

test("a killed worker's rejection says what it was doing when the clock ran out", async () => {
	// The dominant cost of run 13, and the driver's entire record of it was the
	// budget it had exceeded.
	const { store, stderr } = await planningRound(
		`${jsonSession({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "./gradlew connectedAndroidTest" } })}\nsleep 5`,
		{
			loop: "worker_timeout_ms = 1500\n",
			atomic: '\n[atomic]\non_overflow = "promote"\n',
			extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
		},
	);

	assert.match(stderr, /exceeded its 1500ms budget; stopping it — .*still inside bash after \d+s/);
	const act = store.tasks.find((t) => t.id === "eq.wire");
	// It reaches the record the promote decision is reviewed from, too.
	assert.match(act?.overflow_reason ?? "", /still inside bash/);
});

test("an accepted planning round leaves the plan ready for its next round", async () => {
	const { store } = await planningRound(
		`node --experimental-strip-types ${cli} add eq.scaffold "Scaffold the Gradle project" --parent eq --level act --kind code --detail "app/build.gradle.kts" --cwd "$PWD" >/dev/null`,
	);

	const plan = store.tasks.find((t) => t.id === "eq");
	assert.ok(store.tasks.some((t) => t.id === "eq.scaffold"), "the round's item was kept");
	// "doing" here means the accept path mutated a detached copy: the plan is
	// left mid-flight and never comes back, which silently ends re-entrancy.
	assert.equal(plan?.status, "todo", "the plan goes back in the queue for its next round");
	assert.equal(store.run.current, "");
});

test("a planning round runs no build and no tests under the driver", async () => {
	// A failing test command would reject the round if it ran at all; it
	// writes a marker so the test can tell "not run" from "ran and ignored".
	const marker = path.join(os.tmpdir(), `build-plan-tests-${process.pid}-${Date.now()}`);
	const { store } = await planningRound(
		`node --experimental-strip-types ${cli} add eq.scaffold "Scaffold the Gradle project" --parent eq --level act --kind code --detail "app/build.gradle.kts" --cwd "$PWD" >/dev/null`,
		{ verify: `\n[verify]\ntest_command = "touch ${marker}; exit 1"\nbuild_command = "touch ${marker}; exit 1"\n` },
	);
	assert.equal(fs.existsSync(marker), false, "neither command ran");
	assert.ok(store.tasks.some((t) => t.id === "eq.scaffold"), "and the round was accepted");
});

test("a rejected planning round records the attempt against the plan", async () => {
	// A round of nothing but plans is rejected by the check. If the rejection is
	// written to a detached copy the attempt count never moves, so max_attempts
	// never trips and the same round is retried until the iteration cap.
	const { store } = await planningRound(
		`node --experimental-strip-types ${cli} add eq.storage "Decide how profiles persist" --parent eq --level plan --cwd "$PWD" >/dev/null`,
	);

	const plan = store.tasks.find((t) => t.id === "eq");
	assert.equal(plan?.attempts, 1, "the failed round is counted");
	assert.ok(store.run.last_failure, "and the reason is kept for the retry prompt");
});

test("a round cut off after landing good items keeps them and continues next round", async () => {
	// Run 5: three well-ordered items written, then the clock. Discarding them to
	// retry from zero under identical conditions is how a productive round became
	// a failed one.
	const { store, stderr } = await planningRound(
		`node --experimental-strip-types ${cli} add eq.scaffold "Scaffold the Gradle project" --parent eq --level act --kind code --detail "app/build.gradle.kts" --cwd "$PWD" >/dev/null\nsleep 5`,
		{ loop: "plan_timeout_ms = 1500\n" },
	);

	assert.ok(store.tasks.some((t) => t.id === "eq.scaffold"), "the item it managed to write survives");
	assert.doesNotMatch(stderr, /discarded/, "nothing is discarded from a round that passed its check");
	assert.equal(store.tasks.find((t) => t.id === "eq")?.status, "todo", "the plan comes back for the rest");
});

test("a round cut off before writing anything never closes its plan", async () => {
	// checkPlanRound reads an empty round as the planner saying "no next step",
	// which is how a branch ends. On a timeout that reading is wrong: the clock
	// ran out, and accepting it would close the project on a stopwatch.
	const { store } = await planningRound("sleep 5", {
		loop: "plan_timeout_ms = 1500\n",
		extraTasks: '\n[[task]]\nid = "eq.init"\ntitle = "Initialise the repository"\nparent = "eq"\nstatus = "done"\nattempts = 0\n',
	});

	const plan = store.tasks.find((t) => t.id === "eq");
	assert.notEqual(plan?.status, "done", "a stopwatch must not finish a branch");
	assert.equal(plan?.attempts, 1, "it is a failed round, and counted as one");
});

test("project packages isolate the worker's extensions", () => {
	const config = parseConfig('[project]\npackages = ["../pi/android", "./local-ext"]\n');
	const { args } = workerArgs(config, "prompt");
	// Discovery off, explicit paths in, and all of it before the prompt separator.
	const separator = args.indexOf("--");
	assert.ok(args.indexOf("--no-extensions") > -1 && args.indexOf("--no-extensions") < separator);
	assert.deepEqual(
		args.filter((_, i) => args[i - 1] === "-e"),
		["../pi/android", "./local-ext"],
	);

	// No packages: pi's global discovery is left entirely alone.
	const bare = workerArgs(parseConfig(""), "prompt");
	assert.ok(!bare.args.includes("--no-extensions"));
	assert.ok(!bare.args.includes("-e"));
});

test("the project section parses and filters junk", () => {
	const config = parseConfig('[project]\npackages = ["a", 3, ""]\nsetup_command = "boot-emulator"\nteardown_command = "kill-emulator"\n');
	assert.deepEqual(config.project, {
		packages: ["a"],
		worker_tools: "",
		setup_command: "boot-emulator",
		teardown_command: "kill-emulator",
	});
	assert.deepEqual(parseConfig("").project, { packages: [], worker_tools: "", setup_command: "", teardown_command: "" });
});

test("worker_tools survives the round trip from the file to the prompt options", () => {
	// A multi-line string is the expected shape here — it is a block of guidance,
	// not a command — so the parse has to keep the newlines it was given.
	const config = parseConfig('[project]\nworker_tools = """Use treesitter_outline.\nNever rewrite a whole file."""\n');
	assert.equal(config.project.worker_tools, "Use treesitter_outline.\nNever rewrite a whole file.");
});

/**
 * Run 10's ninety-minute dead end. An act timed out, came back with no file
 * changes, timed out again and blocked the whole run. Promotion is exactly the
 * remedy, and it never fired: overflow was only ever set from a finished diff's
 * file count or from compaction, and a killed worker produces neither.
 *
 * `max_attempts = 1` so one rejection spends the budget: promotion waits for
 * the attempts to run out, which is the whole of the test below this one.
 */
test("an act that has spent its attempts and overran becomes a plan", async () => {
	const { store, stderr } = await planningRound("sleep 5", {
		loop: "worker_timeout_ms = 1500\n",
		atomic: '\n[atomic]\non_overflow = "promote"\n',
		verify: "\n[verify]\nmax_attempts = 1\n",
		extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen to the engine"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
	});

	const act = store.tasks.find((t) => t.id === "eq.wire");
	assert.equal(act?.level, "plan", "the act becomes a plan so its next steps get decided");
	assert.equal(act?.status, "todo", "and goes back in the queue");
	assert.equal(act?.attempts, 0, "with the failed attempt cleared — it is not the same task any more");
	assert.match(stderr, /promoted to plan/);
});

/**
 * Run 12. A scaffold was rejected once, for a reason that had nothing to do
 * with its size, and because a Gradle/Compose scaffold inherently touches
 * twelve files the single rejection converted a nearly-right task into a plan
 * with two attempts unspent. One rejection is ordinary; three is the signal.
 */
test("one rejection does not promote an oversized act while attempts remain", async () => {
	const { store, stderr } = await planningRound("sleep 5", {
		loop: "worker_timeout_ms = 1500\n",
		atomic: '\n[atomic]\non_overflow = "promote"\n',
		verify: "\n[verify]\nmax_attempts = 3\n",
		extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen to the engine"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
	});

	const act = store.tasks.find((t) => t.id === "eq.wire");
	assert.equal(act?.overflowed, true, "the overrun is still recorded");
	// "act" is the default level and is not written back, so absence is the assertion.
	assert.notEqual(act?.level, "plan", "but the task keeps its remaining attempts");
	assert.equal(act?.attempts, 1);
	assert.ok(!/promoted to plan/.test(stderr));
});

/**
 * An attempt must be judged on its own tool output. Without the truncate, the
 * install a *rejected* attempt managed would still be sitting in the file when
 * the retry is verified, and the retry would be credited with work it never did
 * — the precise failure this channel exists to prevent, inverted.
 */
test("each session starts with an empty evidence file", async () => {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "build-stale-"));
	const bin = path.join(repo, "bin");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(repo, "build.toml"),
		'[models]\nworker = "ollama/fake"\nverifier = "ollama/fake"\n\n[loop]\ncheckpoint = "off"\n',
	);
	fs.writeFileSync(
		path.join(repo, "build-queue.toml"),
		'[run]\nrunning = false\ncurrent = ""\niterations = 0\n\n[[task]]\nid = "eq"\ntitle = "Build the equalizer"\nlevel = "plan"\nstatus = "todo"\nattempts = 0\n',
	);
	fs.writeFileSync(path.join(bin, "pi"), "#!/bin/sh\ntrue\n", { mode: 0o755 });

	const evidence = evidenceFilePath(repo);
	fs.writeFileSync(evidence, "### android_install\nInstalled by an attempt that was thrown away.\n");

	await run("node", ["--experimental-strip-types", cli, "run", "--max", "1", "--cwd", repo], {
		cwd: repo,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	}).catch((error: unknown) => error);

	assert.ok(!fs.readFileSync(evidence, "utf8").includes("thrown away"), "the previous attempt's evidence is gone");
	fs.rmSync(evidence, { force: true });
});

test("the overrun is recorded even when on_overflow only warns", async () => {
	const { store } = await planningRound("sleep 5", {
		loop: "worker_timeout_ms = 1500\n",
		extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen to the engine"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
	});

	const act = store.tasks.find((t) => t.id === "eq.wire");
	assert.equal(act?.overflowed, true, "the clock is a size signal like any other");
	assert.match(act?.overflow_reason ?? "", /1500ms budget/);
	assert.notEqual(act?.level, "plan", "but warn leaves the queue alone");
	assert.equal(act?.attempts, 1);
});

test("a planning round that runs long is not treated as oversized", async () => {
	// A short round is not a broken one — timedOutRound judges those on what they
	// landed, and promoting a plan for running long would restructure the queue
	// every time the planner was slow.
	const { store } = await planningRound("sleep 5", {
		loop: "plan_timeout_ms = 1500\n",
		atomic: '\n[atomic]\non_overflow = "promote"\n',
	});

	const plan = store.tasks.find((t) => t.id === "eq");
	assert.notEqual(plan?.overflowed, true);
});

// ------------------------------------ what a failed attempt's tree is worth

test("a verifier rejection loses its tree; a timeout keeps it", () => {
	// The distinction the whole change rests on. One is a judgement that the
	// work is wrong; the other is a judgement about nothing at all.
	const base = { planning: false, attempts: 1, maxAttempts: 3 };
	assert.equal(treeDisposition({ ...base, timedOut: false }), "revert");
	assert.equal(treeDisposition({ ...base, timedOut: true }), "carry");
});

test("the last attempt's work is committed rather than carried or discarded", () => {
	// There is no retry left to carry it into, but reverting would throw away
	// every attempt's work just as a human is handed the problem — and a
	// promoted plan needs a clean tree, because a non-empty diff rejects it.
	assert.equal(treeDisposition({ timedOut: true, planning: false, attempts: 3, maxAttempts: 3 }), "preserve");
	assert.equal(treeDisposition({ timedOut: true, planning: false, attempts: 4, maxAttempts: 3 }), "preserve");
});

test("a planning round never carries a tree, however it ended", () => {
	// Its output is queue entries, not files; a non-empty diff is what rejects
	// a plan in the first place.
	assert.equal(treeDisposition({ timedOut: true, planning: true, attempts: 1, maxAttempts: 3 }), "revert");
	assert.equal(treeDisposition({ timedOut: false, planning: true, attempts: 1, maxAttempts: 3 }), "revert");
});

/**
 * The carry path, driven end to end with a fake `pi` that gets itself killed.
 *
 * Every other test here reasons about the decision; this one proves the loop
 * acts on it — that the file a killed worker wrote is still there afterwards,
 * that the next iteration starts on a dirty tree instead of refusing, and that
 * what the worker was thinking at the kill reaches the retry's prompt.
 */
async function killedAttempt(): Promise<{ repo: string; stderr: string; prompts: string[] }> {
	// The fake pi and its transcript live *outside* the repo. Anything they
	// write inside it is a dirty tree before the first iteration even starts,
	// and the gate under test would fire for the wrong reason.
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "build-carry-"));
	const repo = path.join(work, "repo");
	const bin = path.join(work, "bin");
	fs.mkdirSync(repo);
	fs.mkdirSync(bin);
	const promptLog = path.join(work, "prompts.txt");
	await run("git", ["init", "-q"], { cwd: repo });
	await run("git", ["config", "user.email", "t@example.com"], { cwd: repo });
	await run("git", ["config", "user.name", "t"], { cwd: repo });

	fs.writeFileSync(
		path.join(repo, "build.toml"),
		'[models]\nworker = "ollama/fake"\nverifier = "ollama/fake"\n\n[loop]\ncheckpoint = "require-clean"\nworker_timeout_ms = 2000\n',
	);
	fs.writeFileSync(
		path.join(repo, "build-queue.toml"),
		'[run]\nrunning = false\ncurrent = ""\niterations = 0\n\n[[task]]\nid = "sliders"\ntitle = "Write the band sliders"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n',
	);
	await run("git", ["add", "-A"], { cwd: repo });
	await run("git", ["commit", "-qm", "start"], { cwd: repo });

	// Emits a thinking delta, writes a real file, then replaces itself with a
	// sleep so the driver's timeout is what ends it. `exec` matters: SIGTERM has
	// to reach the thing holding stdout open, or the close never fires.
	const delta = JSON.stringify({
		type: "message_update",
		usage: {},
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "decompiling the Compose jar by hand is a dead end" },
	});
	fs.writeFileSync(
		path.join(bin, "pi"),
		`#!/bin/sh\nprintf '%s\\n=====\\n' "$*" >> "${promptLog}"\necho '${delta}'\necho 'fun bandSliders() {}' > "${repo}/BandSliders.kt"\nexec sleep 8\n`,
		{ mode: 0o755 },
	);

	const result = await run("node", ["--experimental-strip-types", cli, "run", "--max", "2", "--cwd", repo], {
		cwd: repo,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	}).catch((error: { stdout?: string; stderr?: string }) => error);

	const prompts = fs.readFileSync(promptLog, "utf8").split("\n=====\n").filter((p) => p.trim());
	return { repo, stderr: result.stderr ?? "", prompts };
}

test("a killed act keeps its file, and the next attempt starts on it", async () => {
	const { repo, stderr, prompts } = await killedAttempt();
	assert.equal(prompts.length, 2, `two attempts should have run: ${stderr}`);
	assert.ok(fs.existsSync(path.join(repo, "BandSliders.kt")), "the file the killed worker wrote survived the rejection");
	assert.match(stderr, /kept the working tree/);
	assert.match(stderr, /carrying forward sliders/);
	assert.doesNotMatch(stderr, /refusing to start a task/, "the clean-tree gate let the task's own mess through");
	// A timed-out act is rejected on the clock without a verifier ever being
	// called, so the closing line names the worker's time and no verify phase.
	// Reporting "verify 0.0s" would read as a verifier that answered instantly.
	assert.match(stderr, /rejected \(attempt 1\/\d+\) after [\d.]+m?s? ?\(worker [\d.]+m?s\):/);
	assert.doesNotMatch(stderr, /\(worker [^)]*verify/, "a killed act reported a verify phase it never reached");
	// Every line the run prints carries the time it printed.
	assert.match(stderr, /^\[\d\d:\d\d:\d\d\] .*kept the working tree/m);
});

test("the retry is handed the tree and the thoughts of the attempt before it", async () => {
	const { prompts } = await killedAttempt();
	const retry = prompts[1]!;
	assert.match(retry, /## What the last attempt left you/);
	assert.match(retry, /still in the working tree/);
	assert.match(retry, /decompiling the Compose jar by hand is a dead end/);
	assert.doesNotMatch(prompts[0]!, /What the last attempt left you/, "the first attempt inherits nothing");
});

test("asking for help never starts a run", async () => {
	// `build run --help` used to start a real fifty-iteration loop: help was
	// checked as a command and ignored as a flag. It cost a queue reset.
	for (const flag of ["--help", "-h"]) {
		// Its own timeout, not the suite's: the failure this guards against is a
		// loop that starts and keeps going, and without a bound the regression
		// shows up as a test run that never finishes rather than one that fails.
		const { stdout, stderr } = await run("node", ["--experimental-strip-types", cli, "run", flag, "--cwd", workspace], {
			cwd: workspace,
			timeout: 20_000,
		});
		assert.match(stdout, /build — autonomous task queue/, `${flag} prints usage`);
		assert.doesNotMatch(stdout + stderr, /iteration|plan next steps/i, `${flag} started a run`);
	}
});

test("a refusal to start on a dirty tree says which files and what to do", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-dirty-"));
	try {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
		fs.writeFileSync(path.join(dir, "seed.txt"), "one\n");
		execFileSync("git", ["add", "-A"], { cwd: dir });
		execFileSync("git", ["commit", "-qm", "seed"], { cwd: dir });
		fs.writeFileSync(path.join(dir, "seed.txt"), "two\n");
		fs.writeFileSync(path.join(dir, "stray.kt"), "fun main() {}\n");
		fs.writeFileSync(
			path.join(dir, "build.toml"),
			'[verify]\nenabled = false\n[loop]\ncheckpoint = "require-clean"\n',
		);
		fs.writeFileSync(
			path.join(dir, "build-queue.toml"),
			'[run]\nrunning = false\n\n[[task]]\nid = "a"\ntitle = "Do the thing"\n',
		);

		const { stderr } = await run("node", ["--experimental-strip-types", cli, "run", "--cwd", dir, "--max", "1"], {
			cwd: dir,
		}).catch((error: { stderr?: string }) => ({ stderr: error.stderr ?? "" }));

		assert.match(stderr, /working tree is dirty/);
		assert.match(stderr, /seed\.txt/, "names what is actually dirty");
		assert.match(stderr, /stray\.kt/);
		assert.match(stderr, /git checkout -- \./, "and what to do about it");
		assert.match(stderr, /checkpoint = "commit"/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the prompt a wide act is handed names its own budget", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-budget-"));
	try {
		fs.writeFileSync(path.join(dir, "build.toml"), "[atomic]\nmax_files = 5\n");
		fs.writeFileSync(
			path.join(dir, "build-queue.toml"),
			'[run]\nrunning = false\n\n[[task]]\nid = "wide"\ntitle = "Scaffold the project"\nmax_files = 13\n',
		);
		const { stdout } = await run("node", ["--experimental-strip-types", cli, "next", "--cwd", dir], { cwd: dir });
		// Rendering the project's 5 here would tell a worker its correct diff is
		// too big, on a task whose whole point is that it is legitimately wide.
		assert.match(stdout, /roughly 13 files at most/);
		assert.doesNotMatch(stdout, /roughly 5 files at most/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("overflow is judged against whichever budget the task actually has", () => {
	const config = parseConfig("[atomic]\nmax_files = 5\n");
	const env = { config } as never as Parameters<typeof noteOverflow>[0];
	const files = ["a", "b", "c", "d", "e", "f"];

	const plain = { id: "a", title: "a", status: "todo", attempts: 0 } as Task;
	noteOverflow(env, plain, files);
	assert.equal(plain.overflowed, true, "six files against a budget of five");
	assert.match(plain.overflow_reason ?? "", /budget 5/);

	const wide = { id: "b", title: "b", status: "todo", attempts: 0, max_files: 13 } as Task;
	noteOverflow(env, wide, files);
	assert.equal(wide.overflowed, undefined, "the same diff is within its own budget");

	const overrun = { id: "c", title: "c", status: "todo", attempts: 0, max_files: 2 } as Task;
	noteOverflow(env, overrun, files);
	assert.equal(overrun.overflowed, true);
	assert.match(overrun.overflow_reason ?? "", /its own budget 2/, "and says whose budget was blown");
});

test("a worker turned away by its provider's limit spends no attempt", async () => {
	const { store, stderr } = await planningRound(
		jsonSession({
			type: "message_end",
			message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Codex error: The usage limit has been reached" },
		}),
		{
			loop: "outage_max_wait_ms = 0\n",
			extraTasks: `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen to the engine"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
		},
	);
	// cadweb, 2026-12-07: three of these blocked a good task and halted a
	// five-hour run. The task was never judged, so it must come out untouched.
	const task = store.tasks.find((t) => t.id === "eq.wire");
	assert.equal(task?.status, "todo");
	assert.equal(task?.attempts ?? 0, 0);
	assert.match(stderr, /not counted as an attempt/);
	assert.match(stderr, /halting: the worker ollama\/fake has refused calls/);
	assert.doesNotMatch(stderr, /rejected \(attempt/);
	assert.equal(store.run.running, false);
});

const WIRE_TASK = `\n[[task]]\nid = "eq.wire"\ntitle = "Wire the screen to the engine"\nparent = "eq"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`;

test("a disk without room stops the run before a task starts, and spends no attempt", async () => {
	const { store, stdout, stderr } = await planningRound("exit 1", {
		loop: "outage_max_wait_ms = 0\nmin_free_disk_mb = 1000000000000\n",
		extraTasks: WIRE_TASK,
	});
	const task = store.tasks.find((t) => t.id === "eq.wire");
	assert.equal(task?.status, "todo");
	assert.equal(task?.attempts ?? 0, 0);
	assert.match(stderr, /halting: .* MB free, under loop\.min_free_disk_mb/);
	assert.doesNotMatch(stdout, /=== \[1\//, "no session is started");
	assert.equal(store.run.running, false);
});

test("an attempt that fails on a full disk is put back unjudged", async () => {
	// The disk fills while the worker runs: a preload makes the free space read
	// as nothing once the fake worker has left its marker.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-disk-"));
	const full = path.join(dir, "full");
	const preload = path.join(dir, "preload.cjs");
	fs.writeFileSync(
		preload,
		`const fs = require("node:fs");\nconst real = fs.statfsSync;\nfs.statfsSync = (...a) => fs.existsSync(${JSON.stringify(full)}) ? { bavail: 0, bsize: 4096 } : real(...a);\nrequire("node:module").syncBuiltinESMExports();\n`,
	);
	const before = process.env.NODE_OPTIONS;
	process.env.NODE_OPTIONS = `--require ${preload}`;
	try {
		const { store, stdout, stderr } = await planningRound(`touch ${full}\nexit 1`, {
			loop: "outage_max_wait_ms = 0\nmin_free_disk_mb = 1\n",
			extraTasks: WIRE_TASK,
		});
		const task = store.tasks.find((t) => t.id === "eq.wire");
		assert.match(stdout, /=== \[1\//, "the session did start");
		assert.equal(task?.status, "todo");
		assert.equal(task?.attempts ?? 0, 0);
		assert.match(stderr, /not counted as an attempt/);
		assert.doesNotMatch(stderr, /rejected \(attempt/);
	} finally {
		if (before === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = before;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a stop written while a run holds the queue survives the run's next save", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-stop-"));
	const file = path.join(dir, "build-queue.toml");
	fs.writeFileSync(file, `[run]\nrunning = true\ncurrent = ""\niterations = 0\n`);
	assert.equal(stopRequested(file), false);
	fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("running = true", "running = false"));
	assert.equal(stopRequested(file), true);
	assert.equal(stopRequested(path.join(dir, "missing.toml")), false, "an unreadable queue asks for nothing");
	fs.rmSync(dir, { recursive: true, force: true });
});

test("a retry's evidence still covers what an earlier attempt committed", async () => {
	// Attempt 1 commits first.js and is rejected; attempt 2 commits second.js.
	// The checks are chosen by path, so the first file's suite running on the
	// retry shows its diff reached back to the start of the task.
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "build-retry-base-"));
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "build-retry-base-bin-"));
	const ran = path.join(bin, "ran");
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
	execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
	execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
	fs.writeFileSync(
		path.join(repo, "build.toml"),
		`[models]\nworker = "ollama/fake"\nverifier = "ollama/fake"\n\n[loop]\ncheckpoint = "commit"\n\n[verify]\ntest_command = "true"\nmax_attempts = 2\n\n` +
			`[[verify.suites]]\nname = "first"\npaths = ["first.js"]\ncommand = "echo first >> ${ran}; exit 1"\n`,
	);
	fs.writeFileSync(
		path.join(repo, "build-queue.toml"),
		`[run]\nrunning = true\ncurrent = ""\niterations = 0\n\n[[task]]\nid = "t"\ntitle = "Write the files"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
	);
	execFileSync("git", ["add", "-A"], { cwd: repo });
	execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
	fs.writeFileSync(
		path.join(bin, "pi"),
		"#!/bin/sh\nif [ -f first.js ]; then f=second.js; else f=first.js; fi\necho work > $f\ngit add $f && git commit -qm $f\n",
		{ mode: 0o755 },
	);

	await run("node", ["--experimental-strip-types", cli, "run", "--max", "3", "--cwd", repo], {
		cwd: repo,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	}).catch((error: { stdout?: string; stderr?: string }) => error);

	assert.ok(fs.existsSync(path.join(repo, "second.js")), "the retry ran");
	assert.equal(fs.readFileSync(ran, "utf8"), "first\nfirst\n");
});

test("a stop asked for during an attempt survives the attempt's rejection", async () => {
	// The revert after a rejection restores the committed queue file, which
	// says running = true, so the stop was wiped and the run went on to the
	// retry (cadweb, 2026-12-09).
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "build-stop-reject-"));
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "build-stop-reject-bin-"));
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
	execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
	execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
	fs.writeFileSync(
		path.join(repo, "build.toml"),
		`[models]\nworker = "ollama/fake"\nverifier = "ollama/fake"\n\n[loop]\ncheckpoint = "commit"\n\n[verify]\n` +
			// The stop arrives while the tests run, as `!build stop` does: after
			// the driver has re-read the queue for the worker's session.
			`test_command = "node --experimental-strip-types ${cli} stop --cwd . >/dev/null; exit 1"\n`,
	);
	fs.writeFileSync(
		path.join(repo, "build-queue.toml"),
		// Committed running, as cadweb commits it before each start.
		`[run]\nrunning = true\ncurrent = ""\niterations = 0\n\n[[task]]\nid = "t"\ntitle = "Write the file"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
	);
	execFileSync("git", ["add", "-A"], { cwd: repo });
	execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
	fs.writeFileSync(
		path.join(bin, "pi"),
		"#!/bin/sh\necho work > work.js\n",
		{ mode: 0o755 },
	);

	const result = await run("node", ["--experimental-strip-types", cli, "run", "--max", "3", "--cwd", repo], {
		cwd: repo,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	}).catch((error: { stdout?: string; stderr?: string }) => error);

	const store = loadStore(path.join(repo, "build-queue.toml"));
	assert.equal(store.tasks[0].attempts, 1, "the retry never ran");
	assert.equal(store.run.running, false);
	assert.match(result.stdout ?? "", /loop stopped/);
});

test("a rejection after a restart does not read the committed stop as a new one", async () => {
	// The last commit was made while a stop was pending, so the committed queue
	// says running = false. The revert after the first rejection put that back
	// and the next save read it as a stop, ending the run after one attempt
	// (cadweb, 2026-12-09).
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "build-restart-reject-"));
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "build-restart-reject-bin-"));
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
	execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
	execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
	fs.writeFileSync(
		path.join(repo, "build.toml"),
		`[models]\nworker = "ollama/fake"\nverifier = "ollama/fake"\n\n[loop]\ncheckpoint = "commit"\n\n[verify]\ntest_command = "exit 1"\nmax_attempts = 2\n`,
	);
	fs.writeFileSync(
		path.join(repo, "build-queue.toml"),
		`[run]\nrunning = false\ncurrent = ""\niterations = 0\n\n[[task]]\nid = "t"\ntitle = "Write the file"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`,
	);
	execFileSync("git", ["add", "-A"], { cwd: repo });
	execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
	fs.writeFileSync(path.join(bin, "pi"), "#!/bin/sh\necho work > work.js\n", { mode: 0o755 });

	await run("node", ["--experimental-strip-types", cli, "run", "--max", "3", "--cwd", repo], {
		cwd: repo,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	}).catch((error: { stdout?: string; stderr?: string }) => error);

	const store = loadStore(path.join(repo, "build-queue.toml"));
	assert.equal(store.tasks[0].attempts, 2, "the run ended after the first rejection");
});
