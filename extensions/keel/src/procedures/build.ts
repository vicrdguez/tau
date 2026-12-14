import { done, once } from "../agent.ts";
import {
	buildChecks,
	checksPin,
	parseChecks,
	readChecks,
	requestChecks,
} from "../checks.ts";
import type { Event } from "../machine.ts";
import { options } from "../options.ts";
import { Git } from "../repo/git.ts";
import {
	checkWorkerCheckout,
	layout,
	nodeExec,
	readRepo,
	type Worker,
} from "../repo/index.ts";
import { prove } from "../repo/integrate.ts";
import { claimStart } from "../shell.ts";
import { WorkDoc } from "../work.ts";
import { type Input, type Job, job } from "./job.ts";
import { land } from "./land.ts";
import { merge } from "./merge.ts";
import { verifyCommit } from "./verify.ts";

async function run(j: Job): Promise<Event | undefined> {
	const { work, procedure: p } = j.input,
		id = String(work),
		{ w } = j;
	if (p.kind === "start") {
		let repo = await j.remember("repo", async () =>
			readRepo(nodeExec, w.root, {
				...(await j.commit(options.read)),
				forBuild: true,
			}),
		);
		const upstream = checksPin(repo).at;
		let checks = await readChecks(nodeExec, repo);
		const { runtime, ctx } = j;
		let input: { file: string | null } | undefined;
		await runtime.commit(async (tx) => {
			const claim = await claimStart(tx, work, {
				run: p.run,
				task: runtime.taskId,
				missing: "missing" in checks ? requestChecks(repo) : null,
				now: runtime.now(),
			});
			if (claim.status !== undefined) return claim;
			input = claim;
		}, ctx);
		if (!input) return; // The start is parked or no longer current.
		let checksAdded: NonNullable<typeof w.checksAdded> | undefined;
		if ("invalid" in checks) {
			const manifest = input.file;
			if (!checks.missing || manifest === null)
				return { kind: "blocked", procedure: p, reason: checks.invalid };
			checks = parseChecks(manifest);
			if ("invalid" in checks)
				return { kind: "blocked", procedure: p, reason: checks.invalid };
			const published = await j.remember("checks-published", async () => {
				const r = await j.apply(repo, {
					kind: "publish_checks",
					key: j.key,
					file: manifest,
				});
				if (r.kind === "landing_blocked") throw Error(r.reason);
				if (r.kind !== "landed") throw Error(JSON.stringify(r));
				return { trunkHead: r.sha };
			});
			repo = { ...repo, ...published };
			checksAdded = { ids: checks.map(({ id }) => id) };
		}
		const plan = buildChecks(checks, w.extraChecks);
		const branch = layout.buildBranch(id),
			{ at: trunk } = checksPin(repo);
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
			...(checksAdded && { checksAdded }),
			build: {
				repo,
				branch,
				head: trunk,
				trunk: repo.github ? upstream : trunk,
				checks: plan,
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
		let tree: Worker;
		if ("reuse" in p) {
			tree = p.reuse;
			await j.commit((tx) => j.event(tx, { kind: "authorize", by: p }));
			await checkWorkerCheckout(nodeExec, b.repo, tree);
		} else {
			tree = {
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
		}
		const conversation = await j.agent("worker", p.label, tree.path);
		return {
			kind: "worker_ready",
			conversation,
			worktree: tree,
			task: p.task,
			label: p.label,
		};
	}
	if (p.kind === "land") return land(j, b, p.run);
	if (p.kind === "merge")
		return { kind: "merged", id: p.id, result: await merge(j, b, p) };
	if (p.kind === "verify") {
		const receipts = b.receipts;
		if (receipts?.sha !== b.head)
			throw Error("No receipts on this build head.");
		let reports = receipts.reports;
		const pending = reports.filter((r) => r.reusedFrom);
		if (pending.length) {
			const target = {
				kind: "checkout" as const,
				key: j.key,
				path: layout.integration(b.repo, id, j.key),
				sha: b.head,
			};
			const fresh = await j.remember("full-checks", async () => {
				const checks = pending.map((r) => {
					const spec = b.checks.find((c) => c.id === r.id);
					if (!spec) throw Error(`Missing check: ${r.id}`);
					return spec;
				});
				const proof = await prove(
					new Git(nodeExec, b.repo.commonDir),
					b.repo,
					target,
					checks,
				);
				return proof.kind === "checked"
					? { reports: proof.checks }
					: { failure: JSON.stringify(proof) };
			});
			await j.remove(b.repo, target);
			if (!fresh.reports) throw Error(fresh.failure);
			const replacements = new Map(fresh.reports.map((r) => [r.id, r]));
			reports = reports.map((r) => replacements.get(r.id) ?? r);
		}
		return {
			kind: "verified",
			run: p.run,
			...(pending.length && { reports }),
			...(await verifyCommit(j, b, {
				scope: "full",
				sha: b.head,
				base: b.trunk,
				reports,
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
		let event: Event | undefined;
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
						: { kind: "blocked", procedure: p, reason };
		}
		if (!event) return;
		await r.commit(async (tx) => {
			await j.event(tx, event);
			return done;
		}, ctx);
	},
);
