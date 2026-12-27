#!/usr/bin/env -S node --experimental-strip-types
/**
 * build — queue management plus the shell driver.
 *
 * The driver is the version that fails where you can see it: one `pi -p`
 * process per task, so "clear the context" is process exit rather than
 * session bookkeeping.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	childEnv,
	DEFAULT_CONFIG_FILE,
	inheritsWorker,
	loadConfig,
	reservedEnv,
	splitModelRef,
	withWorkerOverride,
	type Config,
} from "./config.ts";
import { diagnose, formatChecks } from "./doctor.ts";
import { clockTime, describePhases, formatDuration, stampConsole } from "./clock.ts";
import { describeTelemetry, emptyTelemetry, outputCapNote, SessionMonitor, type RunTelemetry } from "./events.ts";
import {
	checkout,
	claimFilePath,
	clearClaim,
	commitAll,
	commitsSince,
	commitSubject,
	currentBranch,
	dirtyPaths,
	evidenceFilePath,
	filesOfCommit,
	gatherEvidence,
	changedFiles,
	headCommit,
	isGitRepo,
	isTreeClean,
	loopOwnedPaths,
	readClaim,
	resetHard,
	revertTo,
	runCommand,
	type CommandRun,
} from "./evidence.ts";
import { failedRun, firstFailing, taskOfSubject } from "./checks.ts";
import { renderAssignmentPrompt, type PromptOptions } from "./prompt.ts";
import { maintainNotes } from "./notes.ts";
import { checkPlanRound, type PlanVerdict } from "./plan.ts";
import {
	describeRunEvent,
	emitRunEvent,
	exitCodeFor,
	readRunEvents,
	runEventsPath,
	waitForRunEvent,
	type RunEvent,
	type WaitTarget,
} from "./watch.ts";
import {
	allowedChildLevels,
	assignmentFor,
	blockedLeaves,
	counts,
	discardChildren,
	createTask,
	DEFAULT_STORE_FILE,
	effectiveLevel,
	findTask,
	insertChildren,
	levelOf,
	markOverflow,
	kindOf,
	fileBudgetOf,
	isPromotable,
	promoteToPlan,
	researchBudgetOf,
	unfinishedChildren,
	loadStore,
	markBlocked,
	hasCommittedWork,
	markDoing,
	markDone,
	nextReady,
	recordFailure,
	renderTree,
	statusRows,
	resolveStorePath,
	rollup,
	saveStore,
	type Store,
	type Task,
} from "./store.ts";
import { completerFor } from "./providers.ts";
import { DEPLOY_NOTE, deployDue } from "./deploy.ts";
import { diskPaths, shortDisk } from "./disk.ts";
import { verifierOutage, waitForProvider, workerOutage, type WaitOutcome } from "./outage.ts";
import { verify, type Verdict } from "./verify.ts";

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_EMPTY = 3;
const EXIT_REJECTED = 4;

interface Flags {
	positional: string[];
	options: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Flags {
	const positional: string[] = [];
	const options: Record<string, string | boolean> = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		const body = arg.slice(2);
		const eq = body.indexOf("=");
		if (eq >= 0) {
			options[body.slice(0, eq)] = body.slice(eq + 1);
		} else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
			options[body] = argv[++i];
		} else {
			options[body] = true;
		}
	}
	return { positional, options };
}

function str(flags: Flags, key: string, fallback = ""): string {
	const value = flags.options[key];
	return typeof value === "string" ? value : fallback;
}

function bool(flags: Flags, key: string): boolean {
	return flags.options[key] === true || flags.options[key] === "true";
}

interface Env {
	cwd: string;
	config: Config;
	storeFile: string;
	store: Store;
	/**
	 * Where the worker's session records results from `verify.evidence_tools`.
	 *
	 * One path for the whole driver process, truncated before each session, so an
	 * attempt is always judged on its own tool output and never on the one that
	 * was just reverted. Outside the repository on purpose: the checkpoint commit
	 * is `git add -A`.
	 */
	evidenceFile: string;
}

function loadEnv(flags: Flags): Env {
	const cwd = path.resolve(str(flags, "cwd", process.cwd()));
	// The worker comes from the config file, and --provider/--model override it
	// here rather than in `run` alone, so `build doctor` reports the model the run
	// would actually use.
	const config = withWorkerOverride(
		loadConfig(cwd, str(flags, "config") || undefined),
		str(flags, "provider") || undefined,
		str(flags, "model") || undefined,
	);
	const storeFile = resolveStorePath(cwd, str(flags, "file") || undefined, config.loop.queue);
	return { cwd, config, storeFile, store: loadStore(storeFile), evidenceFile: evidenceFilePath(cwd) };
}

/**
 * Paths whose changes are the loop's bookkeeping rather than the task's work.
 *
 * The queue changes on every task, so showing it to the verifier makes a task
 * that touched nothing else look like it did something. Which files those are
 * depends on the schema — a project queue is three files, not one — so the list
 * is built from the store rather than fixed.
 */
function queueExcludes(env: Env): string[] {
	return loopOwnedPaths(env.cwd, [env.storeFile, env.store.archive?.file, env.store.sidecarFile]);
}

function verifierFor(env: Env, signal?: AbortSignal) {
	return completerFor(env.config.models.verifier, env.config, signal);
}

async function evidenceFor(env: Env, alreadyDone?: string, runCommands = true) {
	return gatherEvidence({
		alreadyDone,
		cwd: env.cwd,
		baseCommit: env.store.run.base_commit,
		testCommand: runCommands ? env.config.verify.test_command : "",
		buildCommand: runCommands ? env.config.verify.build_command : "",
		requireTestsPass: runCommands ? env.config.verify.require_tests_pass : false,
		suites: runCommands ? env.config.verify.suites : [],
		timeoutMs: env.config.verify.timeout_ms,
		maxBytes: env.config.verify.max_evidence_bytes,
		maxDiffBytes: env.config.verify.max_diff_bytes,
		exclude: queueExcludes(env),
		evidenceFile: env.evidenceFile,
		env: childEnv(env.config),
	});
}

/**
 * A planning round is checked against the store and the diff; an act is checked
 * by a model. Both are gated on the same evidence, so this is the only place
 * that has to know which kind of work just happened.
 */
async function verifyTask(env: Env, task: Task, signal?: AbortSignal): Promise<Verdict | PlanVerdict> {
	if (assignmentFor(task) === "plan") {
		// Re-read: the worker added children through the CLI, so the in-memory
		// store is stale by exactly the rows that decide this verdict.
		env.store = loadStore(env.storeFile);
		const current = findTask(env.store, task.id) ?? task;
		// No build and no tests: a round changes queue entries, not code, and its
		// check reads only the changed files. The driver ran the full suite here
		// anyway until 2026-12-08, as the in-session extension never did: in
		// cadweb that was seven minutes of tests on every planning round, a
		// quarter of all iterations, deciding nothing.
		const evidence = await evidenceFor(env, undefined, false);
		return checkPlanRound(env.store, current, evidence.files, env.config);
	}

	if (!env.config.verify.enabled) return { pass: true, reason: "Verification disabled.", mechanical: true };
	const evidence = await evidenceFor(env, readClaim(claimFilePath(env.cwd), task.id));
	if (env.config.deploy.command) evidence.checksNote = [evidence.checksNote, DEPLOY_NOTE].filter(Boolean).join("\n");
	noteOverflow(env, task, evidence.files);
	return verify(task, evidence, verifierFor(env, signal));
}

/**
 * The verdict for a planning round that ran out of clock.
 *
 * Accepted only if it actually wrote something that passes the ordinary check.
 * Two cases need care. A round that added nothing must not be read as the
 * planner saying "no next step" — that is what `finished` means, and letting a
 * timeout close a branch would end the project on a stopwatch. And a round that
 * added items but broke a rule is still a rejection, so its half-batch is
 * discarded exactly as before.
 */
async function timedOutRound(env: Env, task: Task, budgetMs: number): Promise<PlanVerdict> {
	const overran = `Worker exceeded its ${budgetMs}ms budget.`;
	const verdict = (await verifyTask(env, task)) as PlanVerdict;
	if (!verdict.pass) return { ...verdict, reason: `${verdict.reason} (${overran})` };
	if (verdict.finished) return { pass: false, mechanical: true, reason: `${overran} The round added nothing.` };
	return { ...verdict, reason: `${verdict.reason} Cut short by the ${budgetMs}ms budget, so the next round continues it.` };
}

/**
 * Flag a leaf that touched more files than its budget.
 *
 * Deliberately not a failure. The work may be entirely correct, and rejecting
 * good work for being broad would be its own bug — but a task that took eight
 * files was not atomic, and that is worth knowing before the queue fills up
 * with more like it.
 */
export function noteOverflow(env: Env, task: Task, files: string[]): void {
	if (env.config.atomic.on_overflow === "off") return;
	const budget = fileBudgetOf(task, env.config.atomic.max_files);
	if (files.length <= budget) return;
	// Name whose budget it was. A task that set its own and blew through it
	// anyway is a different finding from one that simply ran past the project's.
	const whose = task.max_files ? "its own budget" : "budget";
	markOverflow(task, `touched ${files.length} files (${whose} ${budget})`);
}

