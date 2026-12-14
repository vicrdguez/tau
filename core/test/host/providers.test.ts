import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
	defineExtension,
	defineTask,
	defineTool,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import type { ExtensionModule, Provider } from "tau";
import { loadModels } from "../../src/command/catalog.js";
import { fileModelsStore } from "../../src/command/models-store.js";
import type { ExtensionScan } from "../../src/host/index.js";
import { flow, notes, search, WEEK } from "./extensions.js";
import { faux, newHome, type Running, start } from "./helpers.js";

function provider(id: string, model: string, ...replies: string[]) {
	const handle = fauxProvider({ provider: id, models: [{ id: model }] });
	handle.setResponses(replies.map((reply) => fauxAssistantMessage(reply)));
	const { name, getModels, stream, streamSimple } = handle.provider;
	return {
		id,
		name,
		auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		getModels,
		stream,
		streamSimple,
	} satisfies Provider;
}

const sourceWith =
	(providers: NonNullable<ExtensionModule["providers"]>) => () => ({
		modules: { notes: { ...notes, providers } },
		failures: [],
	});

async function listed(s: Running, call: "extensions" | "models") {
	const reply = await s.call(call, {});
	assert.equal(reply.status, 200);
	return reply.body.result.items
		.map((item: { name: string; model?: string }) => item.model ?? item.name)
		.sort();
}

async function bind(s: Running, extensions: string[] = []) {
	const reply = await s.call("bind", {
		project: "p",
		workdir: "/p",
		extensions,
	});
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
}

async function create(s: Running, model: string): Promise<number> {
	const reply = await s.call("create", { project: "p", model });
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
	return reply.body.result.conversation;
}

async function ask(
	s: Running,
	conversation: number,
	requestId: string,
	answer: string,
) {
	const params = { project: "p", conversation };
	const watch = s.watch("open", params);
	try {
		const reply = await s.call("input", {
			...params,
			text: "Hello.",
			requestId,
			whenBusy: "followUp",
		});
		assert.equal(reply.status, 200, JSON.stringify(reply.body));
		await watch.until(
			(w) =>
				w.closed || JSON.stringify(w.value?.entries ?? []).includes(answer),
			answer,
		);
		assert.equal(watch.status, 200);
		assert.ok(JSON.stringify(watch.value.entries).includes(answer));
	} finally {
		watch.close();
	}
}

async function reload(s: Running) {
	const reply = await s.server.reload();
	assert.ok("result" in reply, JSON.stringify(reply));
	return reply.result;
}

test("a provider supplies models to projects that did not select its extension", async (t) => {
	const s = await start({
		source: sourceWith(() => [
			provider("custom", "chat", "From the extension."),
		]),
	});
	t.after(() => s.close());
	assert.deepEqual(await listed(s, "models"), [
		"custom/chat",
		"faux/a",
		"faux/b",
		"faux/c",
	]);
	await bind(s);
	await ask(s, await create(s, "custom/chat"), "first", "From the extension.");
});

test("registering extension providers does not trigger a model refresh", async (t) => {
	const models = faux(["chat"]);
	const refresh = t.mock.method(models.models, "refresh");
	const s = await start({
		models,
		source: sourceWith(() => [provider("custom", "chat")]),
	});
	t.after(() => s.close());
	assert.equal((await reload(s)).status, "applied");
	const restarted = await s.restart();
	t.after(() => restarted.close());
	assert.deepEqual(await listed(restarted, "models"), [
		"custom/chat",
		"faux/chat",
	]);
	assert.equal(refresh.mock.callCount(), 0);
	assert.equal((await restarted.call("models", { refresh: true })).status, 200);
	assert.equal(refresh.mock.callCount(), 1);
});

