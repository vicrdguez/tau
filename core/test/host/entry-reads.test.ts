import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
	type Conversation,
	type ConversationWindow,
	type Cursor,
	createRegistry,
	type EntryId,
	Harness,
	MemoryStorage,
	type Storage,
} from "@earendil-works/pi-durable";
import {
	type SqliteDatabase,
	SqliteStorage,
	type SqliteValue,
} from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

const options = { ownership: { kind: "ownerless" } } as const;
const initial = (count: number): ConversationWindow => ({ initial: count });
const entryAt = (ids: readonly EntryId[], index: number) => {
	const id = ids.at(index);
	assert.ok(id);
	return id;
};
const open = (storage: Storage) =>
	Harness.open(
		storage,
		{ models: createModels(), registry: createRegistry() },
		context,
	);

async function view(conversation: Conversation, window?: ConversationWindow) {
	const watch = await conversation.watch(context, window);
	const value = watch.value;
	await watch.stop();
	return value;
}

async function fixture(h: Harness) {
	const parent = await h.createConversation(options, context);
	const unrelated = await h.createConversation(options, context);
	const append = (conversation: Conversation, count: number) =>
		h.commit(async (tx) => {
			const ids: EntryId[] = [];
			for (let i = 0; i < count; ++i) {
				ids.push(
					(
						await tx.appendEntry(conversation.id, {
							kind: "window.note",
							data: { i },
						})
					).id,
				);
				await tx.appendEntry(unrelated.id, { kind: "window.note" });
			}
			return ids;
		}, context);
	const [first, second, at, pastFork] = await append(parent, 5);
	assert.ok(first && second && at && pastFork);
	const inherited = [first, second, at] as const;
	const fork = await parent.fork(at, options, context);
	return { fork, inherited, pastFork, append };
}