/**
 * Flag a leaf whose worker ran out of clock.
 *
 * Overflow had two sources, and both required the worker to *finish*: a diff
 * wider than `atomic.max_files`, or compaction firing mid-task. A worker that
 * spends its whole budget and gets killed produces neither — no diff, no
 * compaction — so the task that proved it was too big was the one case nothing
 * marked, and `on_overflow = "promote"` could never see it.
 *
 * Run 10 is the evidence. Its EqScreen act timed out, came back with no file
 * changes, timed out again, and blocked the run after ninety minutes. Splitting
 * it is exactly what promotion does, and the three attempts were each trying to
 * do the split by hand and running out of time saying so.
 *
 * Unlike a wide diff this is not ambiguous. Wide work may be correct and only
 * broad; work that never finished is not correct yet by definition.
 */
export function noteBudgetOverflow(env: Env, task: Task, budgetMs: number, detail = ""): void {
	if (env.config.atomic.on_overflow === "off") return;
	// The detail is what makes the promotion reviewable. "Used its whole budget"
	// is true of a task that is too large and of one that sat in a wedged Gradle
	// call for half an hour, and those want opposite responses.
	markOverflow(task, `worker used its whole ${budgetMs}ms budget without finishing${detail ? `: ${detail}` : ""}`);
}

const USAGE = `build — autonomous task queue for pi

  build init                      Write ${DEFAULT_CONFIG_FILE} and ${DEFAULT_STORE_FILE} starters
  build doctor [--probe]          Check models, VRAM, git and queue shape
  build status [--all] [--json]   Show the queue (--all includes archived work; --json for programs)
  build stop                      Stop a running build after the current task
  build wait [--for finish|task|any] [--timeout 30m] [--json]
                                  Block until the run ends (default), a task's outcome,
                                  or any event; exit 0 good news, 1 look at it, 124 timeout
  build next [--id]               Print the next task's prompt (exit 3 when empty)
  build start                     Claim the next task and print its prompt
  build add <id> <title...>       Append an item (--detail "...", --parent <id>, --level act|plan,
                                  --kind code|docs|research, --max-files <n>,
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

With no --file, an existing TODO.toml or build-queue.toml in --cwd is adopted, and its
schema is read from the file rather than assumed. \`build status\` names the files
it is working on.`;

function commandInit(env: Env, flags: Flags): number {
	const configPath = path.join(env.cwd, DEFAULT_CONFIG_FILE);
	const template = path.join(import.meta.dirname, "..", "templates");
	if (!fs.existsSync(configPath) || bool(flags, "force")) {
		fs.copyFileSync(path.join(template, "build.toml"), configPath);
		console.log(`wrote ${configPath}`);
	} else {
		console.log(`kept existing ${configPath}`);
	}
	if (!fs.existsSync(env.storeFile) || bool(flags, "force")) {
		fs.copyFileSync(path.join(template, "build-queue.toml"), env.storeFile);
		console.log(`wrote ${env.storeFile}`);
	} else {
		console.log(`kept existing ${env.storeFile}`);
	}
	return EXIT_OK;
}

async function commandDoctor(env: Env, flags: Flags): Promise<number> {
	const checks = await diagnose({
		cwd: env.cwd,
		config: env.config,
		store: env.store,
		storeFile: env.storeFile,
		probe: bool(flags, "probe"),
	});
	console.log(formatChecks(checks));
	const failures = checks.filter((check) => check.level === "fail").length;
	if (failures) console.error(`\n${failures} blocking problem${failures === 1 ? "" : "s"}.`);
	return failures ? EXIT_ERROR : EXIT_OK;
}

/**
 * Which files this queue is spread over.
 *
 * Worth printing every time rather than on request: the failure this heads off
 * is the loop quietly adopting the wrong file — a fresh `build-queue.toml` beside the
 * real `TODO.toml` — and reporting an empty queue with complete confidence.
 */
function queueLine(env: Env): string {
	const shown = (file?: string): string => (file ? path.relative(env.cwd, file) || file : "");
	const parts = [`${shown(env.storeFile)} (${env.store.schema.name} schema)`];
	if (env.store.archive?.file) parts.push(`archive ${shown(env.store.archive.file)}`);
	if (env.store.sidecarFile) parts.push(`state ${shown(env.store.sidecarFile)}`);
	return `queue: ${parts.join(" · ")}`;
}

function commandStatus(env: Env, flags: Flags): number {
	if (bool(flags, "json")) return statusJson(env, flags);
	const stats = counts(env.store);
	const tree = renderTree(env.store, { all: bool(flags, "all") });
	const waiting = blockedLeaves(env.store);
	console.log(tree || "(no tasks)");
	console.log(
		`\n${stats.done} done · ${stats.todo} todo · ${stats.doing} in progress · ${stats.blocked} blocked` +
			(waiting.length ? ` · ${waiting.length} waiting on dependencies` : "") +
			(stats.pending_breakdowns ? ` · ${stats.pending_breakdowns} plans not yet started` : "") +
			`\n${queueLine(env)}` +
			`\nloop: ${env.store.run.running ? "running" : "stopped"}` +
			(env.store.run.current ? ` · current ${env.store.run.current}` : "") +
			` · iteration ${env.store.run.iterations}`,
	);
	if (env.store.run.last_failure) console.log(`last failure: ${env.store.run.last_failure}`);
	// The distinction worth drawing loudly: a queue with nothing runnable is
	// either finished or stuck, and those call for opposite responses.
	if (waiting.length && !nextReady(env.store)) {
		console.log(
			`\nnothing is runnable, but ${waiting.length} task(s) are only waiting on dependencies — the queue is stuck, not done.`,
		);
	}
	return EXIT_OK;
}

/**
 * `build status --json`: the same facts as the tree, for a program to read
 * (Buddy's build rooms) instead of parsing the human view. Fields are added,
 * never renamed: other tools depend on this shape.
 */
function statusJson(env: Env, flags: Flags): number {
	const stats = counts(env.store);
	const waiting = blockedLeaves(env.store);
	const shown = (file?: string): string => (file ? path.relative(env.cwd, file) || file : "");
	const out = {
		tasks: statusRows(env.store, { all: bool(flags, "all") }),
		counts: {
			done: stats.done,
			todo: stats.todo,
			doing: stats.doing,
			blocked: stats.blocked,
			waiting: waiting.length,
			pending_breakdowns: stats.pending_breakdowns,
		},
		queue: {
			file: shown(env.storeFile),
			schema: env.store.schema.name,
			archive: shown(env.store.archive?.file),
			state: shown(env.store.sidecarFile),
			line: queueLine(env).replace(/^queue: /, ""),
		},
		loop: {
			running: env.store.run.running,
			current: env.store.run.current ?? "",
			iterations: env.store.run.iterations,
			last_failure: env.store.run.last_failure ?? "",
		},
		stuck: waiting.length > 0 && !nextReady(env.store),
	};
	console.log(JSON.stringify(out, null, 2));
	return EXIT_OK;
}

/** The driver re-reads build-queue.toml every iteration, so this stops it between tasks. */
function commandStop(env: Env): number {
	env.store.run.running = false;
	saveStore(env.storeFile, env.store);
	console.log("loop will stop after the current task");
	return EXIT_OK;
}

/** "90", "90s", "30m", "2h" to milliseconds; 0 waits forever. */
export function parseWaitDuration(text: string): number | undefined {
	const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(text.trim());
	if (!match) return undefined;
	const scale = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2] ?? "s"] ?? 1000;
	return Math.round(Number(match[1]) * scale);
}

/**
 * Block until the run reaches the point asked for, then print what happened.
 * For a watcher outside the loop — a script, a phone bridge, another agent —
 * that wants to be woken when the run ends or a task settles and then decide
 * what to do. The exit code carries the verdict so a shell can branch on it.
 */
async function commandWait(env: Env, flags: Flags): Promise<number> {
	const target = str(flags, "for", "finish") as WaitTarget;
	if (!["finish", "task", "any"].includes(target)) {
		console.error(`--for takes finish, task or any, not ${target}`);
		return EXIT_ERROR;
	}
	const timeoutMs = parseWaitDuration(str(flags, "timeout", "0"));
	if (timeoutMs === undefined) {
		console.error(`--timeout takes a duration such as 90s, 30m or 2h, not ${str(flags, "timeout")}`);
		return EXIT_ERROR;
	}
	const file = runEventsPath(env.cwd);
	const event = await waitForRunEvent(file, { target, timeoutMs });
	if (!event) {
		if (target === "finish" && !readRunEvents(file).events.length) {
			console.error(`no run has been recorded here yet (${file})`);
			return EXIT_ERROR;
		}
		console.error(`timed out waiting for ${target}`);
		return EXIT_TIMEOUT;
	}
	console.log(bool(flags, "json") ? JSON.stringify(event) : describeRunEvent(event));
	return exitCodeFor(event);
}

/** What `build wait` returns when its --timeout passes first, as timeout(1) does. */
const EXIT_TIMEOUT = 124;

/**
 * Everything the prompt needs about this task and this project.
 *
 * One function because there were two copies of it — `build next` and the loop
 * — and they had to stay byte-identical for `build next` to be worth anything:
 * its whole job is showing what the loop would send. They already drifted once
 * in a way no test could see, because only the printed copy was ever rendered
 * by a test.
 */
