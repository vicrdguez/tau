import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import { calls } from "../../src/host/calls.js";
import { requestAdmin } from "../../src/host/index.js";
import { Projects } from "../../src/host/projects.js";
import { gate, modules } from "./extensions.js";
import { type Running, start, until } from "./helpers.js";

test("the inbox holds each project under its name, and a project bound later joins it", async () => {
	const s = await start();
	try {
		await s.call("bind", { project: "p", workdir: "/p", extensions: [] });
		await s.call("bind", { project: "q", workdir: "/q", extensions: [] });
		const inbox = s.watch("inbox", {});
		await inbox.until((w) => w.value !== undefined, "the first frame");
		assert.equal(inbox.status, 200);
		assert.equal(inbox.headers["content-type"], "text/event-stream");
		assert.equal(inbox.headers["cache-control"], "no-store");
		assert.equal(inbox.headers["tau-protocol"], "1");
		assert.deepEqual(inbox.value, { p: {}, q: {} });
		await s.call("bind", { project: "r", workdir: "/r", extensions: [] });
		await inbox.until((w) => w.value.r !== undefined, "r to join");
		assert.deepEqual(inbox.value, { p: {}, q: {}, r: {} });
		assert.equal(inbox.frames, 2);
		inbox.close();
	} finally {
		gate.release();
		await s.close();
	}
});

test("bind completes during inbox discovery and the first frame includes intervening decisions", {
	timeout: 5000,
}, async (t) => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let enter = () => {};
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	t.signal.addEventListener("abort", release, { once: true });
	const inboxCall = calls.inbox;
	assert.ok(inboxCall?.stream);
	const dispatch = inboxCall.dispatch;
	t.mock.method(
		inboxCall,
		"dispatch",
		(...args: Parameters<typeof dispatch>) => {
			const q = args[0].projects.get("q");
			assert.ok(q);
			const { harness } = q.store;
			const watchDoc = harness.watchDoc;
			t.mock.method(harness, "watchDoc", async (...watchArgs: unknown[]) => {
				enter();
				await held;
				return Reflect.apply(watchDoc, harness, watchArgs);
			});
			return dispatch(...args);
		},
	);
	try {
		const conversation = await designer(s);
		assert.equal(
			(await s.call("bind", { project: "q", workdir: "/q", extensions: [] }))
				.status,
			200,
		);
		const inbox = s.watch("inbox", {});
		await entered;
		assert.equal(
			(await s.call("bind", { project: "r", workdir: "/r", extensions: [] }))
				.status,
			200,
		);
		s.faux.setResponses([
			toolCall("ask", { key: "during-discovery" }),
			fauxAssistantMessage("Asked."),
		]);
		assert.equal((await ops(s, conversation, "During discovery")).status, 200);
		await idle(s, conversation);
		assert.equal(
			(
				await s.call("decision", {
					project: "p",
					decision: "flow:during-discovery#1",
				})
			).status,
			200,
		);
		assert.equal(inbox.frames, 0, "no incomplete snapshot while q is held");
		release();
		await inbox.until((w) => w.value !== undefined, "the first frame");
		assert.equal(inbox.frames, 1);
		assert.deepEqual(Object.keys(inbox.value).sort(), ["p", "q", "r"]);
		assert.equal(
			inbox.value.p["flow:during-discovery"].id,
			"flow:during-discovery#1",
		);
		assert.deepEqual(inbox.value.q, {});
		assert.deepEqual(inbox.value.r, {});
		inbox.close();
	} finally {
		release();
		await s.close();
	}
});

test("a project bound after inbox dispatch but before stream start is included", async (t) => {
	const s = await start();
	const inboxCall = calls.inbox;
	assert.ok(inboxCall?.stream);
	const dispatch = inboxCall.dispatch;
	t.mock.method(
		inboxCall,
		"dispatch",
		async (...args: Parameters<typeof dispatch>) => {
			const opened = await dispatch(...args);
			assert.equal(
				(await s.call("bind", { project: "q", workdir: "/q", extensions: [] }))
					.status,
				200,
			);
			return opened;
		},
	);
	const inbox = s.watch("inbox", {});
	try {
		await inbox.until(
			(w) => w.value?.q !== undefined,
			"the project bound before stream start",
		);
		assert.deepEqual(inbox.value, { q: {} });
	} finally {
		inbox.close();
		await s.close();
	}
});

