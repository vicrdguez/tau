import { role, setConversationName } from "tau";
import type { Context } from "tau/chord";
import {
	type ConversationId,
	defineDoc,
	type JsonObject,
	type TaskRuntime,
	type Tx,
} from "tau/durable";
import { commit } from "../agent.ts";
import type { Event, Procedure } from "../machine.ts";
import { options } from "../options.ts";
import {
	converge,
	nodeExec,
	type Remove,
	type RepoInfo,
	type RepoOp,
} from "../repo/index.ts";
import { settings } from "../roles.ts";
import { transition, workTitle } from "../shell.ts";
import { type Seat, SeatDoc, type Work, type WorkId } from "../work.ts";

export type Input = { work: WorkId; procedure: Procedure };
type Runtime = TaskRuntime<Input, { phase: "run" }, null, object>;
const child = defineDoc<{ id?: ConversationId }>({
	kind: "keel.procedure-child",
	version: 1,
	scope: "task",
	initial: () => ({}),
	checkpointWhen: () => true,
});
export type Job = ReturnType<typeof job>;
export function job(runtime: Runtime, ctx: Context, input: Input, w: Work) {
	const key = `keel:${input.work}:${runtime.taskId}`;
	const transact = <T>(fn: (tx: Tx) => Promise<T>) => commit(runtime, ctx, fn);
	const event = (tx: Tx, e: Event) =>
		transition(tx, input.work, e, runtime.now());
	const apply = async (
		repo: RepoInfo,
		op: Extract<
			RepoOp,
			{
				kind:
					| "start_build"
					| "publish_checks"
					| "worktree"
					| "checkout"
					| "remove";
			}
		>,
	) => {
		const plan = await runtime.memo(`${op.kind}:${op.key}`, op, ctx);
		return converge(nodeExec, repo, plan);
	};
	return {
		apply,
		runtime,
		ctx,
		input,
		w,
		key,
		commit: transact,
		event,
		async remember<T extends JsonObject>(
			name: string,
			compute: () => Promise<T>,
		): Promise<T> {
			return (
				(await runtime.memo<T>(name, ctx)) ??
				runtime.memo(name, await compute(), ctx)
			);
		},
		async agent(
			kind: "coordinator" | "worker" | "verifier",
			label: string,
			cwd: string,
			review?: Seat["review"],
		) {
			return transact(async (tx) => {
				const saved = await tx.doc(child, runtime.taskId);
				if (saved.id) return saved.id;
				const id = await role(
					tx,
					settings(
						kind,
						await options.read(tx),
						cwd,
						runtime.registry.extension("keel")!,
					),
					{ kind: "task", taskId: runtime.taskId },
				);
				await event(tx, {
					kind: "created",
					by: input.procedure,
					conversations: [id],
				});
				Object.assign(await tx.doc(SeatDoc, id), {
					role: kind,
					work: input.work,
					label,
					stamp: runtime.taskId,
					...(review && { review }),
				});
				const round =
					kind === "worker" &&
					"build" in w.delivery &&
					w.delivery.build?.workers[label]?.tasks.length;
				await setConversationName(
					tx,
					id,
					`${label}${round && round > 1 ? ` · round ${round}` : ""} · ${await workTitle(tx, input.work)}`,
				);
				saved.id = id;
				return id;
			});
		},
		async remove(repo: RepoInfo, target: Remove["target"]) {
			const r = await apply(repo, {
				kind: "remove",
				key: target.key,
				target,
			});
			if (r.kind !== "removed")
				throw Error(`Checkout retained: ${JSON.stringify(r)}`);
		},
	};
}
