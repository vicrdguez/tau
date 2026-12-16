import {
	conversationName,
	type DecisionInput,
	decision,
	proposeConversationName,
	setConversationName,
	type WorkflowInputData,
} from "tau";
import type { Context } from "tau/chord";
import {
	AgentDoc,
	type ConversationId,
	defineDoc,
	defineTask,
	GenerationTask,
	hook,
	hookTask,
	LiveDoc,
	type PhaseHandler,
	type TaskRuntime,
	type Tx,
} from "tau/durable";
import { submissionFailure } from "./dispatch/failure.ts";
import type { About } from "./machine.ts";
import { isDesignerEntry } from "./roles.ts";
import { background, transition, workIsOpen } from "./shell.ts";
import { BasisEntry, InputEntry, SeatDoc, type WorkId } from "./work.ts";

type Runtime = Pick<
	TaskRuntime<unknown, unknown, unknown, object>,
	"commit" | "conversation" | "waitForTask" | "signal"
>;
type Input = Pick<WorkflowInputData, "tauReplyTo"> & {
	work: WorkId;
	to: ConversationId;
	stamp: number;
	text: string;
	key: string;
	about: About;
	supplemental?: true;
	steer?: true;
	arenaResult?: boolean; // Messages queued before supplemental inputs were generalized.
	advisory?: true;
	failureContext?: string;
};
type Outcome = { answer: string } | { failure: string };
type SubmissionId = Parameters<Tx["submission"]>[0];
export const done = {
	status: "terminal",
	outcome: { status: "completed", result: null },
} as const;
function abort<I, S, R>(
	_task: unknown,
	r: TaskRuntime<I, S, R, object>,
	ctx: Context,
) {
	return r.commit(
		() => ({ status: "terminal", outcome: { status: "aborted" } }),
		ctx,
	);
}
type Run = { phase: "run" };
export function once<I, R = null>(
	name: string,
	run: PhaseHandler<I, Run, Run, R, object>,
) {
	return defineTask<I, Run, R>({
		name,
		version: 1,
		initial: () => ({ phase: "run" }),
		abort,
		phases: { run },
	});
}
export async function commit<T>(
	r: Pick<Runtime, "commit">,
	ctx: Context,
	f: (tx: Tx) => T | Promise<T>,
) {
	let value!: T;
	await r.commit(async (tx) => {
		value = await f(tx);
		return undefined;
	}, ctx);
	return value;
}
async function settlement(
	r: Runtime,
	to: ConversationId,
	id: SubmissionId,
	ctx: Context,
): Promise<Outcome> {
	for (;;) {
		const result = await commit(r, ctx, async (tx) => {
			const s = await tx.submission(id);
			if (!s) throw Error("The delivery has no submission.");
			if (s.status === "unanswered")
				return { failure: await submissionFailure(tx, s) };
			if (s.status === "done") {
				const entry = s.answer && (await tx.entry(s.answer));
				return {
					answer:
						entry?.model
							?.flatMap((m) =>
								m.role === "assistant"
									? m.content.flatMap((p) =>
											p.type === "text" ? [p.text] : [],
										)
									: [],
							)
							.join("\n") ?? "",
				};
			}
			// Waiting on the submission alone hangs if the blocking generation leaves it queued.
			const live = await tx.doc(LiveDoc, to);
			return live.run
				? { blocker: live.run.taskId }
				: {
						failure: `Submission ${id} stayed ${s.status} after its run ended (${live.runFailure?.reason ?? "idle"}).`,
					};
		});
		if ("blocker" in result && result.blocker !== undefined)
			await r.waitForTask(result.blocker, ctx);
		else return result as Outcome;
	}
}
export const inputKey = (work: WorkId, stamp: number) =>
	`keel:${work}:input:${stamp}`;
