import { role } from "tau";
import type { Context } from "tau/chord";
import {
	type ConversationId,
	defineDoc,
	type TaskId,
	type TaskRuntime,
} from "tau/durable";
import { defineTelemetrySchema } from "tau/telemetry";
import { commit, once, runAgent } from "../agent.ts";
import { type DispatchResult, fanOut } from "../dispatch/index.ts";
import type { Procedure } from "../machine.ts";
import { arenaFrame, candidatesByLetter, scorecard } from "../messages.ts";
import {
	type KeelOptions,
	options,
	type SeatOption,
	seatOptions,
} from "../options.ts";
import { settings } from "../roles.ts";
import { completeArena, Refused, transition } from "../shell.ts";
import {
	ArenaEntry,
	type ArenaResult,
	DocumentEntry,
	InputEntry,
	SeatDoc,
	type WorkId,
} from "../work.ts";

type Input<K extends "arena" | "challenge"> = {
	by: Extract<Procedure, { kind: K }>;
	root: string;
};
type Batch = Input<"arena"> & { config: KeelOptions };
type Runtime = TaskRuntime<unknown, unknown, unknown, object>;
const terminal = <T>(result: T) =>
	({ status: "terminal", outcome: { status: "completed", result } }) as const;
const plan = defineDoc<{
	child: ConversationId | null;
	retry: TaskId<DispatchResult[]> | null;
}>({
	kind: "keel.arena-plan",
	scope: "task",
	version: 1,
	initial: () => ({ child: null, retry: null }),
	checkpointWhen: () => true,
});
const work = (r: Runtime) => r.conversationId as WorkId;

async function seats(
	r: Runtime,
	input: Batch,
	selected: SeatOption[],
	ctx: Context,
) {
	const { config, root, by } = input;
	try {
		return await fanOut(
			{
				taskId: r.taskId,
				conversationId: r.conversationId,
				conversation: r.conversation.bind(r),
				commit: (fn, ctx) => commit(r, ctx, fn),
			},
			{
				resolve: (_tx, _caller, { seat }) =>
					settings("seat", config, root, r.registry.extension("keel")!, seat),
				async created(tx, ids) {
					await transition(
						tx,
						work(r),
						{ kind: "created", by, conversations: ids },
						r.now(),
					);
					for (const id of ids)
						Object.assign(await tx.doc(SeatDoc, id), {
							work: work(r),
							role: "seat",
							stamp: by.n,
						});
				},
			},
			selected.map((seat) => ({
				seat,
				question: arenaFrame(by),
				entry: { kind: InputEntry.kind, data: { stamp: by.n } },
			})),
			ctx,
		);
	} catch (error) {
		if (error instanceof Refused) return [];
		throw error;
	}
}
export const arenaAttempt = once<
	Batch & { selected: SeatOption[] },
	DispatchResult[]
>("keel.arena-attempt", async ({ input }, r, ctx) => {
	const results = await seats(r, input, input.selected, ctx);
	await r.commit(() => terminal(results), ctx);
});
async function single(
	r: Runtime,
	{ by, root }: Input<"arena"> | Input<"challenge">,
	config: KeelOptions,
	text: string,
	candidates: string[],
	ctx: Context,
) {
	const kind = by.kind === "arena" ? "judge" : "challenger";
	const id = await commit(r, ctx, async (tx) => {
		const saved = await tx.doc(plan, r.taskId);
		const to =
			saved.child ??
			(await role(
				tx,
				settings(kind, config, root, r.registry.extension("keel")!),
				{ kind: "task", taskId: r.taskId },
			));
		await transition(
			tx,
			work(r),
			{ kind: "created", by, conversations: [to] },
			r.now(),
		);
		Object.assign(await tx.doc(SeatDoc, to), {
			role: kind,
			work: work(r),
			stamp: by.n,
			candidates,
		});
		saved.child = to;
		return to;
	});
	const result = await runAgent(
		r,
		{
			work: work(r),
			to: id,
			key: `keel:${r.taskId}:${kind}`,
			text,
			stamp: by.n,
			pinned: true,
		},
		ctx,
	);
	return { id, result };
}