test("a provider mirrors a built-in catalog restored offline on restart", async (t) => {
	const home = await newHome();
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("openrouter", async () => ({
		type: "api_key",
		key: "fixture-key",
	}));
	const fetch = t.mock.method(globalThis, "fetch", async () => {
		throw new Error("Unexpected catalog request");
	});
	const handle = fauxProvider();
	const models = async () => ({
		faux: handle,
		models: await loadModels(home, credentials),
	});
	const s = await start({
		home,
		models: await models(),
		source: sourceWith((catalog) => [
			{
				...provider("mirror", "unused"),
				getModels: () =>
					catalog
						.getModels("openrouter")
						.map((model) => ({ ...model, provider: "mirror" })),
			},
		]),
	});
	t.after(() => s.close());
	assert.ok(!(await listed(s, "models")).includes("mirror/example/saved-chat"));
	await s.close();
	const [builtin] = openrouterProvider().getModels();
	assert.ok(builtin);
	await fileModelsStore(join(home, "models.json")).write("openrouter", {
		models: [{ ...builtin, id: "example/saved-chat" }],
	});

	const restarted = await s.restart({ models: await models() });
	t.after(() => restarted.close());
	assert.deepEqual(
		(await listed(restarted, "models")).filter((id: string) =>
			id.endsWith("/example/saved-chat"),
		),
		["mirror/example/saved-chat", "openrouter/example/saved-chat"],
	);
	assert.equal(fetch.mock.callCount(), 0);
});

test("a provider sees new catalog models after HTTP refresh without reloading", async (t) => {
	const models = faux();
	const upstream = models.faux.provider;
	models.models.setProvider(
		createProvider({
			id: upstream.id,
			auth: upstream.auth,
			api: upstream,
			models: [],
			fetchModels: async ({ force }) =>
				force ? [{ ...models.faux.getModel(), id: "future-chat" }] : [],
		}),
	);
	let factoryCalls = 0;
	const s = await start({
		models,
		source: sourceWith((catalog) => {
			factoryCalls++;
			assert.equal("setProvider" in catalog, false);
			return [
				{
					...provider("mirror", "unused"),
					getModels: () =>
						catalog
							.getModels("faux")
							.map((model) => ({ ...model, provider: "mirror" })),
				},
			];
		}),
	});
	t.after(() => s.close());
	assert.deepEqual(await listed(s, "models"), []);
	assert.equal((await s.call("models", { refresh: true })).status, 200);
	assert.deepEqual(await listed(s, "models"), [
		"faux/future-chat",
		"mirror/future-chat",
	]);
	assert.equal(factoryCalls, 1);
});

test("a throwing factory and a non-function export fail at providers without blocking startup", async (t) => {
	const stderr = t.mock.method(process.stderr, "write", () => true);
	const s = await start({
		source: () => ({
			modules: {
				flow: {
					...flow,
					providers: () => {
						throw new Error("Factory failed.");
					},
				},
				notes: { ...notes, providers: [provider("custom", "chat")] },
				search,
			},
			failures: [],
		}),
	});
	t.after(() => s.close());
	assert.deepEqual(await listed(s, "extensions"), ["search"]);
	const diagnostics = stderr.mock.calls
		.map((call) => call.arguments[0])
		.join("");
	assert.match(diagnostics, /extension flow \[providers\]: Factory failed\./);
	assert.match(diagnostics, /extension notes \[providers\]/);
});

test("a model-format option accepts an extension's model", async (t) => {
	const s = await start({
		source: () => ({
			modules: {
				flow,
				notes: { ...notes, providers: () => [provider("custom", "chat")] },
			},
			failures: [],
		}),
	});
	t.after(() => s.close());
	await bind(s, ["flow"]);
	const reply = await s.call("setOptions", {
		project: "p",
		extension: "flow",
		patch: { designer: "custom/chat" },
	});
	assert.deepEqual(reply.body, {
		result: { value: { designer: "custom/chat" } },
	});
});

