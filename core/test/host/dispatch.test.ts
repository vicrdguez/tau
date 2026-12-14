import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	createModels,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type ConversationId,
	type EntryRecord,
	type JsonObject,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Projects } from "../../src/host/projects.js";
import { request } from "../../src/store/index.js";
import {
	Basis,
	Claims,
	privateError,
	Review,
	relay,
} from "./dispatch-fixture.js";
import {
	faux,
	newHome,
	send as post,
	type Running,
	start,
	type TestOptions,
	until,
} from "./helpers.js";

type Address = { project: string; conversation: ConversationId };
const callSend = (args: JsonObject) => fauxToolCall("send", args);
const brief = (project: string, prompt = "Independent brief.") => ({
	project,
	model: "faux/b",
	prompt,
});
const ref = (project: string, key = "2:19") => ({
	from: { project, workflow: "relay", key },
});
const round = (...calls: ReturnType<typeof fauxToolCall>[]) =>
	fauxAssistantMessage(calls, { stopReason: "toolUse" });
const sourceFor = () => ({ modules: { relay }, failures: [] });
const lastUser = (ctx: TranscriptContext) =>
	ctx.messages.findLast((message) => message.role === "user")?.content;

async function ok(s: Running, call: string, body: object = {}) {
	const reply = await s.call(call, body);
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
	return reply.body.result;
}
const bind = (s: Running, project: string, extensions: string[] = []) =>
	ok(s, "bind", { project, workdir: `/${project}`, extensions });
const options = (s: Running, project: string) =>
	ok(s, "setOptions", {
		project,
		extension: "relay",
		patch: { label: "live" },
	});
async function create(
	s: Running,
	project: string,
	selection = { model: "faux/a" },
): Promise<Address> {
	return { project, ...(await ok(s, "create", { project, ...selection })) };
}
const input = (
	s: Running,
	addr: Address,
	text: string,
	requestId = text,
	extra = {},
) => ok(s, "input", { ...addr, text, requestId, ...extra });
const history = async (s: Running, addr: Address): Promise<EntryRecord[]> =>
	(await ok(s, "history", { ...addr, limit: 100 })).items;
const rows = async (
	s: Running,
	project: string,
): Promise<Array<{ conversation: ConversationId }>> =>
	(await ok(s, "conversations", { project })).items;

async function setup(t: TestContext, overrides: TestOptions = {}) {
	let projects!: Projects;
	const original = Projects.prototype.start;
	t.mock.method(Projects.prototype, "start", function (this: Projects) {
		projects = this;
		return original.call(this);
	});
	const s = await start({ source: sourceFor, ...overrides });
	t.after(async () => {
		await s.close();
		await rm(s.home, { recursive: true, force: true });
	});
	return {
		s,
		store: (project: string) => {
			const open = projects.get(project);
			assert.ok(open);
			return open.store.harness;
		},
	};
}

function results(entries: EntryRecord[], tool = "send") {
	return entries
		.sort((a, b) => a.id - b.id)
		.flatMap((entry) => entry.model ?? [])
		.flatMap((message) =>
			message.role === "toolResult" && message.toolName === tool
				? [
						{
							error: !!message.isError,
							text: message.content
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join(""),
						},
					]
				: [],
		);
}

let nextTurn = 0;
async function turn(
	s: Running,
	addr: Address,
	calls: ReturnType<typeof fauxToolCall>[],
	after: ReturnType<typeof fauxAssistantMessage>[] = [],
	tool = "send",
) {
	const label = `Turn-${++nextTurn}`;
	const previous = results(await history(s, addr), tool).length;
	let offered: TranscriptContext | undefined;
	// Target models may run before or after the source receives its receipt. Route by transcript.
	const respond: FauxResponseStep = (ctx) => {
		s.faux.appendResponses([respond]);
		if (lastUser(ctx) === label) {
			if (offered === undefined) {
				offered = ctx;
				return round(...calls);
			}
			return fauxAssistantMessage(`Finished ${label}`);
		}
		return after.shift() ?? fauxAssistantMessage("Destination finished");
	};
	s.faux.setResponses([respond]);
	await input(s, addr, label);
	await until(`source finished ${label}`, async () =>
		JSON.stringify(await history(s, addr)).includes(`Finished ${label}`),
	);
	return {
		offered,
		sent: results(await history(s, addr), tool).slice(previous),
	};
}