const score = {
	kind: "histogram",
	unit: "{score}",
	description: "Blind judge score for a completed arena candidate.",
	attributes: {
		model: {
			type: "string",
			required: true,
			description: "Pinned candidate model choice.",
		},
	},
} as const;
export const telemetry = defineTelemetrySchema({
	version: 1,
	spans: {},
	metrics: { "keel.arena.score": score },
});

async function block(
	r: Runtime,
	procedure: Procedure,
	error: unknown,
	ctx: Context,
) {
	r.signal.throwIfAborted();
	await r.commit(async (tx) => {
		await transition(
			tx,
			work(r),
			{ kind: "blocked", procedure, reason: String(error) },
			r.now(),
		);
		return terminal(null);
	}, ctx);
}

export const arena = once<Batch>("keel.arena", async ({ input }, r, ctx) => {
	const { by, config } = input;
	let joined: DispatchResult[];
	try {
		joined = await seats(
			r,
			input,
			seatOptions.filter((key) => config[key]),
			ctx,
		);
		const selected = seatOptions.filter((key) =>
			joined.some((a) => a.seat === key && a.error !== null),
		);
		if (selected.length) {
			const retry = await commit(r, ctx, async (tx) => {
				const saved = await tx.doc(plan, r.taskId);
				saved.retry ??= await tx.createTask(
					arenaAttempt,
					{ ...input, selected },
					{ ownership: { kind: "task", taskId: r.taskId } },
				);
				return saved.retry;
			});
			const {
				state: { outcome },
			} = await r.waitForTask(retry, ctx);
			if (outcome.status === "completed") joined.push(...outcome.result);
		}
	} catch (error) {
		return block(r, by, error, ctx);
	}
	if (!joined.length) return r.commit(() => terminal(null), ctx);
	let letter = 0;
	const attempts = joined.map((a) => ({
		...a,
		model: config[a.seat as SeatOption]!,
		label: a.answer === null ? null : "ABC"[letter++]!,
	}));
	const candidates = attempts.flatMap(({ label }) => (label ? [label] : []));
	const result: ArenaResult = {
		question: by.question,
		rubric: by.rubric,
		attempts,
		judgement: null,
		judgeFailure: null,
	};
	if (candidates.length) {
		try {
			const { id, result: reply } = await single(
				r,
				input,
				config,
				`${arenaFrame(result)}\n\n${candidatesByLetter(attempts)}`,
				candidates,
				ctx,
			);
			if ("failure" in reply) result.judgeFailure = reply.failure;
			else
				result.judgement =
					(await r.snapshot(SeatDoc, id, ctx))?.judgement ?? null;
		} catch (error) {
			r.signal.throwIfAborted();
			result.judgeFailure = String(error);
		}
	}
	let recorded = false;
	await r.commit(async (tx) => {
		recorded = await completeArena(tx, work(r), by.n, result, r.now());
		return terminal(null);
	}, ctx);
	if (!recorded || !result.judgement) return;
	try {
		const { unit, description } = score;
		const metric = ctx.telemetry.metrics?.histogram("keel.arena.score", {
			unit,
			description,
		});
		for (const a of attempts)
			if (a.label)
				metric?.record(result.judgement.scores[a.label]!, { model: a.model });
	} catch (error) {
		r.report(error);
	}
});

export const challenge = once<Input<"challenge">>(
	"keel.challenge",
	async ({ input }, r, ctx) => {
		const { by } = input;
		let report: string;
		try {
			const arena = (await r.entry(ArenaEntry, by.result, ctx))!.data;
			const proposal = (await r.entry(DocumentEntry, by.proposal, ctx))!.data
				.text;
			const config = await commit(r, ctx, (tx) => options.read(tx));
			const { result } = await single(
				r,
				input,
				config,
				[
					arenaFrame(arena),
					candidatesByLetter(arena.attempts),
					scorecard(arena),
					`Proposal\n${proposal}`,
				].join("\n\n"),
				[],
				ctx,
			);
			if ("failure" in result) throw Error(result.failure);
			if (!result.answer.trim())
				throw Error("The challenger returned no report.");
			report = result.answer;
		} catch (error) {
			return block(r, by, error, ctx);
		}
		await r.commit(async (tx) => {
			await transition(
				tx,
				work(r),
				{ kind: "challenged", n: by.n, report },
				r.now(),
			);
			return terminal(null);
		}, ctx);
	},
);
