import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { role } from "tau";
import { type Context, BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	type ConversationId,
	createRegistry,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	MemoryStorage,
	openNodeSqliteStorage,
	type Storage,
	type TaskId,
	type Tx,
} from "tau/durable";
import { obj } from "tau/schema";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import {
	type DispatchResult,
	type DispatchRoster,
	fanOut,
} from "../src/dispatch/index.ts";
import { latch } from "./toy.ts";

type Job = { seat: string; question: string };
const jobs = [
	{ seat: "slow", question: "first question" },
	{ seat: "quick", question: "second question" },
] satisfies [Job, Job];
const round = defineTool({
	name: "round_probe",
	description: "Complete one tool round",
	parameters: obj({}),
	async execute() {
		return {};
	},
});
const callerOnly = defineTool({ ...round, name: "caller_probe" });
const seatTools = defineExtension({
	name: "dispatch-probes",
	tools: [round, callerOnly],
});
const toolRound = (i: number) =>
	fauxAssistantMessage([fauxToolCall(round.name, {}, { id: `round-${i}` })], {
		stopReason: "toolUse",
	});

function stopped(signal: AbortSignal): Promise<never> {
	signal.throwIfAborted();
	return new Promise((_, reject) =>
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		}),
	);
}

async function setup(
	t: TestContext,
	{
		storage = new MemoryStorage(),
		now = Date.now,
		beforeComplete,
	}: {
		storage?: Storage;
		now?: () => number;
		beforeComplete?: (signal: AbortSignal) => Promise<void>;
	} = {},
) {
	const slow = fauxProvider({
		provider: "slow",
		models: [{ id: "slow-model", reasoning: true }],
	});
	const quick = fauxProvider({
		provider: "quick",
		models: [{ id: "quick-model", reasoning: true }],
	});
	const models = createModels();
	models.setProvider(slow.provider);
	models.setProvider(quick.provider);
	const roster: DispatchRoster<Job> = {
		resolve({ seat }) {
			if (seat !== "slow" && seat !== "quick" && seat !== "offline")
				throw new Error(`Dispatch seat not available: ${seat}`);
			const model = (seat === "slow" ? slow : quick).getModel();
			return {
				model: {
					provider: model.provider,
					modelId: seat === "offline" ? "missing" : model.id,
				},
				extensions: [seatTools],
				tools: seat === "slow" ? [round] : [],
				instructions: `Instructions for ${seat}`,
				...(seat === "slow" && { thinkingLevel: "high" }),
			};
		},
		async created() {},
	};
	const batch = defineTask<Job[], { phase: "join" }, DispatchResult[]>({
		name: "dispatch-probe.batch",
		version: 1,
		initial: () => ({ phase: "join" }),
		phases: {
			async join({ input }, r, context) {
				const result = await fanOut(
					{
						taskId: r.taskId,
						conversationId: r.conversationId,
						conversation: r.conversation.bind(r),
						async commit<T>(fn: (tx: Tx) => T | Promise<T>, c: Context) {
							let value!: T;
							await r.commit(async (tx) => {
								value = await fn(tx);
								return undefined;
							}, c);
							return value;
						},
					},
					roster,
					input,
					context,
				);
				await beforeComplete?.(r.signal);
				await r.commit(
					() => ({
						status: "terminal",
						outcome: { status: "completed", result },
					}),
					context,
				);
			},
		},
		async abort(_task, r, context) {
			await r.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				context,
			);
		},
	});
	const extension = defineExtension({ name: "dispatch-probe", tasks: [batch] });
	const registry = createRegistry();
	registry.install(extension);
	registry.install(seatTools);
	const { harness } = await openStore(storage, { registry, models, now }, ctx);
	t.after(() => harness.close(ctx));
	async function enqueue(input: Job[] = jobs) {
		const parent = await harness.root(ctx, {
			agent: {
				extensions: [extension, seatTools],
				modelTools: [callerOnly],
				thinkingLevel: "medium",
				maxTurns: 9,
			},
		});
		const task = await parent.commit(
			(tx) =>
				tx.createTask(batch, input, { ownership: { kind: "conversation" } }),
			ctx,
		);
		return { parent, task };
	}
	const owned = (task: TaskId) =>
		harness.commit(
			async (tx) =>
				(await tx.scanConversations({ ownerTaskId: task }, 10)).items.map(
					({ id }) => id,
				),
			ctx,
		);
	const outcome = async (task: TaskId<DispatchResult[]>) =>
		(await harness.waitForTask(task, ctx)).state.outcome;
	async function joined(task: TaskId<DispatchResult[]>) {
		const end = await outcome(task);
		assert.equal(end.status, "completed", JSON.stringify(end));
		return end.result;
	}
	const submissions = async (conversationId: ConversationId) =>
		(await storage.scanSubmissions({ conversationId }, 10, undefined, ctx))
			.items;
	return {
		harness,
		slow,
		quick,
		roster,
		enqueue,
		owned,
		outcome,
		joined,
		submissions,
	};
}

