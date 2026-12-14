import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import {
	type Conversation,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	type HarnessOptions,
	LiveDoc,
	MemoryStorage,
	type SetTimer,
} from "@earendil-works/pi-durable";
import { faux, newHome, start } from "./helpers.js";

function latch<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function scriptedProvider() {
	const fixture = faux(["a"]);
	const template = fixture.faux.provider;
	const requests = new Map<number, ReturnType<typeof latch<Request>>>();
	const request = (n: number) => {
		let slot = requests.get(n);
		if (slot === undefined) {
			slot = latch<Request>();
			requests.set(n, slot);
		}
		return slot;
	};
	let count = 0;
	type Request = {
		text(delta: string): void;
		think(): void;
		finish(message?: Partial<AssistantMessage>): void;
	};
	const stream: ProviderStreams["streamSimple"] = (
		_model,
		_context,
		options,
	) => {
		const out = createAssistantMessageEventStream();
		const partial = {
			...fauxAssistantMessage(""),
			content: [] as AssistantMessage["content"],
		};
		const finish = (message?: Partial<AssistantMessage>) =>
			out.end({ ...partial, ...message });
		options?.signal?.addEventListener(
			"abort",
			() => finish({ stopReason: "aborted" }),
			{ once: true },
		);
		out.push({ type: "start", partial });
		request(++count).resolve({
			text(delta) {
				let block = partial.content.at(-1);
				if (block?.type !== "text") {
					block = { type: "text", text: "" };
					partial.content.push(block);
					out.push({
						type: "text_start",
						contentIndex: partial.content.length - 1,
						partial,
					});
				}
				block.text += delta;
				out.push({
					type: "text_delta",
					contentIndex: partial.content.length - 1,
					delta,
					partial,
				});
			},
			think() {
				partial.content.push({ type: "thinking", thinking: "Thinking" });
				out.push({
					type: "thinking_delta",
					contentIndex: partial.content.length - 1,
					delta: "Thinking",
					partial,
				});
			},
			finish,
		});
		return out;
	};
	fixture.models.setProvider(
		createProvider({
			id: template.id,
			auth: template.auth,
			api: { stream, streamSimple: stream },
			models: template.getModels(),
		}),
	);
	return { fixture, request: (n = 1) => request(n).promise };
}

function manualTimers() {
	let now = 100_000;
	const pending = new Map<() => void, number>();
	const setTimer: SetTimer = (callback, delay, { background }) => {
		if (background) return undefined;
		pending.set(callback, now + delay);
		return () => {
			pending.delete(callback);
		};
	};
	const fire = () => {
		assert.equal(pending.size, 1, "one foreground timer");
		const next = pending.entries().next().value;
		assert.ok(next);
		const [callback, at] = next;
		now = at;
		pending.delete(callback);
		callback();
	};
	return {
		setTimer,
		now: () => now,
		delays: () => [...pending.values()].map((at) => at - now),
		fire,
		async advance(ms: number) {
			const until = now + ms;
			while (Math.min(...pending.values()) <= until) {
				fire();
				await turn();
			}
			now = until;
		},
	};
}

async function setup(
	t: TestContext,
	{
		registry = createRegistry(),
		partialIntervalMs,
	}: {
		registry?: HarnessOptions["registry"];
		partialIntervalMs?: number;
	} = {},
) {
	const { fixture, request } = scriptedProvider();
	const timers = manualTimers();
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models: fixture.models,
			registry,
			now: timers.now,
			setTimer: timers.setTimer,
			// Keep persistence out of the foreground timer fixture.
			settings: {
				progress: {
					...(partialIntervalMs === undefined ? {} : { partialIntervalMs }),
					persistWithinMs: Infinity,
				},
			},
		},
		context,
	);
	t.after(() => harness.close(context));
	const conversation = await harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: { model: { provider: "faux", modelId: "a" } },
		},
		context,
	);
	const live = () => harness.snapshot(LiveDoc, conversation.id, context);
	await conversation.submit({ type: "input", content: "Answer." }, context);
	return { timers, conversation, live, request };
}

type VisibleMessage = Pick<AssistantMessage, "content" | "stopReason">;
const textOf = (message?: VisibleMessage) =>
	message?.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