test("a built-in provider id rejects the extension without replacing the built-in", async (t) => {
	const stderr = t.mock.method(process.stderr, "write", () => true);
	const s = await start({
		source: () => ({
			modules: {
				notes: {
					...notes,
					providers: () => [provider("faux", "a", "Wrong provider.")],
				},
				search,
			},
			failures: [],
		}),
	});
	t.after(() => s.close());
	assert.deepEqual(await listed(s, "extensions"), ["search"]);
	assert.match(
		stderr.mock.calls.map((call) => call.arguments[0]).join(""),
		/extension notes \[providers\]/,
	);
	s.faux.setResponses([fauxAssistantMessage("From the built-in.")]);
	await bind(s);
	await ask(s, await create(s, "faux/a"), "first", "From the built-in.");
});

test("the first extension by name owns a shared provider id", async (t) => {
	const stderr = t.mock.method(process.stderr, "write", () => true);
	const s = await start({
		source: () => ({
			modules: {
				search: {
					...search,
					providers: () => [
						provider("discarded", "chat"),
						provider("shared", "second"),
					],
				},
				notes: { ...notes, providers: () => [provider("shared", "first")] },
			},
			failures: [],
		}),
	});
	t.after(() => s.close());
	assert.deepEqual(await listed(s, "extensions"), ["notes"]);
	assert.match(
		stderr.mock.calls.map((call) => call.arguments[0]).join(""),
		/extension search \[providers\]/,
	);
	assert.deepEqual(await listed(s, "models"), [
		"faux/a",
		"faux/b",
		"faux/c",
		"shared/first",
	]);
});

const valid = provider("custom", "chat");
const { oauth } = openrouterProvider().auth;
const modelsWithoutCustom = ["faux/a", "faux/b", "faux/c", "other/chat"];
const modelsWithCustom = ["custom/chat", ...modelsWithoutCustom];
const other = { ...search, providers: () => [provider("other", "chat")] };

for (const [name, providers, diagnostic] of [
	["a non-array result", valid, /Providers must be an array/],
	["an undefined result", undefined, /Providers must be an array/],
	["a non-object provider", [null], /Provider at index 0 must be an object/],
	["a non-string id", [{ ...valid, id: 1 }], /id must be a non-empty string/],
	["an empty id", [{ ...valid, id: "" }], /id must be a non-empty string/],
	[
		"an id containing a slash",
		[{ ...valid, id: "invalid/id" }],
		/id must be a non-empty string/,
	],
	["no name", [{ ...valid, name: undefined }], /name must be a string/],
	["no auth object", [{ ...valid, auth: null }], /auth must be an object/],
	["empty auth", [{ ...valid, auth: {} }], /auth\.apiKey must be an object/],
	[
		"OAuth-only auth",
		[{ ...valid, auth: { oauth } }],
		/auth\.apiKey must be an object/,
	],
	[
		"a non-object apiKey",
		[{ ...valid, auth: { apiKey: null } }],
		/auth\.apiKey must be an object/,
	],
	[
		"apiKey without resolve",
		[{ ...valid, auth: { apiKey: { name: "Fixture" } } }],
		/auth\.apiKey\.resolve must be a function/,
	],
	[
		"apiKey without a string name",
		[{ ...valid, auth: { apiKey: { ...valid.auth.apiKey, name: 0 } } }],
		/auth\.apiKey\.name must be a string/,
	],
	[
		"no getModels",
		[{ ...valid, getModels: null }],
		/getModels must be a function/,
	],
	["no stream", [{ ...valid, stream: null }], /stream must be a function/],
	[
		"no streamSimple",
		[{ ...valid, streamSimple: undefined }],
		/streamSimple must be a function/,
	],
	["duplicate ids", [valid, valid], /Provider custom is exported twice/],
] as const) {
	const malformed = { ...notes, providers: () => providers };
	test(`startup rejects ${name} at the providers stage`, async (t) => {
		const stderr = t.mock.method(process.stderr, "write", () => true);
		const s = await start({
			source: () => ({
				modules: { notes: malformed, search: other },
				failures: [],
			}),
		});
		t.after(() => s.close());
		assert.deepEqual(await listed(s, "models"), modelsWithoutCustom);
		assert.deepEqual(await listed(s, "extensions"), ["search"]);
		const message = stderr.mock.calls.map((call) => call.arguments[0]).join("");
		assert.match(message, /extension notes \[providers\]:/);
		assert.match(message, diagnostic);
	});

	test(`reload rejects ${name} at the providers stage`, async (t) => {
		let scan: ExtensionScan = {
			modules: {
				notes: { ...notes, providers: () => [valid] },
				search: other,
			},
			failures: [],
		};
		const s = await start({ source: () => scan });
		t.after(() => s.close());
		assert.deepEqual(await listed(s, "models"), modelsWithCustom);
		scan = { modules: { notes: malformed }, failures: [] };
		const report = await reload(s);
		assert.equal(report.status, "refused");
		assert.deepEqual(
			report.failures.map(({ name, stage }) => [name, stage]),
			[["notes", "providers"]],
		);
		assert.match(report.failures[0]?.message ?? "", diagnostic);
		assert.deepEqual(await listed(s, "models"), modelsWithCustom);
		assert.deepEqual(await listed(s, "extensions"), ["notes", "search"]);
	});
}