test("a project watch failure before inbox start ends the stream as failed", async (t) => {
	const s = await start();
	const onBind = Projects.prototype.onBind;
	t.mock.method(
		Projects.prototype,
		"onBind",
		function (this: Projects, join: Parameters<typeof onBind>[0]) {
			return onBind.call(this, (open) => {
				t.mock.method(open.store.harness, "watchDoc", async () => {
					throw new Error("controlled project watch failure");
				});
				join(open);
			});
		},
	);
	const inboxCall = calls.inbox;
	assert.ok(inboxCall?.stream);
	const dispatch = inboxCall.dispatch;
	t.mock.method(
		inboxCall,
		"dispatch",
		async (...args: Parameters<typeof dispatch>) => {
			const opened = await dispatch(...args);
			assert.ok("result" in opened);
			assert.equal(
				(await s.call("bind", { project: "q", workdir: "/q", extensions: [] }))
					.status,
				200,
			);
			assert.equal((await opened.result.closed).kind, "failed");
			return opened;
		},
	);
	let inbox: ReturnType<Running["watch"]> | undefined;
	try {
		await s.call("bind", { project: "p", workdir: "/p", extensions: [] });
		inbox = s.watch("inbox", {});
		await inbox.until((w) => w.closed, "the failed stream to close");
		assert.equal(inbox.end, "failed");
	} finally {
		inbox?.close();
		await s.close();
	}
});

test("a clean stop ends each stream with stopping, and a revoke ends only that device's", async () => {
	const s = await start();
	try {
		const phone = await s.pair("phone");
		assert.equal(
			(await s.call("bind", { project: "p", workdir: "/p", extensions: [] }))
				.status,
			200,
		);
		const mine = s.watch("inbox", {});
		const theirs = s.watch("inbox", {}, phone);
		await mine.until((w) => w.value !== undefined);
		await theirs.until((w) => w.value !== undefined);
		await requestAdmin(s.home, { command: "revoke", device: "phone" });
		await theirs.until((w) => w.closed, "the phone's stream to close");
		assert.equal(theirs.end, "revoked");
		assert.equal(mine.end, undefined);
		assert.equal(
			(await s.call("bind", { project: "q", workdir: "/q", extensions: [] }))
				.status,
			200,
		);
		await mine.until(
			(w) => w.value?.q !== undefined,
			"a join after revocation",
		);
		assert.deepEqual(mine.value, { p: {}, q: {} });
		assert.deepEqual(theirs.value, { p: {} });
		await s.close();
		await mine.until((w) => w.closed, "the laptop's stream to close");
		assert.equal(mine.end, "stopping");
	} finally {
		gate.release();
		await s.close();
	}
});

test("a stream refused by the revoke recheck stops its opened watch", async (t) => {
	const s = await start();
	const phone = await s.pair("phone");
	const inbox = calls.inbox;
	assert.ok(inbox?.stream);
	const dispatch = inbox.dispatch;
	let stopped = 0;
	t.mock.method(
		inbox,
		"dispatch",
		async (...args: Parameters<typeof dispatch>) => {
			const opened = await dispatch(...args);
			assert.ok("result" in opened);
			const stop = opened.result.stop.bind(opened.result);
			t.mock.method(opened.result, "stop", async () => {
				stopped++;
				await stop();
			});
			await requestAdmin(s.home, { command: "revoke", device: "phone" });
			return opened;
		},
	);
	try {
		const reply = await s.call("inbox", {}, phone);
		assert.equal(reply.status, 401);
		assert.equal(reply.body.refused?.code, "unauthorized");
		assert.equal(stopped, 1, "the unconsumed watch is stopped");
	} finally {
		await s.close();
	}
});