function assignmentOptions(env: Env, task: Task): PromptOptions {
	return {
		mode: "standalone",
		lastFailure: env.store.run.last_failure,
		rejections: task.rejections,
		attempts: task.attempts,
		maxAttempts: env.config.verify.max_attempts,
		maxFiles: fileBudgetOf(task, env.config.atomic.max_files),
		maxChildren: env.config.plan.max_children,
		researchBudget: researchBudgetOf(task, env.config.plan.research_budget),
		lookBudget: env.config.plan.look_budget,
		maxDepth: env.config.plan.max_depth,
		memoryFile: env.config.plan.memory_file,
		buildCommand: env.config.verify.build_command,
		workerCheck: env.config.verify.worker_check,
		workerTools: env.config.project.worker_tools,
		interruptedThinking: task.interrupted_thinking,
		carriedWork: env.store.run.carried === task.id,
		committedWork: hasCommittedWork(env.store, task),
		testCommand: env.config.verify.test_command,
		deployCommand: env.config.deploy.command,
	};
}

function commandNext(env: Env, flags: Flags): number {
	const task = nextReady(env.store);
	if (!task) return EXIT_EMPTY;
	if (bool(flags, "id")) {
		console.log(task.id);
		return EXIT_OK;
	}
	console.log(
		renderAssignmentPrompt(env.store, task, assignmentOptions(env, task)),
	);
	return EXIT_OK;
}

async function commandStart(env: Env, flags: Flags): Promise<number> {
	const task = nextReady(env.store);
	if (!task) return EXIT_EMPTY;
	markDoing(env.store, task, await headCommit(env.cwd));
	saveStore(env.storeFile, env.store);
	return commandNext(env, flags);
}

function commandAdd(env: Env, flags: Flags): number {
	const [id, ...titleParts] = flags.positional;
	if (!id || titleParts.length === 0) {
		console.error("usage: build add <id> <title...>");
		return EXIT_ERROR;
	}
	if (findTask(env.store, id)) {
		console.error(`task ${id} already exists`);
		return EXIT_ERROR;
	}
	const levelRaw = str(flags, "level", "act").trim().toLowerCase();
	if (levelRaw !== "act" && levelRaw !== "plan") {
		console.error(`--level must be act or plan (got ${levelRaw})`);
		return EXIT_ERROR;
	}
	const kindRaw = str(flags, "kind", "code").trim().toLowerCase();
	if (kindRaw !== "code" && kindRaw !== "docs" && kindRaw !== "research") {
		console.error(`--kind must be code, docs or research (got ${kindRaw})`);
		return EXIT_ERROR;
	}

	const task = createTask(env.store, {
		id,
		title: titleParts.join(" "),
		detail: str(flags, "detail") || undefined,
		level: levelRaw === "plan" ? "plan" : undefined,
		kind: levelRaw === "act" ? kindRaw : undefined,
		category: str(flags, "category") || undefined,
		urgency: str(flags, "urgency") || undefined,
		max_files: Number(str(flags, "max-files", "0")) || undefined,
	});

	const parent = str(flags, "parent");
	if (parent) {
		const owner = findTask(env.store, parent);
		if (!owner) {
			console.error(`no such parent: ${parent}`);
			return EXIT_ERROR;
		}
		// An item gaining a child becomes a container, so naming a parent is enough
		// — no need to declare its level first. Only an explicit `level = "task"`
		// is refused, because that is a contradiction someone wrote on purpose.
		const allowed = allowedChildLevels(effectiveLevel(owner, env.store.tasks));
		if (owner.level === "act") {
			console.error(`${parent} is declared an act and cannot own children; make it a plan first`);
			return EXIT_ERROR;
		}
		if (allowed.length && !allowed.includes(levelRaw)) {
			console.error(`a ${effectiveLevel(owner, env.store.tasks)} may only spawn ${allowed.join(" or ")} (got ${levelRaw})`);
			return EXIT_ERROR;
		}
		// The allowance is inherited, never refreshed: a planner that has spent its
		// research rounds cannot get more by spawning a sub-planner to keep reading.
		if (levelRaw === "plan") {
			task.research_budget = researchBudgetOf(owner, env.config.plan.research_budget);
		}
		task.parent = parent;
		// Order is priority order, so children belong beside their parent rather
		// than behind every unrelated plan already in the queue.
		insertChildren(env.store, parent, [task]);
	} else {
		env.store.tasks.push(task);
	}

	rollup(env.store);
	saveStore(env.storeFile, env.store);
	console.log(`added ${id}${parent ? ` under ${parent}` : ""} [${levelRaw === "plan" ? "plan" : kindRaw}]`);
	return EXIT_OK;
}

function commandDone(env: Env, flags: Flags): number {
	const [id, ...summary] = flags.positional;
	const task = id ? findTask(env.store, id) : undefined;
	if (!task) {
		console.error(`no such task: ${id ?? "(missing id)"}`);
		return EXIT_ERROR;
	}
	markDone(env.store, task, summary.join(" ") || "Marked done manually.");
	saveStore(env.storeFile, env.store);
	console.log(`${id} done`);
	return EXIT_OK;
}

function commandBlock(env: Env, flags: Flags): number {
	const [id, ...reason] = flags.positional;
	const task = id ? findTask(env.store, id) : undefined;
	if (!task) {
		console.error(`no such task: ${id ?? "(missing id)"}`);
		return EXIT_ERROR;
	}
	markBlocked(env.store, task, reason.join(" ") || "Blocked manually.");
	saveStore(env.storeFile, env.store);
	console.log(`${id} blocked`);
	return EXIT_OK;
}

function commandReset(env: Env, flags: Flags): number {
	const [id] = flags.positional;
	const task = id ? findTask(env.store, id) : undefined;
	if (!task) {
		console.error(`no such task: ${id ?? "(missing id)"}`);
		return EXIT_ERROR;
	}
	task.status = "todo";
	task.attempts = 0;
	task.reason = undefined;
	task.done_at = undefined;
	task.summary = undefined;
	// "Clear attempts" has to mean the history too, or a reset task carries three
	// rejections into a prompt that says it is on attempt one.
	task.rejections = undefined;
	env.store.run.last_failure = "";
	saveStore(env.storeFile, env.store);
	console.log(`${id} reset`);
	return EXIT_OK;
}

async function commandVerify(env: Env, flags: Flags): Promise<number> {
	const id = flags.positional[0] ?? env.store.run.current;
	const task = id ? findTask(env.store, id) : nextReady(env.store);
	if (!task) {
		console.error("no task to verify");
		return EXIT_ERROR;
	}
	const verdict = await verifyTask(env, task);
	console.log(JSON.stringify(verdict, null, 2));
	return verdict.pass ? EXIT_OK : EXIT_REJECTED;
}

async function commandComplete(env: Env, flags: Flags): Promise<number> {
	const [maybeId, ...summaryParts] = flags.positional;
	const id = maybeId ?? env.store.run.current;
	const found = id ? findTask(env.store, id) : undefined;
	if (!found) {
		console.error(`no such task: ${id ?? "(missing id)"}`);
		return EXIT_ERROR;
	}

	const verdict = await verifyTask(env, found);
	// Checking a plan reloads the store, so the row to change is the reloaded one.
	const task = findTask(env.store, found.id) ?? found;
	if (verdict.pass && assignmentFor(task) === "plan" && !(verdict as PlanVerdict).finished) {
		// As in `run`: a round that added work sends the plan back to be asked
		// again once that work has landed. Only a round that adds nothing closes it.
		if ((verdict as PlanVerdict).spentResearch) {
			task.research_budget = Math.max(0, researchBudgetOf(task, env.config.plan.research_budget) - 1);
		}
		task.status = "todo";
		task.attempts = 0;
		task.rejections = undefined;
		if (env.store.run.current === task.id) env.store.run.current = "";
		env.store.run.last_failure = "";
		saveStore(env.storeFile, env.store);
		await checkpoint(env, task, summaryParts.join(" ") || verdict.reason);
		console.log(`${task.id} planned: ${verdict.reason}`);
		return EXIT_OK;
	}
	if (verdict.pass) {
		markDone(env.store, task, summaryParts.join(" ") || "Verified complete.");
		saveStore(env.storeFile, env.store);
		await checkpoint(env, task, summaryParts.join(" ") || verdict.reason);
		console.log(`${task.id} verified and closed`);
		return EXIT_OK;
	}

	const attempts = recordFailure(env.store, task, verdict.reason);
	if (attempts >= env.config.verify.max_attempts) {
		markBlocked(env.store, task, `Blocked after ${attempts} attempts: ${verdict.reason}`);
		saveStore(env.storeFile, env.store);
		console.error(`${task.id} blocked after ${attempts} attempts: ${verdict.reason}`);
		return EXIT_ERROR;
	}
	saveStore(env.storeFile, env.store);
	console.error(`${task.id} rejected (attempt ${attempts}): ${verdict.reason}`);
	return EXIT_REJECTED;
}

