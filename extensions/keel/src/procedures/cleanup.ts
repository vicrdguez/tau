import { Git, oid } from "../repo/git.ts";
import {
	candidateRef,
	converge,
	deleteCandidate,
	type Exec,
	layout,
	type RepoOp,
	type Sha,
} from "../repo/index.ts";
import { origin } from "../repo/origin.ts";
import type { Cleanup, Work, WorkId } from "../work.ts";

type Closed = Extract<Work["delivery"], { at: "closed" }>;
type AcceptedBuild = Closed & {
	build: NonNullable<Closed["build"]>;
	landed: NonNullable<Closed["landed"]>;
};
const headRef = (name: string) => `refs/heads/${name}`;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function confirm(exec: Exec, g: Git, id: string, d: AcceptedBuild) {
	const { build: b, landed: l, publication } = d;
	const { repo, receipts } = b;
	if (b.branch !== layout.buildBranch(id))
		throw Error("Build branch does not match this work's layout.");
	if (
		!b.fullPass ||
		l.verifiedHead !== b.head ||
		!(await g.ancestor(b.fullPass, b.head))
	)
		throw Error("Cannot confirm the accepted build's verified head.");
	if (
		receipts?.sha !== b.head ||
		!b.checks.length ||
		receipts.reports.length !== b.checks.length ||
		!b.checks.every(({ id }) =>
			receipts.reports.some((r) => r.id === id && r.code === 0),
		)
	)
		throw Error("Missing passing check receipts on the accepted build head.");
	if (
		b.trunk !== l.from ||
		l.changed !== (l.sha !== l.from) ||
		!(await g.ancestor(l.from, b.head))
	)
		throw Error("Accepted parent does not match the build's pinned trunk.");
	if (
		l.changed &&
		(await g.output("show", "-s", "--format=%P", oid(l.sha))).trimEnd() !==
			l.from
	)
		throw Error("Accepted revision is not a single child of the pinned trunk.");
	const tree = (sha: Sha) => g.output("rev-parse", `${oid(sha)}^{tree}`);
	if ((await tree(l.sha)) !== (await tree(b.head)))
		throw Error("Accepted tree does not match the verified build tree.");

	if (repo.github && l.changed) {
		if (
			!publication ||
			typeof publication === "string" ||
			publication.kind !== "published" ||
			publication.sha !== l.sha
		)
			throw Error(
				"Publication and promotion of the exact accepted revision are not confirmed.",
			);
		return;
	}
	let upstream: Sha | null;
	if (repo.github) {
		const remote = await origin(exec, repo);
		if (!remote)
			throw Error(
				"No matching GitHub destination to confirm the unchanged handover.",
			);
		const { trunkHead, baseHead } = await remote.heads();
		upstream = trunkHead ?? baseHead;
	} else upstream = await g.head(repo.trunk);
	if (!upstream || !(await g.ancestor(l.sha, upstream)))
		throw Error(
			`The accepted revision is not integrated on ${repo.github ? `origin/${repo.trunk} or its base when trunk is absent` : `local ${repo.trunk}`}.`,
		);
}

export async function cleanClosedWork(
	exec: Exec,
	work: WorkId,
	w: Work,
	failures: readonly string[] = [],
): Promise<Cleanup> {
	const d = w.delivery;
	if (d.at !== "closed") throw Error("Cleanup requires closed work.");
	const id = String(work);
	const kept = [...failures],
		removed: string[] = [];
	const b = d.build;
	if (!b) return { kept, removed };
	const { repo } = b;
	const g = new Git(exec, repo.commonDir);
	try {
		if (d.outcome !== "accepted")
			throw Error(`Work ${d.outcome}; recovery resources retained.`);
		if (d.cas !== null || failures.length)
			throw Error("Git procedures or agent stops did not finish successfully.");
		if (!d.landed) throw Error("No accepted landing recorded.");
		await confirm(exec, g, id, { ...d, build: b, landed: d.landed });
	} catch (error) {
		kept.push(errorText(error), headRef(b.branch));
		for (const { worktree } of Object.values(b.workers))
			if (worktree) kept.push(worktree.path, headRef(worktree.branch));
		if (repo.github) kept.push(`Private candidate pins for work #${work}`);
		return { kept, removed };
	}

	async function release(resource: string, op: RepoOp) {
		const r = await converge(exec, repo, op);
		if (r.kind === "removed") {
			removed.push(resource);
			return;
		}
		if (r.kind === "kept") throw Error(`${r.reason}: ${r.files.join(", ")}`);
		if (r.kind === "moved")
			throw Error(
				`Tip changed (now ${r.actual ?? "absent"}); inspect before removing.`,
			);
		if (r.kind === "occupied")
			throw Error(r.reason ?? `Occupied or ownership uncertain at ${r.path}.`);
		throw Error(`Unexpected cleanup result: ${r.kind}`);
	}
	for (const [label, { worktree: target, merged, tasks }] of Object.entries(
		b.workers,
	)) {
		if (!target) continue;
		const ref = headRef(target.branch);
		try {
			if (
				target.kind !== "worktree" ||
				!tasks[0] ||
				target.key !== `worker:${work}:${tasks[0]}` ||
				target.from !== b.branch ||
				target.branch !== layout.itemBranch(id, label, 1) ||
				target.path !== layout.worktree(repo, id, label)
			)
				throw Error(
					"Stored worker target does not match its layout or first task.",
				);
			if (!merged || !(await g.ancestor(merged, b.head)))
				throw Error("Worker tip not merged into the accepted build.");
			await release(target.path, {
				kind: "remove",
				key: target.key,
				target,
				merged: true,
				exactHead: merged,
			});
		} catch (error) {
			kept.push(`${target.path} and ${ref}: ${errorText(error)}`);
			continue;
		}
		try {
			await release(ref, {
				kind: "delete_branch",
				key: target.key,
				branch: target.branch,
				base: target.base,
				expected: merged,
			});
		} catch (error) {
			kept.push(`${ref}: ${errorText(error)}`);
		}
	}
	const ref = headRef(b.branch);
	try {
		await release(ref, {
			kind: "delete_branch",
			key: `start:${work}`,
			branch: b.branch,
			base: repo.trunkHead ?? repo.baseHead,
			expected: b.head,
		});
	} catch (error) {
		kept.push(`${ref}: ${errorText(error)}`);
	}
	if (repo.github) {
		// Only durable procedures of this work can name its private pins. Some
		// were stops or other actions and never created a candidate.
		for (const task of w.procedures) {
			const key = `keel:${work}:${task}`;
			let ref = key;
			try {
				ref = candidateRef(id, key);
				if (await deleteCandidate(g, id, key)) removed.push(ref);
			} catch (error) {
				kept.push(`${ref}: ${errorText(error)}`);
			}
		}
	}
	return { kept, removed };
}
