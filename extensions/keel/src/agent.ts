import { type DecisionInput, decision } from "tau";
import type { Context } from "tau/chord";
import {
	type ConversationId,
	defineTask,
	LiveDoc,
	type PhaseHandler,
	type TaskRuntime,
	type Tx,
} from "tau/durable";
import { submissionFailure } from "./dispatch/failure.ts";
import type { About } from "./machine.ts";
import { transition } from "./shell.ts";
import { type AskKey, InputEntry, SeatDoc, type WorkId } from "./work.ts";

type Runtime = Pick<
	TaskRuntime<unknown, unknown, unknown, object>,
	"commit" | "conversation" | "waitForTask" | "signal"
>;
type Input = {
	work: WorkId;
	to: ConversationId;
	stamp: number;
	text: string;
	key: string;
	about: About;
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
export async function runAgent(
	r: Runtime,
	input: Omit<Input, "about" | "failureContext">,
	ctx: Context,
): Promise<Outcome> {
	const { to, work, text, stamp, key } = input;
	try {
		const handle = await r.conversation(to, ctx);
		if (!handle) return { failure: `Missing conversation ${to}.` };
		const id = await commit(r, ctx, async (tx) => {
			const saved = await tx.submissionByRequest(to, key);
			if (saved) return saved.id;
			const seat = await tx.doc(SeatDoc, to);
			if (!seat.role || seat.work !== work || seat.stamp !== stamp)
				throw Error("The recipient no longer holds this situation.");
			return handle.admit(tx, {
				type: "input",
				content: text,
				requestId: key,
				whenBusy: "steer",
				entry: { kind: InputEntry.kind, data: { stamp } },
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
			if ("failure" in result || input.about.role === "worker")
				await transition(
					tx,
					input.work,
					{
						kind: "settled",
						about: input.about,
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
				const key = d.subject.slice(prefix.length) as AskKey;
				await transition(
					tx,
					id,
					{ kind: "answered", decision: d.id, choice: d.choice, key },
					r.now(),
				);
			}
			return done;
		}, ctx),
);
export const stop = once<{ conversation: ConversationId }>(
	"keel.stop",
	async ({ input }, r, ctx) => {
		await (await r.conversation(input.conversation, ctx))?.abort(ctx);
		await r.commit(() => done, ctx);
	},
);
