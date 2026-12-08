import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseWaitDuration } from "../src/cli.ts";
import {
	emitRunEvent,
	exitCodeFor,
	lastFinish,
	liveRun,
	matches,
	readRunEvents,
	runEventsPath,
	waitForRunEvent,
	type RunEvent,
} from "../src/watch.ts";

const scratch = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "build-watch-")), "events.jsonl");
const event = (type: RunEvent["type"], extra: Partial<RunEvent> = {}): RunEvent => ({
	at: new Date().toISOString(),
	type,
	pid: 10,
	...extra,
});

test("events round-trip through the log, and a half-written line waits for its end", () => {
	const file = scratch();
	emitRunEvent(file, { type: "run-started" }, 42);
	emitRunEvent(file, { type: "task-rejected", task: "a.b", attempts: 2, reason: "tests failed" }, 42);
	fs.appendFileSync(file, '{"type":"task-pa');
	const first = readRunEvents(file);
	assert.deepEqual(
		first.events.map((e) => [e.type, e.pid, e.task]),
		[
			["run-started", 42, undefined],
			["task-rejected", 42, "a.b"],
		],
	);
	fs.appendFileSync(file, 'ssed","pid":42,"at":"x"}\n');
	assert.deepEqual(
		readRunEvents(file, first.next).events.map((e) => e.type),
		["task-passed"],
	);
});

test("a run is live only while its process exists and it has not finished", () => {
	const started = [event("run-started"), event("task-started")];
	assert.ok(liveRun(started, () => true));
	assert.equal(liveRun(started, () => false), undefined);
	assert.equal(liveRun([...started, event("run-finished", { code: 0 })], () => true), undefined);
});

test("a run whose process died without finishing reads as killed", () => {
	const finish = lastFinish([event("run-started")], () => false);
	assert.equal(finish?.type, "run-finished");
	assert.equal(finish?.code, 1);
	assert.match(finish?.reason ?? "", /killed or crashed/);
});

test("waiting for the finish of a run that is over answers at once with how it ended", async () => {
	const file = scratch();
	emitRunEvent(file, { type: "run-started" });
	emitRunEvent(file, { type: "run-finished", code: 1, reason: "halted: a.b was rejected 3 times" });
	const got = await waitForRunEvent(file, { target: "finish", timeoutMs: 50, sleep: async () => {} });
	assert.match(got?.reason ?? "", /rejected 3 times/);
	assert.equal(exitCodeFor(got as RunEvent), 1);
});

test("waiting for a task skips the start and returns the outcome", async () => {
	const file = scratch();
	emitRunEvent(file, { type: "run-started" }, 77);
	let polls = 0;
	const got = await waitForRunEvent(file, {
		target: "task",
		timeoutMs: 0,
		alive: () => true,
		sleep: async () => {
			polls++;
			if (polls === 1) emitRunEvent(file, { type: "task-started", task: "a.b" }, 77);
			if (polls === 2) emitRunEvent(file, { type: "task-passed", task: "a.b" }, 77);
		},
	});
	assert.equal(got?.type, "task-passed");
	assert.equal(exitCodeFor(got as RunEvent), 0);
});

test("a watcher is woken when the run is killed under it", async () => {
	const file = scratch();
	emitRunEvent(file, { type: "run-started" }, 77);
	let alive = true;
	const got = await waitForRunEvent(file, {
		target: "task",
		timeoutMs: 0,
		alive: () => alive,
		sleep: async () => {
			alive = false;
		},
	});
	assert.equal(got?.type, "run-finished");
	assert.match(got?.reason ?? "", /killed/);
});

test("a wait with nothing arriving times out", async () => {
	const file = scratch();
	emitRunEvent(file, { type: "run-started" }, 77);
	let clock = 0;
	const got = await waitForRunEvent(file, {
		target: "task",
		timeoutMs: 1000,
		alive: () => true,
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
	});
	assert.equal(got, undefined);
});

test("every target is woken by the run finishing; task ignores starts", () => {
	assert.ok(matches("task", event("run-finished")));
	assert.ok(matches("finish", event("run-finished")));
	assert.ok(!matches("task", event("task-started")));
	assert.ok(!matches("finish", event("task-passed")));
	assert.ok(matches("any", event("task-started")));
});

test("exit codes: good news is 0, anything to look at is 1", () => {
	assert.equal(exitCodeFor(event("task-planned")), 0);
	assert.equal(exitCodeFor(event("task-blocked")), 1);
	assert.equal(exitCodeFor(event("run-finished", { code: 0, reason: "queue empty" })), 0);
	assert.equal(exitCodeFor(event("run-finished", { code: 1 })), 1);
});

test("durations read as a person writes them", () => {
	assert.equal(parseWaitDuration("90"), 90_000);
	assert.equal(parseWaitDuration("30m"), 1_800_000);
	assert.equal(parseWaitDuration("2h"), 7_200_000);
	assert.equal(parseWaitDuration("0"), 0);
	assert.equal(parseWaitDuration("soon"), undefined);
	assert.match(runEventsPath("/srv/proj"), /build-events-proj-[0-9a-f]{8}\.jsonl$/);
});
