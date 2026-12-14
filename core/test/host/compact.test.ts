import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type EntryRecord,
	LiveDoc,
	UserEntry,
} from "@earendil-works/pi-durable";
import {
	type SqliteDatabase,
	SqliteStorage,
	type SqliteValue,
} from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { calls, type Host } from "../../src/host/calls.js";
import { newHome, type Reply, start, type Watch } from "./helpers.js";

const compact = { entryView: "compact" } as const;
const ownerless = { ownership: { kind: "ownerless" } } as const;
const full = (entry: EntryRecord) => ({ type: "full", entry });
const deferred = (entry: EntryRecord) => ({
	type: "deferred",
	id: entry.id,
	conversationId: entry.conversationId,
	storedBytes: Buffer.byteLength(JSON.stringify(entry)),
});
const append = (conversation: Conversation, ...bodies: string[]) =>
	conversation.commit(async (tx) => {
		const entries: EntryRecord[] = [];
		for (const body of bodies)
			entries.push(
				await tx.appendEntry(conversation.id, {
					kind: "compact.note",
					data: { body },
				}),
			);
		return entries;
	}, context);

async function fixture(t: TestContext) {
	const home = await newHome();
	const payloads: { file: string; id: number }[] = [];
	const s = await start({
		home,
		storage: async (file) => {
			const db = await openNodeSqliteDatabase(file);
			const record = (sql: string, rows: readonly object[]) => {
				if (!/\bFROM entries\b/i.test(sql)) return;
				for (const row of rows) {
					if ("record" in row && typeof row.record === "string")
						payloads.push({ file, id: JSON.parse(row.record).id });
				}
			};
			const metered: SqliteDatabase = {
				exec: db.exec.bind(db),
				run: db.run.bind(db),
				runCounted: db.runCounted.bind(db),
				transaction: db.transaction.bind(db),
				close: db.close.bind(db),
				async all<T extends object>(sql: string, ...args: SqliteValue[]) {
					const rows = await db.all<T>(sql, ...args);
					record(sql, rows);
					return rows;
				},
				async get<T extends object>(sql: string, ...args: SqliteValue[]) {
					const row = await db.get<T>(sql, ...args);
					record(sql, row ? [row] : []);
					return row;
				},
			};
			return SqliteStorage.open(metered);
		},
	});
	t.after(async () => {
		await s.close();
		await rm(home, { recursive: true, force: true });
	});
	// Seed through the running Pi harness so both the reads and live delivery use real SQLite and authenticated HTTP.
	const status = calls.serverChat;
	assert.ok(status && !status.stream);
	const dispatch = status.dispatch;
	let host: Host | undefined;
	const capture = t.mock.method(
		status,
		"dispatch",
		(...args: Parameters<typeof dispatch>) => {
			host = args[0];
			return dispatch(...args);
		},
	);
	result(await s.call("serverChat", {}));
	capture.mock.restore();
	assert.ok(host);
	result(
		await s.call("bind", { project: "p", workdir: "/tmp", extensions: [] }),
	);
	const p = host.projects.get("p");
	assert.ok(p);
	return { s, host, p, payloads };
}

function result(reply: Reply) {
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
	return reply.body.result;
}

function refused(reply: Reply, code: string, status = 400) {
	assert.equal(reply.status, status, JSON.stringify(reply.body));
	assert.equal(reply.body.refused?.code, code);
}

async function opened(watch: Watch) {
	await watch.until((w) => w.value !== undefined || w.closed);
	assert.equal(watch.status, 200, JSON.stringify(watch.refused));
	return watch.value;
}