const replies = (entries: readonly { kind: string; model?: unknown }[]) =>
	entries
		.filter((entry) => entry.kind === "pi.assistant")
		.flatMap((entry) => entry.model as VisibleMessage[])
		.map((message) => [message.stopReason, textOf(message)]);
const history = async (conversation: Conversation) =>
	replies(
		(await conversation.entries({ order: "ascending" }, 10, undefined, context))
			.items,
	);

// Let stream consumption and MemoryStorage commits run without firing any foreground timers.
const state = async (live: Awaited<ReturnType<typeof setup>>["live"]) => {
	await turn();
	return live();
};

async function withCommitBlocked(
	conversation: Conversation,
	action: () => Promise<void>,
) {
	const release = latch<void>();
	const entered = latch<void>();
	const hold = conversation.commit(async () => {
		entered.resolve();
		await release.promise;
	}, context);
	await entered.promise;
	try {
		await action();
	} finally {
		release.resolve();
		await hold;
	}
}

test("default progress shows first text without advancing time, then coalesces deltas at 32 ms", {
	timeout: 5_000,
}, async (t) => {
	const { timers, conversation, live, request } = await setup(t);
	const response = await request();
	assert.equal(
		(await state(live))?.generation?.message,
		undefined,
		"empty start has no partial",
	);
	assert.deepEqual(timers.delays(), []);
	response.think();
	await turn();
	timers.fire();
	assert.deepEqual((await state(live))?.generation?.message?.content, [
		{ type: "thinking", thinking: "Thinking" },
	]);
	response.text("");
	response.text(" ");
	assert.equal(
		textOf((await state(live))?.generation?.message),
		"",
		"blank text does not lead",
	);

	response.text("Hello");
	assert.equal(
		textOf((await state(live))?.generation?.message),
		" Hello",
		"first displayable text supersedes the pending timer",
	);
	assert.deepEqual(timers.delays(), []);
	response.text(", ");
	await turn();
	response.text("world");
	assert.equal(textOf((await state(live))?.generation?.message), " Hello");
	assert.deepEqual(timers.delays(), [32]);
	timers.fire();
	assert.equal(
		textOf((await state(live))?.generation?.message),
		" Hello, world",
	);
	response.text("!");
	await turn();
	assert.deepEqual(timers.delays(), [32]);
	response.finish();
	await conversation.waitForIdle(context);
	assert.deepEqual(timers.delays(), []);
	assert.equal((await live())?.generation, undefined);
	assert.deepEqual(await history(conversation), [["stop", " Hello, world!"]]);
});

test("default progress publishes after a slow delta and coalesces a burst until the next deadline", {
	timeout: 5_000,
}, async (t) => {
	const { timers, conversation, live, request } = await setup(t);
	const response = await request();
	response.text("First");
	assert.equal(textOf((await state(live))?.generation?.message), "First");

	// A queued start and delta can leave a repeated snapshot inside this gap.
	await timers.advance(40);
	response.text(" second");
	assert.equal(
		textOf((await state(live))?.generation?.message),
		"First second",
		"the provider's 40 ms gap already covers the coalescing interval",
	);
	assert.deepEqual(timers.delays(), []);

	await timers.advance(12);
	response.text(" third");
	assert.equal(
		textOf((await state(live))?.generation?.message),
		"First second",
	);
	response.text(" fourth");
	assert.equal(
		textOf((await state(live))?.generation?.message),
		"First second",
	);
	assert.deepEqual(timers.delays(), [20]);
	timers.fire();
	assert.equal(
		textOf((await state(live))?.generation?.message),
		"First second third fourth",
	);
	response.finish();
	await conversation.waitForIdle(context);
});

test("a backward clock jump does not extend the default coalescing delay", {
	timeout: 5_000,
}, async (t) => {
	const { timers, conversation, live, request } = await setup(t);
	const response = await request();
	response.text("First");
	assert.equal(textOf((await state(live))?.generation?.message), "First");
	await timers.advance(32);

	await timers.advance(-1_000);
	response.text(" more");
	assert.equal(textOf((await state(live))?.generation?.message), "First");
	assert.deepEqual(timers.delays(), [32]);
	timers.fire();
	assert.equal(textOf((await state(live))?.generation?.message), "First more");
	response.finish();
	await conversation.waitForIdle(context);
});

