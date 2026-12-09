/**
 * Which checks a task pays for, and the full check that covers the rest.
 *
 * Every task used to run the whole build and the whole test suite, twice: once
 * by the worker, told to get it green, and once by the verifier. In cadweb that
 * was about two and a half minutes a run against well under a minute of editing
 * (2026-12-09), so the tests were most of every task.
 *
 * `[[verify.suites]]` splits the check by path. A task runs the suites whose
 * paths its diff touches, and the full build and test commands run at a
 * checkpoint instead: every `verify.full_every` accepted acts and before a run
 * ends. A checkpoint that fails is bisected over the commits since the last
 * green one; the first failing commit's task is rejected with the output, and
 * it and everything after it are undone.
 */

import * as path from "node:path";
import type { CommandRun } from "./evidence.ts";

export interface Suite {
	name: string;
	command: string;
	/** Directory prefixes (`server/`), exact paths, or globs (`*.md`, `docs/**`). */
	paths: string[];
}

/** `*` stays inside one path segment, `**` crosses them, `?` is one character. */
export function globToRegExp(pattern: string): RegExp {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern[i];
		if (char === "*" && pattern[i + 1] === "*") {
			out += ".*";
			i++;
			if (pattern[i + 1] === "/") i++;
		} else if (char === "*") out += "[^/]*";
		else if (char === "?") out += "[^/]";
		else out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

/**
 * Whether one changed file falls under one suite path.
 *
 * A trailing slash is a directory and matches everything under it; a plain
 * path matches itself and, if it is a directory, everything under it; a glob
 * with no slash matches a file's name wherever it sits.
 */
export function matchesPath(pattern: string, file: string): boolean {
	const wanted = pattern.trim().replace(/^\.\//, "");
	if (!wanted) return false;
	if (wanted.endsWith("/")) return file.startsWith(wanted);
	if (!/[*?]/.test(wanted)) return file === wanted || file.startsWith(`${wanted}/`);
	const re = globToRegExp(wanted);
	return re.test(file) || (!wanted.includes("/") && re.test(path.posix.basename(file)));
}

/** The suites a diff touches, in the order the config lists them. */
export function suitesFor(suites: Suite[], files: string[]): Suite[] {
	return suites.filter((suite) => files.some((file) => suite.paths.some((pattern) => matchesPath(pattern, file))));
}

/**
 * The first failing commit, by binary search.
 *
 * `count` commits, oldest first. The one before the first is known to pass and
 * the last is known to fail, so the answer is always an index; `fails(i)` is
 * asked only about the ones in between. Assumes a commit that fails stays
 * failing, which is what bisecting always assumes.
 */
export async function firstFailing(count: number, fails: (index: number) => Promise<boolean>): Promise<number> {
	let low = 0;
	let high = count - 1;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		if (await fails(middle)) high = middle;
		else low = middle + 1;
	}
	return high;
}

/** The task id a loop commit was made for, from `prefix(id): title`. */
export function taskOfSubject(subject: string, prefix: string): string | undefined {
	const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`^${escaped}\\(([^)]+)\\):`).exec(subject.trim());
	return match ? match[1] : undefined;
}

/** What the verifier is told about the checks, when suites decide them. */
export function suitesNote(ran: Suite[]): string {
	const which = ran.length
		? `It ran the suites that cover the changed files: ${ran.map((suite) => suite.name).join(", ")}.`
		: "No suite covers the changed files, so none ran.";
	return (
		`${which} The full build and test commands run at the loop's next checkpoint, not on every task, ` +
		"so do not reject the task because their output is missing, even where the task text asks for them."
	);
}

/** The first failing run of a full check, or undefined when everything passed. */
export function failedRun(runs: CommandRun[]): CommandRun | undefined {
	return runs.find((run) => !run.ok);
}
