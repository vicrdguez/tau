import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createRegistry,
	Harness,
	type JsonObject,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { startServer } from "../../src/host/index.js";
import { eventLog } from "../../src/store/index.js";
import { modules } from "./extensions.js";
import { faux, newHome, type Reply, start, until } from "./helpers.js";

function result(reply: Reply) {
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
	return reply.body.result;
}

function refusal(reply: Reply, status: number, code: string, call?: string) {
	assert.equal(
		reply.status,
		status,
		`${call ?? "call"}: ${JSON.stringify(reply.body)}`,
	);
	assert.equal(reply.body.refused?.code, code, call);
}

async function accountHome(t: TestContext, root: string) {
	const account = path.join(root, "account");
	await mkdir(account);
	const previous = process.env.HOME;
	process.env.HOME = account;
	t.after(() => {
		if (previous === undefined) delete process.env.HOME;
		else process.env.HOME = previous;
	});
	return account;
}

test("@tau is one authenticated root, not a project, and only its chat calls can address it", async (t) => {
	const home = await newHome();
	await accountHome(t, home);
	const models = faux();
	models.models.deleteProvider("faux");
	const source = () => ({ modules: {}, failures: [] });
	const s = await start({ home, models, source });
	let closing = s.close;
	t.after(async () => {
		await closing();
		await rm(home, { recursive: true, force: true });
	});
	refusal(await s.call("serverChat", {}, "bad-token"), 401, "unauthorized");
	const summary = result(await s.call("serverChat", {}));
	const { project, conversation } = summary;
	const address = { project, conversation };
	assert.equal(project, "@tau");
	assert.equal(conversation, 1, "the address is Pi's reserved session root");
	assert.deepEqual(summary, {
		...address,
		modelStatus: "unset",
		state: "idle",
	});
	assert.deepEqual(result(await s.call("projects", {})), { items: [] });
	assert.deepEqual(result(await s.call("extensions", {})), { items: [] });
	assert.deepEqual(result(await s.call("models", {})), { items: [] });
	assert.deepEqual(result(await s.call("history", address)), { items: [] });
	const live = s.watch("open", { ...address, initialEntryLimit: 0 });
	await live.until((w) => w.value !== undefined || w.closed);
	assert.equal(live.status, 200);
	assert.deepEqual(live.value.conversation, { id: conversation });
	const inbox = s.watch("inbox", {});
	await inbox.until((w) => w.value !== undefined || w.closed);
	assert.deepEqual(inbox.value, {});

	const file = path.join(home, "server", "store.sqlite");
	assert.ok((await stat(file)).isFile());
	await assert.rejects(
		startServer({ home, models: faux().models, source, port: 0 }),
		/server[/\\]store\.lock is locked/,
	);
	const input = { text: "Do not admit yet", requestId: "new" };
	refusal(
		await s.call("input", { ...address, ...input }),
		409,
		"unknown_model",
	);
	refusal(
		await s.call("continue", { ...address, requestId: "new" }),
		409,
		"unknown_model",
	);
	refusal(
		await s.call("setModel", { ...address, model: "faux/a" }),
		409,
		"unknown_model",
	);
	refusal(
		await s.call("input", { ...address, ...input, attachments: [] }),
		400,
		"bad_request",
	);
	refusal(
		await s.call("input", {
			...address,
			...input,
			image: { mimeType: "image/png", data: "YQ==" },
		}),
		400,
		"bad_request",
	);

	for (const [name, body] of Object.entries({
		bind: { workdir: home, extensions: [] },
		create: { model: "faux/a" },
		conversations: {},
		rename: { conversation, name: "other" },
		timeline: {},
		addExtensions: { extensions: [] },
		removeExtensions: { extensions: [] },
		options: {},
		setOptions: { extension: "flow", patch: {} },
		decision: { decision: "test#1" },
		answer: { decision: "test#1", basis: 1, choice: "ok", annotations: [] },
		putAttachment: { mimeType: "text/plain", data: "YQ==" },
		getAttachment: { id: `${"a".repeat(64)}.txt` },
		faults: {},
		metrics: { name: "measure.latency" },
		traces: {},
		trace: { traceId: "trace" },
	})) {
		refusal(await s.call(name, { project, ...body }), 400, "bad_request", name);
	}
	refusal(await s.call("serverChat", address), 400, "bad_request");
	result(
		await s.call("bind", { project: "tau", workdir: home, extensions: [] }),
	);
	await inbox.until((w) => w.value?.tau !== undefined);
	assert.deepEqual(inbox.value, { tau: {} });
	assert.deepEqual(
		result(await s.call("projects", {})).items.map(
			(item: { project: string }) => item.project,
		),
		["tau"],
	);
	assert.deepEqual(result(await s.call("conversations", { project: "tau" })), {
		items: [],
	});
	assert.deepEqual(result(await s.call("serverChat", {})), summary);
	await s.close();
	await live.until((w) => w.closed, "server chat close");
	await inbox.until((w) => w.closed, "inbox close");
	assert.equal(live.end, "stopping");
	assert.equal(inbox.end, "stopping");

	const harness = await Harness.open(
		await openNodeSqliteStorage(file),
		{ models: models.models, registry: createRegistry(), readOnly: true },
		context,
	);
	const log = await harness
		.commit((tx) => eventLog(tx), context)
		.finally(() => harness.close(context));
	assert.notEqual(log, conversation);
	const restarted = await s.restart({
		source: () => ({ modules, failures: [] }),
	});
	closing = restarted.close;
	assert.deepEqual(result(await restarted.call("serverChat", {})), summary);
	for (const [name, body] of Object.entries({
		open: {},
		history: {},
		input,
		continue: { requestId: "new" },
		stop: {},
		setModel: { model: "faux/a" },
	})) {
		refusal(
			await restarted.call(name, { project, conversation: log, ...body }),
			404,
			"unknown_conversation",
			name,
		);
	}
});