test("SQLite windows and history only hydrate returned entries across a sparse fork", async (t) => {
	const db = await openNodeSqliteDatabase(":memory:");
	const payloads: EntryId[] = [];
	const keys: { sql: string; args: SqliteValue[] }[] = [];
	const record = (
		sql: string,
		args: SqliteValue[],
		rows: readonly object[],
	) => {
		if (!/\bFROM read_entries\b/i.test(sql)) return;
		for (const row of rows) {
			if ("record" in row && typeof row.record === "string") {
				payloads.push(JSON.parse(row.record).id);
			}
		}
		if (rows.some((row) => !("record" in row))) keys.push({ sql, args });
	};
	const metered: SqliteDatabase = {
		exec: db.exec.bind(db),
		run: db.run.bind(db),
		runCounted: db.runCounted.bind(db),
		transaction: db.transaction.bind(db),
		close: db.close.bind(db),
		async all<T extends object>(sql: string, ...args: SqliteValue[]) {
			const rows = await db.all<T>(sql, ...args);
			record(sql, args, rows);
			return rows;
		},
		async get<T extends object>(sql: string, ...args: SqliteValue[]) {
			const row = await db.get<T>(sql, ...args);
			record(sql, args, row ? [row] : []);
			return row;
		},
	};
	const h = await open(await SqliteStorage.open(metered, { prefix: "read_" }));
	t.after(() => h.close(context));
	const { fork, inherited, pastFork, append } = await fixture(h);
	const empty = await h.createConversation(options, context);
	const expectPayloads = (ids: readonly EntryId[]) => {
		assert.deepEqual(
			payloads.splice(0).sort((a, b) => a - b),
			[...ids].sort((a, b) => a - b),
		);
	};
	const expectWindow = async (
		conversation: Conversation,
		window: ConversationWindow | undefined,
		ids: EntryId[],
		before?: EntryId,
	) => {
		payloads.length = 0;
		const value = await view(conversation, window);
		expectPayloads(ids);
		assert.deepEqual(
			value.entries.map((entry) => entry.id),
			ids,
		);
		assert.equal(value.before, before);
		assert.equal("before" in value, before !== undefined);
	};
	await t.test(
		"empty and ancestor-only starts, including a zero with a real before",
		async () => {
			await expectWindow(empty, initial(0), []);
			await expectWindow(fork, initial(0), [], inherited[2]);
			await expectWindow(fork, initial(2), inherited.slice(1), inherited[0]);
		},
	);

	const own = await append(fork, 110);
	const visible = [...inherited, ...own];
	await t.test(
		"initial and resumed windows never fetch the predecessor or discarded entries",
		async () => {
			await expectWindow(fork, initial(0), [], own.at(-1));
			await expectWindow(fork, initial(6), own.slice(-6), own.at(-7));
			await expectWindow(fork, initial(100), own.slice(-100), own.at(-101));
			await expectWindow(fork, undefined, own.slice(-50), own.at(-51));
			// The first from is an ID on the parent but beyond the fork point.
			await expectWindow(fork, { from: pastFork }, own.slice(-50), own.at(-51));
			await expectWindow(
				fork,
				{ from: entryAt(own, -101) },
				own.slice(-50),
				own.at(-51),
			);
			await expectWindow(
				fork,
				{ from: entryAt(own, -100) },
				own.slice(-100),
				own.at(-101),
			);
			await expectWindow(
				fork,
				{ from: (entryAt(own, -1) + 1) as EntryId },
				[],
				own.at(-1),
			);
		},
	);

	for (const order of ["ascending", "descending"] as const) {
		await t.test(
			`bounded ${order} history does not hydrate lookahead`,
			async () => {
				const expected = visible.slice(1, 7);
				if (order === "descending") expected.reverse();
				const bounds = {
					minEntryId: inherited[1],
					maxEntryId: entryAt(own, 3),
					order,
				};
				let cursor: Cursor | undefined;
				for (let offset = 0; offset < expected.length; offset += 2) {
					payloads.length = 0;
					const page = await fork.entries(bounds, 2, cursor, context);
					const ids = expected.slice(offset, offset + 2);
					expectPayloads(ids);
					assert.deepEqual(
						page.items.map((entry) => entry.id),
						ids,
					);
					for (const entry of page.items) {
						assert.equal(entry.kind, "window.note");
						assert.deepEqual(entry.data, {
							i: inherited.includes(entry.id)
								? inherited.indexOf(entry.id)
								: own.indexOf(entry.id),
						});
					}
					cursor = page.next;
					assert.equal(cursor !== undefined, offset + 2 < expected.length);
				}
			},
		);
	}
	await t.test("SQLite selects IDs using the covering index", async () => {
		assert.ok(keys.length > 0, "expected index-only reads");
		for (const { sql, args } of new Map(
			keys.map((query) => [query.sql, query]),
		).values()) {
			const plan = await db.all<{ detail: string }>(
				`EXPLAIN QUERY PLAN ${sql}`,
				...args,
			);
			assert.ok(
				plan.some(({ detail }) => /COVERING INDEX/i.test(detail)),
				JSON.stringify(plan),
			);
		}
	});
});

test("Storage without an ID scan keeps fork and resume semantics across short pages", async (t) => {
	class ShortPages extends MemoryStorage {
		override scanEntries(
			...[query, limit, cursor, context]: Parameters<Storage["scanEntries"]>
		) {
			return super.scanEntries(query, Math.min(1, limit), cursor, context);
		}
	}
	const h = await open(new ShortPages());
	t.after(() => h.close(context));
	const { fork, inherited, pastFork, append } = await fixture(h);
	const zero = await view(fork, initial(0));
	assert.deepEqual(zero.entries, []);
	assert.equal(zero.before, inherited[2]);
	const own = await append(fork, 5);
	for (const [window, ids, before] of [
		[initial(6), [inherited[2], ...own], inherited[1]],
		[{ from: pastFork }, own, inherited[2]],
		[{ from: pastFork, min: 2, max: 4 }, own.slice(-2), own[2]],
	] as const) {
		const value = await view(fork, window);
		assert.deepEqual(
			value.entries.map((entry) => entry.id),
			ids,
		);
		assert.equal(value.before, before);
	}
});
