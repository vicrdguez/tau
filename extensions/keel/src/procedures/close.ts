import { type DecisionId, decision } from "tau";
import { done, once } from "../agent.ts";
import { describeItem, fileItem } from "../backlog.ts";
import { feedback } from "../messages.ts";
import { nodeExec } from "../repo/index.ts";
import { spawn, transition, workRef } from "../shell.ts";
import { WorkDoc, type WorkId } from "../work.ts";
import { cleanClosedWork } from "./cleanup.ts";

export const close = once<{ work: WorkId }>(
	"keel.close",
	async ({ input: { work } }, r, ctx) => {
		const initial = await r.snapshot(WorkDoc, work, ctx);
		if (initial?.delivery.at !== "closed")
			throw Error("Close requires a closed work.");
		const failures: string[] = [];
		for (const id of initial.procedures) {
			try {
				const {
					state: { outcome },
				} = await r.waitForTask(id, ctx);
				if (outcome.status !== "completed") {
					const reason = outcome.error?.message ?? outcome.reason;
					failures.push(
						`Task ${id} ended ${outcome.status}${reason ? `: ${reason}` : "."}`,
					);
				}
			} catch (error) {
				if (r.signal.aborted) throw error;
				failures.push(`Could not confirm task ${id} stopped: ${error}`);
			}
		}
		// A landing that claimed CAS can finish while close is draining it.
		const w = await r.snapshot(WorkDoc, work, ctx);
		if (!w) throw Error("Missing closed work.");
		const cleanup = await cleanClosedWork(nodeExec, work, w, failures);
		await r.commit(async (tx) => {
			await transition(tx, work, { kind: "cleaned", ...cleanup }, r.now());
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