test("projects a chat provider without changing its method receivers", async (t) => {
	const chat = provider("custom", "chat", "Full reply.", "Simple reply.");
	const apiKey = {
		name: "Fixture login",
		source: "Fixture credentials",
		async resolve() {
			return { auth: {}, source: this.source };
		},
		login: null,
		check: true,
	};
	let refreshes = 0;
	class Chat {
		readonly id = chat.id;
		readonly name = chat.name;
		readonly auth = { apiKey, oauth: true };
		readonly baseUrl = true;
		readonly #chat = chat;
		getModels() {
			return this.#chat.getModels();
		}
		stream(...args: Parameters<Provider["stream"]>) {
			return this.#chat.stream(...args);
		}
		streamSimple(...args: Parameters<Provider["streamSimple"]>) {
			return this.#chat.streamSimple(...args);
		}
		async refreshModels() {
			refreshes++;
		}
	}

	const models = faux();
	const s = await start({
		models,
		source: sourceWith(() => [new Chat()]),
	});
	t.after(() => s.close());

	const installed = models.models.getProvider("custom");
	assert.ok(installed);
	assert.deepEqual(Object.keys(installed).sort(), [
		"auth",
		"getModels",
		"id",
		"name",
		"stream",
		"streamSimple",
	]);
	assert.equal("refreshModels" in installed, false);
	assert.deepEqual(Object.keys(installed.auth), ["apiKey"]);
	assert.deepEqual(Object.keys(installed.auth.apiKey ?? {}).sort(), [
		"name",
		"resolve",
	]);
	assert.equal(
		(await models.models.getAuth("custom"))?.source,
		"Fixture credentials",
	);
	assert.equal((await s.call("models", { refresh: true })).status, 200);
	assert.equal(refreshes, 0);

	const model = models.models.getModel("custom", "chat");
	assert.ok(model);
	const context = { messages: [] };
	const full = await models.models.complete(model, context);
	const simple = await models.models.completeSimple(model, context);
	assert.deepEqual(full.content, [{ type: "text", text: "Full reply." }]);
	assert.deepEqual(simple.content, [{ type: "text", text: "Simple reply." }]);
});