test("lightweight open checks auth before taking a snapshot and stops if revoked before streaming", async (t) => {
	const s = await start();
	try {
		const phone = await s.pair("phone");
		await s.call("bind", { project: "p", workdir: "/tmp", extensions: [] });
		const created = await s.call("create", { project: "p", model: "faux/a" });
		assert.equal(created.status, 200);
		const open = calls.open;
		assert.ok(open?.stream);
		const dispatch = open.dispatch;
		let stopped = false;
		const gated = t.mock.method(
			open,
			"dispatch",
			async (...args: Parameters<typeof dispatch>) => {
				const opened = await dispatch(...args);
				assert.ok("result" in opened);
				void opened.result.closed.then((end) => {
					stopped = end.kind === "stopped";
				});
				await requestAdmin(s.home, { command: "revoke", device: "phone" });
				return opened;
			},
		);
		const body = {
			project: "p",
			conversation: created.body.result.conversation,
			initialEntryLimit: 0,
		};
		const denied = s.watch("open", body, "");
		await denied.until(
			(w) => w.closed || w.value !== undefined,
			"the initial auth check",
		);
		assert.equal(denied.status, 401);
		assert.equal(denied.refused?.refused?.code, "unauthorized");
		assert.equal(
			gated.mock.callCount(),
			0,
			"unauthorized open must not take a snapshot",
		);

		const reply = s.watch("open", body, phone);
		await reply.until(
			(w) => w.closed || w.value !== undefined,
			"the revoke recheck",
		);
		assert.equal(reply.status, 401);
		assert.equal(reply.refused?.refused?.code, "unauthorized");
		assert.equal(reply.frames, 0);
		assert.ok(stopped, "the unconsumed watch is stopped");
	} finally {
		await s.close();
	}
});