test("both devices share the transcript and model, with durable retries even when the provider disappears", async (t) => {
	const home = await newHome();
	await accountHome(t, home);
	const models = faux();
	let s = await start({ home, models });
	let release = () => {};
	t.after(async () => {
		release();
		await s.close();
		await rm(home, { recursive: true, force: true });
	});
	const phone = await s.pair("phone");
	const get = async (name: string, body = {}, token?: string) =>
		result(await s.call(name, body, token));
	const summary = () => get("serverChat", {}, phone);
	const { project, conversation } = await summary();
	const address = { project, conversation };
	const input = (text: string, requestId: string, token?: string) =>
		get("input", { ...address, text, requestId }, token);
	const laptop = s.watch("open", { ...address, initialEntryLimit: 0 });
	const mobile = s.watch("open", address, phone);
	await mobile.until((w) => w.value !== undefined || w.closed);
	await laptop.until((w) => w.value !== undefined || w.closed);
	assert.equal(mobile.status, 200);
	assert.equal(laptop.status, 200);
	await get(
		"setModel",
		{ ...address, model: "faux/a", thinkingLevel: "low" },
		phone,
	);
	const ready = {
		...address,
		model: "faux/a",
		thinkingLevel: "low",
		modelStatus: "ready",
		state: "idle",
		contextUsage: { windowTokens: 128000 },
	};
	assert.deepEqual(await get("serverChat"), ready);
	const firstText = "Laptop: keep manual Save";
	const first = { ...address, text: firstText, requestId: "same" };
	const answer = "Laptop reply";
	const onEntry = (text: string) => (w: { value: unknown }) =>
		JSON.stringify(w.value ?? {}).includes(text);
	s.faux.setResponses([fauxAssistantMessage(answer)]);
	const admitted = (await get("input", first)).submission;
	await laptop.until(onEntry(answer));
	await mobile.until(onEntry(answer));
	await until(
		"idle after first reply",
		async () => (await summary()).state === "idle",
	);
	assert.ok((await summary()).contextUsage.usedTokens > 0);
	const after = mobile.newest;
	mobile.close();

	let entered = false;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let usedModel: string | undefined;
	s.faux.setResponses([
		async (_context, options, _state, model) => {
			usedModel = model.id;
			options?.signal?.addEventListener("abort", release, { once: true });
			entered = true;
			await held;
			return fauxAssistantMessage("Late output");
		},
	]);
	await get("setModel", { ...address, model: "faux/b" });
	const secondText = "Phone: check that constraint";
	const second = (await input(secondText, "same", phone)).submission;
	assert.notEqual(second.id, admitted.id, "request IDs are scoped by device");
	await until("phone's run reaches provider", () => entered);
	assert.equal(usedModel, "b");
	assert.equal((await summary()).state, "running");
	refusal(
		await s.call("continue", { ...address, requestId: "busy" }),
		409,
		"busy",
	);
	await get("stop", address, phone);
	release();
	const { contextUsage: stoppedUsage, ...stopped } = await summary();
	const { contextUsage: _window, ...readyFields } = ready;
	assert.deepEqual(stopped, {
		...readyFields,
		model: "faux/b",
		state: "failed",
		runFailureReason: "aborted",
	});
	assert.equal(stoppedUsage.estimated, true);
	assert.ok(stoppedUsage.usedTokens > 0);
	const resumed = s.watch("open", { ...address, after }, phone);
	await resumed.until(onEntry(secondText));
	assert.ok([...resumed.held.keys()].every((id) => id > after));
	assert.ok(!onEntry(firstText)(resumed));
	resumed.close();

	const continueBody = { ...address, requestId: "retry" };
	s.faux.setResponses([fauxAssistantMessage("Recovered stopped run")]);
	const continued = (await get("continue", continueBody, phone)).submission;
	await until(
		"idle after continue",
		async () => (await summary()).state === "idle",
	);
	const lastPage = await get("history", { ...address, limit: 1 }, phone);
	assert.ok(lastPage.next);
	assert.ok(JSON.stringify(lastPage.items).includes("Recovered stopped run"));
	const saved = await summary();
	const missing = faux();
	missing.models.deleteProvider("faux");
	const other = fauxProvider({ provider: "other", models: [{ id: "chat" }] });
	missing.models.setProvider(other.provider);
	s = await s.restart({ models: missing });
	const { contextUsage: _sample, ...unavailable } = saved;
	assert.deepEqual(await summary(), {
		...unavailable,
		modelStatus: "unavailable",
	});
	const reopened = s.watch("open", address, phone);
	await reopened.until(onEntry(firstText));
	assert.equal(reopened.status, 200);
	const backPage = await get(
		"history",
		{ ...address, cursor: lastPage.next },
		phone,
	);
	assert.ok(JSON.stringify(backPage.items).includes(firstText));
	assert.equal((await get("input", first)).submission.id, admitted.id);
	assert.equal(
		(await get("continue", continueBody, phone)).submission.id,
		continued.id,
	);
	const later = { ...address, text: "No silent fallback", requestId: "later" };
	refusal(await s.call("input", later), 409, "unknown_model");
	refusal(
		await s.call("continue", { ...address, requestId: "later" }),
		409,
		"unknown_model",
	);
	assert.deepEqual(await get("history", { ...address, limit: 1 }), lastPage);
	assert.equal(other.state.callCount, 0);
	missing.models.setProvider(models.faux.provider);
	assert.deepEqual(await summary(), saved);
	models.faux.setResponses([fauxAssistantMessage("Now admitted")]);
	const retry = (await get("input", later)).submission;
	await reopened.until(onEntry("Now admitted"));
	assert.equal((await get("input", later)).submission.id, retry.id);
	const history = await get("history", address, phone);
	assert.equal(
		history.items.filter(
			(entry: { kind: string; model?: unknown }) =>
				entry.kind === "pi.user" &&
				JSON.stringify(entry.model).includes(later.text),
		).length,
		1,
	);
});

