import { role } from "tau";
import type { Context } from "tau/chord";
import {
	type AgentChange,
	type ConversationId,
	configure,
	defineDoc,
	defineTool,
	type Extension,
	type SubmissionDraft,
	type ToolExecutionApi,
	type ToolRegistration,
	type Tx,
} from "tau/durable";
import { arr, obj, str } from "tau/schema";
import { submissionFailure } from "./failure.ts";

const MAX_JOBS = 8;
const TOOL = "dispatch";

export type DispatchJob = {
	seat: string;
	question: string;
	entry?: NonNullable<Extract<SubmissionDraft, { type: "input" }>["entry"]>;
};
export type DispatchResult = {
	seat: string;
	conversation: ConversationId;
	answer: string | null;
	error: string | null;
};
type Seat = AgentChange & {
	model: NonNullable<AgentChange["model"]>;
	extensions: readonly Extension[];
	tools: readonly ToolRegistration[];
	instructions: string;
};
type DispatchOwner = Pick<
	ToolExecutionApi,
	"taskId" | "conversationId" | "commit" | "conversation"
>;
export type DispatchRoster<J extends DispatchJob = DispatchJob> = {
	resolve(
		tx: Tx,
		caller: ConversationId,
		job: J,
		index: number,
	): Seat | undefined | Promise<Seat | undefined>;
	created?(tx: Tx, children: readonly ConversationId[]): Promise<void>;
};

export type DispatchAdmission<J extends DispatchJob> =
	| DispatchRoster<J>
	| ((tx: Tx, caller: ConversationId) => Promise<DispatchRoster<J>>);

type PlannedJob = DispatchJob & { conversation: ConversationId };
const planDoc = defineDoc<{ jobs: PlannedJob[] }>({
	kind: "dispatch.plan",
	scope: "task",
	version: 2,
	initial: () => ({ jobs: [] }),
	migrate: ({ jobs }) => ({ jobs: jobs as PlannedJob[] }),
	checkpointWhen: () => false,
});

/** One foreground batch per owner task. The plan pins ordering and child IDs in the creation commit. */
export async function fanOut<J extends DispatchJob>(
	owner: DispatchOwner,
	admit: DispatchAdmission<J>,
	jobs: readonly J[],
	ctx: Context,
	onChildren?: (ids: ConversationId[], ctx: Context) => Promise<void>,
): Promise<DispatchResult[]> {
	if (
		jobs.length < 1 ||
		jobs.length > MAX_JOBS ||
		jobs.some((j) => !j.seat.trim() || !j.question.trim())
	)
		throw new Error(
			`Give 1 to ${MAX_JOBS} dispatch jobs with a seat and a question.`,
		);
	const requestId = (index: number) => `dispatch:${owner.taskId}:${index}`;
	const planned = await owner.commit(async (tx) => {
		const caller = await tx.conversation(owner.conversationId);
		if (!caller || caller.owner)
			throw new Error("A child conversation cannot dispatch.");
		const roster =
			typeof admit === "function"
				? await admit(tx, owner.conversationId)
				: admit;
		const stored = await tx.doc(planDoc, owner.taskId);
		if (stored.jobs.length) {
			if (
				stored.jobs.length !== jobs.length ||
				stored.jobs.some(
					({ seat, question }, i) =>
						seat !== jobs[i]?.seat || question !== jobs[i]?.question,
				)
			)
				throw new Error("This task already owns a different dispatch batch.");
			await roster.created?.(
				tx,
				stored.jobs.map(({ conversation }) => conversation),
			);
			for (const [i, { conversation }] of stored.jobs.entries()) {
				const submission = await tx.submissionByRequest(
					conversation,
					requestId(i),
				);
				if (
					submission?.status !== "done" &&
					submission?.status !== "unanswered"
				)
					await configure(tx, conversation, { maxTurns: null });
			}
			return stored.jobs.map((job) => ({ ...job }));
		}
		// Resolve the whole permitted roster before making any table writes.
		const seats: { job: DispatchJob; settings: Seat }[] = [];
		for (const [index, job] of jobs.entries()) {
			const settings = await roster.resolve(
				tx,
				owner.conversationId,
				job,
				index,
			);
			if (!settings)
				throw new Error(`Dispatch seat not available: ${job.seat}`);
			if (settings.tools.some(({ name }) => name === TOOL))
				throw new Error("Dispatch seats cannot have the dispatch tool.");
			seats.push({ job, settings });
		}
		const planned: PlannedJob[] = [];
		for (const {
			job: { seat, question, entry },
			settings,
		} of seats) {
			const conversation = await role(
				tx,
				{
					...settings,
					// Do not inherit a narrower filter or limits from the caller.
					modelTools: null,
					maxTurns: null,
					thinkingLevel: settings.thinkingLevel ?? null,
				},
				{ kind: "task", taskId: owner.taskId },
			);
			planned.push({ seat, question, conversation, ...(entry && { entry }) });
		}
		await roster.created?.(
			tx,
			planned.map(({ conversation }) => conversation),
		);
		stored.jobs = planned;
		return planned;
	}, ctx);
	await onChildren?.(
		planned.map(({ conversation }) => conversation),
		ctx,
	);
	return Promise.all(
		planned.map(
			async (
				{ seat, question, conversation, entry },
				i,
			): Promise<DispatchResult> => {
				const failure = (error: string) => ({
					seat,
					conversation,
					answer: null,
					error,
				});
				const handle = await owner.conversation(conversation, ctx);
				if (!handle) throw new Error(`Missing dispatch child ${conversation}`);
				const submission = await handle.submit(
					{
						type: "input",
						content: question,
						requestId: requestId(i),
						whenBusy: "reject",
						...(entry && { entry }),
					},
					ctx,
				);
				const settled = await submission.wait(ctx);
				if (settled.status === "unanswered")
					return failure(
						await owner.commit((tx) => submissionFailure(tx, settled), ctx),
					);
				const entryId = settled.answer;
				const answer =
					entryId === undefined
						? ""
						: await owner.commit(
								async (tx) =>
									(await tx.entry(entryId))?.model
										?.flatMap((message) =>
											message.role === "assistant"
												? message.content.flatMap((part) =>
														part.type === "text" ? [part.text] : [],
													)
												: [],
										)
										.join("\n") ?? "",
								ctx,
							);
				return answer.trim()
					? { seat, conversation, answer, error: null }
					: failure("Dispatch child returned no text answer.");
			},
		),
	);
}

export function dispatchTool(roster: DispatchAdmission<DispatchJob>) {
	return defineTool({
		name: TOOL,
		description: `Give up to ${MAX_JOBS} independent questions to available seats. Join their answers or failures in the same order.`,
		parameters: obj({
			jobs: arr(
				obj({ seat: str({ minLength: 1 }), question: str({ minLength: 1 }) }),
				{ minItems: 1, maxItems: MAX_JOBS },
			),
		}),
		callers: ["model"],
		replay: "safe",
		executionMode: "sequential",
		async execute({ jobs }, api, ctx) {
			const results = await fanOut(
				api,
				roster,
				jobs,
				ctx,
				(children, context) => api.details({ children }, context),
			);
			return { output: [{ type: "text", text: JSON.stringify(results) }] };
		},
	});
}
