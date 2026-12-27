import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";

import { freeMb, shortDisk } from "../src/disk.ts";

const sizes: Record<string, number> = { "/a": 9000, "/b": 300, "/c": 40 };
const free = (path: string) => sizes[path];

test("the fullest disk under the floor is the one named", () => {
	assert.deepEqual(shortDisk(["/a", "/b", "/c"], 5120, free), { path: "/c", freeMb: 40 });
	assert.equal(shortDisk(["/a"], 5120, free), undefined);
});

test("a floor of 0 turns the check off, and an unreadable path is not a full disk", () => {
	assert.equal(shortDisk(["/c"], 0, free), undefined);
	assert.equal(shortDisk(["/gone"], 5120, free), undefined);
	assert.equal(freeMb("/no/such/path"), undefined);
});

test("free space is read from the real disk", () => {
	assert.ok((freeMb(os.tmpdir()) ?? 0) > 0);
});
