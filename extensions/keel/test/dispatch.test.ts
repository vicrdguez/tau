import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	createRegistry,
	defineExtension,
	defineTool,
	MemoryStorage,
} from "tau/durable";
import { compile, obj } from "tau/schema";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import {
	type DispatchJob,
	type DispatchResult,
	dispatchTool,
	fanOut,
} from "../src/dispatch/index.ts";
import { latch } from "./toy.ts";

async function stopped(signal: AbortSignal | undefined): Promise<never> {
	assert.ok(signal);
	signal.throwIfAborted();
	return new Promise((_, reject) =>
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		}),
	);
}

const jobs = [
	{ seat: "slow", question: "first question" },
	{ seat: "quick", question: "second question" },
] satisfies [DispatchJob, DispatchJob];
async function setup(t: TestContext) {
	const registry = createRegistry();
	const models = createModels();
	const parent = fauxProvider({ provider: "parent" });
	const slow = fauxProvider({ provider: "slow" });
	const quick = fauxProvider({ provider: "quick" });
	for (const p of [parent, slow, quick]) models.setProvider(p.provider);
	const recursionProbe = defineTool({
		name: "recursion_probe",
		description: "Attempt to invoke fan-out from a dispatch child",
		parameters: obj({}),
		async execute(_, api, c) {
			await fanOut(api, roster, [{ seat: "quick", question: "nested" }], c);
			return {};
		},
	});
	const roundProbe = defineTool({
		name: "round_probe",
		description: "Complete one tool round",
		parameters: obj({}),
		async execute() {
			return {};
		},
	});
	const probeExtension = defineExtension({
		name: "recursion",
		tools: [recursionProbe, roundProbe],
	});
	const roster = {
		resolve: (_tx: unknown, _caller: unknown, { seat }: DispatchJob) => {
			const provider =
				seat === "slow"
					? slow
					: seat === "quick" || seat === "offline"
						? quick
						: undefined;
			return (
				provider && {
					model: {
						provider: provider.getModel().provider,
						modelId: seat === "offline" ? "missing" : provider.getModel().id,
					},
					extensions: [probeExtension],
					tools: [recursionProbe, roundProbe],
					instructions: `Instructions for ${seat}`,
				}
			);
		},
	};
	const extension = defineExtension({
		name: "independent-toy",
		tools: [dispatchTool(roster)],
	});
	registry.install(extension);
	registry.install(probeExtension);
	const { harness } = await openStore(
		new MemoryStorage(),
		{ registry, models },
		ctx,
	);
	t.after(() => harness.close(ctx));
	const root = await harness.root(ctx, {
		agent: {
			model: { provider: "parent", modelId: parent.getModel().id },
			extensions: [extension],
			maxTurns: 9,
		},
	});
	harness.resume();
	const start = async (input: DispatchJob[] = jobs) => {
		parent.setResponses([
			fauxAssistantMessage([fauxToolCall("dispatch", { jobs: input })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("parent done"),
		]);
		return root.submit({ type: "input", content: "delegate" }, ctx);
	};
	const owned = () =>
		harness.commit(async (tx) => {
			const tool = (
				await tx.scanTasks({ kind: "pi.tool", conversationId: root.id }, 10)
			).items[0];
			return tool
				? (await tx.scanConversations({ ownerTaskId: tool.id }, 10)).items
				: [];
		}, ctx);
	const result = async () => {
		await root.waitForIdle(ctx);
		const entry = (await root.entries({}, 100, undefined, ctx)).items
			.flatMap(({ model }) => model ?? [])
			.find((message) => message.role === "toolResult");
		assert.ok(entry?.role === "toolResult");
		const content = entry.content[0];
		assert.ok(content?.type === "text");
		return { error: entry.isError, text: content.text };
	};
	return { harness, root, quick, slow, start, owned, result };
}

test("toy extension injects seat models and closed tools; join keeps job order despite completion order", {
	timeout: 3000,
}, async (t) => {
	const quickStarted = latch<void>();
	const releaseSlow = latch<void>();
	t.after(() => releaseSlow.resolve());
	const x = await setup(t);
	x.slow.setResponses([
		async (context) => {
			const system = context.messages.filter((m) => m.role === "system");
			assert.match(JSON.stringify(system), /Instructions for slow/);
			assert.deepEqual(
				system.flatMap((m) => m.toolsAdded?.map(({ name }) => name) ?? []),
				["recursion_probe", "round_probe"],
			);
			await releaseSlow.promise;
			return fauxAssistantMessage("first answer");
		},
	]);
	x.quick.setResponses([
		() => {
			quickStarted.resolve();
			return fauxAssistantMessage("second answer");
		},
	]);
	await x.start();
	await quickStarted.promise;
	const children = await Promise.all(
		(await x.owned()).map(({ id }) => x.harness.conversation(id, ctx)),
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
	releaseSlow.resolve();
	const result = await x.result();
	assert.equal(result.error, false);
	assert.deepEqual(
		(JSON.parse(result.text) as DispatchResult[]).map(({ seat, answer }) => [
			seat,
			answer,
		]),
		[
			["slow", "first answer"],
			["quick", "second answer"],
		],
	);
	assert.equal((await x.owned()).length, 2);
});

test("dispatch joins readable child failures without losing a sibling's answer", {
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
	await x.start([...jobs, { seat: "offline", question: "Try offline" }]);
	const result = await x.result();
	assert.equal(result.error, false);
	const [failed, okay, offline] = JSON.parse(result.text) as DispatchResult[];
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
});

test("dispatch shows a readable failure once when the detail repeats the reason", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	x.slow.setResponses([
		fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "  model_error  ",
		}),
	]);
	await x.start([jobs[0]]);
	const [failed] = JSON.parse((await x.result()).text) as DispatchResult[];
	assert.equal(failed?.answer, null);
	assert.match(failed?.error ?? "", /The model request failed/i);
	assert.equal(failed?.error?.match(/model_error/g)?.length, 1);
});

