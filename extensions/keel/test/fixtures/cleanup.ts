import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ConversationId, EntryId, TaskId } from "tau/durable";
import {
	converge,
	layout,
	nodeExec,
	type RepoInfo,
	readRepo,
	type Sha,
} from "../../src/repo/index.ts";
import { type Build, WorkDoc, type WorkId } from "../../src/work.ts";
import { is, writeFiles } from "../repo/fixture.ts";
import { git, tempRepo } from "./repo.ts";

export const workId = 42 as WorkId;
const id = String(workId);

export async function acceptedBuild(
	t: TestContext,
	hosted?: RepoInfo,
	noop = false,
) {
	const { root } = hosted ?? (await tempRepo(t));
	const repo = hosted ?? (await readRepo(nodeExec, root));
	const apply = (op: Parameters<typeof converge>[2]) =>
		converge(nodeExec, repo, op);
	const start = {
		kind: "start_build",
		key: `start:${workId}`,
		branch: layout.buildBranch(id),
	} as const;
	const started = await apply(start);
	is(started, "started");
	const trunk = started.base;
	const build: Build = {
		repo,
		branch: start.branch,
		trunk,
		head: trunk,
		coordinator: workId as ConversationId,
		checks: [{ id: "test", argv: ["true"], timeoutMs: 5000 }],
		workers: {},
		queue: [],
		merging: null,
		takeTrunk: null,
		receipts: null,
	};
	const targets = [];
	for (const [i, file] of ["foreword", "appendix"].entries()) {
		const label = `w${i + 1}`,
			task = (i + 1) as EntryId;
		const target = {
			kind: "worktree",
			key: `worker:${workId}:${task}`,
			path: layout.worktree(repo, id, label),
			branch: layout.itemBranch(id, label, 1),
			from: build.branch,
			base: trunk,
		} as const;
		is(await apply(target), "worktree");
		if (!noop) {
			await writeFiles(target.path, { [file]: file + "\n" });
			git(target.path, "add", file);
		}
		git(target.path, "commit", "--allow-empty", "-m", file);
		build.workers[label] = {
			busy: false,
			conversation: workId as ConversationId,
			worktree: target,
			tasks: [task],
			merged: git(target.path, "rev-parse", "HEAD") as Sha,
			report: file,
		};
		targets.push(target);
	}
	const key = `keel:${workId}:10`,
		integration = layout.integration(repo, id, key);
	const merge = await apply({
		kind: "merge_item",
		key,
		integration,
		into: build.branch,
		expected: trunk,
		item: build.workers.w1!.merged!,
		companions: [build.workers.w2!.merged!],
		message: "worker group",
		checks: build.checks,
	});
	is(merge, "merged");
	is(
		await apply({
			kind: "remove",
			key,
			target: { kind: "checkout", key, path: integration },
		}),
		"removed",
	);
	const verifiedHead = merge.sha;
	build.head = build.fullPass = verifiedHead;
	build.receipts = { sha: verifiedHead, reports: [...merge.checks] };
	async function land(task: number, message: string) {
		const plan = {
			key: `keel:${workId}:${task}`,
			expectedTrunk: trunk,
			combined: verifiedHead,
			message,
		};
		const prepared = await apply({
			kind: "prepare_landing",
			key: plan.key,
			landing: plan,
		});
		assert.ok(prepared.kind === "prepared" || prepared.kind === "unchanged");
		assert.equal(prepared.kind, noop ? "unchanged" : "prepared");
		is(
			await apply({ ...plan, kind: "land", target: prepared.sha }),
			noop ? "unchanged" : "landed",
		);
		return {
			sha: prepared.sha,
			from: trunk,
			changed: !noop,
			verifiedHead,
		};
	}
	const landed = await land(11, "Accept worker group");
	const w = WorkDoc.definition.initial();
	w.procedures = [10, 11] as TaskId[];
	const closed = {
		at: "closed",
		outcome: "accepted",
		landed,
		build,
		cas: null,
	} as const;
	w.delivery = closed;
	return {
		root,
		repo,
		w,
		closed,
		build,
		landed,
		targets: [targets[0]!, targets[1]!] as const,
		land,
	};
}