/** Subject stays short and scannable; the verdict, which can run to a paragraph, goes in the body. */
async function checkpoint(env: Env, task: Task, body: string): Promise<void> {
	// A strictness ladder: "off" commits nothing, "commit" commits, and
	// "require-clean" commits *and* refuses to start dirty. Anything but "off"
	// therefore commits here.
	if (env.config.loop.checkpoint === "off") return;
	if (!(await isGitRepo(env.cwd))) return;
	const subject = `${env.config.loop.commit_prefix}(${task.id}): ${task.title}`;
	const message = body.trim() ? `${subject}\n\n${body.trim()}` : subject;
	if (await commitAll(env.cwd, message)) console.log(`committed: ${subject}`);
}

async function commandCheckpoint(env: Env, flags: Flags): Promise<number> {
	const message = flags.positional.join(" ") || "build checkpoint";
	if (!(await isGitRepo(env.cwd))) {
		console.error("not a git repository");
		return EXIT_ERROR;
	}
	console.log((await commitAll(env.cwd, message)) ? `committed: ${message}` : "nothing to commit");
	return EXIT_OK;
}

/** A worker that cannot do the task as written says so rather than guessing. */
/** What to do with the working tree of an attempt that did not pass. */
export type TreeDisposition = "carry" | "preserve" | "revert";

/**
 * A verifier rejection and a timeout are not the same event, and the tree they
 * leave behind should not be treated the same way.
 *
 * A rejection is a judgement that the work is wrong; building the retry on top
 * of it builds on a mistake, so it goes. A timeout is a judgement about nothing
 * — the model was still typing — and run 13 proved what discarding it costs:
 * iterations 12 and 13 were killed while BandSliders.kt was written and
 * compiling, `git reset --hard` deleted it, and the next attempt paid to write
 * it again from nothing.
 *
 * "preserve" is the same decision one attempt later. On the last attempt there
 * is no retry to carry the tree into, but reverting would still throw away
 * every attempt's work at the moment a human is about to be handed the problem;
 * committing it keeps both the work and a clean tree, which is what a promoted
 * plan needs — its round is rejected if the diff is not empty.
 *
 * A planning round is excluded throughout: its output is queue entries, not
 * files, and a truncated round's items are judged on their own terms.
 */
export function treeDisposition(options: {
	timedOut: boolean;
	planning: boolean;
	attempts: number;
	maxAttempts: number;
}): TreeDisposition {
	if (!options.timedOut || options.planning) return "revert";
	return options.attempts < options.maxAttempts ? "carry" : "preserve";
}

export function findBlockMarker(output: string): string | undefined {
	const matches = [...output.matchAll(/^\s*(?:\*\*)?BLOCKED(?:\*\*)?:\s*(.+)$/gim)];
	const last = matches.at(-1);
	return last ? last[1].trim() : undefined;
}

interface PiRun {
	code: number;
	/** What the worker said, assembled from its assistant messages. */
	output: string;
	/** The worker was killed for overrunning loop.worker_timeout_ms. */
	timedOut?: boolean;
	/**
	 * The reasoning of the message that was still being generated at the kill.
	 *
	 * Captured from the live event stream rather than the session file, because
	 * a message that never ends never gets written to one. Empty for a worker
	 * that exited normally — there is nothing there worth carrying.
	 */
	thinking?: string;
	/** What the session did, for the log and for the reason a rejection carries. */
	telemetry: RunTelemetry;
}

/**
 * The pi invocation for one task, and a label for the model it will use.
 *
 * The label exists so a dry run says which model the real run would pick.
 * Getting that wrong is otherwise invisible until the tokens are spent.
 *
 * `--approve` is what makes the project's own `.pi/settings.json` load at all.
 * pi only asks about project trust interactively, and print mode never asks, so
 * without the flag it falls back to `defaultProjectTrust` — `ask` by default,
 * which *silently* skips the file. That matters most for a small local window,
 * where `reserveTokens` and `keepRecentTokens` have to be resized or compaction
 * can retain more than its own trigger threshold and fire forever. pi parses
 * the file either way and will warn about bad JSON in it, so a clean start is
 * not evidence the settings applied. Verified on pi 0.85.1: `pi -p` reported
 * the global thinking level, `pi -p --approve` the project's.
 *
 * The trust this grants is project-local files in a repo the loop is already
 * running the test and build commands from, so it widens nothing that the
 * checkpoint and verify config had not already conceded.
 *
 * `--mode json` turns stdout into one event per line instead of the handful of
 * lines text mode prints. The driver was blind without it: it could see that a
 * worker had overrun its budget but not what it had been doing, which is the
 * one question ten killed sessions in run 13 all raised. See src/events.ts.
 */
export function workerArgs(config: Config, prompt: string): { args: string[]; model: string } {
	// [project].packages replaces pi's global extension discovery with exactly
	// this project's tools: --no-extensions turns discovery off, and explicit -e
	// paths still load. Order matters to nobody but the reader; the flags go
	// before "--" because everything after it is the prompt.
	const packages = config.project.packages.flatMap((entry) => ["-e", entry]);
	const isolation = packages.length ? ["--no-extensions", ...packages] : [];
	// An ollama tag like `qwen3.8-27b:52k` round-trips through --model: pi reads
	// a trailing `:suffix` as a thinking level only when it names one.
	const base = ["-p", "--approve", "--mode", "json"];
	if (inheritsWorker(config)) return { args: [...base, ...isolation, "--", prompt], model: "inherited from pi" };
	const { provider, model } = splitModelRef(config.models.worker);
	return {
		args: [...base, "--provider", provider, "--model", model, ...isolation, "--", prompt],
		model: `${provider}/${model}`,
	};
}

function runPi(env: Env, prompt: string, dryRun: boolean, budgetMs = 0): Promise<PiRun> {
	const { args, model } = workerArgs(env.config, prompt);
	if (dryRun) {
		console.log(`--- would run pi (${model}) with prompt ---\n${prompt}\n--- end prompt ---`);
		return Promise.resolve({ code: 0, output: "", telemetry: emptyTelemetry() });
	}
	return new Promise((resolve) => {
		// stdin must be closed: pi's print mode waits for EOF before it runs the
		// prompt, so an inherited pipe makes it hang with the model loaded and idle.
		// stdout is piped so the event stream can be read, and rendered back out
		// a line at a time so the run still streams to whoever is watching.
		// Tell the extension which side of the loop it is on. Both read the same
		// `loop.running` flag, so without this the session drives the loop too:
		// every task verified and committed twice, then a failed attempt to
		// replace a print mode session.
		const budget = budgetMs;
		// Start every session with an empty evidence file. Without the truncate a
		// rejected attempt's install output would still be sitting there when the
		// retry is judged, and the retry would be credited with work it did not do.
		try {
			fs.writeFileSync(env.evidenceFile, "");
		} catch {
			// Nothing to record into is the same as a worker that called no tools.
		}
		const child = spawn("pi", args, {
			cwd: env.cwd,
			stdio: ["ignore", "pipe", "inherit"],
			env: childEnv(env.config, { BUILD_DRIVER: "shell", BUILD_EVIDENCE_FILE: env.evidenceFile }),
		});
		const monitor = new SessionMonitor({ onLine: (line) => process.stdout.write(`${line}\n`) });
		// setEncoding, not chunk.toString(): a chunk boundary can fall inside a
		// multi-byte character, and half a character in the middle of a JSON line
		// is an event silently lost.
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => monitor.feed(chunk));
		child.on("error", (error) => {
			console.error(`failed to launch pi: ${error.message}`);
			resolve({ code: 127, output: monitor.text, telemetry: monitor.telemetry });
		});
		// Kill an overrunning worker rather than letting one lost session spend the
		// night. SIGTERM first so pi can wind down; SIGKILL if it will not.
		let timedOut = false;
		const timer = budget
			? setTimeout(() => {
					timedOut = true;
					// Read the telemetry *before* the kill, while the stuck tool is
					// still stuck: this is the moment the question "doing what?" has an
					// answer, and it is gone a second later.
					const doing = describeTelemetry(monitor.telemetry);
					console.error(`worker exceeded its ${budget}ms budget; stopping it${doing ? ` — ${doing}` : ""}`);
					child.kill("SIGTERM");
					setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
				}, budget)
			: undefined;

		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			monitor.end();
			// Reported as a failure, not as output: a half-written session that got
			// cut off must not reach the verifier looking like finished work.
			resolve({
				code: timedOut ? EXIT_ERROR : (code ?? EXIT_ERROR),
				output: monitor.text,
				timedOut,
				// Only from a kill. After a clean exit the monitor's buffer is
				// empty anyway, because the last message ended; reading it here
				// keeps that a fact about the data rather than a coincidence.
				thinking: timedOut ? monitor.thinking : "",
				telemetry: monitor.telemetry,
			});
		});
	});
}

async function commandRun(env: Env, flags: Flags): Promise<number> {
	const dryRun = bool(flags, "dry-run");
	const maxIterations = Number(str(flags, "max", String(env.config.loop.max_iterations))) || 1;
	// Every line from here to teardown carries the time it was written. The
	// gaps between the worker's own tool lines are what say where a session
	// went, and until now nothing in the log could be subtracted from anything.
	const unstamp = stampConsole();
	try {
		return await timedRun(env, flags, dryRun, maxIterations);
	} finally {
		unstamp();
	}
}

/** True when the queue file says the run should stop. An unreadable file says nothing. */
export function stopRequested(storeFile: string): boolean {
	// loadStore reads a missing file as an empty queue, which is "not running".
	if (!fs.existsSync(storeFile)) return false;
	try {
		return !loadStore(storeFile).run.running;
	} catch {
		return false;
	}
}

