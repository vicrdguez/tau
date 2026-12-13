import { mergeMembers } from "../machine.ts";
import {
	converge,
	layout,
	nodeExec,
	readPublishable,
	type Sha,
} from "../repo/index.ts";
import type { Build, MergeGroup } from "../work.ts";
import type { Job } from "./job.ts";
import { verifyCommit } from "./verify.ts";

export async function merge(j: Job, b: Build, group: MergeGroup) {
	const members = mergeMembers(group),
		key = j.key,
		integration = layout.integration(b.repo, String(j.input.work), key);
	async function publish() {
		const plan = await j.remember("plan", async () => {
			const heads: Sha[] = [];
			for (const label of members) {
				const r = await readPublishable(
					nodeExec,
					b.repo,
					b.workers[label]!.worktree!,
					b.takeTrunk,
				);
				switch (r.kind) {
					case "ok":
						heads.push(r.sha);
						break;
					case "dirty":
						return { kind: r.kind, files: [...r.files] };
					case "not_descendant":
						return r;
					default:
						return { kind: "obstructed" as const, reason: JSON.stringify(r) };
				}
			}
			return {
				kind: "merge_item" as const,
				key,
				integration,
				into: b.branch,
				expected: b.head,
				item: heads[0]!,
				...(heads.length > 1 && { companions: heads.slice(1) }),
				checks: b.checks,
				pin: b.trunk,
				...(b.receipts &&
					!b.takeTrunk &&
					b.checks.some((c) => c.inputs) && { previous: b.receipts }),
				message: `Merge ${members.join(", ")}`,
			};
		});
		if (plan.kind !== "merge_item") return plan;
		const checked = await converge(nodeExec, b.repo, { ...plan, hold: true });
		switch (checked.kind) {
			case "conflict":
				return { kind: checked.kind, paths: [...checked.paths] };
			case "checks_failed":
				return {
					kind: checked.kind,
					reports: [...checked.checks],
					...(checked.changes && {
						changes: {
							headChanged: checked.changes.headChanged,
							paths: [...checked.changes.paths],
						},
					}),
				};
			case "checked":
				break;
			default:
				throw Error(JSON.stringify(checked));
		}
		const v = await verifyCommit(j, b, {
			scope: "item",
			workers: members,
			base: plan.expected,
			sha: checked.sha,
			reports: checked.checks,
		});
		if (v.outcome === "block")
			return { kind: "blocked" as const, text: v.text };
		await j.remember("claim", async () => {
			await j.commit((tx) =>
				j.event(tx, {
					kind: "authorize",
					by: j.input.procedure,
					document: v.document,
				}),
			);
			return { sha: checked.sha };
		});
		const r = await converge(nodeExec, b.repo, plan);
		if (r.kind !== "merged") throw Error(JSON.stringify(r));
		return {
			kind: r.kind,
			sha: r.sha,
			workerHead: plan.item,
			...(plan.companions && { companionHeads: plan.companions }),
			reports: [...r.checks],
			verdict: v.text,
		};
	}
	const result = await j.remember("merge-result", () =>
		publish().catch((error) => {
			if (j.runtime.signal.aborted) throw error;
			return { kind: "obstructed" as const, reason: String(error) };
		}),
	);
	try {
		await j.remove(b.repo, { kind: "checkout", key, path: integration });
	} catch (error) {
		if (j.runtime.signal.aborted) throw error;
		return { ...result, cleanup: String(error) };
	}
	return result;
}