for (const initial of ["new", "reclaimed"] as const) {
	test(`reload protects a ${initial} launcher provider against replacement and removal`, async (t) => {
		const models = faux(["chat"]);
		const id = "shared";
		let exported = initial === "new" ? [] : [provider(id, "extension-chat")];
		const s = await start({ models, source: sourceWith(() => exported) });
		t.after(() => s.close());
		const launcher = provider(id, "launcher-chat");
		models.models.setProvider(launcher);
		const expected = ["faux/chat", "shared/launcher-chat"];
		assert.deepEqual(await listed(s, "models"), expected);

		exported = [provider(id, "another-chat")];
		const report = await reload(s);
		assert.equal(report.status, "refused");
		assert.deepEqual(
			report.failures.map(({ name, stage }) => [name, stage]),
			[["notes", "providers"]],
		);
		assert.deepEqual(await listed(s, "models"), expected);
		assert.equal(models.models.getProvider(id), launcher);

		exported = [];
		assert.equal((await reload(s)).status, "applied");
		assert.deepEqual(await listed(s, "models"), expected);
		assert.equal(models.models.getProvider(id), launcher);
	});
}

test("close removes only still-owned providers and allows reuse of the registry", async (t) => {
	const models = faux(["chat"]);
	const source = sourceWith(() => [
		provider("owned", "chat"),
		provider("custom", "chat"),
	]);
	const s = await start({ models, source });
	t.after(() => s.close());
	assert.deepEqual(await listed(s, "models"), [
		"custom/chat",
		"faux/chat",
		"owned/chat",
	]);
	const launcher = provider("custom", "launcher-chat");
	models.models.setProvider(launcher);
	await s.close();
	assert.equal(models.models.getProvider("owned"), undefined);
	assert.equal(models.models.getProvider("custom"), launcher);
	assert.equal(models.models.getProvider("faux"), models.faux.provider);

	const restarted = await s.restart({
		source: sourceWith(() => [provider("owned", "next-chat")]),
	});
	t.after(() => restarted.close());
	assert.deepEqual(await listed(restarted, "models"), [
		"custom/launcher-chat",
		"faux/chat",
		"owned/next-chat",
	]);
});

test("failed startup releases the providers it installed", async (t) => {
	const incumbent = await start();
	t.after(() => incumbent.close());
	const models = faux(["chat"]);
	await assert.rejects(
		start({
			home: incumbent.home,
			models,
			source: sourceWith(() => [provider("custom", "chat")]),
		}),
		/server[/\\]store\.lock is locked/,
	);
	assert.deepEqual(models.models.getProviders(), [models.faux.provider]);
});

test("reload replaces the provider for an existing conversation, then removes it", async (t) => {
	let exported = [provider("custom", "chat", "Original reply.")];
	const s = await start({ source: sourceWith(() => exported) });
	t.after(() => s.close());
	await bind(s);
	const conversation = await create(s, "custom/chat");
	await ask(s, conversation, "first", "Original reply.");

	exported = [provider("custom", "chat", "Replacement reply.")];
	assert.equal((await reload(s)).status, "applied");
	await ask(s, conversation, "second", "Replacement reply.");

	exported = [];
	assert.equal((await reload(s)).status, "applied");
	assert.deepEqual(await listed(s, "models"), ["faux/a", "faux/b", "faux/c"]);
});

test("a compatibility refusal keeps the previous provider serving", async (t) => {
	let scan: ExtensionScan = {
		modules: {
			flow,
			notes: {
				...notes,
				providers: () => [provider("custom", "chat", "Still the original.")],
			},
		},
		failures: [],
	};
	const s = await start({ source: () => scan });
	t.after(() => s.close());
	await bind(s);
	const conversation = await create(s, "custom/chat");

	scan = {
		modules: {
			flow: { extension: defineExtension({ name: "flow" }) },
			notes: { ...notes, providers: () => [provider("custom", "new-chat")] },
		},
		failures: [],
	};
	const report = await reload(s);
	assert.equal(report.status, "refused");
	assert.ok(
		report.failures.some(
			(failure) => failure.name === "flow" && failure.stage === "compatibility",
		),
	);
	assert.deepEqual(await listed(s, "models"), [
		"custom/chat",
		"faux/a",
		"faux/b",
		"faux/c",
	]);
	await ask(s, conversation, "first", "Still the original.");
});