function readResult(result: ReturnType<typeof results>[number] | undefined) {
	assert.ok(result);
	assert.equal(result.error, false, result.text);
	return JSON.parse(result.text);
}

function sent(
	result: ReturnType<typeof results>[number] | undefined,
	project: string,
): Address & { submission: number } {
	const value = readResult(result);
	assert.equal(value.status, "sent");
	assert.equal(value.project, project);
	assert.ok(value.conversation > 0 && value.submission > 0);
	return value;
}
function denied(
	result: ReturnType<typeof results>[number] | undefined,
	pattern?: RegExp,
) {
	assert.ok(result);
	assert.equal(result.error, true, result.text);
	if (pattern) assert.match(result.text, pattern);
	assert.ok(!result.text.includes(privateError));
	return result.text;
}
function addr({ project, conversation }: Address): Address {
	return { project, conversation };
}
async function userTexts(s: Running, to: Address) {
	return (await history(s, addr(to)))
		.flatMap((entry) => entry.model ?? [])
		.filter((msg) => msg.role === "user")
		.map((msg) => msg.content);
}

async function evidence(
	s: Running,
	to: Address,
	from: Address,
	admission = true,
) {
	const entries = await history(s, addr(to));
	const created = entries.filter(
		(entry) => entry.kind === "tau.dispatch.created",
	);
	assert.equal(created.length, 1);
	assert.equal(created[0]?.model, undefined);
	assert.match(
		JSON.stringify(created[0]?.data),
		new RegExp(`${from.project} #${from.conversation}`),
	);
	const log = s.watch("timeline", { project: to.project });
	try {
		await log.until((w) => w.value !== undefined);
		const events = (log.value.entries as EntryRecord[]).filter(
			(entry) =>
				(entry.data as { conversation?: number })?.conversation ===
				to.conversation,
		);
		assert.equal(
			events.filter((entry) => entry.kind === "tau.dispatch.created").length,
			1,
		);
		assert.equal(
			events.filter((entry) => entry.kind === "tau.dispatch.admitted").length,
			Number(admission),
		);
		assert.equal(
			events.filter((entry) => entry.kind === "tau.dispatch.failed").length,
			Number(!admission),
		);
	} finally {
		log.close();
	}
}

test("ordinary client parity, exact target briefs and directions, project discovery stays scoped", async (t) => {
	const { s, store } = await setup(t, { excludeModels: ["faux/b"] });
	await bind(s, "atlas");
	await bind(s, "news", ["relay"]);
	await options(s, "news");
	const source = await create(s, "atlas");
	const client = {
		project: "news",
		...(await ok(s, "create", { project: "news", workflow: "relay" })),
	};
	const calls = await turn(s, source, [
		callSend({
			project: "news",
			workflow: "relay",
			prompt: "  Whole brief\nInclude what the other project cannot open.  ",
		}),
		callSend({ ...brief("atlas"), thinkingLevel: "medium" }),
	]);
	const target = sent(calls.sent[0], "news");
	const same = sent(calls.sent[1], "atlas");
	assert.deepEqual(await userTexts(s, target), [
		"  Whole brief\nInclude what the other project cannot open.  ",
	]);
	assert.deepEqual(await userTexts(s, same), ["Independent brief."]);
	assert.deepEqual(
		await store("news").snapshot(AgentDoc, target.conversation, context),
		await store("news").snapshot(AgentDoc, client.conversation, context),
	);
	const manualBare = await create(s, "atlas", { model: "faux/b" });
	await ok(s, "setModel", {
		...manualBare,
		model: "faux/b",
		thinkingLevel: "medium",
	});
	assert.deepEqual(
		await store("atlas").snapshot(AgentDoc, same.conversation, context),
		await store("atlas").snapshot(AgentDoc, manualBare.conversation, context),
	);
	const listed = await turn(
		s,
		source,
		[fauxToolCall("destinations", { query: { kind: "models" } })],
		[],
		"destinations",
	);
	assert.deepEqual(readResult(listed.sent[0]).items, ["faux/a", "faux/c"]);
	await ok(s, "stop", source);
	await evidence(s, target, source);
	const back = await turn(s, addr(target), [callSend(brief("atlas"))]);
	await evidence(s, sent(back.sent[0], "atlas"), target);
	const discovery = await turn(
		s,
		addr(target),
		[
			fauxToolCall("destinations", {
				query: { kind: "workflows", project: "news" },
			}),
		],
		[],
		"destinations",
	);
	assert.match(discovery.sent[0]?.text ?? "", /"relay"/);
	const records = await turn(
		s,
		addr(target),
		[
			fauxToolCall("workflow_records", {
				query: { kind: "detail", project: "news", workflow: "relay", key: "2" },
			}),
			fauxToolCall("workflow_records", {
				query: { kind: "views", project: "atlas" },
			}),
		],
		[],
		"workflow_records",
	);
	assert.deepEqual(readResult(records.sent[0]).ref, ref("news").from);
	denied(records.sent[1], /scope/);
	const offered = JSON.stringify(
		calls.offered?.messages.filter((m) => m.role === "system"),
	);
	assert.doesNotMatch(offered, /"name":"project_observations"/);
});

