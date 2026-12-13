import { type DecisionId, decision } from "tau";
import { done, once } from "../agent.ts";
import { describeItem, fileItem } from "../backlog.ts";
import { feedback } from "../messages.ts";
import { converge, nodeExec } from "../repo/index.ts";
import { spawn, transition, workRef } from "../shell.ts";
import { WorkDoc, type WorkId } from "../work.ts";
import { publishHandover } from "./publish.ts";

export const close = once<{ work: WorkId }>(
	"keel.close",
	async ({ input: { work } }, r, ctx) => {
		const w = (await r.snapshot(WorkDoc, work, ctx))!;
		if (w.delivery.at !== "closed")
			throw Error("Close requires a closed work.");
		const kept: string[] = [];
		for (const id of w.procedures) {
			const {
				state: { outcome },
			} = await r.waitForTask(id, ctx);
			if (outcome.status !== "completed")
				kept.push(`Task ${id} ended ${outcome.status}.`);
		}
		const b = w.delivery.build;
		if (b) {
			const drained = !kept.length;
			for (const { worktree: target, merged } of Object.values(b.workers)) {
				if (!target) continue;
				if (!drained) {
					kept.push(target.path);
					continue;
				}
				try {
					const result = await converge(nodeExec, b.repo, {
						kind: "remove",
						key: target.key,
						target,
						...(merged && { merged: true, mergedHead: merged }),
					});
					if (result.kind !== "removed")
						kept.push(`${target.path}: ${JSON.stringify(result)}`);
				} catch (error) {
					kept.push(`${target.path}: ${error}`);
				}
			}
		}
		const publication = await publishHandover(nodeExec, w.delivery, w.name);
		await r.commit(async (tx) => {
			await transition(
				tx,
				work,
				{ kind: "cleaned", kept, ...(publication && { publication }) },
				r.now(),
			);
			return done;
		}, ctx);
	},
);

export const followUp = once<{ work: WorkId; decision: DecisionId }>(
	"keel.follow-up",
	async ({ input }, r, ctx) => {
		const w = (await r.snapshot(WorkDoc, input.work, ctx))!;
		await r.commit(async (tx) => {
			const d = await decision(tx, input.decision);
			if (
				w.delivery.at !== "closed" ||
				!w.delivery.landed ||
				d?.status !== "answered" ||
				d.choice !== "reject"
			)
				throw Error("Missing rejected hand-over.");
			const notes = await feedback(tx, d.id);
			const text = `Follow up on ${await workRef(tx, input.work)} at ${w.delivery.landed.sha}. The owner rejected the hand-over.\n\n${notes || "No notes supplied. Ask the owner what needs to change."}`;
			const { entry, row } = await fileItem(
				tx,
				input.work,
				input.work,
				"owner",
				d.basis,
				text,
			);
			const next = await spawn(
				tx,
				w.root,
				{ item: entry.data.item, kind: "filed" },
				await describeItem(tx, entry, { agent: true }),
				r.now(),
			);
			row.routing = { status: "taken", work: next };
			return done;
		}, ctx);
	},
);
