import assert from "node:assert/strict";
import test from "node:test";

import { emptyTelemetry } from "../src/events.ts";
import { providerOutage, verifierOutage, waitForProvider, workerOutage, VERIFIER_CALL_FAILED, type WaitOptions } from "../src/outage.ts";

test("provider limits and outages are told apart from ordinary errors", () => {
	for (const message of [
		"Codex error: The usage limit has been reached",
		"429 Too Many Requests",
		"rate_limit_error: slow down",
		"Overloaded",
		"503 Service Unavailable from https://opencode.ai",
		"You have exceeded your current quota",
		"insufficient credit balance",
	]) {
		assert.ok(providerOutage(message), message);
	}
	for (const message of ["model not found: gpt-9", "invalid api key", "context length exceeded", undefined, ""]) {
		assert.equal(providerOutage(message), undefined, String(message));
	}
});

test("a worker is only down when its session ended on a provider error", () => {
	const t = { ...emptyTelemetry(), lastStopReason: "error", lastErrorMessage: "Codex error: The usage limit has been reached" };
	assert.match(workerOutage(t) ?? "", /usage limit/);
	assert.equal(workerOutage({ ...t, lastStopReason: "stop" }), undefined, "a finished session is never an outage");
	assert.equal(workerOutage({ ...t, lastErrorMessage: "invalid api key" }), undefined, "a broken key is a real failure");
});

test("a verifier is only down when its call threw on a provider limit", () => {
	const down = { pass: false, mechanical: true, reason: `${VERIFIER_CALL_FAILED}429 Too Many Requests` };
	assert.ok(verifierOutage(down));
	assert.equal(verifierOutage({ ...down, mechanical: false }), undefined, "a model's own rejection is a verdict");
	assert.equal(verifierOutage({ ...down, reason: "The diff misses the test. 429 tests were run." }), undefined);
	assert.equal(verifierOutage({ ...down, reason: `${VERIFIER_CALL_FAILED}invalid api key` }), undefined);
});

/** A wait on a clock the test moves, so hours pass instantly. */
function fakeWait(overrides: Partial<WaitOptions>): { options: WaitOptions; lines: string[]; elapsed: () => number } {
	let clock = 0;
	const lines: string[] = [];
	const options: WaitOptions = {
		label: "worker openai-codex/x",
		retryMs: 600_000,
		maxWaitMs: 3_600_000,
		since: 0,
		probe: async () => false,
		stillRunning: () => true,
		log: (line) => lines.push(line),
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
		...overrides,
	};
	return { options, lines, elapsed: () => clock };
}

test("the wait ends as soon as a probe answers", async () => {
	let probes = 0;
	const { options, elapsed } = fakeWait({ probe: async () => ++probes === 3 });
	assert.equal(await waitForProvider(options), "back");
	assert.equal(probes, 3);
	assert.equal(elapsed(), 1_800_000, "three ten-minute naps, one probe after each");
});

test("the wait gives up at its limit, counted from when the outage began", async () => {
	let probes = 0;
	const { options, elapsed } = fakeWait({ since: -3_000_000, probe: async () => (probes++, false) });
	assert.equal(await waitForProvider(options), "gave-up");
	assert.equal(elapsed(), 600_000, "only the ten minutes the limit had left");
	assert.equal(probes, 1);
});

test("build stop ends the wait without another probe", async () => {
	let probes = 0;
	let checks = 0;
	const { options } = fakeWait({ probe: async () => (probes++, false), stillRunning: () => ++checks < 5 });
	assert.equal(await waitForProvider(options), "stopped");
	assert.equal(probes, 0, "stop was asked for during the first nap");
});