test("invalid requests, missing and unselected destinations leave no writes; mixed claims do not fall back", async (t) => {
	const { s, store } = await setup(t);
	await bind(s, "news", ["relay", "missing"]);
	await bind(s, "atlas");
	const source = await create(s, "news");
	const invalid = await turn(s, source, [
		callSend({
			project: "news",
			workflow: "relay",
			prompt: "option validation",
		}),
		callSend(brief("unknown")),
		callSend(brief("@tau")),
		callSend({ ...brief("news"), model: "faux/nonexistent" }),
		callSend({ ...brief("news"), workflow: "relay" }),
		callSend({ ...brief("news"), image: "bytes" }),
		callSend({ ...brief("news"), prompt: " \n " }),
		callSend({ ...brief("news"), thinkingLevel: "invalid" }),
		callSend({ project: "atlas", workflow: "relay", prompt: "unselected" }),
		callSend({ project: "news", workflow: "missing", prompt: "unloaded" }),
		callSend(ref("atlas")),
	]);
	assert.equal(invalid.sent.length, 11);
	for (const result of invalid.sent) denied(result);
	assert.equal((await rows(s, "news")).length, 1);
	assert.equal((await rows(s, "atlas")).length, 0);
	await options(s, "news");
	const mixed = await turn(s, source, [
		callSend(ref("news", "broken")),
		callSend(ref("news", "claim-error")),
		callSend(ref("news", "stale")),
		callSend({ ...ref("news"), prompt: "Owner constraint" }),
		callSend(ref("news")),
		callSend(brief("atlas", "Other brief")),
		callSend(brief("atlas", "Other brief")),
	]);
	for (const i of [0, 1, 2]) denied(mixed.sent[i]);
	denied(mixed.sent[4], /already taken/i);
	const claimed = sent(mixed.sent[3], "news");
	assert.deepEqual(await userTexts(s, claimed), [
		"Full filing evidence\nOwner constraint",
	]);
	assert.notEqual(
		sent(mixed.sent[5], "atlas").conversation,
		sent(mixed.sent[6], "atlas").conversation,
	);
	assert.equal((await rows(s, "news")).length, 2);
	assert.equal((await store("news").snapshot(Claims, context))?.taken, true);
	await evidence(s, claimed, source);
});