test("fan-out gives each seat its roster settings and joins in job order", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	const releaseSlow = latch<void>();
	const quickStarted = latch<void>();
	x.slow.setResponses([
		async ({ messages }, options, _state, model) => {
			const system = messages.filter((m) => m.role === "system");
			assert.match(JSON.stringify(system), /Instructions for slow/);
			assert.deepEqual(
				system.flatMap((m) => m.toolsAdded?.map(({ name }) => name) ?? []),
				["round_probe"],
			);
			assert.equal(model.id, "slow-model");
			assert.equal(options?.reasoning, "high");
			await releaseSlow.promise;
			return fauxAssistantMessage("first answer");
		},
	]);
	x.quick.setResponses([
		({ messages }, options, _state, model) => {
			quickStarted.resolve();
			const system = messages.filter((m) => m.role === "system");
			assert.match(JSON.stringify(system), /Instructions for quick/);
			assert.deepEqual(
				system.flatMap((m) => m.toolsAdded ?? []),
				[],
			);
			assert.equal(model.id, "quick-model");
			assert.equal(options?.reasoning, undefined);
			return fauxAssistantMessage("second answer");
		},
	]);
	const { task } = await x.enqueue();
	x.harness.resume();
	try {
		await quickStarted.promise;
		const children = await Promise.all(
			(await x.owned(task)).map((id) => x.harness.conversation(id, ctx)),
		);
		const quick = (
			await Promise.all(
				children.map(async (child) =>
					(await child?.agent(ctx))?.model?.provider === "quick"
						? child
						: undefined,
				),
			)
		).find(Boolean);
		assert.ok(quick);
		await quick.waitForIdle(ctx);
		assert.equal((await x.submissions(quick.id))[0]?.status, "done");
	} finally {
		releaseSlow.resolve();
	}
	assert.deepEqual(
		(await x.joined(task)).map(({ seat, answer, error }) => ({
			seat,
			answer,
			error,
		})),
		[
			{ seat: "slow", answer: "first answer", error: null },
			{ seat: "quick", answer: "second answer", error: null },
		],
	);
});

test("fan-out joins readable seat failures alongside a sibling's answer", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	x.slow.setResponses([
		fauxAssistantMessage(
			[{ type: "thinking", thinking: "private reasoning" }],
			{
				stopReason: "error",
				errorMessage: `Provider rejected the request. ${"x".repeat(4000)} end of diagnostic`,
				responseId: "private metadata",
			},
		),
	]);
	x.quick.setResponses([fauxAssistantMessage("sibling answer")]);
	const { task } = await x.enqueue([
		...jobs,
		{ seat: "offline", question: "Try offline" },
	]);
	const [failed, okay, offline] = await x.joined(task);
	assert.equal(failed?.answer, null);
	assert.ok(failed?.error);
	assert.match(
		failed.error,
		/^Provider rejected the request\. .*\(model_error\)$/,
	);
	assert.doesNotMatch(failed.error, /end of diagnostic|private/);
	assert.ok(failed.error.length < 1000);
	assert.equal(offline?.answer, null);
	assert.match(offline?.error ?? "", /No model.*\(no_model\)/i);
	assert.equal(okay?.answer, "sibling answer");
	assert.equal(okay?.error, null);
});

test("fan-out shows a failure detail matching the reason only once", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	x.slow.setResponses([
		fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "  model_error  ",
		}),
	]);
	const { task } = await x.enqueue([jobs[0]]);
	const [failed] = await x.joined(task);
	assert.equal(failed?.answer, null);
	assert.match(failed?.error ?? "", /The model request failed/i);
	assert.equal(failed?.error?.match(/model_error/g)?.length, 1);
});

test("a seat answers after 65 tool rounds despite the caller's cap", {
	timeout: 5000,
}, async (t) => {
	const x = await setup(t);
	x.slow.setResponses([
		...Array.from({ length: 65 }, (_, i) => toolRound(i)),
		({ messages }) => {
			const results = messages.filter(
				(m) => m.role === "toolResult" && !m.isError,
			);
			assert.equal(results.length, 65);
			return fauxAssistantMessage("answer after 65 rounds");
		},
	]);
	const { task } = await x.enqueue([jobs[0]]);
	const [child] = await x.joined(task);
	assert.equal(child?.error, null);
	assert.equal(child?.answer, "answer after 65 rounds");
});

test("aborting the caller stops its owned seat while the model is pending", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	const entered = latch<AbortSignal>();
	x.slow.setResponses([
		(_, options) => {
			const signal = options?.signal;
			assert.ok(signal);
			entered.resolve(signal);
			return stopped(signal);
		},
	]);
	const { parent, task } = await x.enqueue([jobs[0]]);
	x.harness.resume();
	const signal = await entered.promise;
	await parent.abort(ctx);
	assert.ok(signal.aborted);
	assert.equal((await x.outcome(task)).status, "aborted");
	const [id] = await x.owned(task);
	assert.ok(id);
	const child = await x.harness.conversation(id, ctx);
	assert.ok(child);
	await child.waitForIdle(ctx);
	assert.partialDeepStrictEqual((await x.submissions(id))[0], {
		status: "unanswered",
		reason: "aborted",
	});
});