async function timedRun(env: Env, flags: Flags, dryRun: boolean, maxIterations: number): Promise<number> {
	const runStarted = Date.now();

	// A dry run walks the queue in memory and writes nothing. Marking every task
	// done — or committing whatever happens to be in the tree — is not what
	// "print the prompts instead of calling a model" should mean.
	//
	// A save must not undo `build stop`. The run holds the queue in memory for
	// the length of a verification, minutes, and `build stop` writes
	// running = false to the file meanwhile; saving the in-memory copy over it
	// put running = true back, so the run went on to the next task as if never
	// asked (cadweb, 2026-12-06). Once the run is under way, a stop on disk wins.
	let underWay = false;
	const persist = (): void => {
		if (dryRun) return;
		if (underWay && env.store.run.running && stopRequested(env.storeFile)) env.store.run.running = false;
		saveStore(env.storeFile, env.store);
	};
	const refresh = (): void => {
		if (!dryRun) env.store = loadStore(env.storeFile);
	};

	// Say what the sessions inherit. A run whose tooling looks in the wrong
	// place is diagnosed from this log hours later, and "which environment was
	// that started with" is otherwise unanswerable — the shell that launched it
	// is long gone. Names only: the values are in the file, and a log gets
	// pasted places a token should not go.
	const declaredEnv = Object.keys(env.config.env);
	if (declaredEnv.length) console.log(`[build] env: ${declaredEnv.join(", ")} (from ${DEFAULT_CONFIG_FILE})`);
	const ignoredEnv = reservedEnv(env.config);
	if (ignoredEnv.length) {
		console.error(`[build] ignoring ${ignoredEnv.join(", ")} from [env]: the driver sets it for every child itself`);
	}

	// [project].setup_command: infrastructure the workers should find already
	// present — an emulator booted, a container warmed — paid for once here
	// instead of once per session by a model that cannot afford it. Failing to
	// set up is failing the run: every task after it would inherit the gap.
	if (!dryRun && env.config.project.setup_command) {
		const setup = await runCommand(env.cwd, env.config.project.setup_command, 0, 16 * 1024, childEnv(env.config));
		if (!setup.ok) {
			console.error(`setup_command failed (exit ${setup.code}):\n${setup.output}`);
			return EXIT_ERROR;
		}
		console.log(`[build] setup: ${env.config.project.setup_command}`);
	}

	env.store.run.running = true;
	env.store.run.iterations = 0;
	// The first run with split checks takes the tree it starts on as green: the
	// full check has to have somewhere to bisect from.
	if (!dryRun && splitChecks(env) && !env.store.run.verified_commit) {
		env.store.run.verified_commit = await headCommit(env.cwd);
	}
	persist();
	underWay = true;
	runEnd = "";
	note(env, { type: "run-started" });

	let code = EXIT_ERROR;
	try {
		code = await runLoop(env, flags, dryRun, maxIterations, persist, refresh);
		return code;
	} catch (error) {
		runEnd = `the driver threw: ${(error as Error).message}`;
		throw error;
	} finally {
		note(env, { type: "run-finished", code, reason: runEnd || undefined });
		console.log(`[build] run finished after ${formatDuration(Date.now() - runStarted)} (started ${clockTime(runStarted)})`);
		// Teardown runs on every exit — clean, error, or thrown — and its own
		// failure is only reported. The kill-the-driver habit means orphaned
		// infrastructure is the common case, not the odd one.
		if (!dryRun && env.config.project.teardown_command) {
			const teardown = await runCommand(env.cwd, env.config.project.teardown_command, 0, 16 * 1024, childEnv(env.config));
			if (!teardown.ok) console.error(`teardown_command failed (exit ${teardown.code}), continuing:\n${teardown.output}`);
		}
	}
}

/** One cheap call to a model; true when it answered. */
async function probeModel(env: Env, ref: string): Promise<boolean> {
	try {
		await completerFor(ref, env.config)({ system: "Reply with the single word ok.", user: "ok?" });
		return true;
	} catch {
		return false;
	}
}

/**
 * Put a task back as `todo` with its attempts untouched: a provider refused a
 * call, and nothing about the task was judged.
 *
 * Whatever the worker wrote stays in the tree for the retry, as a timeout's
 * does, so require-clean does not turn the wait into a halt.
 */
async function putBackUnjudged(env: Env, taskId: string, persist: () => void): Promise<void> {
	const task = findTask(env.store, taskId);
	if (task) task.status = "todo";
	if (env.store.run.current === taskId) env.store.run.current = "";
	// Only a tree with work in it is carried: the retry's prompt says it is
	// picking up unfinished work, which a session refused on its first call is not.
	const dirty = !(await isTreeClean(env.cwd, queueExcludes(env)));
	env.store.run.carried = dirty ? taskId : "";
	persist();
}

/** Wait out a provider outage under the run's configured limits. */
function waitOutage(env: Env, who: string, since: number, probe: () => Promise<boolean>): Promise<WaitOutcome> {
	if (env.config.loop.outage_max_wait_ms <= 0) return Promise.resolve("gave-up");
	return waitForProvider({
		label: who,
		retryMs: env.config.loop.outage_retry_ms,
		maxWaitMs: env.config.loop.outage_max_wait_ms,
		since,
		probe,
		// Read, not refresh(): the caller may hold rows of the in-memory store.
		stillRunning: () => loadStore(env.storeFile).run.running,
		log: (line) => console.error(line),
	});
}

/** The run's exit once an outage wait ends any way but "back". */
function endOutage(env: Env, outcome: WaitOutcome, who: string, persist: () => void): number {
	if (outcome === "stopped") {
		console.log("loop stopped");
		return ending(EXIT_OK, "stopped on request");
	}
	env.store.run.running = false;
	persist();
	console.error(
		`halting: the ${who} has refused calls for ${formatDuration(env.config.loop.outage_max_wait_ms)}; ` +
			"the task is still todo with its attempts untouched, so start the run again once the provider answers",
	);
	return ending(EXIT_ERROR, `halted: the ${who} has refused calls for ${formatDuration(env.config.loop.outage_max_wait_ms)}`);
}

/** What the disk check has to say when a disk is too full to work on, else undefined. */
function diskShortage(env: Env): string | undefined {
	const short = shortDisk(diskPaths(env.cwd), env.config.loop.min_free_disk_mb);
	return short && `${short.path} has ${short.freeMb} MB free, under loop.min_free_disk_mb = ${env.config.loop.min_free_disk_mb}`;
}

/** Wait for room on the disk. Undefined to carry on; an exit code when the run has to end. */
async function waitForDisk(env: Env, shortage: string, persist: () => void, refresh?: () => void): Promise<number | undefined> {
	console.error(`⏸ the disk is too full to work on: ${shortage}; nothing is judged until there is room`);
	const outcome = await waitOutage(env, "disk", Date.now(), async () => !diskShortage(env));
	refresh?.();
	if (outcome === "back") {
		console.error("▶ the disk has room again");
		return undefined;
	}
	if (outcome === "stopped") {
		console.log("loop stopped");
		return ending(EXIT_OK, "stopped on request");
	}
	env.store.run.running = false;
	persist();
	console.error(`halting: ${diskShortage(env) ?? shortage}; no attempt was spent, so free some space and start the run again`);
	return ending(EXIT_ERROR, `halted: the disk is too full: ${shortage}`);
}

/**
 * Why the run in progress ended, for the run-finished event. Set by the return
 * that ends it; module state because the run is one per process.
 */
let runEnd = "";

function ending(code: number, why: string): number {
	runEnd = why;
	return code;
}

/** Whether `verify.suites` splits the checks into per-task suites and a full check at checkpoints. */
function splitChecks(env: Env): boolean {
	const verify = env.config.verify;
	return verify.enabled && verify.suites.length > 0 && !!(verify.build_command.trim() || verify.test_command.trim());
}

/** The full build and test commands, stopping at the first that fails. */
async function runFullCheck(env: Env): Promise<CommandRun[]> {
	const runs: CommandRun[] = [];
	const maxBytes = Math.max(1000, Math.floor(env.config.verify.max_evidence_bytes / 2));
	for (const command of [env.config.verify.build_command, env.config.verify.test_command]) {
		if (!command.trim()) continue;
		const result = await runCommand(env.cwd, command, env.config.verify.timeout_ms, maxBytes, childEnv(env.config));
		runs.push(result);
		if (!result.ok) break;
	}
	return runs;
}

/**
 * The full check, at a checkpoint: every `full_every` acts, and before a run
 * ends. Undefined to carry on; an exit code when the run has to end.
 *
 * A failure is run once more before anything is undone, since a flaky test
 * should not cost several tasks' work.
 */