test("all three send forms bound prompt bytes, including the assembled workflow brief", async (t) => {
	const models = createModels();
	const faux = fauxProvider({
		models: [{ id: "a", contextWindow: 2_000_000 }, { id: "b" }],
	});
	models.setProvider(faux.provider);
	const { s, store } = await setup(t, { models: { faux, models } });
	await bind(s, "news", ["relay"]);
	await options(s, "news");
	const source = await create(s, "news");
	// JSON escaping matters at the client boundary, and UTF-8 bytes matter for non-ASCII text.
	const escaped = `Text${"\n".repeat(525_000)}`;
	const utf8 = "🌊".repeat(270_000);
	for (const args of [
		brief("news", escaped),
		{ project: "news", workflow: "relay", prompt: utf8 },
		{ ...ref("news"), prompt: utf8 },
		ref("news", "large-filing"),
	]) {
		const result = await turn(s, source, [callSend(args)]);
		denied(result.sent[0], /brief|prompt|size|MiB/i);
	}
	assert.equal((await rows(s, "news")).length, 1);
	assert.equal(
		(await store("news").snapshot(Claims, context))?.taken,
		undefined,
	);
});

test("server scope can claim in another project; a delivered prompt grants no send until new client text", async (t) => {
	const { s } = await setup(t);
	await bind(s, "news", ["relay"]);
	await bind(s, "atlas");
	await options(s, "news");
	const server = addr(await ok(s, "serverChat"));
	await ok(s, "setModel", { ...server, model: "faux/a" });
	const result = await turn(
		s,
		server,
		[callSend({ ...ref("news"), prompt: "Attempt onward dispatch" })],
		[round(callSend(brief("atlas")))],
	);
	const target = sent(result.sent[0], "news");
	await until(
		"unattended send refused",
		async () => results(await history(s, addr(target))).length === 1,
	);
	denied(results(await history(s, addr(target)))[0], /owner|input/i);
	assert.equal((await rows(s, "atlas")).length, 0);
	await evidence(s, target, server);
	const later = await turn(s, addr(target), [callSend(brief("atlas"))]);
	sent(later.sent[0], "atlas");
});

test("exact selections, direct calls only, and no fork or task-owned send", async (t) => {
	const closed = {
		extension: { name: "closed" },
		entry: {
			model: { provider: "faux", modelId: "a" },
			extensions: { remove: [{ name: "tau-dispatch" }] },
		},
	};
	const filtered = {
		extension: { name: "filtered" },
		entry: { ...closed.entry, extensions: undefined, modelTools: [] },
	};
	const exact = {
		extension: { name: "exact" },
		entry: { ...closed.entry, extensions: [] },
	};
	const shadow = { extension: { name: "shadow", tools: [{ name: "send" }] } };
	const { s, store } = await setup(t, {
		source: () => ({
			modules: { relay, closed, filtered, exact, shadow },
			failures: [],
		}),
	});
	await bind(s, "news", [
		"relay",
		"closed",
		"filtered",
		"exact",
		"shadow",
		"tau-dispatch",
	]);
	await bind(s, "atlas");
	const view = (await ok(s, "projects")).items.find(
		(p: { project: string }) => p.project === "news",
	);
	assert.ok(view.missing.includes("shadow"));
	assert.ok(!view.extensions.includes("tau-dispatch"));
	for (const workflow of ["closed", "filtered", "exact"]) {
		const created = {
			project: "news",
			...(await ok(s, "create", { project: "news", workflow })),
		};
		const result = await turn(s, created, [callSend(brief("atlas"))]);
		denied(result.sent[0], /not available/);
		assert.doesNotMatch(
			JSON.stringify(result.offered?.messages),
			/"name":"send"/,
		);
	}
	const source = await create(s, "news");
	const nested = await turn(
		s,
		source,
		[
			fauxToolCall("codemode", {
				code: `return await tools.send(${JSON.stringify(brief("atlas"))});`,
			}),
		],
		[],
		"codemode",
	);
	assert.match(nested.sent[0]?.text ?? "", /tools\.send does not exist/);
	const harness = store("news");
	const conversation = await harness.conversation(source.conversation, context);
	assert.ok(conversation);
	const at = (await history(s, source)).find((entry) =>
		entry.model?.some((msg) => msg.role === "user"),
	)?.id;
	assert.ok(at);
	const child = await conversation.fork(
		at,
		{ ownership: { kind: "ownerless" } },
		context,
	);
	denied(
		(
			await turn(s, { project: "news", conversation: child.id }, [
				callSend(brief("atlas")),
			])
		).sent[0],
		/owner|fork/i,
	);
	const owned = await harness.commit(async (tx) => {
		const taskId = await tx.createTask(
			Review,
			{ decision: "test#1", choice: "ok" } as const,
			{
				conversationId: source.conversation,
				ownership: { kind: "conversation" },
			},
		);
		return tx.createConversation({ ownership: { kind: "task", taskId } });
	}, context);
	const ownedConv = await harness.conversation(owned.id, context);
	assert.ok(ownedConv);
	await ownedConv.configure(
		{ model: { provider: "faux", modelId: "a" } },
		context,
	);
	// Owned conversations are not addressable by client writes; place text via the harness to isolate ownership.
	s.faux.setResponses([
		round(callSend(brief("atlas"))),
		fauxAssistantMessage("Owned complete"),
	]);
	const submitted = await ownedConv.submit(
		{ type: "input", requestId: "client:test:owned", content: "Send" },
		context,
	);
	await submitted.wait(context);
	const raw = await ownedConv.entries({}, 100, undefined, context);
	denied(results([...raw.items])[0], /owner|fork/i);
	assert.equal((await rows(s, "atlas")).length, 0);
});

