import { readChecks } from "../checks.ts";
import type { Event, LandResult, Took } from "../machine.ts";
import { Git } from "../repo/git.ts";
import {
	type CheckReport,
	converge,
	type Landing,
	layout,
	nodeExec,
	type RepoOp,
	type Sha,
} from "../repo/index.ts";
import { Refused } from "../shell.ts";
import type { Build } from "../work.ts";
import type { Job } from "./job.ts";
import { verifyCommit } from "./verify.ts";

type Taken = Omit<Took, "receipts"> & { receipts: CheckReport[] };
type Claim = Landing & {
	target: Sha;
	review: string | null;
	took: Taken | null;
};

export async function land(j: Job, b: Build, run: number): Promise<Event> {
	const { repo } = b,
		key = j.key,
		g = new Git(nodeExec, repo.commonDir);
	const apply = (op: RepoOp) => converge(nodeExec, repo, op);
	const allow = (step: "take" | "cas") =>
		j.commit((tx) => j.event(tx, { kind: "landing", run, step }));
	let took: Taken | null = null;
	const finish = (result: LandResult): Event => ({
		kind: "landed",
		run,
		result,
	});
	const moved = (): Event => ({ kind: "trunk_moved", run, took });
	const returned = (
		reason: "conflict" | "checks_failed" | "blocked" | "unsettled",
		detail: string,
		takeTrunk: Sha | null = null,
	) => finish({ kind: "returned", reason, detail, takeTrunk, took });
	async function publish({ took: combined, review, ...plan }: Claim) {
		took = combined;
		await allow("cas");
		const r = await j.remember("published", async () => {
			const r = await apply({ ...plan, kind: "land" });
			if (r.kind === "moved") return { moved: true as const };
			if (r.kind !== "landed" && r.kind !== "unchanged")
				throw Error(JSON.stringify(r));
			return {
				landed: {
					sha: r.sha,
					from: plan.expectedTrunk,
					changed: r.kind === "landed",
				},
			};
		});
		return r.landed
			? finish({
					kind: "landed",
					landed: r.landed,
					took,
					...(review && { review }),
				})
			: moved();
	}
	try {
		const saved = await j.runtime.memo<Claim>("claim", j.ctx);
		if (saved) return await publish(saved);
		const { trunk, message } = await j.remember("pin", async () => {
			if ((await g.head(b.branch)) !== b.head)
				throw Error("The verified build branch moved.");
			const trunk = await g.head(repo.trunk);
			if (!trunk) throw Error("Trunk no longer exists.");
			return { trunk, message: j.w.name };
		});
		if (trunk !== b.trunk) {
			const integration = layout.integration(repo, String(j.input.work), key);
			const policy = await readChecks(nodeExec, repo, trunk);
			if ("invalid" in policy) throw Error(policy.invalid);
			const checks = policy.map((c) => ({ ...c, argv: [...c.argv] }));
			const r = await j.remember("take", async () => {
				let recheck: "apply" | "recover" = "apply";
				try {
					await allow("take");
				} catch (error) {
					if (!(error instanceof Refused)) throw error;
					recheck = "recover";
				}
				const r = await apply({
					kind: "take_trunk",
					key,
					integration,
					build: b.branch,
					expected: b.head,
					trunk,
					checks,
					recheck,
				});
				if (recheck === "recover" && r.kind !== "combined")
					throw new Refused("Landing superseded.");
				if (r.kind === "combined")
					return { kind: r.kind, head: r.sha, receipts: [...r.checks] };
				if (
					r.kind === "moved" &&
					r.actual &&
					r.actual !== trunk &&
					(await g.head(repo.trunk)) === r.actual &&
					(await g.head(b.branch)) === b.head
				)
					return { kind: "retry" as const };
				return { kind: r.kind, detail: JSON.stringify(r) };
			});
			if (r.kind === "combined")
				took = { head: r.head, trunk, checks, receipts: r.receipts };
			await j.remove(repo, { kind: "checkout", key, path: integration });
			if (r.kind === "retry") return moved();
			if (r.kind === "conflict" || r.kind === "checks_failed")
				return returned(r.kind, r.detail, trunk);
			if (r.kind !== "combined") throw Error(r.detail);
		}
		const plan = {
			key,
			expectedTrunk: trunk,
			combined: took?.head ?? b.head,
			message,
		};
		const prepared = await j.remember("prepare", async () => {
			await allow("take");
			const r = await apply({ kind: "prepare_landing", key, landing: plan });
			if (r.kind === "moved") return { moved: true as const };
			if (r.kind !== "prepared" && r.kind !== "unchanged")
				throw Error(JSON.stringify(r));
			return { target: r.sha };
		});
		if (!prepared.target) return moved();
		const target = prepared.target;
		let review: string | null = null;
		if (plan.combined !== b.fullPass) {
			const v = await verifyCommit(j, b, {
				scope: "landing",
				sha: target,
				base: trunk,
				reports: took?.receipts ?? b.receipts!.reports,
			});
			if (v.outcome !== "pass") return returned("blocked", v.text);
			review = v.text;
		}
		if ((await g.head(b.branch)) !== plan.combined)
			throw Error("The verified build branch moved.");
		return await publish(
			await j.runtime.memo("claim", { ...plan, target, took, review }, j.ctx),
		);
	} catch (error) {
		if (j.runtime.signal.aborted) throw error;
		if (error instanceof Refused) return returned("unsettled", error.message);
		return finish({ kind: "obstructed", reason: String(error), took });
	}
}
