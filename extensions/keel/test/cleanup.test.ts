import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { cleanClosedWork } from "../src/procedures/cleanup.ts";
import {
	converge,
	type Exec,
	layout,
	nodeExec,
	readRepo,
} from "../src/repo/index.ts";
import { acceptedBuild, workId } from "./fixtures/cleanup.ts";
import { git } from "./fixtures/repo.ts";
import { is, writeFiles } from "./repo/fixture.ts";

const refs = (root: string) =>
	git(root, "for-each-ref", "--format=%(refname)", "refs/heads").split("\n");
const head = (name: string) => `refs/heads/${name}`;

test("squash evidence removes the build and exact companion tips, not lookalikes or another active work", async (t) => {
	const f = await acceptedBuild(t);
	const other = layout.buildBranch("43");
	is(
		await converge(nodeExec, await readRepo(nodeExec, f.root), {
			kind: "start_build",
			key: "start:43",
			branch: other,
		}),
		"started",
	);
	const lookalike = layout.itemBranch(String(workId), "unrecorded", 1);
	git(f.root, "branch", lookalike, f.build.head);
	await writeFiles(f.root, { ".git/info/exclude": "*.output\n" });
	for (const target of f.targets) {
		assert.throws(
			() =>
				git(f.root, "merge-base", "--is-ancestor", f.landed.sha, target.branch),
			{ status: 1 },
		);
		assert.throws(
			() =>
				git(f.root, "merge-base", "--is-ancestor", target.branch, f.landed.sha),
			{ status: 1 },
		);
		await writeFiles(target.path, { "proof.output": "trash" });
	}
	const { removed, kept } = await cleanClosedWork(nodeExec, workId, f.w);
	assert.deepEqual(kept, []);
	for (const target of f.targets) {
		assert.ok(removed.includes(head(target.branch)));
		assert.ok(removed.includes(target.path));
		await assert.rejects(access(target.path), { code: "ENOENT" });
	}
	assert.ok(removed.includes(head(f.build.branch)));
	assert.deepEqual(
		refs(f.root),
		[
			head(other),
			head(lookalike),
			"refs/heads/main",
			"refs/heads/trunk",
		].sort(),
	);
	assert.equal(git(f.root, "rev-parse", "trunk"), f.landed.sha);
	assert.equal(git(f.root, "show", "trunk:appendix"), "appendix");
});

test("retains recovery resources on nonacceptance, a failed stop, or broken landing evidence", async (t) => {
	const f = await acceptedBuild(t);
	const before = refs(f.root);
	for (const [delivery, failures, reason] of [
		[{ ...f.closed, outcome: "rejected" }, [], /rejected/],
		[{ ...f.closed, outcome: "cancelled" }, [], /cancelled/],
		[f.closed, ["Task 13 faulted: stop denied"], /stop denied/],
		[
			{ ...f.closed, landed: { ...f.landed, from: f.landed.sha } },
			[],
			/trunk|parent/i,
		],
		[
			{ ...f.closed, landed: { ...f.landed, verifiedHead: f.landed.sha } },
			[],
			/verif/i,
		],
		[{ ...f.closed, build: { ...f.build, receipts: null } }, [], /receipt/i],
	] as const) {
		const { kept, removed } = await cleanClosedWork(
			nodeExec,
			workId,
			{ ...f.w, delivery },
			[...failures],
		);
		assert.match(kept.join("\n"), reason);
		assert.deepEqual(removed, []);
		assert.deepEqual(refs(f.root), before);
		for (const target of f.targets) await access(target.path);
	}
});

test("a local no-op cleans only while its accepted SHA is still integrated", async (t) => {
	const f = await acceptedBuild(t, undefined, true);
	assert.equal(f.landed.sha, f.landed.from);
	git(f.root, "branch", "-D", "trunk");
	const failed = await cleanClosedWork(nodeExec, workId, f.w);
	assert.deepEqual(failed.removed, []);
	assert.match(failed.kept.join("\n"), /trunk/);
	git(f.root, "branch", "trunk", f.landed.sha);
	const clean = await cleanClosedWork(nodeExec, workId, f.w);
	assert.deepEqual(clean.kept, []);
	assert.deepEqual(refs(f.root), ["refs/heads/main", "refs/heads/trunk"]);
	assert.equal(git(f.root, "rev-parse", "trunk"), f.landed.sha);
});