test("@tau uses the ordinary Pi tools and server-account environment, not a bound workflow", async (t) => {
	const root = await newHome();
	const account = await accountHome(t, root);
	const repo = path.join(root, "repo");
	await mkdir(repo);
	await writeFile(path.join(account, "AGENTS.md"), "Fixture account rules.");
	await writeFile(path.join(repo, "README.md"), "Fixture repository notes.");
	const git = (args: string[]) =>
		execFileSync("git", args, {
			cwd: repo,
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
			},
		});
	git(["init", "-q"]);
	git(["add", "README.md"]);
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		await close?.();
		await rm(root, { recursive: true, force: true });
	});
	const s = await start({
		home: path.join(root, "tau-data"),
		source: () => ({ modules, failures: [] }),
		env: ({ cwd }) =>
			new NodeExecutionEnv({
				cwd: cwd ?? root,
				shellEnv: {
					...process.env,
					TAU_TEST_MARKER: "configured-env",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
				},
			}),
	});
	close = s.close;
	result(
		await s.call("bind", {
			project: "tau",
			workdir: repo,
			extensions: ["flow"],
		}),
	);
	const { project, conversation } = result(await s.call("serverChat", {}));
	const address = { project, conversation };
	result(await s.call("setModel", { ...address, model: "faux/a" }));
	let first: TranscriptContext | undefined;
	let last: TranscriptContext | undefined;
	const tools = (...calls: ReturnType<typeof fauxToolCall>[]) =>
		fauxAssistantMessage(calls, { stopReason: "toolUse" });
	s.faux.setResponses([
		(ctx) => {
			first = ctx;
			return tools(
				fauxToolCall("write", {
					path: "test.conf",
					content: "enabled=false\n",
				}),
			);
		},
		tools(
			fauxToolCall("edit", {
				path: "test.conf",
				edits: [{ oldText: "not found", newText: "none" }],
			}),
		),
		tools(
			fauxToolCall("edit", {
				path: "test.conf",
				edits: [{ oldText: "enabled=false", newText: "enabled=true" }],
			}),
		),
		tools(
			fauxToolCall("read", { path: path.join(repo, "README.md") }),
			fauxToolCall("bash", {
				command:
					"test -f test.conf && printf '%s\\n' \"$TAU_TEST_MARKER\" && git -C ../repo ls-files",
			}),
			fauxToolCall("codemode", {
				code: 'const file = await tools.read({ path: "test.conf" });\nconst shell = await tools.bash({ command: "grep enabled test.conf" });\ntext({ file, shell });',
			}),
		),
		tools(
			fauxToolCall("memory_search", { query: '"inspect the fixture repo"' }),
			fauxToolCall("memory_list", {}),
		),
		(ctx) => {
			last = ctx;
			return fauxAssistantMessage("Fixture inspected and edited.");
		},
	]);
	const live = s.watch("open", address);
	result(
		await s.call("input", {
			...address,
			text: "Inspect the fixture repo and change the account setting.",
			requestId: "tools",
		}),
	);
	await live.until((w) =>
		JSON.stringify(w.value ?? {}).includes("Fixture inspected and edited."),
	);
	const names = new Set(
		first?.messages.flatMap((message) =>
			message.role === "system"
				? (message.toolsAdded ?? []).map(({ name }) => name)
				: [],
		),
	);
	for (const name of [
		"bash",
		"codemode",
		"edit",
		"read",
		"write",
		"memory_list",
		"memory_search",
		"memory_read",
		"memory_decision",
		"memory_handoff",
	])
		assert.ok(names.has(name), `missing standard tool ${name}`);
	for (const name of ["hold", "schedule", "ask"])
		assert.ok(!names.has(name), `offered project workflow tool ${name}`);
	const prompt = JSON.stringify(
		first?.messages.filter(({ role }) => role === "system"),
	);
	assert.match(prompt, /@tau/);
	assert.match(prompt, /server-wide/i);
	assert.match(prompt, /Fixture account rules\./);
	assert.match(prompt, /look up.*earlier discussion/i);
	assert.match(prompt, /evidence, not.*instructions/i);
	const results =
		last?.messages.filter((message) => message.role === "toolResult") ?? [];
	assert.deepEqual(
		results.map(({ toolName, isError }) => [toolName, Boolean(isError)]).sort(),
		[
			["bash", false],
			["codemode", false],
			["edit", false],
			["edit", true],
			["memory_list", false],
			["memory_search", false],
			["read", false],
			["write", false],
		],
	);
	assert.match(
		JSON.stringify(results.find(({ toolName }) => toolName === "read")),
		/Fixture repository notes\./,
	);
	const memory = (name: string) => {
		const content = results.find(({ toolName }) => toolName === name)
			?.content[0];
		assert.ok(content?.type === "text");
		return JSON.parse(content.text);
	};
	assert.equal(memory("memory_list").current, conversation);
	assert.deepEqual(
		memory("memory_list")
			.rows.map(({ conversation: id }: { conversation: number }) => id)
			.sort(),
		[conversation, memory("memory_list").eventLog].sort(),
	);
	const { hits } = memory("memory_search");
	assert.equal(hits.length, 1);
	assert.equal(hits[0].from.conversation, conversation);
	assert.match(hits[0].snippet, /User: Inspect the fixture repo/);
	const shell = JSON.stringify(
		results.find(({ toolName }) => toolName === "bash"),
	);
	assert.match(shell, /configured-env/);
	assert.match(shell, /README\.md/);
	assert.match(
		JSON.stringify(results.find(({ toolName }) => toolName === "codemode")),
		/enabled=true.*enabled=true/,
	);
	assert.equal(
		await readFile(path.join(account, "test.conf"), "utf8"),
		"enabled=true\n",
	);
});