test("a new dispatch child answers after 65 tool rounds despite its parent's cap", {
	timeout: 5000,
}, async (t) => {
	const x = await setup(t);
	x.slow.setResponses([
		...Array.from({ length: 65 }, (_, i) =>
			fauxAssistantMessage(
				[fauxToolCall("round_probe", {}, { id: `round-${i}` })],
				{ stopReason: "toolUse" },
			),
		),
		fauxAssistantMessage("answer after 65 rounds"),
	]);
	await x.start([jobs[0]]);
	const result = await x.result();
	assert.equal(result.error, false);
	const [child] = JSON.parse(result.text) as DispatchResult[];
	assert.equal(child?.error, null);
	assert.equal(child?.answer, "answer after 65 rounds");
});

test("aborting the caller stops an owned child while it waits for a model response", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	x.slow.setResponses([
		(_, options) => {
			markStarted();
			return stopped(options?.signal);
		},
	]);
	await x.start([jobs[0]]);
	await started;
	await x.root.abort(ctx);
	const [child] = await x.owned();
	assert.ok(child);
	const handle = await x.harness.conversation(child.id, ctx);
	assert.ok(handle);
	await handle.waitForIdle(ctx);
	const unfinished = await x.harness.commit(
		async (tx) =>
			(await tx.scanTasks({ conversationId: child.id }, 10)).items.filter(
				(task) => task.state.status !== "terminal",
			),
		ctx,
	);
	assert.deepEqual(unfinished, []);
});

test("an owned child cannot dispatch even when another tool exposes fan-out", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	x.slow.setResponses([
		fauxAssistantMessage([fauxToolCall("recursion_probe", {})], {
			stopReason: "toolUse",
		}),
		({ messages }) => {
			const result = messages.find((m) => m.role === "toolResult");
			assert.ok(result?.role === "toolResult" && result.isError);
			assert.match(JSON.stringify(result.content), /child.*cannot dispatch/i);
			return fauxAssistantMessage("no nested dispatch");
		},
	]);
	await x.start([jobs[0]]);
	assert.match((await x.result()).text, /no nested dispatch/);
	assert.equal(x.quick.state.callCount, 0);
});

test("the tool schema permits one to eight dispatch jobs", () => {
	const schema = compile(dispatchTool({ resolve: () => undefined }).parameters);
	for (const [length, expected] of [
		[0, false],
		[1, true],
		[8, true],
		[9, false],
	] as const)
		assert.equal(
			schema.validate({ jobs: Array.from({ length }, () => jobs[0]) }).ok,
			expected,
		);
});

test("an unknown last seat refuses the whole batch before starting any children", {
	timeout: 3000,
}, async (t) => {
	const x = await setup(t);
	await x.start([jobs[0], { seat: "unknown", question: "no" }]);
	assert.equal((await x.result()).error, true);
	assert.deepEqual(await x.owned(), []);
});
