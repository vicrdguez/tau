import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	withAbortSignal,
} from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	type ConversationId,
	createRegistry,
	defineEntry,
	defineExtension,
	defineTask,
	type EntryRecord,
	type JsonObject,
	MemoryStorage,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { builtInExtensions, Codemode } from "../../src/host/catalogue.js";
import {
	type DecisionInput,
	eventLog,
	request,
	withdraw,
} from "../../src/store/index.js";
import { fauxAnswer, openStore } from "../../src/store/testing.js";

const extension =
	builtInExtensions.find(({ name }) => name === "memory") ??
	assert.fail("Memory is not a built-in");

const ownerless = { ownership: { kind: "ownerless" } } as const;
const model = { provider: "faux", modelId: "memory-test" };
const basisKind = defineEntry<{ text: string }>("test.basis");
const continuation = defineTask<
	DecisionInput<"rework" | "approve">,
	{ phase: "run" },
	null
>({
	name: "test.continue",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: (task, runtime, c) =>
			runtime.commit(() => {
				if (task.input.choice === "rework")
					throw new Error("continuation fault");
				return {
					status: "terminal",
					outcome: { status: "completed", result: null },
				};
			}, c),
	},
	abort: async () => {},
});

async function fixture(t: TestContext) {
	const storage = new MemoryStorage();
	const persist = storage.commit.bind(storage);
	let writes = 0;
	storage.commit = (...args) => {
		writes++;
		return persist(...args);
	};
	const registry = createRegistry();
	const support = defineExtension({ name: "test", tasks: [continuation] });
	for (const item of [extension, support, Codemode]) registry.install(item);
	const faux = fauxProvider({ models: [{ id: model.modelId }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const store = await openStore(
		storage,
		{
			registry,
			models,
			settings: () => ({ extensions: [extension, Codemode] }),
		},
		context,
	);
	const h = store.harness;
	t.after(() => h.close(context));
	const commit = <T>(change: (tx: Tx) => T | Promise<T>) =>
		h.commit(change, context);
	const current = (await commit((tx) => tx.createConversation(ownerless))).id;
	const caller = {
		conversationId: current,
		commit: (change, c) => h.commit(change, c),
	} satisfies Pick<ToolExecutionApi, "conversationId" | "commit">;
	const invoke = (
		name: string,
		args: JsonObject,
		api = caller,
		c = context,
	) => {
		const tool = extension.tools?.find(
			(tool) => tool.name === `memory_${name}`,
		);
		assert.ok(tool, name);
		return tool.execute(args, api as ToolExecutionApi, c);
	};
	const page = async (name: string, args: JsonObject = {}, api = caller) => {
		const result = await invoke(name, args, api);
		assert.equal(result.isError, undefined);
		assert.equal(result.details, undefined);
		assert.equal(result.structuredOutput, undefined);
		assert.equal(result.output?.length, 1);
		const block = result.output?.[0];
		assert.ok(block?.type === "text");
		assert.ok(Buffer.byteLength(block.text) <= 8192);
		return JSON.parse(block.text);
	};
	const append = (text: string, conversation = current) =>
		commit((tx) => tx.appendEntry(basisKind, conversation, { data: { text } }));
	return {
		store,
		storage,
		h,
		current,
		faux,
		commit,
		invoke,
		page,
		append,
		caller,
		writes: () => writes,
	};
}

const user = (content: string) =>
	({ role: "user", content, timestamp: 0 }) as const;
const image = {
	type: "image",
	mimeType: "image/png",
	data: "hidden-bytes",
} as const;

test("visible projection is shared by list, search and reads without re-publishing memory results", async (t) => {
	const f = await fixture(t);
	const entry = await f.commit((tx) =>
		tx.appendEntry(f.current, {
			kind: "review",
			data: { text: "Verbatim basis", extra: "hidden-data" },
			model: [
				{
					...user(""),
					content: [{ type: "text", text: "Opening words" }, image],
				},
				fauxAssistantMessage([
					{ type: "thinking", thinking: "hidden-thinking" },
					fauxToolCall("paint", { secret: "hidden-args" }),
				]),
				{
					role: "toolResult",
					toolName: "paint",
					toolCallId: "paint",
					content: [{ type: "text", text: "finished painting" }, image],
					details: { secret: "hidden-details" },
					isError: false,
					timestamp: 0,
				},
				{
					role: "system",
					content: "instructions",
					sections: { rules: "visible rule", old: null },
					toolsAdded: [
						{
							name: "hidden-schema",
							description: "hidden-description",
							parameters: {},
						},
					],
					timestamp: 0,
				},
				{
					role: "toolResult",
					toolName: "memory_read",
					toolCallId: "read",
					content: [{ type: "text", text: "hidden-echo" }],
					isError: false,
					timestamp: 0,
				},
			],
		}),
	);
	await f.commit(async (tx) => {
		await tx.appendEntry(f.current, {
			kind: "pi.compaction",
			model: [user("retained summary")],
		});
		await tx.appendEntry(f.current, {
			kind: "pi.reset",
			head: "self",
			model: [user("handoff text")],
		});
		await tx.appendEntry(f.current, { kind: "pi.reset", head: "self" });
		await tx.appendEntry(f.current, {
			kind: "unreadable",
			data: { nested: { text: "hidden-nested" } },
		});
	});
	const before = f.writes();
	const read = await f.page("read", { conversation: f.current });
	assert.equal(
		read.rows[0].text,
		"Verbatim basis\n\nUser: Opening words\n[image]\n\nAssistant: Call paint\n\nTool paint: finished painting\n[image]\n\nSystem: instructions\nrules: visible rule\nold: [removed]",
	);
	assert.deepEqual(
		read.rows.slice(1).map((row: { entry: number; text: string }) => row.text),
		["retained summary", "handoff text"],
	);
	assert.equal(
		(await f.page("list")).rows[0].preview,
		"Opening words\n[image]",
	);
	assert.deepEqual(
		(await f.page("search", { query: '"visible rule" painting' })).hits.map(
			(hit: { from: { entry: number } }) => hit.from.entry,
		),
		[entry.id],
	);
	assert.equal((await f.page("search", { query: "hidden-" })).hits.length, 0);
	await assert.rejects(f.invoke("decision", { id: "missing#1" }), /not found/i);
	assert.equal(f.writes(), before);
});

test("project and fork views distinguish ownership, inherited entries and invisible anchors", async (t) => {
	const f = await fixture(t);
	const root = await f.append("shared evidence");
	const log = await f.commit(eventLog);
	const task = await f.commit((tx) =>
		tx.createTask(
			continuation,
			{ decision: "other#1", choice: "approve" } as const,
			{ ownership: { kind: "conversation" }, conversationId: f.current },
		),
	);
	const { fork, child, empty } = await f.commit(async (tx) => ({
		fork: (await tx.forkConversation(f.current, root.id, ownerless)).id,
		child: (
			await tx.createConversation({ ownership: { kind: "task", taskId: task } })
		).id,
		empty: (await tx.createConversation(ownerless)).id,
	}));
	const parentLate = await f.append("parent-private evidence");
	const branch = await f.append("branch evidence", fork);
	const grandchild = (
		await f.commit((tx) => tx.forkConversation(fork, branch.id, ownerless))
	).id;
	const childEntry = await f.append("child evidence", child);
	const event = await f.commit((tx) =>
		tx.appendEntry(log, {
			kind: "test.event",
			data: { text: "log evidence", conversation: f.current },
		}),
	);
	const found = await f.page("search", { query: "evidence" });
	assert.deepEqual(
		found.hits.map((hit: { from: { conversation: number; entry: number } }) => [
			hit.from.conversation,
			hit.from.entry,
		]),
		[
			[log, event.id],
			[child, childEntry.id],
			[fork, branch.id],
			[f.current, parentLate.id],
			[f.current, root.id],
		],
	);
	const scoped = await f.page("search", {
		conversation: grandchild,
		query: "evidence",
	});
	assert.deepEqual(
		scoped.hits.map(
			(hit: { from: { conversation: number; entry: number } }) => [
				hit.from.conversation,
				hit.from.entry,
			],
		),
		[
			[grandchild, branch.id],
			[grandchild, root.id],
		],
	);
	assert.deepEqual(
		(await f.page("read", { conversation: grandchild })).rows.map(
			(row: { origin: number; entry: number }) => [row.origin, row.entry],
		),
		[
			[f.current, root.id],
			[fork, branch.id],
		],
	);
	assert.equal(
		(await f.page("read", { conversation: log })).rows[0].relatedConversation,
		f.current,
	);
	for (const entry of [parentLate.id, childEntry.id])
		await assert.rejects(
			f.invoke("read", { conversation: grandchild, entry }),
			/not visible/i,
		);
	assert.deepEqual(await f.page("read", { conversation: empty }), {
		rows: [],
		next: null,
	});
	const list = await f.page("list");
	assert.equal(list.current, f.current);
	assert.equal(list.eventLog, log);
	assert.deepEqual(
		list.rows.find(
			(row: { conversation: number }) => row.conversation === child,
		),
		{ conversation: child, owner: f.current },
	);
	assert.deepEqual(
		list.rows.find(
			(row: { conversation: number }) => row.conversation === fork,
		),
		{ conversation: fork, fork: { conversation: f.current, entry: root.id } },
	);
	assert.ok(
		list.rows.some(
			(row: { conversation: number }) => row.conversation === empty,
		),
	);
	const unrelated = await fixture(t);
	assert.deepEqual(
		(await unrelated.page("search", { query: "evidence" })).hits,
		[],
	);
});

test("a late literal and rare phrase keep the original Unicode offset and page in both directions", async (t) => {
	const f = await fixture(t);
	const previous = await f.append("previous");
	const prefix = `İ ${"common ".repeat(10000)}`;
	const text = `${prefix}Rare .* Phrase ${'🧪"\\\n\0'.repeat(18000)} common`;
	const entry = await f.append(text);
	await f.commit((tx) => tx.appendEntry(f.current, { kind: "blank" }));
	const later = await f.append("later");
	await f.append("common rare phrase");
	const search = await f.page("search", { query: 'COMMON "rare .* phrase"' });
	const [hit] = search.hits;
	assert.equal(search.hits.length, 1);
	assert.deepEqual(hit.from, {
		conversation: f.current,
		entry: entry.id,
		offset: prefix.length,
	});
	assert.match(hit.snippet, /Rare \.\* Phrase/);
	assert.equal(
		(await f.page("read", hit.from)).rows[0].text.slice(0, 14),
		"Rare .* Phrase",
	);
	for (const direction of ["newer", "older"] as const) {
		const chunks: string[] = [];
		let next: JsonObject | null = {
			conversation: f.current,
			direction,
			entry: direction === "newer" ? previous.id : later.id,
		};
		for (let pages = 0; next !== null; pages++) {
			assert.ok(pages < 200);
			const page = await f.page("read", next);
			for (const row of page.rows) {
				assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(row.text));
				if (row.entry === entry.id)
					chunks[direction === "newer" ? "push" : "unshift"](row.text);
			}
			next = page.next;
		}
		assert.equal(chunks.join(""), text);
	}
	for (const [tool, args, reason] of [
		["list", { before: -1 }, /positive safe integer/i],
		["search", { query: " " }, /terms/i],
		["search", { query: "a b c d e f g h i" }, /terms/i],
		["search", { query: '"open' }, /quote/i],
		["search", { query: "a".repeat(201) }, /200/],
		["read", { conversation: 2 ** 53 }, /positive safe integer/i],
		["read", { conversation: 99999 }, /not found/i],
		["read", { conversation: f.current, offset: 2 }, /requires entry/i],
		[
			"read",
			{ conversation: f.current, entry: entry.id, offset: text.length + 1 },
			/offset/i,
		],
		[
			"read",
			{
				conversation: f.current,
				entry: entry.id,
				offset: text.indexOf("🧪") + 1,
			},
			/offset/i,
		],
		["decision", { id: "no-sequence" }, /decision ID/i],
	] as [string, JsonObject, RegExp][])
		await assert.rejects(f.invoke(tool, args), reason);
});

test("exclusive cursors survive appends and scans leave the commit line between pages", async (t) => {
	const f = await fixture(t);
	const other = (await f.commit((tx) => tx.createConversation(ownerless))).id;
	const entries = await f.commit(async (tx) => {
		const result: EntryRecord[] = [];
		for (let i = 0; i < 160; i++) {
			result.push(
				await tx.appendEntry(i % 2 ? other : f.current, {
					kind: "batch",
					data: { text: i < 20 ? "needle" : "other" },
				}),
			);
			if (i < 18) await tx.createConversation(ownerless);
		}
		return result;
	});
	const ids: number[] = [];
	const catalog = await f.page("list");
	assert.equal(catalog.rows.length, 10);
	const first = await f.page("search", { query: "needle" });
	assert.equal(first.hits.length, 6);
	await f.append("needle newly appended");
	await f.commit((tx) => tx.createConversation(ownerless));
	const older = await f.page("list", { before: catalog.nextBefore });
	assert.ok(older.rows.length > 0);
	assert.ok(
		older.rows.every(
			(row: { conversation: number }) => row.conversation < catalog.nextBefore,
		),
	);
	let page = first;
	for (;;) {
		ids.push(
			...page.hits.map((hit: { from: { entry: number } }) => hit.from.entry),
		);
		if (page.nextBefore === null) break;
		page = await f.page("search", { query: "needle", before: page.nextBefore });
	}
	assert.deepEqual(
		ids,
		entries
			.slice(0, 20)
			.reverse()
			.map((entry) => entry.id),
	);
	let inserted: Promise<unknown> | undefined;
	let written = false;
	let interleaved = false;
	const api = {
		...f.caller,
		commit: <T>(change: (tx: Tx) => T | Promise<T>) =>
			f.commit((tx) =>
				change(
					new Proxy(tx, {
						get(target, key) {
							if (key !== "scanEntries")
								return Reflect.get(target, key).bind(target);
							return async (...args: Parameters<Tx["scanEntries"]>) => {
								if (args[0].conversationId === f.current) {
									if (!inserted)
										inserted = f.commit(async (writer) => {
											await writer.appendEntry(other, {
												kind: "test.concurrent",
											});
											written = true;
										});
									else if (written) interleaved = true;
								}
								return target.scanEntries(...args);
							};
						},
					}),
				),
			),
	};
	await f.page("search", { conversation: f.current, query: "missing" }, api);
	await inserted;
	assert.ok(interleaved);
	await assert.rejects(
		f.invoke(
			"search",
			{ query: "needle" },
			{
				...f.caller,
				commit: async () => {
					throw new Error("store offline");
				},
			},
		),
		/store offline/,
	);
});

test("project search shares elapsed work across answer and conversation entry pages", async (t) => {
	const f = await fixture(t);
	const older = await f.append("needle older");
	const other = await f.commit((tx) => tx.createConversation(ownerless));
	const newer = await f.append("needle newer", other.id);
	let now = 0;
	let foreground = false;
	let turn: Promise<void> | undefined;
	t.mock.method(performance, "now", () => now);
	const tasks = f.storage.scanTasks.bind(f.storage);
	t.mock.method(
		f.storage,
		"scanTasks",
		async (...args: Parameters<typeof tasks>) => {
			if (args[0].background) {
				now += 0.6;
				turn = new Promise<void>((resolve) => setImmediate(resolve)).then(() =>
					f.commit(() => {
						foreground = true;
					}),
				);
			}
			return tasks(...args);
		},
	);
	const entries = f.storage.scanEntries.bind(f.storage);
	const observed: boolean[] = [];
	t.mock.method(
		f.storage,
		"scanEntries",
		(...args: Parameters<typeof entries>) => {
			if (
				args[0].conversationId === other.id ||
				args[0].conversationId === f.current
			) {
				observed.push(foreground);
				now += 0.6;
			}
			return entries(...args);
		},
	);
	const page = await f.page("search", { query: "needle" });
	await turn;
	assert.deepEqual(observed, [false, true]);
	assert.deepEqual(
		page.hits.map((hit: { from: { entry: number } }) => hit.from.entry),
		[newer.id, older.id],
	);
	assert.equal(page.nextBefore, null);
});

test("cancelling a Memory list during a turn stops before its next opening page", async (t) => {
	const f = await fixture(t);
	await f.commit((tx) => tx.createConversation(ownerless));
	const stop = new AbortController();
	const reason = new Error("stop reading");
	let now = 0;
	let scans = 0;
	t.mock.method(performance, "now", () => now);
	const entries = f.storage.scanEntries.bind(f.storage);
	t.mock.method(
		f.storage,
		"scanEntries",
		(...args: Parameters<typeof entries>) => {
			if (++scans === 1) {
				now = 2;
				setImmediate(() => stop.abort(reason));
			}
			return entries(...args);
		},
	);
	await assert.rejects(
		f.invoke("list", {}, f.caller, withAbortSignal(stop.signal, context)),
		(error) => error === reason,
	);
	assert.equal(scans, 1);
});

test("decision discovery accepts only current continuations and appends answers at the basis", async (t) => {
	const f = await fixture(t);
	const decisionConversation: ConversationId = (
		await f.commit((tx) => tx.createConversation(ownerless))
	).id;
	const basis = await f.append("## Mandate\nAssistant claimed approve.");
	const open = (subject: string, title = "Review the design") =>
		f.commit((tx) =>
			request(tx, {
				subject,
				title,
				basis,
				conversation: decisionConversation,
				// biome-ignore lint/suspicious/noThenProperty: Tau uses this field for the continuation task definition.
				then: continuation,
				choices: ["approve", "rework"],
				requestedAt: 1,
			}),
		);
	const original = await open("review");
	const superseded = await open("replacement", "First draft");
	const replacement = await open("replacement", "Second draft");
	const withdrawn = await open("withdraw");
	await f.commit((tx) => withdraw(tx, withdrawn.subject));
	const old = await f.page("read", {
		conversation: f.current,
		entry: basis.id,
		offset: 3,
	});
	const annotation = {
		range: { start: 0, end: 10 },
		text: `Wrong altitude. ${"🧪".repeat(5000)}`,
	};
	const reply = {
		basis: basis.id,
		choice: "rework",
		annotations: [annotation],
	};
	const answered = await fauxAnswer(f.store, original.id, reply, context);
	assert.equal(answered.kind, "answered");
	if (answered.kind !== "answered" || answered.decision.status !== "answered")
		assert.fail("missing answer");
	const task = await f.h.waitForTask(answered.decision.continuation, context);
	assert.equal(task.state.outcome.status, "faulted");
	const retried = await fauxAnswer(f.store, original.id, reply, context);
	assert.equal(retried.kind, "answered");
	if (retried.kind !== "answered" || retried.decision.status !== "answered")
		assert.fail("missing replacement");
	assert.notEqual(retried.decision.continuation, task.id);
	await f.h.waitForTask(retried.decision.continuation, context);
	await f.commit((tx) =>
		tx.createTask(
			continuation,
			{ decision: original.id, choice: "approve" } as const,
			{
				conversationId: f.current,
				ownership: { kind: "conversation" },
				background: true,
			},
		),
	);
	const found = await f.page("search", { query: '"wrong altitude"' });
	assert.equal(found.hits.length, 1);
	assert.equal(found.hits[0].from.entry, basis.id);
	const read = await f.page("read", {
		conversation: f.current,
		entry: basis.id,
		offset: 3,
	});
	assert.equal(read.rows[0].text.match(/review#1/g)?.length, 1);
	assert.ok(read.rows[0].text.startsWith(old.rows[0].text));
	assert.match(
		read.rows[0].text,
		/review#1[\s\S]*rework[\s\S]*note 1 on "## Mandate": Wrong altitude/,
	);
	let text = "";
	let next: JsonObject | null = { id: original.id };
	while (next !== null) {
		const page = await f.page("decision", next);
		assert.equal(page.status, "answered");
		assert.equal(page.conversation, decisionConversation);
		assert.deepEqual(page.basis, { conversation: f.current, entry: basis.id });
		text += page.text;
		assert.ok(text.length < 15000);
		next = page.next;
	}
	assert.match(text, /^Choice: rework\nnote 1 on "## Mandate": Wrong altitude/);
	assert.ok(text.includes(annotation.text));
	assert.doesNotMatch(text, /!test/);
	for (const [id, status] of [
		[superseded.id, "superseded"],
		[replacement.id, "open"],
		[withdrawn.id, "withdrawn"],
	] as const) {
		const page = await f.page("decision", { id });
		assert.equal(page.status, status);
		assert.doesNotMatch(page.text, /Choice:|note 1/);
	}
});

test("handoff leaves the same submission running, with the last note and a readable pointer", async (t) => {
	const f = await fixture(t);
	const chat = await f.h.createConversation(
		{ ...ownerless, agent: { model, compaction: { enabled: false } } },
		context,
	);
	for (const note of [" \n", "x".repeat(4001)])
		await assert.rejects(f.invoke("handoff", { note }), /note/i);
	const pointers: string[] = [];
	f.faux.setResponses([
		() =>
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: 'text(await tools.memory_handoff({note:"nested"}))',
					}),
				],
				{ stopReason: "toolUse" },
			),
		(request) => {
			assert.match(JSON.stringify(request), /memory_handoff/);
			assert.match(JSON.stringify(request), /original request/);
			return fauxAssistantMessage(
				[
					fauxToolCall("memory_handoff", { note: "first note" }),
					fauxToolCall("memory_list", {}),
					fauxToolCall("memory_handoff", { note: "winning note" }),
				],
				{ stopReason: "toolUse" },
			);
		},
		(request) => {
			assert.doesNotMatch(
				JSON.stringify(request),
				/original request|first note/,
			);
			const message = request.messages.find(
				(message) => message.role === "user",
			);
			assert.ok(message && typeof message.content === "string");
			pointers.push(message.content);
			return fauxAssistantMessage(
				[fauxToolCall("memory_handoff", { note: "again" })],
				{ stopReason: "toolUse" },
			);
		},
		(request) => {
			const message = request.messages.find(
				(message) => message.role === "user",
			);
			assert.ok(message && typeof message.content === "string");
			pointers.push(message.content);
			return fauxAssistantMessage("Finished in fresh context.");
		},
	]);
	const submitted = await chat.submit(
		{ type: "input", content: "original request" },
		context,
	);
	const outcome = await submitted.wait(context);
	assert.equal(outcome.status, "done");
	assert.equal(pointers.length, 2);
	const rows = (
		await chat.entries({ order: "ascending" }, 100, undefined, context)
	).items;
	const resets = rows.filter((entry) => entry.kind === "pi.reset");
	assert.equal(resets.length, 2);
	assert.equal(
		rows.filter((entry) => entry.kind === "pi.compaction").length,
		0,
	);
	for (const [index, note] of ["winning note", "again"].entries()) {
		const start = index === 0 ? rows[0] : resets[0];
		assert.ok(start);
		const pointer = pointers[index];
		assert.ok(pointer);
		assert.ok(pointer.startsWith(`${note}\n\n`));
		assert.ok(
			pointer.includes(
				`memory_read({"conversation":${chat.id},"entry":${start.id}})`,
			),
		);
		const reset = resets[index];
		assert.ok(reset);
		const lastAssistant = rows.findLast(
			(entry) => entry.id < reset.id && entry.kind === "pi.assistant",
		);
		assert.ok(lastAssistant && pointer.includes(String(lastAssistant.id)));
	}
	assert.equal(
		(
			await f.page("search", {
				conversation: chat.id,
				query: '"original request"',
			})
		).hits.length,
		1,
	);
	assert.deepEqual(
		extension.tools?.find((tool) => tool.name === "memory_handoff")?.callers,
		["model"],
	);
});

test("a list preview comes from the opening page only", async (t) => {
	const f = await fixture(t);
	for (let i = 0; i < 64; i++) await f.append(`bookkeeping ${i}`);
	await f.commit((tx) =>
		tx.appendEntry(f.current, { kind: "pi.user", model: [user("late words")] }),
	);
	const row = (await f.page("list")).rows.find(
		(row: { conversation: number }) => row.conversation === f.current,
	);
	assert.ok(row);
	assert.equal(row.preview, undefined);
});
