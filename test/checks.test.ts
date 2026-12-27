import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { firstFailing, matchesPath, suitesFor, suitesNote, taskOfSubject } from "../src/checks.ts";
import { parseConfig } from "../src/config.ts";
import { formatEvidence, gatherEvidence, headCommit } from "../src/evidence.ts";
import { loadStore } from "../src/store.ts";

const run = promisify(execFile);
const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");

test("a suite path is a directory, a file, or a glob", () => {
	assert.ok(matchesPath("server/", "server/app/main.py"));
	assert.ok(!matchesPath("server/", "serverless.md"));
	assert.ok(matchesPath("server/app", "server/app/main.py"), "a plain directory name covers what is under it");
	assert.ok(matchesPath("package.json", "package.json"));
	assert.ok(!matchesPath("package.json", "mcp/package.json"));
	assert.ok(matchesPath("*.md", "docs/api.md"), "a glob with no slash matches a name anywhere");
	assert.ok(matchesPath("docs/**", "docs/a/b.md"));
	assert.ok(matchesPath("src/*.ts", "src/a.ts"));
	assert.ok(!matchesPath("src/*.ts", "src/view/a.ts"), "one star stays in its segment");
	assert.ok(matchesPath("./mcp/", "mcp/src/tools.rs"));
});

test("a diff runs the suites it touches, in the config's order", () => {
	const suites = [
		{ name: "client", command: "c", paths: ["src/"] },
		{ name: "box", command: "b", paths: ["server/app/", "server/tests/"] },
		{ name: "mcp", command: "m", paths: ["mcp/"] },
	];
	assert.deepEqual(
		suitesFor(suites, ["mcp/src/a.rs", "server/app/x.py"]).map((suite) => suite.name),
		["box", "mcp"],
	);
	assert.deepEqual(suitesFor(suites, ["TODO.toml"]), []);
});

test("the verifier is told which suites ran and not to ask for the full commands", () => {
	assert.match(suitesNote([{ name: "box", command: "b", paths: [] }]), /ran the suites that cover the changed files: box\./);
	assert.match(suitesNote([]), /No suite covers the changed files/);
	assert.match(suitesNote([]), /do not reject the task because their output is missing/);
});

test("bisecting finds the first failing commit and never asks about the last", async () => {
	for (let count = 1; count <= 9; count++) {
		for (let bad = 0; bad < count; bad++) {
			const asked: number[] = [];
			const found = await firstFailing(count, async (index) => {
				asked.push(index);
				return index >= bad;
			});
			assert.equal(found, bad, `${count} commits, first bad ${bad}`);
			assert.ok(!asked.includes(count - 1));
			assert.ok(asked.length <= Math.ceil(Math.log2(count)));
		}
	}
});

test("a loop commit names its task", () => {
	assert.equal(taskOfSubject("build(cadweb.a.b): Add the thing", "build"), "cadweb.a.b");
	assert.equal(taskOfSubject("fix: something by hand", "build"), undefined);
});

test("suites are read from [[verify.suites]], and one that could never run is dropped", () => {
	const config = parseConfig(
		[
			"[verify]",
			'test_command = "all"',
			"full_every = 5",
			"",
			"[[verify.suites]]",
			'name = "box"',
			'command = "pytest"',
			'paths = ["server/", "compose.yaml"]',
			"",
			"[[verify.suites]]",
			'name = "nothing to run"',
			'paths = ["x/"]',
		].join("\n"),
	);
	assert.deepEqual(config.verify.suites, [{ name: "box", command: "pytest", paths: ["server/", "compose.yaml"] }]);
	assert.equal(config.verify.full_every, 5);
	assert.deepEqual(parseConfig("").verify.suites, []);
	assert.equal(parseConfig("").verify.full_every, 0);
});