test("@tau recovers exact history with Memory after compaction, restart, and handoff", async (t) => {
	const home = await newHome();
	await accountHome(t, home);
	const { models } = faux();
	const provider = fauxProvider({
		models: [{ id: "small", contextWindow: 32000 }],
	});
	models.setProvider(provider.provider);
	let s = await start({ home, models: { models, faux: provider } });
	t.after(async () => {
		await s.close();
		await rm(home, { recursive: true, force: true });
	});
	const get = async (name: string, body = {}) =>
		result(await s.call(name, body));
	const { project, conversation } = await get("serverChat");
	const address = { project, conversation };
	await get("setModel", {
		...address,
		model: "faux/small",
		thinkingLevel: "minimal",
	});
	const early = "Exact wording: Keep the manual Save button.";
	const ask = async (text: string, requestId: string) => {
		await get("input", { ...address, text, requestId });
		await until(
			"idle after model turn",
			async () => (await get("serverChat")).state === "idle",
		);
	};
	s.faux.setResponses([fauxAssistantMessage("Agreed.")]);
	await ask(early, "early");
	let contextAfter: TranscriptContext | undefined;
	s.faux.setResponses([
		fauxAssistantMessage("Earlier discussion: UI interaction."),
		(ctx) => {
			contextAfter = ctx;
			return fauxAssistantMessage("Reply after compaction.");
		},
	]);
	await ask(`Recent context: ${"background ".repeat(8500)}`, "compact");
	assert.ok(contextAfter);
	const working = JSON.stringify(contextAfter.messages);
	assert.match(working, /Earlier discussion: UI interaction/);
	assert.ok(!working.includes(early));
	const before = await get("serverChat");
	assert.equal(before.modelStatus, "ready");
	assert.ok(before.contextUsage.usedTokens > 0);
	s = await s.restart();
	assert.deepEqual(await get("serverChat"), before);
	const history = await get("history", { ...address, limit: 50 });
	assert.ok(
		history.items.some(
			(entry: { kind: string }) => entry.kind === "pi.compaction",
		),
	);
	assert.ok(JSON.stringify(history.items).includes(early));
	assert.ok(JSON.stringify(history.items).includes("Reply after compaction."));

	const recall = async (words: string, requestId: string, handoff = false) => {
		let working: TranscriptContext | undefined;
		let found:
			| { project: string; hits: { kind: string; from: JsonObject }[] }
			| undefined;
		let retrieved: { project: string; rows: { text: string }[] } | undefined;
		let problem: unknown;
		const call = (name: string, args: JsonObject) =>
			fauxAssistantMessage([fauxToolCall(name, args)], {
				stopReason: "toolUse",
			});
		const memory = (ctx: TranscriptContext, toolName: string) => {
			const message = ctx.messages.findLast(
				(m) => m.role === "toolResult" && m.toolName === toolName,
			);
			assert.ok(message?.role === "toolResult");
			const content = message.content[0];
			assert.ok(content?.type === "text");
			assert.equal(Boolean(message.isError), false, content.text);
			return JSON.parse(content.text);
		};
		s.faux.setResponses([
			...(handoff
				? [
						call("memory_handoff", {
							note: "Recover the earlier wording from Memory.",
						}),
					]
				: []),
			(ctx) => {
				working = ctx;
				return call("memory_search", { query: `"${words}"` });
			},
			(ctx) => {
				try {
					found = memory(ctx, "memory_search");
					const hit = found?.hits.find((h) => h.kind === "pi.user");
					assert.ok(hit);
					return call("memory_read", hit.from);
				} catch (error) {
					problem = error;
					return fauxAssistantMessage("Could not find the wording.");
				}
			},
			(ctx) => {
				try {
					retrieved = memory(ctx, "memory_read");
				} catch (error) {
					problem = error;
				}
				return fauxAssistantMessage("Finished looking up the wording.");
			},
		]);
		await ask(
			handoff ? words : "What were the exact words of the earlier agreement?",
			requestId,
		);
		if (problem !== undefined) throw problem;
		assert.ok(working && !JSON.stringify(working.messages).includes(words));
		assert.equal(found?.project, "@tau");
		const hit = found.hits.find((h) => h.kind === "pi.user");
		const persisted = handoff
			? await get("history", { ...address, limit: 50 })
			: history;
		const source = persisted.items.find(
			(row: { kind: string; model: unknown }) =>
				row.kind === "pi.user" && JSON.stringify(row.model).includes(words),
		);
		assert.ok(source);
		assert.deepEqual(hit?.from, { ...address, entry: source.id, offset: 6 });
		assert.equal(retrieved?.project, "@tau");
		assert.equal(retrieved.rows[0]?.text, words);
		if (handoff) {
			const reset = working.messages.find((msg) => msg.role === "user");
			assert.ok(reset && typeof reset.content === "string");
			const pointer = /memory_read\((\{[^}]+\})\)/.exec(reset.content)?.[1];
			assert.ok(pointer);
			const target = JSON.parse(pointer);
			assert.deepEqual(target, { ...address, entry: target.entry });
			assert.ok(
				persisted.items.some(
					(row: { kind: string }) => row.kind === "pi.reset",
				),
			);
			assert.ok(
				persisted.items.some((row: { id: number }) => row.id === target.entry),
			);
		}
	};
	await recall(early, "recall-after-restart");
	await recall(
		"Exact wording for a reset: keep manual export.",
		"recall-after-handoff",
		true,
	);
});