test("only the last placed input can grant authority; queued inputs, continue and arbitrary workflow messages cannot", async (t) => {
	const { s, store } = await setup(t);
	await bind(s, "news");
	await bind(s, "atlas");
	for (const latest of ["workflow", "client"] as const) {
		const source = await create(s, "news");
		const conversation = await store("news").conversation(
			source.conversation,
			context,
		);
		assert.ok(conversation);
		let entered!: () => void;
		let release!: () => void;
		const ready = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let attempted = false;
		const respond: FauxResponseStep = async (ctx) => {
			s.faux.appendResponses([respond]);
			if (lastUser(ctx) === "Initial client text") {
				entered();
				await hold;
				return round(fauxToolCall("memory_list", {}));
			}
			// Pi places one steer per boundary by default. Advance until both have been placed.
			const expected =
				latest === "client" ? "Client latest" : "Workflow latest";
			if (!attempted && lastUser(ctx) === expected) {
				attempted = true;
				return round(callSend(brief("atlas")));
			}
			if (
				!attempted &&
				(lastUser(ctx) === "Workflow latest" ||
					lastUser(ctx) === "Client latest")
			)
				return round(fauxToolCall("memory_list", {}));
			return fauxAssistantMessage("Steers complete");
		};
		s.faux.setResponses([respond]);
		await input(s, source, "Initial client text");
		await ready;
		const user = () =>
			input(s, source, "Client latest", "steer", { whenBusy: "steer" });
		const workflow = () =>
			conversation.submit(
				{ type: "input", content: "Workflow latest", whenBusy: "steer" },
				context,
			);
		try {
			if (latest === "client") {
				await workflow();
				await user();
			} else {
				await user();
				await workflow();
			}
			await input(s, source, "Queued client text", "queued", {
				whenBusy: "followUp",
			});
		} finally {
			release();
		}
		await conversation.waitForIdle(context);
		const output = results(await history(s, source));
		assert.equal(output.length, 1);
		if (latest === "client") sent(output[0], "atlas");
		else denied(output[0], /owner|input/i);
	}
	const source = await create(s, "news");
	const conversation = await store("news").conversation(
		source.conversation,
		context,
	);
	assert.ok(conversation);
	await conversation.configure({ maxTurns: 1 }, context);
	s.faux.setResponses([
		round(fauxToolCall("memory_list", {})),
		round(callSend(brief("atlas"))),
	]);
	await input(s, source, "First client input");
	await conversation.waitForIdle(context);
	await ok(s, "continue", { ...source, requestId: "try-continue" });
	await conversation.waitForIdle(context);
	denied(results(await history(s, source))[0], /owner|input/i);
	assert.equal((await rows(s, "atlas")).length, 1);
});