test("compact HTTP reads choose newest fitting stored rows, and expansion stays within the viewed fork and project", async (t) => {
	const { s, p, host, payloads } = await fixture(t);
	const h = p.store.harness;
	const parent = await h.createConversation(ownerless, context);
	const [old, medium] = await append(parent, "old", "m".repeat(38_000));
	assert.ok(old && medium);
	const modelText = "é".repeat(34_000);
	const large = await parent.commit(
		(tx) =>
			tx.appendEntry(UserEntry, parent.id, {
				model: [{ role: "user", content: modelText, timestamp: 1 }],
			}),
		context,
	);
	const fork = await parent.fork(large.id, ownerless, context);
	const [hidden] = await append(parent, "not inherited");
	const [recent, answer] = await append(fork, "n".repeat(34_000), "answer");
	assert.ok(hidden && recent && answer);
	const target = { project: "p", conversation: fork.id };
	result(await s.call("rename", { ...target, name: "Fork" }));
	const expectReads = (...entries: EntryRecord[]) => {
		assert.deepEqual(
			payloads
				.splice(0)
				.map(({ id }) => id)
				.sort((a, b) => a - b),
			entries.map(({ id }) => id).sort((a, b) => a - b),
		);
	};
	payloads.length = 0;
	const open = s.watch("open", { ...target, ...compact, initialEntryLimit: 4 });
	const value = await opened(open);
	open.close();
	expectReads(recent, answer);
	assert.equal(value.name, "Fork");
	assert.ok(value.docs["pi.agent"]);
	assert.equal(value.before, old.id);
	assert.deepEqual(value.entries, [
		deferred(medium),
		deferred(large),
		full(recent),
		full(answer),
	]);

	for (const order of ["ascending", "descending"] as const) {
		const items: (ReturnType<typeof full> | ReturnType<typeof deferred>)[] = [
			full(old),
			deferred(medium),
			deferred(large),
			full(recent),
			full(answer),
		];
		if (order === "descending") items.reverse();
		assert.deepEqual(
			result(await s.call("history", { ...target, ...compact, order })),
			{ items },
		);
		expectReads(old, recent, answer);
	}
	const at = (id: number) => ({ minEntryId: id, maxEntryId: id });
	assert.deepEqual(
		result(await s.call("history", { ...target, ...at(large.id) })),
		{ items: [large] },
	);
	expectReads(large);
	assert.deepEqual(
		result(await s.call("history", { ...target, ...at(hidden.id) })),
		{ items: [] },
	);
	expectReads();
	assert.deepEqual(
		result(
			await s.call("history", { ...target, ...compact, ...at(hidden.id) }),
		),
		{ items: [] },
	);
	expectReads();
	assert.deepEqual(
		(await fork.context(context)).messages,
		large.model,
		"projection does not change model history",
	);

	result(
		await s.call("bind", { project: "q", workdir: "/tmp", extensions: [] }),
	);
	const q = host.projects.get("q");
	assert.ok(q);
	const foreign = await q.store.harness.createConversation(ownerless, context);
	assert.equal(foreign.id, parent.id, "IDs overlap across stores");
	const [foreignEntry] = await append(foreign, "only in q");
	assert.ok(foreignEntry);
	const other = { project: "q", conversation: foreign.id, ...compact };
	assert.deepEqual(result(await s.call("history", other)), {
		items: [full(foreignEntry)],
	});
	const first = result(
		await s.call("history", {
			project: "p",
			conversation: parent.id,
			...compact,
			limit: 1,
		}),
	);
	refused(
		await s.call("history", { ...other, cursor: first.next }),
		"bad_cursor",
	);
	refused(
		await s.call("history", { ...target, ...compact }, "unpaired"),
		"unauthorized",
		401,
	);
});

test("compact positions advance through deferred pages and keep the v1 cursor and resume boundaries", async (t) => {
	const { s, p } = await fixture(t);
	const conversation = await p.store.harness.createConversation(
		ownerless,
		context,
	);
	const entries = await append(
		conversation,
		...Array.from({ length: 104 }, (_, i) =>
			i === 102 ? "x".repeat(70_000) : `${i}`,
		),
	);
	const target = { project: "p", conversation: conversation.id };
	const history = async (input: object) =>
		result(await s.call("history", { ...target, ...input }));
	const bounds = {
		order: "descending",
		minEntryId: entries[1]?.id,
		maxEntryId: entries[102]?.id,
	};
	const largest = entries[102];
	const oldest = entries[1];
	assert.ok(largest && oldest);
	const first = await history({ ...compact, ...bounds, limit: 1 });
	assert.deepEqual(first.items, [deferred(largest)]);
	assert.equal(typeof first.next, "string");
	for (const input of [
		{ cursor: first.next },
		{ ...compact, cursor: first.next, order: "ascending" },
		{ ...compact, cursor: first.next, minEntryId: entries[2]?.id },
		{ ...compact, cursor: first.next, maxEntryId: entries[103]?.id },
	])
		refused(await s.call("history", { ...target, ...input }), "bad_cursor");
	const next = await history({ ...compact, cursor: first.next, limit: 300 });
	assert.deepEqual(next.items, entries.slice(2, 102).reverse().map(full));
	assert.deepEqual(await history({ ...compact, cursor: next.next }), {
		items: [full(oldest)],
	});
	const v1 = await history({ limit: 1 });
	assert.deepEqual(v1.items, entries.slice(-1));
	refused(
		await s.call("history", { ...target, ...compact, cursor: v1.next }),
		"bad_cursor",
	);
	assert.equal((await history({ limit: 300 })).items.length, 104);
	refused(
		await s.call("history", { ...target, entryView: "full" }),
		"bad_request",
	);

	const check = async (input: object, from: number, before: number) => {
		const watch = s.watch("open", { ...target, ...compact, ...input });
		const value = await opened(watch);
		watch.close();
		assert.equal(value.before, entries[before]?.id);
		assert.deepEqual(
			value.entries,
			entries
				.slice(from)
				.map((entry) =>
					entry === entries[102] ? deferred(entry) : full(entry),
				),
		);
		return value.before;
	};
	await check({ initialEntryLimit: 0 }, 104, 103);
	await check({ initialEntryLimit: 100 }, 4, 3);
	await check({ after: entries[3]?.id }, 4, 3);
	const held = entries[2];
	assert.ok(held);
	const gapEnd = await check({ after: held.id }, 54, 53);
	const gap = await history({
		...compact,
		minEntryId: held.id + 1,
		maxEntryId: gapEnd,
		order: "ascending",
	});
	assert.deepEqual(gap.items, entries.slice(3, 53).map(full));
	assert.equal(typeof gap.next, "string");
	assert.deepEqual(await history({ ...compact, cursor: gap.next }), {
		items: entries.slice(53, 54).map(full),
	});
	await check({ after: entries[103]?.id }, 104, 103);
	const invalid = s.watch("open", {
		...target,
		...compact,
		initialEntryLimit: 0,
		after: 0,
	});
	await invalid.until((w) => w.closed);
	assert.equal(invalid.status, 400);
	assert.equal(invalid.refused?.refused?.code, "bad_request");
});