async function fullCheckpoint(env: Env, persist: () => void, why: string): Promise<number | undefined> {
	if (!splitChecks(env) || !(env.store.run.unchecked ?? 0)) return undefined;
	const head = await headCommit(env.cwd);
	console.log(`[build] full check (${why}) at ${head.slice(0, 7)}, ${env.store.run.unchecked} act(s) since the last one`);
	const started = Date.now();
	let failed = failedRun(await runFullCheck(env));
	if (failed) {
		console.error(`  the full check failed (${failed.command}); running it once more to rule out a flaky test`);
		failed = failedRun(await runFullCheck(env));
	}
	// A check that failed for want of disk says nothing about the commits, and
	// what follows would undo them.
	for (let shortage = failed && diskShortage(env); shortage; shortage = failed && diskShortage(env)) {
		const code = await waitForDisk(env, shortage, persist);
		if (code !== undefined) return code;
		failed = failedRun(await runFullCheck(env));
	}
	if (!failed) {
		env.store.run.verified_commit = head;
		env.store.run.unchecked = 0;
		persist();
		console.log(`✓ full check passed in ${formatDuration(Date.now() - started)}`);
		note(env, { type: "check-passed", reason: `the full check passed at ${head.slice(0, 7)} (${why})` });
		return undefined;
	}
	return undoBreakingTask(env, persist, head, failed);
}

/**
 * Find the commit that broke the full check, reject its task, and undo it and
 * everything after it. The task goes back in the queue with the failing output
 * as its rejection; the acts after it are redone on the tree it left.
 */
async function undoBreakingTask(env: Env, persist: () => void, head: string, failed: CommandRun): Promise<number | undefined> {
	const base = env.store.run.verified_commit ?? "";
	const commits = await commitsSince(env.cwd, base);
	if (!commits.length || commits.at(-1) !== head) {
		return haltOnCheck(env, persist, `the full check fails at ${head.slice(0, 7)} and there is no green commit to bisect from`, failed);
	}
	if (!(await isTreeClean(env.cwd, queueExcludes(env)))) {
		return haltOnCheck(env, persist, "the full check failed and the working tree has changes the loop did not make", failed);
	}
	// Only a commit that changed something besides the queue can have broken
	// the check. A planning round's commit cannot, and on 2026-12-09 a flaky
	// test pinned one anyway: ten commits were undone for a round that had
	// written nothing but queue entries.
	const work: number[] = [];
	for (let i = 0; i < commits.length; i++) {
		if ((await filesOfCommit(env.cwd, commits[i], queueExcludes(env))).length) work.push(i);
	}
	if (!work.length) {
		return haltOnCheck(
			env,
			persist,
			`the full check fails at ${head.slice(0, 7)}, but nothing since the last green check changed more than the queue, so a flaky test or a change outside the loop broke it`,
			failed,
		);
	}
	// Read before any checkout rewrites the queue file under it.
	const stop = !env.store.run.running || stopRequested(env.storeFile);
	const index = work[await bisectCommits(env, work.map((i) => commits[i]))];
	const culprit = commits[index];
	const parent = index > 0 ? commits[index - 1] : base;
	const subject = await commitSubject(env.cwd, culprit);
	const taskId = taskOfSubject(subject, env.config.loop.commit_prefix);
	if (!taskId) {
		return haltOnCheck(env, persist, `the full check first fails at ${culprit.slice(0, 7)} ("${subject}"), which no loop task made`, failed);
	}
	const undone = await Promise.all(commits.slice(index).map((commit) => commitSubject(env.cwd, commit)));
	const run = { ...env.store.run };
	await resetHard(env.cwd, parent);
	env.store = loadStore(env.storeFile);
	env.store.run = { ...run, running: run.running && !stop, current: "", carried: "", base_commit: parent, verified_commit: parent, unchecked: 0 };
	// The reset put back the committed run state, which a persist() would read
	// as a stop when it says running = false; write the live state over it.
	saveStore(env.storeFile, env.store);
	// The undone work may be live; put back what the branch now holds.
	await deployAccepted(env, () => saveStore(env.storeFile, env.store));
	const task = findTask(env.store, taskId);
	if (!task) return haltOnCheck(env, persist, `the full check first fails at ${culprit.slice(0, 7)}, and its task ${taskId} is not in the queue it left`, failed);

	const reason =
		`The full check failed once this task landed, found by bisecting the ${commits.length} commit(s) since the last green check, ` +
		`so it and the ${undone.length - 1} commit(s) after it were undone. ${failed.command} exited ${failed.code}:\n${failed.output}`;
	const attempts = recordFailure(env.store, task, reason);
	console.error(`✗ ${taskId} broke the full check; undid ${undone.length} commit(s) back to ${parent.slice(0, 7)}:\n  ${undone.join("\n  ")}`);
	note(env, { type: "task-rejected", task: taskId, attempts, reason });
	if (attempts >= env.config.verify.max_attempts) {
		markBlocked(env.store, task, `Blocked after ${attempts} attempts: ${reason}`);
		env.store.run.running = false;
		persist();
		note(env, { type: "task-blocked", task: taskId, attempts, reason });
		return ending(EXIT_ERROR, `halted: ${taskId} was rejected ${attempts} times; last: it broke the full check`);
	}
	persist();
	return undefined;
}

/**
 * Run `[deploy] command` when what changed since the last deploy reaches the
 * running service.
 *
 * Measured from the commit that is live rather than from the act just accepted,
 * so a deploy that failed is tried again after the next act, and work a full
 * check undid is taken off the service. A failure is reported and does not end
 * the run: the work is right, and the service still runs what it did.
 */
async function deployAccepted(env: Env, persist: () => void): Promise<void> {
	const { command, paths, timeout_ms } = env.config.deploy;
	if (!command || !(await isGitRepo(env.cwd))) return;
	const head = await headCommit(env.cwd);
	const live = env.store.run.deployed_commit ?? "";
	if (!head || live === head) return;
	if (live && !deployDue(paths, await changedFiles(env.cwd, live, queueExcludes(env)))) return;
	const started = Date.now();
	console.log(`[build] deploying ${head.slice(0, 7)}`);
	// BUILD_DRIVER marks a worker's session; a deploy script may refuse one.
	const result = await runCommand(env.cwd, command, timeout_ms, 4000, childEnv(env.config, { BUILD_DRIVER: "" }));
	if (!result.ok) {
		console.error(`✗ the deploy of ${head.slice(0, 7)} failed (exit ${result.code}); trying again after the next accepted act:\n${result.output}`);
		note(env, { type: "deploy-failed", reason: `${head.slice(0, 7)}: ${command} exited ${result.code}` });
		return;
	}
	env.store.run.deployed_commit = head;
	persist();
	console.log(`✓ deployed ${head.slice(0, 7)} in ${formatDuration(Date.now() - started)}`);
	note(env, { type: "deployed", reason: head.slice(0, 7) });
}

/**
 * Which of `commits` (oldest first, the last known to fail) first fails the
 * full check. The last is never run: only queue commits can follow it, so its
 * tree is the one that just failed.
 */
async function bisectCommits(env: Env, commits: string[]): Promise<number> {
	if (commits.length === 1) return 0;
	const branch = (await currentBranch(env.cwd)) || (commits.at(-1) ?? "");
	console.error(`  bisecting the ${commits.length} commit(s) since the last green check`);
	try {
		return await firstFailing(commits.length, async (index) => {
			// Forced: the only local changes are the loop's own files, which the
			// caller rewrites from memory once the search is over.
			if (!(await checkout(env.cwd, commits[index], true))) throw new Error(`could not check out ${commits[index]}`);
			const fails = !!failedRun(await runFullCheck(env));
			console.error(`  ${commits[index].slice(0, 7)} ${fails ? "fails" : "passes"}`);
			return fails;
		});
	} finally {
		await checkout(env.cwd, branch, true);
	}
}

function haltOnCheck(env: Env, persist: () => void, why: string, failed: CommandRun): number {
	env.store.run.running = false;
	persist();
	const reason = `${why}. ${failed.command} exited ${failed.code}:\n${failed.output}`;
	console.error(`halting: ${reason}`);
	note(env, { type: "check-failed", reason });
	return ending(EXIT_ERROR, `halted: ${why}`);
}

/** Tell a watcher (`build wait`) what just happened. */
function note(env: Env, event: Omit<RunEvent, "at" | "pid">): void {
	emitRunEvent(runEventsPath(env.cwd), event);
}