test("linked workflow input needs an answered same-conversation decision with nonblank written notes", async (t) => {
	const { s, store } = await setup(t);
	await bind(s, "news", ["relay"]);
	await bind(s, "atlas");
	const source = await create(s, "news");
	const other = await create(s, "news");
	const harness = store("news");
	const conversation = await harness.conversation(source.conversation, context);
	assert.ok(conversation);
	const link = async (
		conversation: ConversationId,
		subject: string,
		notes: string | null,
	) => {
		const decision = await harness.commit(async (tx) => {
			const basis = await tx.appendEntry(Basis, conversation, {
				data: { text: "Review this" },
			});
			return request(tx, {
				subject,
				title: "Review?",
				basis,
				conversation,
				choices: ["ok"],
				// biome-ignore lint/suspicious/noThenProperty: This is Tau's durable decision continuation, not a thenable.
				then: Review,
				requestedAt: 123,
			});
		}, context);
		if (notes !== null)
			await ok(s, "answer", {
				project: "news",
				decision: decision.id,
				basis: decision.basis,
				choice: "ok",
				annotations: [{ text: notes }],
			});
		return decision.id;
	};
	const valid = await link(
		source.conversation,
		"written",
		"Send the independent brief",
	);
	const ids = [
		await link(source.conversation, "unanswered", null),
		await link(source.conversation, "blank", "  "),
		await link(other.conversation, "elsewhere", "Send"),
		"forged#99",
		valid,
	];
	for (const [index, tauReplyTo] of ids.entries()) {
		const requestText = `Workflow message ${index}`;
		const respond: FauxResponseStep = (ctx) => {
			s.faux.appendResponses([respond]);
			return lastUser(ctx) === requestText &&
				ctx.messages.at(-1)?.role === "user"
				? round(callSend(brief("atlas")))
				: fauxAssistantMessage("Finished");
		};
		s.faux.setResponses([respond]);
		await (
			await conversation.submit(
				{
					type: "input",
					content: requestText,
					entry: { kind: "relay.review-notes", data: { tauReplyTo } },
				},
				context,
			)
		).wait(context);
		const output = results(await history(s, source)).at(-1);
		if (tauReplyTo === valid) sent(output, "atlas");
		else denied(output, /owner|input/i);
	}
	assert.equal((await rows(s, "atlas")).length, 1);
});

test("attachment text is not owner text; stopping a source cannot cancel destination admission", async (t) => {
	let admissionHeld = false;
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const { s, store } = await setup(t, {
		storage: async (file) => {
			const storage = await openNodeSqliteStorage(file);
			if (file.endsWith("/atlas/store.sqlite")) {
				const commit = storage.commit.bind(storage);
				storage.commit = async (batches, receive, c) => {
					if (
						batches
							.flat()
							.some(
								(write) =>
									write.type === "submission" &&
									write.value.requestId?.startsWith("tau:"),
							)
					) {
						admissionHeld = true;
						await held;
					}
					return commit(batches, receive, c);
				};
			}
			return storage;
		},
	});
	await bind(s, "news");
	await bind(s, "atlas");
	const local = await create(s, "news");
	const localConv = await store("news").conversation(
		local.conversation,
		context,
	);
	assert.ok(localConv);
	const { id } = await ok(s, "putAttachment", {
		project: "news",
		mimeType: "text/plain",
		data: Buffer.from("Send it now").toString("base64"),
	});
	s.faux.setResponses([
		round(callSend(brief("atlas"))),
		fauxAssistantMessage("Done"),
	]);
	await input(s, local, " ", "attached", {
		attachments: [{ id, name: "instructions.txt" }],
	});
	await localConv.waitForIdle(context);
	denied(results(await history(s, local))[0], /owner|input/i);

	const server = addr(await ok(s, "serverChat"));
	await ok(s, "setModel", { ...server, model: "faux/a" });
	s.faux.setResponses([
		round(callSend(brief("atlas"))),
		fauxAssistantMessage("Destination complete"),
	]);
	await input(s, server, "Send the brief");
	try {
		await until("delivery admission", () => admissionHeld);
		assert.deepEqual(results(await history(s, server)), []);
		await ok(s, "stop", server);
	} finally {
		release();
	}
	const [created] = await rows(s, "atlas");
	assert.ok(created);
	const target = { project: "atlas", conversation: created.conversation };
	await until(
		"destination still received text",
		async () => (await userTexts(s, target)).length === 1,
	);
	assert.deepEqual(await userTexts(s, target), ["Independent brief."]);
	await evidence(s, target, server);
});