test("reload refuses a new extension that claims a kept extension's provider", async (t) => {
	let scan: ExtensionScan = {
		modules: {
			notes: { ...notes, providers: () => [provider("shared", "kept")] },
		},
		failures: [],
	};
	const s = await start({ source: () => scan });
	t.after(() => s.close());

	scan = {
		modules: {
			search: { ...search, providers: () => [provider("shared", "new")] },
		},
		failures: [],
	};
	const report = await reload(s);
	assert.equal(report.status, "refused");
	assert.deepEqual(
		report.failures.map(({ name, stage }) => [name, stage]),
		[["search", "providers"]],
	);
	assert.deepEqual(await listed(s, "extensions"), ["notes"]);
	assert.deepEqual(await listed(s, "models"), [
		"faux/a",
		"faux/b",
		"faux/c",
		"shared/kept",
	]);
});

test("a due task can stream from an extension provider on restart", async (t) => {
	let clock = Date.UTC(2026, 10, 14);
	const due = defineTask<{ deadline: number }, { phase: "reply" }, null>({
		name: "resume.due",
		version: 1,
		initial: () => ({ phase: "reply" }),
		phases: {
			reply: async (task, runtime, c) => {
				if (runtime.now() < task.input.deadline) {
					await runtime.sleepUntil(task.input.deadline, { phase: "reply" }, c);
					return;
				}
				const model = runtime.models.getModel("custom", "chat");
				if (model === undefined) throw new Error("custom/chat is unavailable");
				const message = await runtime.models.completeSimple(model, {
					messages: [],
				});
				await runtime.commit(async (tx) => {
					await tx.appendEntry(task.conversationId, {
						kind: "resume.replied",
						data: {
							text:
								message.content.find((block) => block.type === "text")?.text ??
								"",
						},
					});
					return {
						status: "terminal",
						outcome: { status: "completed", result: null },
					};
				}, c);
			},
		},
		abort: (_task, runtime, c) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "aborted" } }),
				c,
			),
	});
	const extension = defineExtension({
		name: "resume",
		tasks: [due],
		tools: [
			defineTool({
				name: "schedule",
				description: "Schedule a model request.",
				parameters: obj({}),
				execute: async (_args, api, c) => {
					await api.commit(
						(tx) =>
							tx.createTask(
								due,
								{ deadline: api.now() + WEEK },
								{
									ownership: { kind: "conversation" },
									conversationId: api.conversationId,
									background: true,
								},
							),
						c,
					);
					return { output: [] };
				},
			}),
		],
	});
	const s = await start({
		now: () => clock,
		source: () => ({ modules: { resume: { extension } }, failures: [] }),
	});
	t.after(() => s.close());
	await bind(s, ["resume"]);
	const conversation = await create(s, "faux/a");
	s.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("schedule", {})], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("Scheduled the model request."),
	]);
	await ask(s, conversation, "schedule", "Scheduled the model request.");
	await s.close();
	clock += WEEK + 1;

	const models = faux();
	const restarted = await s.restart({
		models,
		source: () => ({
			modules: {
				resume: {
					extension,
					providers: () => [
						provider("custom", "chat", "Reply from the resumed task."),
					],
				},
			},
			failures: [],
		}),
		storage: (file) => {
			assert.ok(
				models.models.getModel("custom", "chat"),
				"model available when a persisted project opens",
			);
			return openNodeSqliteStorage(file);
		},
	});
	t.after(() => restarted.close());
	const watch = restarted.watch("open", { project: "p", conversation });
	try {
		await watch.until(
			(w) =>
				w.closed ||
				JSON.stringify(w.value?.entries ?? []).includes(
					"Reply from the resumed task.",
				),
		);
		assert.equal(watch.status, 200);
		assert.ok(
			JSON.stringify(watch.value.entries).includes(
				"Reply from the resumed task.",
			),
		);
	} finally {
		watch.close();
	}
});