test("explicit partial pacing keeps its first and subsequent writes trailing", {
	timeout: 5_000,
}, async (t) => {
	const { timers, conversation, live, request } = await setup(t, {
		partialIntervalMs: 32,
	});
	const response = await request();
	for (const [delta, prior, expected] of [
		["First", undefined, "First"],
		[" more", "First", "First more"],
	] as const) {
		await timers.advance(40);
		response.text(delta);
		assert.equal(textOf((await state(live))?.generation?.message), prior);
		assert.deepEqual(timers.delays(), [32]);
		timers.fire();
		assert.equal(textOf((await state(live))?.generation?.message), expected);
	}
	response.finish();
	await conversation.waitForIdle(context);
});

test("text arriving during a thinking commit takes the next commit without another timer", {
	timeout: 5_000,
}, async (t) => {
	const { timers, conversation, live, request } = await setup(t);
	const response = await request();
	response.think();
	await turn();
	assert.deepEqual(timers.delays(), [32]);
	await withCommitBlocked(conversation, async () => {
		timers.fire();
		response.text("First while busy");
		await turn();
		assert.deepEqual(timers.delays(), []);
	});
	assert.deepEqual((await state(live))?.generation?.message?.content, [
		{ type: "thinking", thinking: "Thinking" },
		{ type: "text", text: "First while busy" },
	]);
	assert.deepEqual(timers.delays(), []);
	response.finish();
	await conversation.waitForIdle(context);
});

test("terminal classification awaits an admitted leading commit", {
	timeout: 5_000,
}, async (t) => {
	const registry = createRegistry();
	let classified = false;
	registry.install(
		defineExtension({
			name: "observe",
			hooks: [
				{
					task: "pi.generation",
					handlers: {
						afterResponse: () => {
							classified = true;
						},
					},
				},
			],
		}),
	);
	const { timers, conversation, live, request } = await setup(t, { registry });
	const response = await request();
	await withCommitBlocked(conversation, async () => {
		response.text("First");
		await turn();
		response.text(" and final");
		response.finish();
		await turn();
		assert.equal(
			classified,
			false,
			"terminal hook cannot outrun an admitted partial",
		);
		assert.deepEqual(timers.delays(), []);
	});
	await conversation.waitForIdle(context);
	assert.equal(classified, true);
	assert.equal((await state(live))?.generation, undefined);
	assert.deepEqual(timers.delays(), []);
	assert.deepEqual(await history(conversation), [["stop", "First and final"]]);
});

test("abort cancels trailing text and keeps only the committed partial", {
	timeout: 5_000,
}, async (t) => {
	const { timers, conversation, live, request } = await setup(t);
	const response = await request();
	response.text("Keep this");
	assert.equal(textOf((await state(live))?.generation?.message), "Keep this");
	response.text(" (not committed)");
	await turn();
	assert.deepEqual(timers.delays(), [32]);
	await conversation.abort(context);
	const ended = await state(live);
	assert.equal(ended?.runFailure?.reason, "aborted");
	assert.equal(ended?.generation, undefined);
	assert.deepEqual(timers.delays(), []);
	assert.deepEqual(await history(conversation), [["aborted", "Keep this"]]);
});

test("the first text of a retry leads again without reviving the old partial", {
	timeout: 5_000,
}, async (t) => {
	const { timers, conversation, live, request } = await setup(t);
	const first = await request();
	first.text("First try");
	assert.equal(textOf((await state(live))?.generation?.message), "First try");
	first.text(" interrupted");
	await turn();
	first.finish({
		stopReason: "error",
		errorMessage: "503 temporarily unavailable",
	});
	const backoff = (await state(live))?.generation;
	assert.ok(backoff?.retry);
	assert.equal(backoff.message, undefined);
	assert.deepEqual(timers.delays(), [backoff.retry.at - backoff.retry.from]);
	timers.fire();
	const second = await request(2);
	second.text("Second try");
	const generation = (await state(live))?.generation;
	assert.equal(generation?.attempt, 2);
	assert.equal(textOf(generation?.message), "Second try");
	second.finish();
	await conversation.waitForIdle(context);
	assert.deepEqual(timers.delays(), []);
	assert.deepEqual(await history(conversation), [
		["error", "First try interrupted"],
		["stop", "Second try"],
	]);
});

