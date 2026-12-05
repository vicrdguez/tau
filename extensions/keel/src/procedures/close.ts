import { type DecisionId, decision, role } from "tau";
import { done, message, once, ownerWatch, watch } from "../agent.ts";
import { feedback } from "../messages.ts";
import { options } from "../options.ts";
import { converge, nodeExec } from "../repo/index.ts";
import { settings } from "../roles.ts";
import { adopt, background, transition } from "../shell.ts";
import { ItemEntry, WorkDoc, type WorkId } from "../work.ts";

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
		await r.commit(async (tx) => {
			await transition(tx, work, { kind: "cleaned", kept }, r.now());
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
			const text = `Follow up on ${w.name} at ${w.delivery.landed.sha}. Owner rejected ${d.id}.\n\n${notes || "No notes supplied. Ask the owner what needs to change."}`;
			const work = (await role(
				tx,
				settings(
					"designer",
					await options.read(tx),
					w.root,
					r.registry.extension("keel")!,
				),
				{ kind: "ownerless" },
			)) as WorkId;
			await adopt(tx, work, w.root, r.now());
			await tx.appendEntry(ItemEntry, input.work, {
				data: { text: `${text}\nFollow-up work: ${work}`, item: d.basis },
			});
			const place = background(work),
				seed = {
					work,
					to: work,
					stamp: 0,
					text,
					key: `keel:${work}:input:0`,
					about: { role: "designer" as const },
				};
			await tx.createTask(ownerWatch, { work }, place);
			const delivery = await tx.createTask(message, seed, place);
			await tx.createTask(watch, { ...seed, delivery }, place);
			return done;
		}, ctx);
	},
);
