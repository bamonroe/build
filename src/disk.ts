/**
 * A disk with no room left, as against a task the model could not do.
 *
 * cadweb, 2026-12-27: the system disk filled at 02:24. Docker could not start
 * the test container, and pi could not write its session file, so the next two
 * sessions ended in a second with "No file changes were made". The task was
 * blocked after three attempts and an eighteen-hour run halted. Nothing was
 * wrong with the task; the right response is to wait for room.
 *
 * Free space is measured rather than read out of an error message: what fails
 * on a full disk is whatever happened to write next, and it often says
 * something else.
 */
import fs from "node:fs";
import os from "node:os";

export interface DiskShort {
	path: string;
	freeMb: number;
}

/** The places an attempt writes: the project, pi's sessions, scratch, and containers. */
export function diskPaths(cwd: string): string[] {
	return [cwd, os.homedir(), os.tmpdir(), "/"];
}

/** Megabytes an ordinary user can still write under `path`, undefined when it cannot be read. */
export function freeMb(path: string): number | undefined {
	try {
		const stat = fs.statfsSync(path);
		return Math.floor((stat.bavail * stat.bsize) / 1_048_576);
	} catch {
		return undefined;
	}
}

/** The fullest disk with less than `minMb` free, or undefined when all have room. 0 turns the check off. */
export function shortDisk(paths: string[], minMb: number, free: (path: string) => number | undefined = freeMb): DiskShort | undefined {
	if (minMb <= 0) return undefined;
	let worst: DiskShort | undefined;
	for (const path of paths) {
		const mb = free(path);
		if (mb !== undefined && mb < minMb && (!worst || mb < worst.freeMb)) worst = { path, freeMb: mb };
	}
	return worst;
}