test("running tool output keeps its separate default cadence", {
	timeout: 5_000,
}, async (t) => {
	const entered = latch<void>();
	const writeMore = latch<void>();
	const release = latch<void>();
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "progress",
			tools: [
				defineTool({
					name: "report",
					description: "Report progress",
					parameters: { type: "object", properties: {} },
					async execute(_args, api) {
						api.output("working");
						entered.resolve();
						await writeMore.promise;
						api.output(" still");
						await release.promise;
						return { output: [{ type: "text", text: "done" }] };
					},
				}),
			],
		}),
	);
	const { timers, conversation, live, request } = await setup(t, { registry });
	try {
		(await request()).finish(
			fauxAssistantMessage([fauxToolCall("report", {})], {
				stopReason: "toolUse",
			}),
		);
		await entered.promise;
		assert.equal((await state(live))?.tools?.[0]?.output, "working");
		writeMore.resolve();
		assert.equal((await state(live))?.tools?.[0]?.output, "working");
		assert.deepEqual(timers.delays(), [100]);
		timers.fire();
		assert.equal((await state(live))?.tools?.[0]?.output, "working still");
	} finally {
		writeMore.resolve();
		release.resolve();
	}
	(await request(2)).finish(fauxAssistantMessage("Finished"));
	await conversation.waitForIdle(context);
});

test("project and permanent chat deliver partial text over SSE and recover committed text on reopen", {
	timeout: 10_000,
}, async (t) => {
	const { fixture, request } = scriptedProvider();
	const home = await newHome();
	let server = await start({ home, models: fixture });
	t.after(async () => {
		await server.close();
		await rm(home, { recursive: true, force: true });
	});
	const call = async (name: string, body: unknown = {}) => {
		const reply = await server.call(name, body);
		assert.equal(reply.status, 200, JSON.stringify(reply.body));
		return reply.body.result;
	};
	await call("bind", { project: "p", workdir: home, extensions: [] });
	const { conversation } = await call("create", {
		project: "p",
		model: "faux/a",
	});
	const permanent = await call("serverChat");
	const chat = {
		project: permanent.project,
		conversation: permanent.conversation,
	};
	await call("setModel", { ...chat, model: "faux/a" });
	const project = { project: "p", conversation };
	const open = async (target: typeof project) => {
		const watch = server.watch("open", target);
		t.after(() => watch.close());
		await watch.until((w) => w.value !== undefined);
		return watch;
	};
	const ask = (target: typeof project) =>
		call("input", { ...target, text: "Answer.", requestId: "request" });
	const active = (watch: Awaited<ReturnType<typeof open>>) =>
		watch.value.docs["pi.live"];
	const projectWatch = await open(project);
	await ask(project);
	const first = await request();
	first.text("Project partial");
	await projectWatch.until(
		(w) => textOf(active(w).generation?.message) === "Project partial",
	);
	first.finish();
	await projectWatch.until((w) => active(w).run === undefined);
	assert.equal(active(projectWatch).generation, undefined);
	assert.deepEqual(replies(projectWatch.value.entries), [
		["stop", "Project partial"],
	]);

	const chatWatch = await open(chat);
	await ask(chat);
	(await request(2)).text("Before close");
	await chatWatch.until(
		(w) => textOf(active(w).generation?.message) === "Before close",
	);
	server = await server.restart();
	const reopened = await open(chat);
	const resumed = await request(3);
	resumed.text("After reopen");
	await reopened.until(
		(w) => textOf(active(w).generation?.message) === "After reopen",
	);
	resumed.finish();
	await reopened.until((w) => active(w).run === undefined);
	assert.equal(active(reopened).generation, undefined);
	assert.deepEqual(replies(reopened.value.entries), [
		["aborted", "Before close"],
		["stop", "After reopen"],
	]);
});
