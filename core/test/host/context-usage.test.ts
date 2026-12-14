import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	type Context,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	createRegistry,
	defineExtension,
	Harness,
	LiveDoc,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { catalogProvider } from "../../src/command/catalog.js";
import { faux, newHome, start, until } from "./helpers.js";

function latch<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function scriptedModels() {
	const fixture = faux(["vendor/chat", "b"]);
	const template = fixture.faux.provider;
	type Request = {
		context: Context;
		answer: (tokens: number, opts?: { error?: string; model?: string }) => void;
	};
	let request = latch<Request>();
	const stream: ProviderStreams["streamSimple"] = (model, context, options) => {
		const out = createAssistantMessageEventStream();
		const initial = { ...fauxAssistantMessage("Got it."), model: model.id };
		options?.signal?.addEventListener(
			"abort",
			() => {
				out.end({ ...initial, stopReason: "aborted" });
			},
			{ once: true },
		);
		request.resolve({
			context,
			answer: (tokens, opts) => {
				out.end({
					...initial,
					model: opts?.model ?? initial.model,
					usage: { ...initial.usage, input: tokens, totalTokens: tokens },
					...(opts?.error === undefined
						? {}
						: {
								stopReason: "error",
								errorMessage: opts.error,
							}),
				});
			},
		});
		return out;
	};
	const provider = createProvider({
		id: template.id,
		auth: template.auth,
		api: { stream, streamSimple: stream },
		models: template.getModels(),
	});
	return {
		fixture,
		next: () => {
			request = latch<Request>();
			return request.promise;
		},
		window: (tokens: number) =>
			fixture.models.setProvider(
				catalogProvider(provider, undefined, {
					"faux/vendor/chat": tokens,
				}),
			),
	};
}

test("HTTP summaries persist per-call estimates and provider counts, and drop stale samples", {
	timeout: 10_000,
}, async (t) => {
	const models = scriptedModels();
	models.window(64_000);
	const home = await newHome();
	let s = await start({ home, models: models.fixture });
	t.after(async () => {
		await s.close();
		await rm(home, { recursive: true, force: true });
	});
	const project = "p";
	const call = async (name: string, body = {}) => {
		const reply = await s.call(name, { project, ...body });
		assert.equal(reply.status, 200, JSON.stringify(reply.body));
		return reply.body.result;
	};
	await call("bind", { workdir: home, extensions: [] });
	const model = "faux/vendor/chat";
	const { conversation } = await call("create", { model });
	const target = { conversation };
	const row = async () => (await call("conversations")).items[0];
	const summary = { conversation, model, state: "idle" };
	let windowTokens = 64_000;
	const usage = (usedTokens?: number, estimated?: boolean) =>
		usedTokens === undefined
			? { windowTokens }
			: { windowTokens, usedTokens, estimated };
	const expectRow = async (contextUsage = usage(), fields = {}) =>
		assert.deepEqual(await row(), { ...summary, ...fields, contextUsage });
	await expectRow();
	const request = async (text: string, expected?: number) => {
		const pending = models.next();
		await call("input", { ...target, text, requestId: text });
		const req = await pending;
		const tokens = estimateContextTokens(req.context.messages).tokens;
		assert.ok(tokens > 0);
		if (expected !== undefined) assert.equal(tokens, expected);
		await expectRow(usage(tokens, true), { state: "running" });
		return { ...req, tokens };
	};
	const idle = () =>
		until("idle summary", async () => (await row()).state === "idle");
	const setModel = (model: string) => call("setModel", { ...target, model });

	(await request("First turn")).answer(601);
	await idle();
	await expectRow(usage(601, false));
	windowTokens = 96_000;
	models.window(windowTokens);
	s = await s.restart();
	await expectRow(usage(601, false));

	(await request("Second!", 603)).answer(677);
	await idle();
	await expectRow(usage(677, false));
	const zero = await request("Zero counts");
	zero.answer(0);
	await idle();
	await expectRow(usage(zero.tokens + 2, true));
	(await request("Mismatched answer")).answer(1234, { model: "b" });
	await idle();
	await expectRow();

	const failed = await request("Fail");
	failed.answer(9000, { error: "private provider detail" });
	await until("failed summary", async () => (await row()).state === "failed");
	await expectRow(usage(failed.tokens, true), {
		state: "failed",
		runFailureReason: "model_error",
	});
	const stopped = await request("Stop");
	await call("stop", target);
	await expectRow(usage(stopped.tokens, true), {
		state: "failed",
		runFailureReason: "aborted",
	});

	const outdated = await request("Switch while working");
	await setModel("faux/b");
	await expectRow(
		{ windowTokens: 128_000 },
		{ model: "faux/b", state: "running" },
	);
	await setModel(model);
	await expectRow(usage(), { state: "running" });
	outdated.answer(999);
	await idle();
	await expectRow();

	(await request("Recovery")).answer(733);
	await idle();
	await setModel(model);
	await expectRow(usage(733, false));
	await setModel("faux/b");
	await setModel(model);
	await expectRow();
});

test("context rewrites invalidate usage without copying it to forks or reviving it from an in-flight answer", async (t) => {
	const { models, faux: provider } = faux();
	const registry = createRegistry();
	const compactor = defineExtension({
		name: "compact",
		hooks: [
			{
				task: "pi.compaction",
				handlers: {
					beforeCompact: () => ({
						kind: "summary",
						summary: "Compact history.",
					}),
				},
			},
		],
	});
	registry.install(compactor);
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models, registry },
		context,
	);
	t.after(() => harness.close(context));
	const ownerless = { ownership: { kind: "ownerless" } } as const;
	const conversation = await harness.createConversation(
		{
			...ownerless,
			agent: {
				model: { provider: "faux", modelId: "a" },
				compaction: { keepRecentTokens: 0 },
			},
		},
		context,
	);
	const sample = async (id = conversation.id) =>
		(await harness.snapshot(LiveDoc, id, context))?.contextUsage;
	const send = (text: string) =>
		conversation.submit({ type: "input", content: text }, context);
	const answer = async () => {
		provider.setResponses([fauxAssistantMessage("Ready.")]);
		await send("Give an answer.");
		await conversation.waitForIdle(context);
		assert.equal((await sample())?.estimated, false);
		const entry = (await conversation.context(context)).entries.at(-1);
		assert.ok(entry);
		return entry.id;
	};
	const at = await answer();
	const fork = await conversation.fork(at, ownerless, context);
	assert.equal(await sample(fork.id), undefined);
	assert.ok(await sample());

	await conversation.compact(undefined, context);
	await conversation.waitForIdle(context);
	assert.equal(
		(await conversation.context(context)).head?.kind,
		"pi.compaction",
	);
	assert.equal(await sample(), undefined);

	await answer();
	await conversation.reset(undefined, context);
	assert.equal(await sample(), undefined);

	const target = await answer();
	const entered = latch<void>();
	const release = latch<void>();
	try {
		provider.setResponses([
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("Old context.");
			},
		]);
		await send("In flight.");
		await entered.promise;
		assert.equal((await sample())?.estimated, true);
		await conversation.commit(
			(tx) =>
				tx.appendEntry(conversation.id, {
					kind: "test.edit",
					edits: [{ target, action: "omit" }],
				}),
			context,
		);
		assert.equal(await sample(), undefined);
	} finally {
		release.resolve();
	}
	await conversation.waitForIdle(context);
	assert.equal(await sample(), undefined);
});