test("fan-out refuses invalid jobs before any child starts", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	for (const [input, message] of [
		[[], /Give dispatch jobs/],
		[[{ seat: " ", question: "valid question" }], /Give dispatch jobs/],
		[[{ seat: "slow", question: " " }], /Give dispatch jobs/],
		[
			[jobs[0], { seat: "unknown", question: "no" }],
			/Dispatch seat not available: unknown/,
		],
	] as const) {
		const { task } = await x.enqueue([...input]);
		const end = await x.outcome(task);
		assert.equal(end.status, "faulted");
		assert.match(end.error.message, message);
		assert.deepEqual(await x.owned(task), []);
	}
	assert.equal(x.slow.state.callCount, 0);
	assert.equal(x.quick.state.callCount, 0);
});

async function sqliteFile(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "keel-fan-out-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return join(dir, "store.sqlite");
}

test("a restarted batch rejoins its original children and completed submissions", {
	timeout: 5000,
}, async (t) => {
	const file = await sqliteFile(t);
	const joined = latch<void>();
	const x = await setup(t, {
		storage: await openNodeSqliteStorage(file),
		async beforeComplete(signal) {
			joined.resolve();
			await stopped(signal);
		},
	});
	x.slow.setResponses([fauxAssistantMessage("first answer")]);
	x.quick.setResponses([fauxAssistantMessage("second answer")]);
	const { task } = await x.enqueue();
	x.harness.resume();
	await joined.promise;
	const ids = await x.owned(task);
	assert.equal(ids.length, 2);
	const submitted = await Promise.all(ids.map(x.submissions));
	for (const records of submitted) {
		assert.equal(records.length, 1);
		assert.equal(records[0]?.status, "done");
	}
	await x.harness.close(ctx);

	const reopened = await setup(t, {
		storage: await openNodeSqliteStorage(file),
	});
	const result = await reopened.joined(task);
	assert.deepEqual(
		result.map(({ conversation }) => conversation),
		ids,
	);
	assert.deepEqual(
		result.map(({ answer, error }) => [answer, error]),
		[
			["first answer", null],
			["second answer", null],
		],
	);
	assert.deepEqual(await reopened.owned(task), ids);
	assert.deepEqual(await Promise.all(ids.map(reopened.submissions)), submitted);
	assert.equal(reopened.slow.state.callCount, 0);
	assert.equal(reopened.quick.state.callCount, 0);
});

const legacyPlan = defineDoc<{
	deadline: number;
	jobs: (Job & { conversation: ConversationId })[];
}>({
	kind: "dispatch.plan",
	scope: "task",
	version: 1,
	initial: () => ({ deadline: 0, jobs: [] }),
	checkpointWhen: () => false,
});

test("restart rejoins a partly admitted v1 plan without its expired deadline or round cap", {
	timeout: 5000,
}, async (t) => {
	const file = await sqliteFile(t);
	const started = 1_800_000_000_000;
	const x = await setup(t, {
		storage: await openNodeSqliteStorage(file),
		now: () => started,
	});
	const { task } = await x.enqueue();
	// Seed the old writer's persisted plan and first admission while scheduling is paused.
	const [slow, quick] = await x.harness.commit(async (tx) => {
		const plan = await tx.doc(legacyPlan, task);
		plan.deadline = started + 20 * 60_000;
		for (const job of jobs) {
			const conversation = await role(
				tx,
				{ ...x.roster.resolve(job), maxTurns: 1, modelTools: null },
				{ kind: "task", taskId: task },
			);
			plan.jobs.push({ ...job, conversation });
		}
		return plan.jobs.map(({ conversation }) => conversation);
	}, ctx);
	assert.ok(slow && quick);
	const child = await x.harness.conversation(slow, ctx);
	assert.ok(child);
	const admitted = await x.harness.commit(
		(tx) =>
			child.admit(tx, {
				type: "input",
				content: jobs[0].question,
				requestId: `dispatch:${task}:0`,
				whenBusy: "reject",
			}),
		ctx,
	);
	await x.harness.close(ctx);

	const reopened = await setup(t, {
		storage: await openNodeSqliteStorage(file),
		now: () => started + 2 * 60 * 60_000,
	});
	reopened.slow.setResponses([
		toolRound(0),
		toolRound(1),
		fauxAssistantMessage("after two rounds"),
	]);
	reopened.quick.setResponses([fauxAssistantMessage("second answer")]);
	assert.deepEqual(await reopened.joined(task), [
		{
			seat: "slow",
			conversation: slow,
			answer: "after two rounds",
			error: null,
		},
		{
			seat: "quick",
			conversation: quick,
			answer: "second answer",
			error: null,
		},
	]);
	assert.deepEqual(await reopened.owned(task), [slow, quick]);
	assert.deepEqual(
		(await reopened.submissions(slow)).map(({ id }) => id),
		[admitted],
	);
	assert.equal((await reopened.submissions(quick)).length, 1);
});