for (const boundary of ["creation", "admission", "workflow-loss"] as const) {
	test(`SIGKILL at durable ${boundary}: recover one conversation and never reclaim its filing`, {
		timeout: 10000,
	}, async (t) => {
		const home = await newHome();
		let server: Running | undefined;
		t.after(async () => {
			await server?.close();
			await rm(home, { recursive: true, force: true });
		});
		server = await start({ home, source: sourceFor });
		await bind(server, "target", ["relay"]);
		await options(server, "target");
		const source = addr(await ok(server, "serverChat"));
		await ok(server, "setModel", { ...source, model: "faux/a" });
		const token = server.token;
		await server.close();
		server = undefined;
		const child = fork(
			new URL("./dispatch-crash.js", import.meta.url),
			[home, boundary],
			{ stdio: ["ignore", "ignore", "inherit", "ipc"] },
		);
		const timeout = AbortSignal.timeout(6500);
		const exited = once(child, "exit", { signal: timeout });
		// Observe the child immediately in case it crashes before readiness.
		void exited.catch(() => {});
		try {
			const [ready] = await once(child, "message", { signal: timeout });
			const { token, url } = ready as { token: string; url: string };
			void post(
				url,
				"/v1/input",
				JSON.stringify({
					...source,
					text: "Send the referenced filing",
					requestId: "crash",
				}),
				{ Authorization: `Bearer ${token}` },
			).catch(() => {});
			assert.deepEqual(await exited, [null, "SIGKILL"]);
		} finally {
			if (!child.signalCode && child.exitCode === null) child.kill("SIGKILL");
		}
		const models = faux();
		models.faux.setResponses(
			Array.from({ length: 3 }, () => fauxAssistantMessage("Recovered run")),
		);
		let loaded = boundary !== "workflow-loss";
		server = await start({
			home,
			models,
			token,
			source: () =>
				loaded
					? sourceFor()
					: {
							modules: { relay: { extension: relay.extension } },
							failures: [],
						},
		});
		const s = server;
		await until(
			"source recovers its receipt",
			async () => results(await history(s, source)).length === 1,
		);
		const [row, extra] = await rows(s, "target");
		assert.ok(row);
		assert.equal(extra, undefined);
		const target = { project: "target", conversation: row.conversation };
		const result = results(await history(s, source))[0];
		if (boundary === "workflow-loss") {
			const explanation = denied(result, /workflow/i);
			assert.match(explanation, new RegExp(`#${target.conversation}\\b`));
			assert.deepEqual(await userTexts(s, target), []);
			const faults = (await ok(s, "faults", { project: "target" })).items;
			assert.equal(faults.length, 1);
			assert.equal(faults[0].kind, "tau.deliver");
			assert.equal(faults[0].conversation, target.conversation);
			await evidence(s, target, source, false);
			loaded = true;
			const reloaded = await s.server.reload();
			assert.ok("result" in reloaded);
			assert.equal(reloaded.result.status, "applied");
			assert.deepEqual(
				(await ok(s, "faults", { project: "target" })).items,
				faults,
			);
		} else {
			assert.equal(sent(result, "target").conversation, target.conversation);
			assert.deepEqual(await userTexts(s, target), [
				"Full filing evidence\nRestart evidence",
			]);
			await evidence(s, target, source);
		}
		const again = await turn(s, source, [callSend(ref("target"))]);
		denied(again.sent[0], /already taken/i);
		assert.equal((await rows(s, "target")).length, 1);
	});
}
