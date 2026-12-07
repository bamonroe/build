/**
 * A model call the provider refused to serve *right now* — a usage limit, a
 * rate limit, an overloaded service — as against a task the model could not do.
 *
 * The two looked the same to the loop. cadweb, 2026-12-07: the worker's Codex
 * subscription hit its usage limit at 01:00 on a notes task. Each session
 * ended in a second on "The usage limit has been reached", the evidence said
 * "No file changes were made", and three of those spent the task's attempts,
 * blocked it and halted a run that had been working for five hours. Nothing
 * was wrong with the task; the right response is to wait for the provider.
 */
import type { RunTelemetry } from "./events.ts";

/**
 * The phrases providers use for "not now". Broad on purpose: a false positive
 * costs a wait and a probe, a false negative costs the task its attempts.
 */
const NOT_NOW =
	/usage limit|rate[ _-]?limit|quota|too many requests|\b429\b|overloaded|\b529\b|\b503\b|service unavailable|temporarily unavailable|insufficient (?:credit|balance|funds)|out of credits|capacity|try again (?:later|in)/i;

/** The provider's message when it names a limit or outage, else undefined. */
export function providerOutage(message: string | undefined): string | undefined {
	if (!message) return undefined;
	return NOT_NOW.test(message) ? message.trim().split("\n")[0].slice(0, 300) : undefined;
}

/** Why the worker's session ended on a provider limit, if it did. */
export function workerOutage(t: RunTelemetry): string | undefined {
	return t.lastStopReason === "error" ? providerOutage(t.lastErrorMessage) : undefined;
}

/** The prefix `verify` puts on a verdict whose model call threw. */
export const VERIFIER_CALL_FAILED = "Verifier call failed: ";

/** Why the verifier's call failed on a provider limit, if it did. */
export function verifierOutage(verdict: { pass: boolean; reason: string; mechanical?: boolean }): string | undefined {
	if (verdict.pass || !verdict.mechanical || !verdict.reason.startsWith(VERIFIER_CALL_FAILED)) return undefined;
	return providerOutage(verdict.reason.slice(VERIFIER_CALL_FAILED.length));
}

export interface WaitOptions {
	/** What is being waited on, for the log: "worker openai-codex/gpt-6.2-sol". */
	label: string;
	/** Time between probes. */
	retryMs: number;
	/** Total wait before giving up; measured from `since`. */
	maxWaitMs: number;
	/** When this outage began, so a retry that hits the limit again does not restart the clock. */
	since: number;
	/** One cheap call to the provider; true when it answered. */
	probe: () => Promise<boolean>;
	/** False once `build stop` has been asked for. */
	stillRunning: () => boolean;
	log: (line: string) => void;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** How often the wait looks at the stop flag. */
	pollMs?: number;
}

export type WaitOutcome = "back" | "stopped" | "gave-up";

/**
 * Wait until the provider answers a probe, `build stop` is asked for, or the
 * wait has run past its limit — whichever comes first.
 */
export async function waitForProvider(options: WaitOptions): Promise<WaitOutcome> {
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const pollMs = options.pollMs ?? 15_000;
	for (;;) {
		const waited = now() - options.since;
		if (waited >= options.maxWaitMs) return "gave-up";
		const nap = Math.min(options.retryMs, options.maxWaitMs - waited);
		options.log(`[build] ${options.label} is not answering; next try in ${Math.round(nap / 60_000)} min`);
		const wakeAt = now() + nap;
		while (now() < wakeAt) {
			if (!options.stillRunning()) return "stopped";
			await sleep(Math.min(pollMs, wakeAt - now()));
		}
		if (!options.stillRunning()) return "stopped";
		if (await options.probe()) return "back";
	}
}