async function runLoop(
	env: Env,
	flags: Flags,
	dryRun: boolean,
	maxIterations: number,
	persist: () => void,
	refresh: () => void,
): Promise<number> {
	// When the current provider outage began, so a retry that meets the same
	// limit again keeps the one clock running rather than starting a fresh one.
	let outageSince: number | undefined;
	for (let iteration = 1; iteration <= maxIterations; iteration++) {
		refresh();
		if (!env.store.run.running) {
			if (!dryRun) {
				const code = await fullCheckpoint(env, persist, "the run is stopping");
				if (code !== undefined) return code;
			}
			console.log("loop stopped");
			return ending(EXIT_OK, "stopped on request");
		}

		// The notes tripwire: at most one maintenance act, queued before picking
		// so it competes for the next slot like any other work.
		if (!dryRun) {
			const queued = maintainNotes(
				env.store,
				env.cwd,
				env.config.plan.memory_file,
				env.config.plan.memory_share,
				env.config.plan.memory_window_tokens,
			);
			if (queued) {
				console.log(`[build] notes maintenance queued: ${queued.id} — ${queued.title}`);
				persist();
			}
		}

		const task = nextReady(env.store);
		if (!task) {
			// A full check that undoes a task puts it back in the queue, so the
			// queue is only empty once the check has passed.
			if (!dryRun) {
				const code = await fullCheckpoint(env, persist, "the queue is empty");
				if (code !== undefined) return code;
				if (nextReady(env.store)) continue;
			}
			env.store.run.running = false;
			persist();
			console.log(`queue empty after ${iteration - 1} iterations`);
			return ending(EXIT_OK, "queue empty");
		}

		// The gate exists to stop one task's leftovers being committed under the
		// next task's name. A tree the loop itself chose to keep, for the very
		// task about to run again, is not that: it is the retry's own unfinished
		// work, and refusing to start on it would turn the carry into a halt.
		const carried = env.store.run.carried === task.id;
		if (env.config.loop.checkpoint === "require-clean" && !carried && !(await isTreeClean(env.cwd, queueExcludes(env)))) {
			const dirty = await dirtyPaths(env.cwd, queueExcludes(env));
			const listed = dirty.slice(0, 10).join(", ") + (dirty.length > 10 ? `, and ${dirty.length - 10} more` : "");
			console.error(
				`working tree is dirty and checkpoint = require-clean; refusing to start a task.\n` +
					`  changed: ${listed}\n` +
					`  commit it if it is work worth keeping, \`git checkout -- .\` if it is not,\n` +
					`  or set loop.checkpoint = "commit" to let the loop sweep it into the next task's commit.`,
			);
			env.store.run.running = false;
			persist();
			return ending(EXIT_ERROR, "halted: the working tree is dirty and checkpoint = require-clean");
		}
		const noRoom = dryRun ? undefined : diskShortage(env);
		if (noRoom) {
			const code = await waitForDisk(env, noRoom, persist, refresh);
			if (code !== undefined) return code;
			iteration--;
			continue;
		}
		if (carried) console.error(`  carrying forward ${task.id}'s unfinished work from the previous attempt`);

		markDoing(env.store, task, await headCommit(env.cwd));
		env.store.run.iterations = iteration;
		persist();
		note(env, { type: "task-started", task: task.id });
		// A claim is about one session; one left by an earlier attempt must not
		// excuse this one's empty diff.
		clearClaim(claimFilePath(env.cwd));

		const prompt = renderAssignmentPrompt(env.store, task, assignmentOptions(env, task));

		const planning = assignmentFor(task) === "plan";
		const kind = planning ? "plan next steps for" : `${kindOf(task)}`;
		console.log(`\n=== [${iteration}/${maxIterations}] ${kind} — ${task.id}: ${task.title} ===`);
		const budgetMs = planning ? env.config.loop.plan_timeout_ms : env.config.loop.worker_timeout_ms;
		// Three clocks, because "the iteration took 31 minutes" is not an
		// actionable sentence. The worker's share is the one a bigger budget or
		// a faster model moves; the verifier's is a network call that a local
		// model would trade for VRAM; the rest is the build and the tests.
		const attemptStarted = Date.now();
		const result = await runPi(env, prompt, dryRun, budgetMs);
		const workerMs = Date.now() - attemptStarted;
		// Printed on every session, not only the ones that overran. A run's
		// budget overruns are only legible against what an ordinary session
		// costs, and run 13 recorded neither.
		const cost = describeTelemetry(result.telemetry);
		if (cost) console.log(`[build] session: ${cost}`);

		// A worker the provider turned away did no work to judge. Verifying it
		// would spend an attempt — three blocked the task and halted the run.
		const workerDown = dryRun ? undefined : workerOutage(result.telemetry);
		if (workerDown) {
			refresh();
			outageSince ??= Date.now();
			const who = `worker ${env.config.models.worker}`;
			const probe = inheritsWorker(env.config)
				? async () => true // the retried session is the probe
				: () => probeModel(env, env.config.models.worker);
			await putBackUnjudged(env, task.id, persist);
			console.error(`⏸ ${task.id} waits: the ${who} refused the call (${workerDown}); not counted as an attempt`);
			const outcome = await waitOutage(env, who, outageSince, probe);
			refresh();
			if (outcome !== "back") return endOutage(env, outcome, who, persist);
			console.error(`▶ ${who} answers again; retrying ${task.id}`);
			iteration--;
			continue;
		}
		if (result.code !== 0) console.error(`pi exited ${result.code}; verifying anyway`);

		refresh();
		const current = findTask(env.store, task.id);
		if (!current) continue;

		// A declared blocker is a claim about the task, not the diff, so it is
		// taken at face value rather than sent to the verifier.
		const blocker = findBlockMarker(result.output);
		// An attempt that failed on a full disk was not judged either, whatever
		// it says went wrong.
		const waitedForDisk = async (): Promise<{ code?: number } | undefined> => {
			const shortage = dryRun ? undefined : diskShortage(env);
			if (!shortage) return undefined;
			refresh();
			await putBackUnjudged(env, task.id, persist);
			console.error(`⏸ ${task.id} waits for disk space; not counted as an attempt`);
			return { code: await waitForDisk(env, shortage, persist, refresh) };
		};
		if (blocker) {
			const waited = await waitedForDisk();
			if (waited) {
				if (waited.code !== undefined) return waited.code;
				iteration--;
				continue;
			}
			markBlocked(env.store, current, blocker);
			persist();
			console.error(`⊘ ${current.id} blocked by the worker: ${blocker}`);
			note(env, { type: "task-blocked", task: current.id, reason: blocker });
			return ending(EXIT_ERROR, `halted: the worker blocked ${current.id}: ${blocker}`);
		}

		// A cut-off *act* is judged on the clock, not on its diff. Sending
		// half-finished work to the verifier wastes a verification to be told what
		// we already know, and a lucky pass would commit it.
		//
		// A cut-off *planning round* is judged on what it landed. Its check is
		// mechanical — no model, nothing leaving the machine — and under
		// re-entrancy a short round is not a broken one: the plan is asked again
		// with what landed in front of it, which is the whole design. Discarding
		// three well-ordered items to retry from zero under identical conditions
		// is how run 5 turned a productive round into a failed one.
		let judged = dryRun
			? { pass: true, reason: "dry run", finished: true }
			: !result.timedOut
				? await verifyTask(env, current)
				: planning
					? await timedOutRound(env, current, budgetMs)
					: { pass: false, reason: `Worker exceeded its ${budgetMs}ms budget${cost ? ` (${cost})` : ""}.` };
		// A verifier the provider turned away has not judged the work. Wait for
		// it and ask again, with the work still in the tree; only if the wait
		// ends otherwise is the task put back, its work carried, unjudged.
		for (let down = dryRun ? undefined : verifierOutage(judged); down; down = verifierOutage(judged)) {
			outageSince ??= Date.now();
			const who = `verifier ${env.config.models.verifier}`;
			console.error(`⏸ ${current.id}: the ${who} refused the call (${down}); waiting rather than rejecting`);
			const outcome = await waitOutage(env, who, outageSince, () => probeModel(env, env.config.models.verifier));
			if (outcome !== "back") {
				refresh();
				await putBackUnjudged(env, current.id, persist);
				return endOutage(env, outcome, who, persist);
			}
			console.error(`▶ ${who} answers again; verifying ${current.id}`);
			judged = await verifyTask(env, current);
		}
		outageSince = undefined;
		if (!judged.pass) {
			const waited = await waitedForDisk();
			if (waited) {
				if (waited.code !== undefined) return waited.code;
				iteration--;
				continue;
			}
		}

		// A rejection after a session that died on the output cap says so, or the
		// retry is handed the same prompt and makes the same mistake.
		const capNote = judged.pass ? undefined : outputCapNote(result.telemetry);
		const verdict = capNote ? { ...judged, reason: `${judged.reason}\n${capNote}` } : judged;
		// A timed-out act never reaches a verifier, so it has no verify phase to
		// report — undefined rather than a misleading zero.
		const verifyMs = result.timedOut && !planning ? undefined : Date.now() - attemptStarted - workerMs;
		const timing = `${formatDuration(Date.now() - attemptStarted)} (${describePhases([
			["worker", workerMs],
			["verify", verifyMs],
		])})`;
		// A planning round's check reloads the store to see the rows the worker
		// wrote, so anything held across that call now points at a discarded copy
		// of the queue. Re-find before mutating: every write from here down —
		// status, attempts, the research balance, the failure record — would
		// otherwise land on an orphan and be dropped by persist(). Accepting a
		// round left the plan `doing` forever, ending re-entrancy on its first
		// success; rejecting one never incremented attempts, so max_attempts
		// never tripped and the same round was retried to the iteration cap.
		const live = findTask(env.store, task.id) ?? current;

		if (verdict.pass) {
			const plan = planning ? (verdict as PlanVerdict) : undefined;
			if (plan?.spentResearch) {
				// Charged on the round that used it, not on the act itself: the
				// allowance is about how a *branch* is allowed to make progress.
				live.research_budget = Math.max(0, researchBudgetOf(live, env.config.plan.research_budget) - 1);
			}
			// A plan is not finished by a round succeeding. It goes back in the
			// queue and is asked again once this batch has landed — that revisit,
			// with the results readable on disk, is the entire point of the design.
			// Only a round that adds nothing closes it.
			if (planning && !plan?.finished) {
				live.status = "todo";
				live.attempts = 0;
				live.rejections = undefined;
				if (env.store.run.current === live.id) env.store.run.current = "";
				env.store.run.last_failure = "";
				persist();
				if (!dryRun) await checkpoint(env, live, verdict.reason);
				console.log(`✓ ${live.id} planned in ${timing} — ${verdict.reason}`);
				note(env, { type: "task-planned", task: live.id, reason: verdict.reason });
				continue;
			}

			markDone(env.store, live, verdict.reason);
			if (!planning && splitChecks(env)) env.store.run.unchecked = (env.store.run.unchecked ?? 0) + 1;
			persist();
			if (!dryRun) await checkpoint(env, live, live.summary ?? "");

			console.log(`✓ ${live.id} verified in ${timing}`);
			note(env, { type: "task-passed", task: live.id, reason: verdict.reason });
			const every = env.config.verify.full_every;
			if (!dryRun && every > 0 && (env.store.run.unchecked ?? 0) >= every) {
				const code = await fullCheckpoint(env, persist, `${every} acts since the last one`);
				if (code !== undefined) return code;
			}
			// After the full check when one was due, so what it undoes is never deployed.
			if (!dryRun) await deployAccepted(env, persist);
			continue;
		}

		const attempts = recordFailure(env.store, live, verdict.reason);
		console.error(`✗ ${live.id} rejected (attempt ${attempts}/${env.config.verify.max_attempts}) after ${timing}: ${verdict.reason}`);
		note(env, { type: "task-rejected", task: live.id, attempts, reason: verdict.reason });

		// A cut-off round that was *also* rejected on its merits leaves a half
		// batch that broke a rule. That is not salvage, so it goes — but only
		// here, on the rejection path: a cut-off round whose items pass the check
		// was accepted above and keeps them, because the plan will be asked again
		// with them in front of it. A round the check rejected without running out
		// of clock keeps its items too, since its retry prompt promises that.
		//
		// Under re-entrancy this must only discard what *this* round wrote. The
		// earlier rounds' children are all done — that is what made the plan ready
		// again — so the unfinished ones are exactly this round's, and dropping a
		// completed subtree would delete shipped work.
		if (result.timedOut && planning) {
			const dropped: string[] = [];
			for (const child of unfinishedChildren(live.id, env.store.tasks)) {
				dropped.push(...discardChildren(env.store, child.id));
				env.store.tasks = env.store.tasks.filter((row) => row.id !== child.id);
				dropped.push(child.id);
			}
			if (dropped.length) console.error(`  discarded ${dropped.length} item(s) from the truncated round`);
		}

		// An act that ran out of clock keeps its tree. Everything else loses it.
		//
		// The two are not the same event. A verifier rejection is a judgement that
		// the work is wrong, and starting the retry from it would build on a
		// mistake. A timeout is a judgement about nothing at all — the model was
		// still typing — and the code underneath is as likely to be right as
		// anything else the worker produced. Run 13 killed iterations 12 and 13
		// while BandSliders.kt was written and compiling; `git reset --hard`
		// deleted it, and the next attempt paid to write it again from nothing.
		//
		// Planning rounds are excluded because their edits are queue entries, not
		// files, and a truncated round's items are already handled above.
		const disposition = treeDisposition({
			timedOut: !!result.timedOut,
			planning,
			attempts,
			maxAttempts: env.config.verify.max_attempts,
		});
		if (!dryRun && env.config.loop.checkpoint !== "off") {
			if (disposition === "carry") {
				env.store.run.carried = live.id;
				live.interrupted_thinking = result.thinking?.trim() || undefined;
				console.error("  kept the working tree: the worker ran out of clock, not out of ideas");
			} else if (disposition === "preserve") {
				// Out of attempts, and still nothing but a clock to blame. Reverting
				// here would throw away every attempt's work at the exact moment a
				// human is about to be handed the problem, and committing it leaves
				// the tree clean for whatever the queue does next — a promoted plan
				// has to start from an empty diff.
				env.store.run.carried = "";
				live.interrupted_thinking = result.thinking?.trim() || undefined;
				const subject = `${env.config.loop.commit_prefix}(${live.id}): incomplete — out of time after ${attempts} attempts`;
				if (await commitAll(env.cwd, `${subject}\n\n${live.title}`)) {
					console.error(`  committed the unfinished work rather than discarding it: ${subject}`);
				}
			} else {
				env.store.run.carried = "";
				const base = env.store.run.attempt_commit ?? "";
				// The revert puts the committed queue file back, and with it
				// running = true: a `build stop` written during the attempt was
				// wiped, and the run went on to the retry (cadweb, 2026-12-09).
				const stop = stopRequested(env.storeFile);
				if (await revertTo(env.cwd, base)) console.error(`  reverted the working tree to ${base.slice(0, 7)}`);
				else console.error("  kept the working tree: the attempt made commits of its own, and the retry builds on them");
				if (stop) env.store.run.running = false;
				// The revert also put back the committed run state, which says
				// running = false whenever the last commit was made while a stop
				// was pending, and persist() reads a stop on disk as asked for: the
				// first rejection after such a restart ended the run (cadweb,
				// 2026-12-09). Write the live state over it at once.
				if (!dryRun) saveStore(env.storeFile, env.store);
			}
		}

		// A cut-off act is the strongest size signal there is, so record it here,
		// where `live` is the row the promote check below actually reads. Planning
		// rounds are exempt: a short round is not a broken one, timedOutRound()
		// already judges those on what they landed.
		if (result.timedOut && !planning) noteBudgetOverflow(env, live, budgetMs, cost);

		// Out of attempts. An oversized task becomes a plan; anything else blocks.
		//
		// Held until here rather than acted on at the first rejection, which is
		// how this was first written and is strictly worse. Run 12 rejected a
		// scaffold once, for a reason that had nothing to do with its size — the
		// task asked for evidence the verifier could not be shown — and because a
		// Gradle/Compose scaffold inherently touches twelve files, that single
		// rejection converted a nearly-right task into a plan with its other two
		// attempts unspent. Breaking a scaffold into pieces then makes it worse:
		// no piece of a scaffold builds on its own, so every child fails the gate
		// its parent would have passed.
		//
		// One rejection is ordinary. Three rejections on a task that is also
		// oversized is the signal — that is when retrying the same oversized
		// prompt has stopped being worth the tokens.
		if (attempts >= env.config.verify.max_attempts) {
			if (env.config.atomic.on_overflow === "promote" && live.overflowed && isPromotable(live)) {
				promoteToPlan(env.store, live, `Promoted to plan: ${live.overflow_reason ?? "over budget"}`);
				live.research_budget = researchBudgetOf(live, env.config.plan.research_budget);
				persist();
				console.error(`↑ ${live.id} promoted to plan — ${live.overflow_reason}; its next steps get decided next`);
				note(env, { type: "task-planned", task: live.id, reason: `promoted to plan: ${live.overflow_reason ?? "over budget"}` });
				continue;
			}
			markBlocked(env.store, live, `Blocked after ${attempts} attempts: ${verdict.reason}`);
			persist();
			console.error("halting: a task the worker cannot finish should not become an unbounded token burn");
			note(env, { type: "task-blocked", task: live.id, attempts, reason: verdict.reason });
			return ending(EXIT_ERROR, `halted: ${live.id} was rejected ${attempts} times; last: ${verdict.reason}`);
		}
		persist();
	}

	refresh();
	env.store.run.running = false;
	persist();
	console.error(`stopped after the ${maxIterations}-iteration cap`);
	return ending(EXIT_ERROR, `stopped after the ${maxIterations}-iteration cap`);
}