function git(repo: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

function newRepo(prefix: string): string {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.email", "t@t");
	git(repo, "config", "user.name", "t");
	return repo;
}

test("with suites, a task runs only the suites its diff touches", async () => {
	const repo = newRepo("build-suites-");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "base");
	const base = await headCommit(repo);
	fs.mkdirSync(path.join(repo, "server"));
	fs.writeFileSync(path.join(repo, "server", "x.py"), "x = 1\n");

	const evidence = await gatherEvidence({
		cwd: repo,
		baseCommit: base,
		buildCommand: "echo full-build",
		testCommand: "echo full-test",
		requireTestsPass: true,
		timeoutMs: 10_000,
		maxBytes: 12_000,
		maxDiffBytes: 48_000,
		suites: [
			{ name: "box", command: "echo box-suite", paths: ["server/"] },
			{ name: "mcp", command: "echo mcp-suite", paths: ["mcp/"] },
		],
	});
	assert.deepEqual(
		evidence.commands.map((command) => command.output),
		["box-suite"],
	);
	const text = formatEvidence({ id: "t", title: "T" }, evidence);
	assert.match(text, /## Checks\nIt ran the suites that cover the changed files: box\./);
	assert.doesNotMatch(text, /full-test/);
});

/**
 * Three loop commits since the last green check, the middle one breaking the
 * full check. The run starts on an empty queue, so its first act is the full
 * check: it fails, bisects to the middle commit, undoes it and the one after,
 * and puts its task back with the failing output as its rejection.
 */
test("a failing full check is bisected to the task that broke it, which is undone with what followed", async () => {
	const repo = newRepo("build-bisect-");
	fs.writeFileSync(
		path.join(repo, "build.toml"),
		[
			"[models]",
			'worker = "ollama/fake"',
			'verifier = "ollama/fake"',
			"[loop]",
			'checkpoint = "commit"',
			"[verify]",
			'test_command = "test ! -e broken"',
			"[[verify.suites]]",
			'name = "all"',
			'command = "true"',
			'paths = ["*"]',
			"[deploy]",
			'command = "git rev-parse HEAD >> .git/deployed"',
		].join("\n"),
	);
	const queue = (statuses: string[], extraRun = "") =>
		`[run]\nrunning = false\ncurrent = ""\niterations = 0\n${extraRun}\n` +
		["a", "b", "c"]
			.map((id, index) => `[[task]]\nid = "${id}"\ntitle = "Task ${id}"\nlevel = "act"\nkind = "code"\nstatus = "${statuses[index]}"\nattempts = 0\n`)
			.join("\n");
	const store = path.join(repo, "build-queue.toml");
	fs.writeFileSync(store, queue(["todo", "todo", "todo"]));
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "base");
	const base = await headCommit(repo);

	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	fs.writeFileSync(store, queue(["done", "todo", "todo"]));
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "build(a): Task a");
	const afterA = await headCommit(repo);

	fs.writeFileSync(path.join(repo, "broken"), "\n");
	fs.writeFileSync(store, queue(["done", "done", "todo"]));
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "build(b): Task b");

	fs.writeFileSync(path.join(repo, "c.txt"), "c\n");
	const afterB = await headCommit(repo);
	fs.writeFileSync(store, queue(["done", "done", "done"], `verified_commit = "${base}"\nunchecked = 3\ndeployed_commit = "${afterB}"`));
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "build(c): Task c");

	const result = await run("node", ["--experimental-strip-types", cli, "run", "--max", "1", "--cwd", repo], { cwd: repo }).catch(
		(error: { stdout?: string; stderr?: string }) => error,
	);
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;

	assert.match(output, /bisecting the 3 commit\(s\)/);
	assert.equal(git(repo, "rev-parse", "HEAD"), afterA, "the branch is back on the last good task");
	assert.equal(fs.existsSync(path.join(repo, "broken")), false);
	const after = loadStore(store);
	const b = after.tasks.find((task) => task.id === "b");
	assert.equal(b?.status, "todo");
	assert.equal(b?.attempts, 1);
	assert.match(b?.rejections?.[0] ?? "", /The full check failed once this task landed/);
	assert.match(b?.rejections?.[0] ?? "", /test ! -e broken exited 1/);
	assert.equal(after.tasks.find((task) => task.id === "c")?.status, "todo", "the task after it is redone");
	assert.equal(after.run.verified_commit, afterA);
	assert.equal(after.run.unchecked, 0);
	assert.equal(fs.readFileSync(path.join(repo, ".git", "deployed"), "utf8").trim(), afterA, "the undone work is taken off the service");
	assert.equal(after.run.deployed_commit, afterA);
});

test("a failing full check with only queue commits since the last green one halts rather than undoing a round", async () => {
	const repo = newRepo("build-queue-only-");
	fs.writeFileSync(
		path.join(repo, "build.toml"),
		["[models]", 'worker = "ollama/fake"', 'verifier = "ollama/fake"', "[verify]", 'test_command = "exit 1"', "[[verify.suites]]", 'name = "all"', 'command = "true"', 'paths = ["*"]'].join("\n"),
	);
	const store = path.join(repo, "build-queue.toml");
	const queue = (status: string, extraRun = "") =>
		`[run]\nrunning = false\ncurrent = ""\niterations = 0\n${extraRun}\n[[task]]\nid = "p"\ntitle = "Plan"\nlevel = "act"\nkind = "code"\nstatus = "${status}"\nattempts = 0\n`;
	fs.writeFileSync(store, queue("todo"));
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "base");
	const base = await headCommit(repo);
	fs.writeFileSync(store, queue("done", `verified_commit = "${base}"\nunchecked = 1`));
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "build(p): Plan");
	const head = await headCommit(repo);

	const result = await run("node", ["--experimental-strip-types", cli, "run", "--max", "1", "--cwd", repo], { cwd: repo }).catch(
		(error: { stdout?: string; stderr?: string }) => error,
	);
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	assert.match(output, /nothing since the last green check changed more than the queue/);
	assert.doesNotMatch(output, /bisecting/);
	assert.equal(git(repo, "rev-parse", "HEAD"), head, "nothing was undone");
	assert.equal(loadStore(store).run.running, false);
});