test("compact live windows reselect on append, trim, and fold without stale name or docs", async (t) => {
	const { s, p, payloads } = await fixture(t);
	const conversation = await p.store.harness.createConversation(
		ownerless,
		context,
	);
	const [promoted, initial] = await append(
		conversation,
		"p".repeat(7_000),
		"i".repeat(60_000),
	);
	assert.ok(promoted && initial);
	const target = { project: "p", conversation: conversation.id };
	const watch = s.watch("open", { ...target, ...compact });
	assert.deepEqual((await opened(watch)).entries, [
		deferred(promoted),
		full(initial),
	]);
	payloads.length = 0;
	const [recent] = await append(conversation, "r".repeat(10_000));
	assert.ok(recent);
	await watch.until((w) => w.value.entries.at(-1)?.entry?.id === recent.id);
	assert.deepEqual(
		payloads.map(({ id }) => id),
		[promoted.id],
		"only the newly fitting stored body is loaded",
	);
	assert.deepEqual(watch.value.entries, [
		full(promoted),
		deferred(initial),
		full(recent),
	]);

	// Fold several entry publications before the HTTP stream starts, then check the same wire reducer as a live client.
	const open = calls.open;
	assert.ok(open?.stream);
	const dispatch = open.dispatch;
	let kept: EntryRecord[] = [];
	let boundary: EntryRecord | undefined;
	t.mock.method(
		open,
		"dispatch",
		async (...args: Parameters<typeof dispatch>) => {
			const opened = await dispatch(...args);
			assert.ok("result" in opened);
			const many = await append(conversation, ...Array<string>(98).fill("x"));
			boundary = many[47];
			const [large, last] = await append(
				conversation,
				"z".repeat(80_000),
				"last",
			);
			assert.ok(large && last);
			kept = [...many.slice(48), large, last];
			result(await s.call("rename", { ...target, name: "Updated" }));
			await conversation.commit(
				async (tx) => {
					(await tx.doc(LiveDoc, conversation.id)).generation = { attempt: 7 };
				},
				context,
				{ persistence: { kind: "deferred", withinMs: 60_000 } },
			);
			return opened;
		},
	);
	const folded = s.watch("open", { ...target, ...compact });
	await opened(folded);
	const fresh = (w: Watch) =>
		w.value?.docs["pi.live"].generation?.attempt === 7 &&
		w.value.name === "Updated";
	await folded.until(fresh);
	await watch.until(fresh);
	assert.equal(
		folded.frames,
		2,
		"updates while attaching fold into one subsequent frame",
	);
	assert.equal(folded.value.before, boundary?.id);
	assert.deepEqual(
		folded.value.entries,
		kept.map((entry) =>
			entry === kept.at(-2) ? deferred(entry) : full(entry),
		),
	);
	assert.deepEqual(watch.value, folded.value);
	assert.equal(folded.lastOps?.[0]?.[0], "r");
	assert.ok(
		Buffer.byteLength(JSON.stringify(folded.lastOps)) < 65_536,
		"no superseded bodies survive the fold",
	);
	watch.close();
	folded.close();
});

test("compact open and history also address @tau and the event log, without changing timeline", async (t) => {
	const { s, p, host } = await fixture(t);
	const chat = host.chat;
	const [big, small] = await append(
		chat.conversation,
		"💬".repeat(17_000),
		"answer",
	);
	assert.ok(big && small);
	const server = s.watch("open", { ...chat.address, ...compact });
	const value = await opened(server);
	assert.deepEqual(value.entries, [deferred(big), full(small)]);
	assert.equal("name" in value, false);
	assert.deepEqual(
		result(await s.call("history", { ...chat.address, ...compact })),
		{ items: [full(small), deferred(big)] },
	);
	server.close();

	const log = await p.store.harness.conversation(p.log, context);
	assert.ok(log);
	const [entry] = await append(log, "event");
	assert.ok(entry);
	const timeline = s.watch("timeline", { project: "p" });
	assert.deepEqual((await opened(timeline)).entries, [entry]);
	timeline.close();
	const wrong = s.watch("timeline", { project: "p", ...compact });
	await wrong.until((w) => w.closed);
	assert.equal(wrong.status, 400);
	const target = { project: "p", conversation: p.log, ...compact };
	const selected = s.watch("open", target);
	const logView = await opened(selected);
	assert.deepEqual(logView.entries, [full(entry)]);
	assert.equal("name" in logView, false);
	assert.deepEqual(result(await s.call("history", target)), {
		items: [full(entry)],
	});
	selected.close();
});