test("revoking a device while its stream body is pending refuses the stream", async () => {
	const s = await start();
	const phone = await s.pair("phone");
	let status = 0;
	let body = "";
	const request = http.request(
		`${s.url}/v1/inbox`,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${phone}`, "Content-Length": "2" },
		},
		(response) => {
			status = response.statusCode ?? 0;
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => {
				body += chunk;
			});
		},
	);
	request.on("error", () => {});
	try {
		request.flushHeaders();
		request.write("{");
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(
			await requestAdmin(s.home, { command: "revoke", device: "phone" }),
			{ done: true },
		);
		request.end("}");
		await until("the stream reply", () => body.length > 0);
		assert.equal(status, 401);
		assert.equal(JSON.parse(body).refused.code, "unauthorized");
	} finally {
		request.destroy();
		await s.close();
	}
});

async function designer(s: Running): Promise<number> {
	await s.call("bind", { project: "p", workdir: "/p", extensions: ["flow"] });
	await s.call("setOptions", {
		project: "p",
		extension: "flow",
		patch: { designer: "faux/a" },
	});
	return (await s.call("create", { project: "p", workflow: "flow" })).body
		.result.conversation;
}
const toolCall = (name: string, args = {}) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const ops = (s: Running, conversation: number, text: string) =>
	s.call("input", { project: "p", conversation, text, requestId: text });
const idle = (s: Running, conversation: number) =>
	until("idle", async () => {
		const page = await s.call("conversations", { project: "p" });
		return page.body.result.items.every(
			(c: { conversation: number; state: string }) =>
				c.conversation !== conversation || c.state !== "running",
		);
	});

test("open sends the view, then ops that rebuild what a new watch sees first", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		const d = await designer(s);
		const missing = s.watch("open", { project: "p", conversation: 999 });
		await missing.until((w) => w.closed, "the refusal");
		assert.equal(missing.status, 404);
		assert.equal(missing.headers["tau-protocol"], "1");
		assert.equal(missing.refused?.refused?.code, "unknown_conversation");

		const live = s.watch("open", { project: "p", conversation: d });
		await live.until((w) => w.value !== undefined);
		assert.deepEqual(Object.keys(live.value).sort(), [
			"conversation",
			"docs",
			"entries",
		]);
		s.faux.setResponses([toolCall("hold"), fauxAssistantMessage("Counted.")]);
		gate.arm();
		await ops(s, d, "Count.");
		await gate.entered;
		await ops(s, d, "Steer.");
		gate.release();
		await idle(s, d);
		await live.until(
			(w) => w.value.docs["pi.live"]?.run === undefined,
			"the run's end",
		);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const fresh = s.watch("open", { project: "p", conversation: d });
		await fresh.until((w) => w.value !== undefined);
		assert.ok(live.frames > 3, `${live.frames} frames`);
		assert.deepEqual(live.value, fresh.value);
		live.close();
		fresh.close();
	} finally {
		gate.release();
		await s.close();
	}
});

test("a client that stopped reading gets folded frames, and history fills the gap that before shows", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		const d = await designer(s);
		s.faux.setResponses([
			toolCall("flood", { count: 300, size: 16_000 }),
			fauxAssistantMessage("Done."),
		]);
		const live = s.watch("open", { project: "p", conversation: d });
		await live.until((w) => w.value !== undefined);
		live.response?.pause();
		await ops(s, d, "Flood.");
		await idle(s, d);
		const before = live.frames;
		live.response?.resume();
		const all = (
			await s.call("history", {
				project: "p",
				conversation: d,
				order: "ascending",
				limit: 1000,
			})
		).body.result.items.map((e: { id: number }) => e.id);
		await live.until((w) => w.newest === all.at(-1), "the newest entry");
		assert.ok(
			live.frames - before < 300,
			`${live.frames - before} frames for 300 commits`,
		);
		assert.ok(live.gaps.length > 0, "the window left a gap");
		for (const gap of live.gaps) {
			let cursor: string | undefined;
			do {
				const page = await s.call("history", {
					project: "p",
					conversation: d,
					...(cursor === undefined
						? { ...gap, order: "ascending" }
						: { cursor }),
					limit: 100,
				});
				for (const entry of page.body.result.items)
					live.held.set(entry.id, entry);
				cursor = page.body.result.next;
			} while (cursor !== undefined);
		}
		assert.deepEqual(
			[...live.held.keys()].sort((a, b) => a - b),
			all,
		);
		live.close();

		const resumed = s.watch("open", {
			project: "p",
			conversation: d,
			after: all.at(-2),
		});
		await resumed.until((w) => w.value !== undefined);
		assert.deepEqual(
			resumed.value.entries.map((e: { id: number }) => e.id),
			[all.at(-1)],
		);
		assert.equal(resumed.value.before, all.at(-2));
		assert.ok(resumed.value.docs["pi.agent"] !== undefined);
		resumed.close();
	} finally {
		gate.release();
		await s.close();
	}
});

test("lightweight open joins cursor history, live appends and reconnects without losing entries", async (t) => {
	const s = await start();
	try {
		await s.call("bind", { project: "p", workdir: "/tmp", extensions: [] });
		const created = await s.call("create", { project: "p", model: "faux/a" });
		assert.equal(created.status, 200);
		const conversation: ConversationId = created.body.result.conversation;
		const target = { project: "p", conversation };
		const history = async (
			query: object,
		): Promise<{ items: EntryRecord[]; next?: string }> => {
			const reply = await s.call("history", { ...target, ...query });
			assert.equal(reply.status, 200, JSON.stringify(reply.body));
			return reply.body.result;
		};
		let append!: (count: number) => Promise<EntryRecord[]>;
		let past!: EntryRecord[];
		let atAttach!: EntryRecord[];
		let detached: string | undefined;
		let index = 0;
		const open = calls.open;
		assert.ok(open?.stream);
		const dispatch = open.dispatch;
		const hook = t.mock.method(
			open,
			"dispatch",
			async (...args: Parameters<typeof dispatch>) => {
				const project = args[0].projects.get(target.project);
				assert.ok(project);
				const { harness } = project.store;
				append = (count) =>
					harness.commit(async (tx) => {
						const notes: EntryRecord[] = [];
						for (let i = 0; i < count; i++) {
							notes.push(
								await tx.appendEntry(conversation, {
									kind: "stream.note",
									data: { index: index++ },
								}),
							);
						}
						return notes;
					}, context);
				past = await append(15);
				const opened = await dispatch(...args);
				assert.ok("result" in opened);
				void opened.result.closed.then((end) => {
					detached = end.kind;
				});
				// Publish after the snapshot attaches, before HTTP starts consuming the watch.
				atAttach = await append(1);
				assert.equal(
					(await s.call("rename", { ...target, name: "During attach" })).status,
					200,
				);
				return opened;
			},
		);
		const live = s.watch("open", { ...target, initialEntryLimit: 6 });
		await live.until(
			(w) => w.value?.name === "During attach",
			"the attach-time rename",
		);
		hook.mock.restore();
		const before = live.value.before;
		assert.equal(before, past.at(-7)?.id);

		const older: EntryRecord[] = [];
		const appended = [...atAttach];
		let page = await history({
			maxEntryId: before,
			order: "descending",
			limit: 3,
		});
		assert.ok(
			page.next,
			"the client must follow a cursor while the head advances",
		);
		for (;;) {
			older.push(...page.items);
			assert.ok(
				older.length <= past.length - 6,
				"history must stay behind the saved boundary",
			);
			if (page.next === undefined) break;
			const [next, notes] = await Promise.all([
				history({ cursor: page.next, limit: 3 }),
				append(1),
			]);
			page = next;
			appended.push(...notes);
			await live.until(
				(w) => w.newest === notes.at(-1)?.id,
				"the append between pages",
			);
		}
		const merged = [...older.reverse(), ...live.value.entries];
		assert.deepEqual(merged, [...past, ...appended]);
		const after = live.newest;
		live.close();
		await until(
			"the disconnected client's watch to stop",
			() => detached !== undefined,
		);
		assert.equal(detached, "stopped");
		const offline = await append(2);
		const resumed = s.watch("open", { ...target, after });
		await resumed.until((w) => w.value !== undefined, "the resumed view");
		assert.equal(resumed.value.before, after);
		assert.deepEqual(resumed.value.entries, offline);
		const missed: EntryRecord[] = resumed.value.entries;
		resumed.close();
		await resumed.until((w) => w.closed, "the resumed client to disconnect");

		const zero = s.watch("open", { ...target, initialEntryLimit: 0 });
		await zero.until((w) => w.value !== undefined, "the live-only reopen");
		const lastHeld = missed.at(-1)?.id;
		assert.ok(lastHeld);
		assert.equal(zero.value.before, lastHeld);
		assert.deepEqual(zero.value.entries, []);
		// One publication crosses the window cap before the client can see its dropped prefix.
		const rollover = await append(101);
		await zero.until(
			(w) => w.newest === rollover.at(-1)?.id,
			"the rolled-over window",
		);
		assert.equal(zero.value.before, rollover.at(-51)?.id);
		const gap = await history({
			minEntryId: lastHeld + 1,
			maxEntryId: zero.value.before,
			order: "ascending",
			limit: 100,
		});
		assert.equal(gap.next, undefined);
		assert.deepEqual(
			[...merged, ...missed, ...gap.items, ...zero.value.entries],
			[...past, ...appended, ...offline, ...rollover],
		);
		zero.close();
	} finally {
		await s.close();
	}
});

test("a client that leaves ends only its watch, and the run goes on", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		const d = await designer(s);
		const live = s.watch("open", { project: "p", conversation: d });
		await live.until((w) => w.value !== undefined);
		gate.arm();
		s.faux.setResponses([
			toolCall("hold"),
			fauxAssistantMessage("Finished alone."),
		]);
		await ops(s, d, "Work.");
		await gate.entered;
		live.close();
		gate.release();
		await idle(s, d);
		const history = await s.call("history", { project: "p", conversation: d });
		assert.ok(
			JSON.stringify(history.body.result.items).includes("Finished alone."),
		);
	} finally {
		gate.release();
		await s.close();
	}
});

test("lightweight open follows the event log without changing timeline or its device lifetime", async () => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		const d = await designer(s);
		const phone = await s.pair("phone");
		const timeline = s.watch("timeline", { project: "p" });
		s.faux.setResponses([
			toolCall("ask", { key: "first" }),
			fauxAssistantMessage("Asked first."),
			toolCall("ask", { key: "second" }),
			fauxAssistantMessage("Asked second."),
		]);
		assert.equal((await ops(s, d, "First?")).status, 200);
		await timeline.until(
			(w) => w.value?.entries.length === 1,
			"the first event",
		);
		const first = timeline.value.entries[0];
		const target = {
			project: "p",
			conversation: timeline.value.conversation.id,
			initialEntryLimit: 0,
		};
		const log = s.watch("open", target, phone);
		await log.until(
			(w) => w.value !== undefined || w.closed,
			"the lightweight log",
		);
		assert.equal(log.status, 200);
		assert.deepEqual(log.value, {
			...timeline.value,
			entries: [],
			before: first.id,
		});

		assert.equal((await ops(s, d, "Second?")).status, 200);
		await timeline.until(
			(w) => w.value.entries.length === 2,
			"the second event on timeline",
		);
		await log.until(
			(w) => w.value.entries.length === 1,
			"the second event on open",
		);
		assert.deepEqual(log.value.entries, timeline.value.entries.slice(1));
		assert.equal(log.value.before, first.id);

		assert.deepEqual(
			await requestAdmin(s.home, { command: "revoke", device: "phone" }),
			{ done: true },
		);
		await log.until((w) => w.closed, "the revoked log stream to close");
		assert.equal(log.end, "revoked");
		assert.equal(timeline.closed, false);
		await s.close();
		await timeline.until((w) => w.closed, "timeline to stop");
		assert.equal(timeline.end, "stopping");
	} finally {
		await s.close();
	}
});

test("a quiet stream gets a heartbeat every 15 seconds, and a write that does not drain in 60 seconds ends it", async (t) => {
	const s = await start({ source: () => ({ modules, failures: [] }) });
	try {
		const d = await designer(s);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const quiet = s.watch("inbox", {});
		const tick = async (ms: number) => {
			t.mock.timers.tick(ms);
			for (let i = 0; i < 20; i++)
				await new Promise((resolve) => setImmediate(resolve));
		};
		const settle = async (test: () => boolean) => {
			for (let i = 0; i < 2000 && !test(); i++)
				await new Promise((resolve) => setImmediate(resolve));
			assert.ok(test());
		};
		await settle(() => quiet.value !== undefined);
		await tick(14_000);
		assert.equal(quiet.heartbeats, 0);
		await tick(1_000);
		await settle(() => quiet.heartbeats === 1);
		await tick(15_000);
		await settle(() => quiet.heartbeats === 2);
		quiet.close();

		const slow = s.watch("open", { project: "p", conversation: d });
		await settle(() => slow.value !== undefined);
		slow.response?.pause();
		s.faux.setResponses([
			toolCall("flood", { count: 1, size: 8_000_000 }),
			fauxAssistantMessage("Done."),
		]);
		await ops(s, d, "Flood.");
		let waited = 0;
		while (waited < 50_000) {
			const page = await s.call("history", {
				project: "p",
				conversation: d,
				limit: 1,
			});
			if (JSON.stringify(page.body.result.items).includes("Done.")) break;
			await tick(100);
			waited += 100;
		}
		await tick(59_000 - waited);
		assert.equal(slow.closed, false, "not cut before 60 seconds");
		await tick(2_000);
		slow.response?.resume();
		await settle(() => slow.closed);
		assert.equal(slow.end, undefined, "a cut sends no end frame");
	} finally {
		t.mock.timers.reset();
		await s.close();
	}
});