test("dirt, an unrecorded merge, or a moved tip protects its own checkout before removal", async (t) => {
	const f = await acceptedBuild(t);
	const [dirty, moved] = f.targets;
	await writeFiles(dirty.path, { "private-draft": "keep" });
	git(moved.path, "commit", "--allow-empty", "-m", "not reviewed");
	const newer = git(moved.path, "rev-parse", "HEAD");
	const result = await cleanClosedWork(nodeExec, workId, f.w);
	assert.match(result.kept.join("\n"), /private-draft/);
	assert.match(result.kept.join("\n"), new RegExp(newer));
	assert.ok(result.removed.includes(head(f.build.branch)));
	assert.equal(
		await readFile(join(dirty.path, "private-draft"), "utf8"),
		"keep",
	);
	assert.equal(git(moved.path, "rev-parse", "HEAD"), newer);
	git(moved.path, "reset", "--hard", moved.base);
	f.build.workers.w1!.merged = null;
	const replay = await cleanClosedWork(nodeExec, workId, f.w);
	assert.match(replay.kept.join("\n"), /unmerged|not merged/i);
	assert.match(replay.kept.join("\n"), new RegExp(moved.base));
	assert.equal(git(moved.path, "rev-parse", "HEAD"), moved.base);
});

test("wrong layout, wrong creation key, reservations, other checkouts and locks cannot authorize release", async (t) => {
	const f = await acceptedBuild(t);
	const [a, b] = f.targets;
	const aRecord = f.build.workers.w1!;
	const bRecord = f.build.workers.w2!;
	f.build.workers.w1 = { ...aRecord, worktree: { ...a, path: b.path } };
	f.build.workers.w2 = { ...bRecord, tasks: [aRecord.tasks[0]] };
	const foreign = await cleanClosedWork(nodeExec, workId, f.w);
	assert.match(foreign.kept.join("\n"), /target|layout|ownership/i);
	await access(a.path);
	await access(b.path);
	f.build.workers.w1 = aRecord;
	f.build.workers.w2 = bRecord;
	const outside = join(f.root, "elsewhere");
	git(f.root, "worktree", "add", "--force", outside, a.branch);
	git(b.path, "bisect", "start", "HEAD", b.base);
	const blocked = await cleanClosedWork(nodeExec, workId, f.w);
	assert.match(blocked.kept.join("\n"), /elsewhere/);
	assert.match(blocked.kept.join("\n"), /bisect/i);
	await access(a.path);
	await access(b.path);
	git(b.path, "bisect", "reset");
	git(f.root, "worktree", "unlock", b.path);
	git(f.root, "worktree", "lock", "--reason", "owner reserve", b.path);
	assert.match(
		(await cleanClosedWork(nodeExec, workId, f.w)).kept.join("\n"),
		/lock|occupied/i,
	);
	await access(b.path);
	assert.ok(refs(f.root).includes(head(b.branch)));
	git(f.root, "worktree", "remove", outside);
	git(f.root, "worktree", "remove", "--force", "--force", a.path);
	git(f.root, "branch", "-D", a.branch);
	git(f.root, "branch", a.branch, aRecord.merged!);
	assert.match(
		(await cleanClosedWork(nodeExec, workId, f.w)).kept.join("\n"),
		/ownership|occupied/i,
	);
	assert.ok(refs(f.root).includes(head(a.branch)));
});

test("ref delete is direct CAS; a fault after checkout release and a concurrent move retain recovery", async (t) => {
	const f = await acceptedBuild(t);
	const [first, second] = f.targets;
	const oldFirst = f.build.workers.w1!.merged!;
	const oldSecond = f.build.workers.w2!.merged!;
	let removedFirst = 0;
	const exec: Exec = async (argv, cwd, options) => {
		if (
			argv.includes("update-ref") &&
			argv.includes("-d") &&
			argv.includes(head(second.branch))
		) {
			assert.ok(argv.includes("--no-deref") && argv.includes(oldSecond));
			git(f.root, "update-ref", head(second.branch), f.landed.sha, oldSecond);
		}
		const result = await nodeExec(argv, cwd, options);
		if (argv.includes("remove") && argv.includes(first.path)) {
			removedFirst++;
			assert.equal(result.code, 0, result.stderr);
			throw Error("lost runner after checkout removal");
		}
		return result;
	};
	const interrupted = await cleanClosedWork(exec, workId, f.w);
	assert.equal(removedFirst, 1);
	assert.match(interrupted.kept.join("\n"), /lost runner/);
	assert.ok(interrupted.kept.some((reason) => reason.includes(second.branch)));
	assert.equal(git(f.root, "rev-parse", first.branch), oldFirst);
	assert.equal(git(f.root, "rev-parse", second.branch), f.landed.sha);
	await assert.rejects(access(first.path), { code: "ENOENT" });
	const replay = await cleanClosedWork(nodeExec, workId, f.w);
	assert.ok(replay.removed.includes(head(first.branch)));
	assert.deepEqual(await cleanClosedWork(nodeExec, workId, f.w), replay);
	assert.ok(!refs(f.root).includes(head(first.branch)));
	assert.equal(git(f.root, "rev-parse", "trunk"), f.landed.sha);
});
