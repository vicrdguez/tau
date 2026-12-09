import { done, once } from "../agent.ts";
import { checksPin, readChecks, requestChecks } from "../checks.ts";
import type { Event } from "../machine.ts";
import { options } from "../options.ts";
import { layout, nodeExec, readRepo, type Worker } from "../repo/index.ts";
import { TaskEntry, WorkDoc } from "../work.ts";
import { projectChecks } from "./checks.ts";
import { type Input, type Job, job } from "./job.ts";
import { land } from "./land.ts";
import { merge } from "./merge.ts";
import { verifyCommit } from "./verify.ts";

async function run(j: Job): Promise<Event> {
	const { work, procedure: p } = j.input,
		id = String(work),
		{ w } = j;
	if (p.kind === "checks") return projectChecks(j, p);
	if (p.kind === "start") {
		const repo = await j.remember("repo", async () =>
			readRepo(nodeExec, w.root, {
				...(await j.commit(options.read)),
				forBuild: true,
			}),
		);
		const { at: trunk } = checksPin(repo);
		const checks = await readChecks(nodeExec, repo);
		if ("missing" in checks)
			return { kind: "checks_needed", run: p.run, text: requestChecks(repo) };
		if ("invalid" in checks)
			return { kind: "blocked", procedure: p, reason: checks.invalid };
		const branch = layout.buildBranch(id);
		await j.commit((tx) => j.event(tx, { kind: "authorize", by: p }));
		const r = await j.apply(repo, {
			kind: "start_build",
			branch,
			key: `start:${work}`,
		});
		if (r.kind !== "started") throw Error(JSON.stringify(r));
		const coordinator = await j.agent("coordinator", "coordinator", repo.root);
		return {
			kind: "started",
			run: p.run,
			build: {
				repo,
				branch,
				head: trunk,
				trunk,
				checks: checks.map((c) => ({ ...c, argv: [...c.argv] })),
				coordinator,
				receipts: null,
				workers: {},
				queue: [],
				merging: null,
				takeTrunk: null,
			},
		};
	}
	const b = "build" in w.delivery && w.delivery.build;
	if (!b) throw Error("No build.");
	if (p.kind === "worker") {
		const tree: Worker = {
			kind: "worktree",
			key: `worker:${work}:${p.task}`,
			path: layout.worktree(b.repo, id, p.label),
			branch: layout.itemBranch(id, p.label, 1),
			from: b.branch,
			base: p.base,
		};
		await j.commit((tx) =>
			j.event(tx, { kind: "authorize", by: p, worktree: tree }),
		);
		const r = await j.apply(b.repo, tree);
		if (r.kind !== "worktree") throw Error(JSON.stringify(r));
		const conversation = await j.agent("worker", p.label, tree.path);
		return {
			kind: "worker_ready",
			conversation,
			worktree: tree,
			task: p.task,
			label: p.label,
			text: (await j.commit((tx) => tx.entry(TaskEntry, p.task)))!.data.text,
		};
	}
	if (p.kind === "land") return land(j, b, p.run);
	if (p.kind === "merge")
		return { kind: "merged", id: p.id, result: await merge(j, b, p.worker) };
	if (p.kind === "verify") {
		const receipts = b.receipts;
		if (receipts?.sha !== b.head)
			throw Error("No receipts on this build head.");
		return {
			kind: "verified",
			run: p.run,
			...(await verifyCommit(j, b, {
				scope: "full",
				sha: b.head,
				base: b.trunk,
				reports: receipts.reports,
			})),
		};
	}
	throw Error("Unsupported build procedure.");
}
export const buildTask = once<Input>(
	"keel.build",
	async ({ input }, r, ctx) => {
		const w = await r.snapshot(WorkDoc, input.work, ctx);
		if (!w) throw Error("Missing work");
		const j = job(r, ctx, input, w);
		let event: Event;
		try {
			event = await run(j);
		} catch (error) {
			if (r.signal.aborted) throw error;
			const p = input.procedure,
				reason = String(error);
			event =
				p.kind === "merge"
					? { kind: "merged", id: p.id, result: { kind: "obstructed", reason } }
					: p.kind === "verify"
						? { kind: "verified", run: p.run, outcome: "block", text: reason }
						: p.kind === "checks"
							? { kind: "checks_finished", n: p.n, text: reason }
							: { kind: "blocked", procedure: p, reason };
		}
		await r.commit(async (tx) => {
			await j.event(tx, event);
			return done;
		}, ctx);
	},
);
