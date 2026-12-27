/**
 * Putting accepted work live, and nothing else.
 *
 * A project whose own instructions say "deploy after pushing" had its workers
 * do so before anyone judged the work: in cadweb (2026-12-27) an item was live
 * for ten minutes while its checks still ran, and a rejected one would have
 * stayed live until its retry. With `[deploy] command` set, the driver deploys
 * an act once it is accepted, and the worker is told to leave it alone.
 */

import { matchesPath } from "./checks.ts";

export interface DeployConfig {
	/** Run by the driver after an accepted act. Empty, the driver deploys nothing. */
	command: string;
	/** What the running service is made of; empty means any change. Same patterns as `verify.suites`. */
	paths: string[];
	timeout_ms: number;
}

/** Whether what changed since the last deploy reaches the running service. */
export function deployDue(paths: string[], files: string[]): boolean {
	if (!paths.length) return files.length > 0;
	return files.some((file) => paths.some((pattern) => matchesPath(pattern, file)));
}

/** What a worker, or the planner writing its tasks, is told. */
export function deployBlock(command: string | undefined, planning: boolean): string | undefined {
	if (!command?.trim()) return undefined;
	const rule = planning
		? "Do not add an item for deploying, or tell one to deploy."
		: "Do not deploy or restart the live service yourself, even where the project's instructions or the task text say to. Commit your work and finish.";
	return [
		"## Deploying is the loop's job",
		`${rule} The loop deploys each act once it is accepted (\`${command.trim()}\`), so nothing unjudged goes live.`,
		"The live service therefore runs the last accepted work, not this session's: a check or measurement of new code against it belongs in a later item.",
	].join("\n");
}

/** What the verifier is told, so that a task is not rejected for obeying. */
export const DEPLOY_NOTE =
	"The loop deploys a task after you accept it, and the implementer is told not to. " +
	"Do not reject the task because it was not deployed or not checked on the live service, even where the task text asks for that.";