export async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	if (!command || command === "help" || command === "--help" || command === "-h") {
		console.log(USAGE);
		return EXIT_OK;
	}

	const flags = parseArgs(rest);
	// `build run --help` used to start a real fifty-iteration run: help was only
	// ever checked as a command, and as a flag it parsed to a boolean nobody
	// read. Discovered by accident, and it cost a queue reset.
	// `-h` is not a `--` flag, so it parses as a positional: check the raw
	// argument rather than the parsed one, or `build run -h` is a fifty-iteration
	// run with "-h" for a task id.
	if (bool(flags, "help") || rest[0] === "-h" || rest[0] === "help") {
		console.log(USAGE);
		return EXIT_OK;
	}
	const env = loadEnv(flags);

	switch (command) {
		case "init":
			return commandInit(env, flags);
		case "status":
			return commandStatus(env, flags);
		case "doctor":
			return commandDoctor(env, flags);
		case "stop":
			return commandStop(env);
		case "wait":
			return commandWait(env, flags);
		case "next":
			return commandNext(env, flags);
		case "start":
			return commandStart(env, flags);
		case "add":
			return commandAdd(env, flags);
		case "done":
			return commandDone(env, flags);
		case "block":
			return commandBlock(env, flags);
		case "reset":
			return commandReset(env, flags);
		case "verify":
			return commandVerify(env, flags);
		case "complete":
			return commandComplete(env, flags);
		case "checkpoint":
			return commandCheckpoint(env, flags);
		case "run":
			return commandRun(env, flags);
		default:
			console.error(`unknown command: ${command}\n\n${USAGE}`);
			return EXIT_ERROR;
	}
}

if (process.argv[1] && import.meta.filename === path.resolve(process.argv[1])) {
	main(process.argv.slice(2))
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error: Error) => {
			console.error(error.message);
			process.exitCode = EXIT_ERROR;
		});
}
