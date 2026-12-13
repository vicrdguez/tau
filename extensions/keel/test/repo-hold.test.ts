import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { type Exec, layout, nodeExec, readRepo } from "../src/repo/index.ts";
import { fixture, git, is, writeFiles } from "./repo/fixture.ts";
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

test("only unchanged literal inputs on the immediate passing head and policy can carry", async (t) => {
	const f = await fixture(t);
	const first = await f.item();
	const checks = ["keep/", "gone/", "added", "deleted"].map((input) => ({
		id: input,
		inputs: [input],
		argv: ["git", "rev-parse", "HEAD"],
		timeoutMs: 5000,
	}));
	const cwd = f.worker.path;
	await writeFiles(cwd, { "gone/file": "move", deleted: "remove" });
	git(cwd, "add", ".");
	git(cwd, "commit", "-m", "inputs");
	const item = await f.publish();
	if (item.kind !== "ok") assert.fail(item.kind);
	const one = await f.run({ ...first, item: item.sha, pin: f.base, checks });
	is(one, "merged");
	git(cwd, "mv", "gone/file", "added");
	git(cwd, "rm", "deleted");
	await writeFiles(cwd, { "keep-not/file": "unrelated" });
	git(cwd, "add", ".");
	git(cwd, "commit", "-m", "rename and delete");
	const second = await f.publish();
	if (second.kind !== "ok") assert.fail(second.kind);
	const previous = { sha: one.sha, reports: one.checks };
	const plan = {
		...first,
		expected: one.sha,
		item: second.sha,
		checks,
		pin: f.base,
		previous,
		hold: true as const,
	};
	for (const [key, variant, reusable] of [
		["match", {}, true],
		["stale", { previous: { ...previous, sha: f.base } }, false],
		[
			"failed",
			{
				previous: {
					...previous,
					reports: one.checks.map((r) => ({ ...r, code: 1 })),
				},
			},
			false,
		],
		["pin", { pin: one.sha }, false],
		[
			"policy",
			{ checks: checks.map((c) => ({ ...c, timeoutMs: 4000 })) },
			false,
		],
	] as const) {
		const held = await f.run({
			...plan,
			...variant,
			key,
			integration: layout.integration(f.repo, "42", key),
		});
		is(held, "checked");
		assert.deepEqual(
			held.checks.map((c) => [c.reusedFrom, c.tail.trim()]),
			checks.map((_, i): [string | undefined, string] =>
				reusable && i === 0 ? [one.sha, one.sha] : [undefined, held.sha],
			),
			key,
		);
	}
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
