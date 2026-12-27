import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { parseConfig } from "../src/config.ts";
import { deployBlock, deployDue } from "../src/deploy.ts";
import { loadStore } from "../src/store.ts";

const run = promisify(execFile);
const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");

test("[deploy] is read, and is off by default", () => {
	assert.equal(parseConfig("").deploy.command, "");
	const { deploy } = parseConfig('[deploy]\ncommand = "ship"\npaths = ["src/"]\ntimeout_ms = 5\n');
	assert.deepEqual(deploy, { command: "ship", paths: ["src/"], timeout_ms: 5 });
});

test("a deploy is due when a change reaches the service", () => {
	assert.ok(deployDue(["server/", "*.html"], ["NOTES.md", "server/a.py"]));
	assert.ok(!deployDue(["server/"], ["NOTES.md"]));
	assert.ok(deployDue([], ["NOTES.md"]), "no paths means any change");
	assert.ok(!deployDue([], []));
});

test("workers and planners are told to leave deploying to the loop, only when it deploys", () => {
	assert.equal(deployBlock("", false), undefined);
	assert.match(deployBlock("ship", false) ?? "", /Do not deploy or restart the live service yourself/);
	assert.match(deployBlock("ship", true) ?? "", /Do not add an item for deploying/);
});

/**
 * Run a queue of acts whose fake worker writes and commits one file each, named
 * by `files`, with a deploy that logs the commit and what it can see.
 */
async function runActs(files: string[], options: { test?: string; deploy?: string; max?: number }) {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "build-deploy-"));
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "build-deploy-bin-"));
	const log = path.join(bin, "deployed");
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@t");
	git("config", "user.name", "t");
	fs.mkdirSync(path.join(repo, "app"));
	fs.writeFileSync(path.join(repo, "app", "base"), "base\n");
	fs.writeFileSync(
		path.join(repo, "build.toml"),
		[
			"[models]",
			'worker = "ollama/fake"',
			'verifier = "ollama/fake"',
			"[verify]",
			options.test ? `test_command = "${options.test}"` : "enabled = false",
			"max_attempts = 1",
			"[deploy]",
			`command = "${options.deploy ?? "true"} && echo $(git log -1 --format=%s) driver=$BUILD_DRIVER >> ${log}"`,
			'paths = ["app/"]',
		].join("\n"),
	);
	git("add", "-A");
	git("commit", "-qm", "base");
	const acts = files.map((_, i) => `[[task]]\nid = "t${i}"\ntitle = "Act ${i}"\nlevel = "act"\nkind = "code"\nstatus = "todo"\nattempts = 0\n`);
	fs.writeFileSync(
		path.join(repo, "build-queue.toml"),
		`[run]\nrunning = false\ncurrent = ""\niterations = 0\ndeployed_commit = "${git("rev-parse", "HEAD")}"\n\n${acts.join("\n")}`,
	);
	git("add", "-A");
	git("commit", "-qm", "queue");
	// Each session writes the next file that is not there yet.
	fs.writeFileSync(
		path.join(bin, "pi"),
		`#!/bin/sh\nfor f in ${files.join(" ")}; do\n  [ -f $f ] && continue\n  echo work > $f; git add $f; git commit -qm "worker $f"\n  exit 0\ndone\n`,
		{ mode: 0o755 },
	);
	const result = await run("node", ["--experimental-strip-types", cli, "run", "--max", String(options.max ?? files.length), "--cwd", repo], {
		cwd: repo,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	}).catch((error: { stdout?: string; stderr?: string }) => error);
	const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);
	return {
		deployed: read(log),
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
		store: loadStore(path.join(repo, "build-queue.toml")),
		subject: (commit: string) => git("log", "-1", "--format=%s", commit),
	};
}

test("an accepted act is deployed once it is committed, and one that misses the service is not", async () => {
	const { deployed, store, subject, output } = await runActs(["app/one", "notes.md", "app/two"], {});
	assert.deepEqual(deployed, ["build(t0): Act 0 driver=", "build(t2): Act 2 driver="], output);
	assert.equal(subject(store.run.deployed_commit ?? ""), "build(t2): Act 2");
});

test("a rejected act is not deployed, though its worker committed it", async () => {
	const { deployed, output } = await runActs(["app/one"], { test: "exit 1" });
	assert.match(output, /rejected \(attempt 1/);
	assert.deepEqual(deployed, []);
});

test("a failed deploy does not end the run, and is tried again after the next act", async () => {
	const { deployed, output, store } = await runActs(["app/one", "notes.md"], { deploy: "test -f notes.md" });
	assert.match(output, /the deploy of \w+ failed/);
	assert.deepEqual(deployed, ["build(t1): Act 1 driver="], "the second act touches no service file, but the first is still owed");
	assert.ok(store.tasks.every((task) => task.status === "done"));
});
