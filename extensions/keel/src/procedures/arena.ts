import { prose, role, setConversationName } from "tau";
import type { Context } from "tau/chord";
import {
	type ConversationId,
	defineDoc,
	type TaskId,
	type TaskRuntime,
} from "tau/durable";
import { commit, once, runAgent } from "../agent.ts";
import {
	type DispatchResult,
	type DispatchRoster,
	fanOut,
} from "../dispatch/index.ts";
import type { Procedure } from "../machine.ts";
import { candidatesByLetter, scorecard } from "../messages.ts";
import {
	configuredSeats,
	type KeelOptions,
	type SeatOption,
} from "../options.ts";
import { settings } from "../roles.ts";
import { completeArena, Refused, transition, workTitle } from "../shell.ts";
import {
	ArenaEntry,
	type ArenaResult,
	DocumentEntry,
	InputEntry,
	SeatDoc,
	type WorkId,
} from "../work.ts";

const dir = `${import.meta.dirname}/../prose/agents`;
const seatInput = prose(dir, "seat-input.md", ["task"]);
const judgeInput = prose(dir, "judge-input.md", [
	"task",
	"rubric",
	"candidates",
]);
const challengeInput = prose(dir, "challenger-input.md", [
	"task",
	"rubric",
	"candidates",
	"scorecard",
	"proposal",
]);

type SeatPrompt = { seat: SeatOption; task: string };
type Input<K extends "arena" | "challenge"> = {
	by: Extract<Procedure, { kind: K }>;
	root: string;
	config: KeelOptions;
};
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
	input: Input<"arena">,
	selected: SeatPrompt[],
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
					settings(
						"seat",
						config,
						root,
						r.registry.extension("keel")!,
						seat,
						r.registry.extension("webkit"),
					) as Awaited<ReturnType<DispatchRoster["resolve"]>>,
				async created(tx, ids) {
					await transition(
						tx,
						work(r),
						{ kind: "created", by, conversations: ids },
						r.now(),
					);
					const name = await workTitle(tx, work(r));
					for (const [i, id] of ids.entries()) {
						Object.assign(await tx.doc(SeatDoc, id), {
							work: work(r),
							role: "seat",
							stamp: by.n,
						});
						await setConversationName(
							tx,
							id,
							`seat ${selected[i]!.seat.at(-1)} · ${name}`,
						);
					}
				},
			},
			selected.map(({ seat, task }) => ({
				seat,
				question: seatInput({ task }),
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
	Input<"arena"> & { selected: SeatPrompt[] },
	DispatchResult[]
>("keel.arena-attempt", async ({ input }, r, ctx) => {
	const results = await seats(r, input, input.selected, ctx);
	await r.commit(() => terminal(results), ctx);
});
async function single(
	r: Runtime,
	{ by, root, config }: Input<"arena"> | Input<"challenge">,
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
				settings(
					kind,
					config,
					root,
					r.registry.extension("keel")!,
					by.kind === "arena" && "rubric" in by.brief
						? `${by.brief.kind}_judge`
						: undefined,
					r.registry.extension("webkit"),
				),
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
		await setConversationName(
			tx,
			to,
			`${kind} · ${await workTitle(tx, work(r))}`,
		);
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
		},
		ctx,
	);
	return { id, result };
}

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

export const arena = once<Input<"arena">>(
	"keel.arena",
	async ({ input }, r, ctx) => {
		const { by, config } = input;
		const { brief } = by;
		const roster = configuredSeats(brief.kind, config).flatMap((seat, i) => {
			const task = "tasks" in brief ? brief.tasks[i] : brief.task;
			return task === undefined ? [] : [{ seat, task }];
		});
		let joined: DispatchResult[];
		try {
			joined = await seats(r, input, roster, ctx);
			const selected = roster.filter(({ seat }) =>
				joined.some((a) => a.seat === seat && a.error !== null),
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
			label:
				a.answer === null || !("rubric" in brief) ? null : "ABC"[letter++]!,
		}));
		const candidates = attempts.flatMap(({ label }) => (label ? [label] : []));
		const result: ArenaResult = {
			lead: by.lead,
			brief,
			attempts,
			judgement: null,
			judgeFailure: null,
		};
		if ("rubric" in brief && candidates.length) {
			try {
				const { id, result: reply } = await single(
					r,
					input,
					judgeInput({
						task: brief.task,
						rubric: brief.rubric,
						candidates: candidatesByLetter(attempts),
					}),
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
		await r.commit(async (tx) => {
			await completeArena(tx, work(r), by.n, result, r.now());
			return terminal(null);
		}, ctx);
	},
);

export const challenge = once<Input<"challenge">>(
	"keel.challenge",
	async ({ input }, r, ctx) => {
		const { by } = input;
		let report: string;
		try {
			const arena = (await r.entry(ArenaEntry, by.result, ctx))!.data;
			const proposal = (await r.entry(DocumentEntry, by.proposal, ctx))!.data
				.text;
			const { brief } = arena;
			if (!("rubric" in brief))
				throw Error("The challenger needs an architecture arena.");
			const { result } = await single(
				r,
				input,
				challengeInput({
					task: brief.task,
					rubric: brief.rubric,
					candidates: candidatesByLetter(arena.attempts),
					scorecard: scorecard(arena),
					proposal,
				}),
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