export async function runAgent(
	r: Runtime,
	input: Omit<Input, "about" | "failureContext">,
	ctx: Context,
): Promise<Outcome> {
	const { to, work, text, stamp, key } = input;
	const supplemental = input.supplemental || input.arenaResult;
	try {
		const handle = await r.conversation(to, ctx);
		if (!handle) return { failure: `Missing conversation ${to}.` };
		const id = await commit(r, ctx, async (tx) => {
			const saved = await tx.submissionByRequest(to, key);
			if (saved) return saved.id;
			const seat = await tx.doc(SeatDoc, to);
			const inputStamp = supplemental ? seat.stamp : stamp;
			if (
				!seat.role ||
				seat.work !== work ||
				inputStamp === null ||
				seat.stamp !== inputStamp ||
				(supplemental && !(await workIsOpen(tx, work)))
			)
				throw Error("The recipient no longer holds this situation.");
			if (
				input.steer &&
				(seat.role !== "worker" ||
					seat.stamp !== stamp ||
					!(await tx.submissionByRequest(to, inputKey(work, stamp))))
			)
				throw Error("The worker no longer holds this assignment.");
			const data = {
				stamp: inputStamp,
				...(input.tauReplyTo !== undefined && { tauReplyTo: input.tauReplyTo }),
			} satisfies WorkflowInputData;
			return handle.admit(tx, {
				type: "input",
				content: text,
				requestId: key,
				whenBusy: "steer",
				...(input.steer && { whenIdle: "reject" as const }),
				entry: { kind: InputEntry.kind, data },
			});
		});
		return await settlement(r, to, id, ctx);
	} catch (error) {
		if (r.signal.aborted) throw error;
		return { failure: String(error) };
	}
}
export const message = once<Input, Outcome>(
	"keel.message",
	async ({ input }, r, ctx) => {
		const result = await runAgent(r, input, ctx);
		await r.commit(async (tx) => {
			if (input.steer && input.about.role === "worker") {
				const steer = await tx.submissionByRequest(input.to, input.key);
				const assignment = await tx.submissionByRequest(
					input.to,
					inputKey(input.work, input.stamp),
				);
				if (
					steer?.type !== "input" ||
					steer.status !== "done" ||
					steer.answer !== assignment?.answer
				)
					await transition(
						tx,
						input.work,
						{
							kind: "worker_notice",
							from: { ...input.about, conversation: input.to },
							notice:
								"answer" in result
									? "late_answer"
									: steer
										? "unanswered"
										: "not_delivered",
							text: "answer" in result ? result.answer : result.failure,
						},
						r.now(),
					);
			} else if (
				("failure" in result && !input.advisory) ||
				input.about.role === "worker"
			)
				await transition(
					tx,
					input.work,
					{
						kind: "settled",
						about: input.about,
						input: input.text,
						answer: "answer" in result ? result.answer : null,
						failure:
							"failure" in result
								? [result.failure, input.failureContext]
										.filter(Boolean)
										.join("\n\n")
								: null,
					},
					r.now(),
				);
			return { status: "terminal", outcome: { status: "completed", result } };
		}, ctx);
	},
);
export const answer = once<DecisionInput<string>>(
	"keel.answer",
	({ input }, r, ctx) =>
		r.commit(async (tx) => {
			const d = await decision(tx, input.decision),
				id = r.conversationId as WorkId,
				prefix = `keel:${id}:`;
			if (
				d?.status === "answered" &&
				d.choice === input.choice &&
				d.conversation === id &&
				d.subject.startsWith(prefix)
			) {
				const key = d.subject.slice(prefix.length);
				const resumeDesigner =
					key === "cancel" &&
					d.choice === "continue" &&
					(await tx.entry(BasisEntry, d.basis))?.data.resumeDesigner;
				await transition(
					tx,
					id,
					{
						kind: "answered",
						decision: d.id,
						choice: d.choice,
						key,
						...(resumeDesigner && { resumeDesigner }),
					},
					r.now(),
				);
			}
			return done;
		}, ctx),
);
const naming = defineDoc<{ queued?: true }>({
	kind: "keel.naming",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});
export const nameDesigner = once<Record<string, never>>(
	"keel.name_designer",
	async (_task, r, ctx) => {
		const id = r.conversationId;
		if (
			(await conversationName(r, id, ctx)) !== undefined ||
			(await r.memo<boolean>("started", ctx))
		)
			return r.commit(() => done, ctx);
		// Losing an in-flight proposal to a restart is fine; Ground is the fallback.
		await r.memo("started", true, ctx);
		const name = await proposeConversationName(r, ctx);
		await r.commit(async (tx) => {
			if (name !== undefined) await setConversationName(tx, id, name);
			return done;
		}, ctx);
	},
);
export const enqueueName = once<Record<string, never>>(
	"keel.enqueue_name",
	(_task, r, ctx) =>
		r.commit(async (tx) => {
			const id = r.conversationId as WorkId;
			const record = await tx.conversation(id);
			if (!record || record.owner || record.parent) return done;
			const seat = await tx.doc(SeatDoc, id);
			if (
				seat.work
					? seat.work !== id || seat.role !== "designer"
					: !isDesignerEntry(await tx.doc(AgentDoc, id))
			)
				return done;
			const state = await tx.doc(naming, id);
			if (!state.queued && (await conversationName(tx, id)) === undefined) {
				await tx.createTask(nameDesigner, {}, background(id));
				state.queued = true;
			}
			return done;
		}, ctx),
);
async function namingTasks(
	api: Pick<
		TaskRuntime<unknown, unknown, unknown, object>,
		"conversationId" | "snapshot"
	>,
	ctx: Context,
) {
	const id = api.conversationId;
	const seat = await api.snapshot(SeatDoc, id, ctx);
	if (
		(seat?.work && (seat.work !== id || seat.role !== "designer")) ||
		(await api.snapshot(naming, id, ctx))?.queued ||
		(await conversationName(api, id, ctx)) !== undefined
	)
		return undefined;
	return { tasks: [hookTask(enqueueName, {})] };
}
export const nameDesignerHook = hook(GenerationTask, {
	afterTools: (_assistant, _results, api, ctx) => namingTasks(api, ctx),
	// A first run that never calls a tool still gets a name.
	afterRun: (_run, api, ctx) => namingTasks(api, ctx),
});
export const stop = once<{ conversation: ConversationId }>(
	"keel.stop",
	async ({ input }, r, ctx) => {
		const target = await r.conversation(input.conversation, ctx);
		if (!target)
			throw Error(`Cannot stop missing conversation #${input.conversation}.`);
		await target.abort(ctx);
		await r.commit(() => done, ctx);
	},
);
