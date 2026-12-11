import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { type Exec, layout, nodeExec, readRepo } from "../src/repo/index.ts";
import { fixture, git, is } from "./repo/fixture.ts";
import { latch } from "./toy.ts";

test("concurrent starts accept the winning Keel-created trunk at their shared pin", async (t) => {
	const f = await fixture(t);
	assert.equal(f.repo.trunkHead, null);
	const second = {
		...f.start,
		key: "start:43",
		branch: layout.buildBranch("43"),
	};
	const beforeSecondCas = latch<void>();
	const firstFinished = latch<void>();
	const trunkCas = (argv: readonly string[]) =>
		argv.includes("update-ref") && argv.includes("refs/heads/trunk");
	const firstExec: Exec = async (argv, cwd, opts) => {
		if (trunkCas(argv)) await beforeSecondCas.promise;
		return nodeExec(argv, cwd, opts);
	};
	const secondExec: Exec = async (argv, cwd, opts) => {
		if (trunkCas(argv)) {
			beforeSecondCas.resolve();
			await firstFinished.promise;
		}
		return nodeExec(argv, cwd, opts);
	};
	const [a, b] = await Promise.all([
		f.run(f.start, firstExec).finally(() => firstFinished.resolve()),
		f.run(second, secondExec),
	]);
	assert.deepEqual(
		[a, b],
		[
			{ kind: "started", base: f.base },
			{ kind: "started", base: f.base },
		],
	);
	for (const ref of ["main", "trunk", f.branch, second.branch])
		assert.equal(git(f.root, "rev-parse", ref), f.base);
	assert.equal(git(f.root, "reflog", "show", "--format=%H", "trunk"), f.base);
});

test("hold checks the candidate once and advances that exact commit after verification", async (t) => {
	const f = await fixture(t);
	const counter = join(f.root, "runs");
	const op = {
		...(await f.item()),
		checks: ["lint", "test"].map((id) => ({
			id,
			argv: [
				"sh",
				"-c",
				'echo "$1" >> "$2"; git rev-parse HEAD',
				"check",
				id,
				counter,
			],
			timeoutMs: 5000,
		})),
	};
	const held = await f.run({ ...op, hold: true });
	is(held, "checked");
	assert.equal(git(f.root, "rev-parse", f.branch), op.expected);
	assert.deepEqual(
		held.checks,
		["lint", "test"].map((id) => ({ id, code: 0, tail: held.sha + "\n" })),
	);
	assert.equal(
		git(f.root, "show", "-s", "--format=%P", held.sha),
		op.expected + " " + op.item,
	);

	is(await f.run({ ...f.checkout, sha: held.sha }), "checkout");
	await writeFile(join(f.checkout.path, "book"), "verifier scratch");
	assert.deepEqual(await f.run(op), { ...held, kind: "merged" });
	assert.equal(git(f.root, "rev-parse", f.branch), held.sha);
	assert.equal(await readFile(counter, "utf8"), "lint\ntest\n");
});

test("hold reports a failed check without moving the build", async (t) => {
	const f = await fixture(t);
	const op = await f.item();
	const result = await f.run({
		...op,
		hold: true,
		checks: [
			{
				id: "lint",
				argv: ["sh", "-c", "echo broken; exit 4"],
				timeoutMs: 5000,
			},
		],
	});
	is(result, "checks_failed");
	assert.deepEqual(result.checks, [{ id: "lint", code: 4, tail: "broken\n" }]);
	assert.equal(git(f.root, "rev-parse", f.branch), op.expected);
});

test("hold reports conflicting paths without moving the build", async (t) => {
	const f = await fixture(t);
	const op = await f.item();
	await writeFile(join(f.root, "book"), "competing change");
	git(f.root, "commit", "-am", "competing edit");
	const expected = (await readRepo(nodeExec, f.root)).baseHead;
	git(f.root, "update-ref", "refs/heads/" + f.branch, expected, f.base);
	assert.deepEqual(await f.run({ ...op, expected, hold: true }), {
		kind: "conflict",
		paths: ["book"],
		against: op.item,
	});
	assert.equal(git(f.root, "rev-parse", f.branch), expected);
});

test("an external build update after hold prevents advance", async (t) => {
	const f = await fixture(t);
	const op = await f.item();
	is(await f.run({ ...op, hold: true }), "checked");
	git(f.root, "update-ref", "refs/heads/" + f.branch, op.item, op.expected);
	assert.deepEqual(await f.run(op), { kind: "moved", actual: op.item });
	assert.equal(git(f.root, "rev-parse", f.branch), op.item);
});
