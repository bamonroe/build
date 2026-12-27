/**
 * The run's event log, for something outside the loop to wait on.
 *
 * Until this existed a watcher had two choices: tail the driver's stdout and
 * grep for sentences written for people, or poll the queue's `running` flag,
 * which a killed run leaves set. Neither says *why* a run ended, and that is
 * the one thing a watcher needs in order to decide what to do next. cadweb,
 * 2026-12-07: a halt on a task that was already done sat unnoticed for two
 * hours because nothing outside the loop could be woken by it.
 *
 * The driver appends one JSON object per line as the run moves; `build wait`
 * blocks until the kind of event asked for arrives. The file lives in the
 * temp directory, beside the evidence file, so it never shows in the
 * project's diff or needs a gitignore entry.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type RunEventType =
	| "run-started"
	| "task-started"
	| "task-passed"
	| "task-planned"
	| "task-rejected"
	| "task-blocked"
	/** The full check passed at a checkpoint (`verify.suites`). */
	| "check-passed"
	/** The full check failed and no task could take the blame; the run halts. */
	| "check-failed"
	/** `[deploy] command` put the branch live after an accepted act. */
	| "deployed"
	/** It did not; the run goes on and tries again after the next accepted act. */
	| "deploy-failed"
	| "run-finished";

export interface RunEvent {
	/** ISO time the driver wrote it. */
	at: string;
	type: RunEventType;
	/** The driver's process, so a watcher can tell a killed run from a running one. */
	pid: number;
	task?: string;
	reason?: string;
	attempts?: number;
	/** run-finished: the driver's exit code; 0 is a stop or an empty queue. */
	code?: number;
}

/** What `build wait` waits for. "task" is any task's outcome; "finish" is the run ending. */
export type WaitTarget = "finish" | "task" | "any";

const TASK_OUTCOMES: ReadonlySet<RunEventType> = new Set(["task-passed", "task-planned", "task-rejected", "task-blocked"]);

export function runEventsPath(cwd: string): string {
	const tag = createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 8);
	return path.join(os.tmpdir(), `build-events-${path.basename(cwd)}-${tag}.jsonl`);
}

/** Append one event. Bookkeeping: a failed write never fails the run. */
export function emitRunEvent(file: string, event: Omit<RunEvent, "at" | "pid">, pid = process.pid): void {
	const full: RunEvent = { at: new Date().toISOString(), pid, ...event };
	try {
		fs.appendFileSync(file, `${JSON.stringify(full)}\n`);
	} catch {
		// A watcher that misses an event times out; a run that dies over its log is worse.
	}
}

/** Events from byte `from` on, and where the next read should start. Skips torn or foreign lines. */
export function readRunEvents(file: string, from = 0): { events: RunEvent[]; next: number } {
	let text: string;
	try {
		const buffer = fs.readFileSync(file);
		if (buffer.length < from) from = 0; // the file was replaced; read it again from the top
		// Stop at the last newline so a line half-written by the driver is read next time, whole.
		const end = buffer.lastIndexOf(0x0a) + 1;
		if (end <= from) return { events: [], next: from };
		text = buffer.subarray(from, end).toString("utf8");
		from = end;
	} catch {
		return { events: [], next: from };
	}
	const events: RunEvent[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as RunEvent;
			if (parsed && typeof parsed.type === "string") events.push(parsed);
		} catch {
			// not ours
		}
	}
	return { events, next: from };
}

export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: it exists, it is just not ours to signal.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * The run in progress according to the log: the last run-started with no
 * run-finished after it, and only if its process still exists.
 */
export function liveRun(events: RunEvent[], alive: (pid: number) => boolean = isAlive): RunEvent | undefined {
	for (let i = events.length - 1; i >= 0; i--) {
		if (events[i].type === "run-finished") return undefined;
		if (events[i].type === "run-started") return alive(events[i].pid) ? events[i] : undefined;
	}
	return undefined;
}

/** The event that ended the most recent run, or a stand-in when its process died without writing one. */
export function lastFinish(events: RunEvent[], alive: (pid: number) => boolean = isAlive): RunEvent | undefined {
	for (let i = events.length - 1; i >= 0; i--) {
		if (events[i].type === "run-finished") return events[i];
		if (events[i].type === "run-started") return alive(events[i].pid) ? undefined : killed(events[i].pid);
	}
	return undefined;
}

function killed(pid: number): RunEvent {
	return {
		at: new Date().toISOString(),
		type: "run-finished",
		pid,
		code: 1,
		reason: "the run's process is gone without finishing: it was killed or crashed",
	};
}

export function matches(target: WaitTarget, event: RunEvent): boolean {
	if (target === "any") return true;
	if (event.type === "run-finished") return true; // nothing else will come once the run is over
	return target === "task" && TASK_OUTCOMES.has(event.type);
}

/** 0 for good news (a pass, a plan round, a clean stop), 1 for anything a watcher should look at. */
export function exitCodeFor(event: RunEvent): number {
	switch (event.type) {
		case "task-rejected":
		case "task-blocked":
		case "check-failed":
		case "deploy-failed":
			return 1;
		case "run-finished":
			return event.code ? 1 : 0;
		default:
			return 0;
	}
}

export function describeRunEvent(event: RunEvent): string {
	const time = new Date(event.at).toLocaleTimeString("en-GB", { hour12: false });
	const parts = [`[${time}] ${event.type}`];
	if (event.task) parts.push(event.task);
	if (event.attempts) parts.push(`(attempt ${event.attempts})`);
	if (event.reason) parts.push(`— ${event.reason}`);
	return parts.join(" ");
}

export interface WaitOptions {
	target: WaitTarget;
	timeoutMs: number;
	pollMs?: number;
	alive?: (pid: number) => boolean;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

/**
 * Block until an event matching `target` is written after the call, or the
 * run's process disappears without one. Waiting for "finish" when no run is
 * live answers at once with how the last one ended, so a watcher that arrives
 * late still learns the state rather than waiting for a run that is over.
 * Undefined on timeout.
 */
export async function waitForRunEvent(file: string, options: WaitOptions): Promise<RunEvent | undefined> {
	const alive = options.alive ?? isAlive;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const now = options.now ?? Date.now;
	const pollMs = options.pollMs ?? 2000;

	const initial = readRunEvents(file);
	let offset = initial.next;
	let run = liveRun(initial.events, alive);
	if (!run && options.target === "finish") return lastFinish(initial.events, alive);

	const deadline = now() + options.timeoutMs;
	while (options.timeoutMs <= 0 || now() < deadline) {
		const { events, next } = readRunEvents(file, offset);
		offset = next;
		for (const event of events) {
			if (event.type === "run-started") run = event;
			if (matches(options.target, event)) return event;
		}
		if (run && !alive(run.pid)) return killed(run.pid);
		await sleep(pollMs);
	}
	return undefined;
}
