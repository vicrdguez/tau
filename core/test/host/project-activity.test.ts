import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { ServerResponse } from "node:http";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxProvider } from "@earendil-works/pi-ai";
import {
	type CommitObservation,
	type CommitObserver,
	type CommitPublication,
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTask,
	Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { requestAdmin } from "../../src/host/index.js";
import { Projects } from "../../src/host/projects.js";
import {
	faux,
	newHome,
	type Running,
	send,
	start,
	type TestOptions,
	until,
	type Watch,
} from "./helpers.js";

// Failure cases: missed offline or late writes; a read invalidating itself; stalled/revoked peers
// sharing delivery state; a late bind missing the snapshot; leaking commit content; loss of observer
// coverage masquerading as fresh data; stale observers surviving shutdown.
async function setup(t: TestContext, options: TestOptions = {}) {
	const home = await newHome();
	let server: Running | undefined;
	t.after(async () => {
		try {
			await server?.close();
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
	server = await start({ ...options, home });
	return server;
}

async function ok(s: Running, name: string, body: object = {}) {
	const reply = await s.call(name, body);
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
	return reply.body.result;
}
const bind = (s: Running, project: string, extensions: string[] = []) =>
	ok(s, "bind", {
		project,
		workdir: `/private-workdir/${project}`,
		extensions,
	});
const create = async (s: Running, project: string) => ({
	project,
	conversation: (await ok(s, "create", { project, model: "faux/a" }))
		.conversation as ConversationId,
});

function stamps(w: Watch, names: string[]): Record<string, string> {
	const { epoch, stamps } = w.value;
	assert.deepEqual(Object.keys(w.value).sort(), ["epoch", "stamps"]);
	assert.equal(typeof epoch, "string");
	assert.notEqual(epoch, "");
	assert.deepEqual(Object.keys(stamps).sort(), names);
	for (const name of names) {
		assert.equal(typeof stamps[name], "string");
		assert.notEqual(stamps[name], "");
	}
	return stamps;
}

async function activity(s: Running, token?: string) {
	const w = s.watch("projectActivity", {}, token);
	await w.until((w) => w.value !== undefined || w.closed);
	assert.equal(w.status, 200, JSON.stringify(w.refused));
	assert.match(w.headers["content-type"] ?? "", /^text\/event-stream/);
	assert.deepEqual(w.lastOps, [["r", w.value]]);
	return w;
}

function changed(w: Watch, before: Record<string, string>, names: string[]) {
	return w.until(
		(w) => names.every((n) => w.value?.stamps[n] !== before[n]),
		`changed stamps for ${names.join(", ")}`,
	);
}

function only(w: Watch, names: string[]) {
	assert.deepEqual(
		w.lastOps?.map(([, path]) => path).sort(),
		names.map((name) => ["stamps", name]),
	);
	assert.deepEqual(
		w.lastOps?.map(([op]) => op),
		names.map(() => "s"),
	);
	for (const [, path, stamp] of w.lastOps ?? []) {
		assert.equal(stamp, w.value.stamps[(path as string[])[1] ?? ""]);
	}
}

function latch() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}

function mockObservation(
	t: TestContext,
	observe: (
		observer: CommitObserver,
		attach: Harness["observeCommits"],
	) => CommitObservation,
) {
	const open = Harness.open;
	t.mock.method(Harness, "open", async (...args: Parameters<typeof open>) => {
		const harness = await open(...args);
		const attach = harness.observeCommits.bind(harness);
		t.mock.method(harness, "observeCommits", (observer: CommitObserver) =>
			observe(observer, attach),
		);
		return harness;
	});
}

test("activity is authenticated, names only changed projects, and reconnects from offline writes", async (t) => {
	const s = await setup(t);
	assert.equal((await send(s.url, "/v1/projectActivity", "{}")).status, 401);
	assert.equal(
		(
			await send(
				s.url,
				"/v1/projectActivity",
				undefined,
				{ Authorization: `Bearer ${s.token}` },
				"GET",
			)
		).body.refused?.code,
		"unknown_call",
	);
	const empty = await activity(s);
	stamps(empty, []);
	empty.close();
	await bind(s, "p");
	await bind(s, "q");
	const p = await create(s, "p");
	const q = await create(s, "q");
	const open = async () => {
		const live = s.watch("open", { ...p, initialEntryLimit: 0 });
		await live.until((w) => w.value !== undefined || w.closed);
		assert.equal(live.status, 200);
		live.close();
	};
	await open(); // First open materializes the name document; test repeated reads below.
	const phone = await s.pair("phone");
	const laptopStream = await activity(s);
	const phoneStream = await activity(s, phone);
	const initial = stamps(laptopStream, ["p", "q"]);
	assert.deepEqual(phoneStream.value, laptopStream.value);

	// Exercise reads including calls implemented with Pi commits. Repeating a known bind is also a read.
	await bind(s, "p");
	for (const [name, body] of [
		["projects", {}],
		["models", {}],
		["conversations", { project: "p" }],
		["options", { project: "p" }],
		["faults", { project: "p" }],
		["history", p],
	] as const)
		await ok(s, name, body);
	const chat = await ok(s, "serverChat");
	await ok(s, "setModel", {
		project: chat.project,
		conversation: chat.conversation,
		model: "faux/b",
	});
	await open();
	// A real notification is the fence: both clients must see this, but no read-induced change to p.
	await ok(s, "rename", { ...q, name: "private conversation title" });
	for (const w of [laptopStream, phoneStream]) {
		await changed(w, initial, ["q"]);
		assert.equal(stamps(w, ["p", "q"]).p, initial.p);
		assert.equal(w.frames, 2);
		only(w, ["q"]);
	}
	assert.deepEqual(phoneStream.value, laptopStream.value);

	assert.deepEqual(
		await requestAdmin(s.home, { command: "revoke", device: "phone" }),
		{ done: true },
	);
	await phoneStream.until((w) => w.closed);
	assert.equal(phoneStream.end, "revoked");
	assert.equal((await s.call("projectActivity", {}, phone)).status, 401);
	const before = laptopStream.value;
	await ok(s, "rename", { ...q, name: "after revoke" });
	await changed(laptopStream, before.stamps, ["q"]);
	const offline = laptopStream.value;
	laptopStream.close();
	await laptopStream.until((w) => w.closed);
	await ok(s, "rename", { ...p, name: "written offline" });
	await bind(s, "r");
	const rejoined = await activity(s);
	const current = stamps(rejoined, ["p", "q", "r"]);
	assert.equal(rejoined.value.epoch, offline.epoch);
	assert.notEqual(current.p, offline.stamps.p);
	assert.equal(current.q, offline.stamps.q);
	const pList = await ok(s, "conversations", { project: "p" });
	assert.equal(pList.items[0].name, "written offline");

	const restarted = await s.restart();
	try {
		const after = await activity(restarted);
		stamps(after, ["p", "q", "r"]);
		assert.notEqual(after.value.epoch, offline.epoch);
		await rejoined.until((w) => w.closed);
		assert.equal(rejoined.end, "stopping");
	} finally {
		await restarted.close();
	}
});

test("a bind already in flight is either in the snapshot or delivered as a changed key", async (t) => {
	const entered = latch();
	const release = latch();
	const s = await setup(t, {
		storage: async (file) => {
			if (file.endsWith("/late/store.sqlite")) {
				entered.resolve();
				await release.promise;
			}
			return openNodeSqliteStorage(file);
		},
	});
	await bind(s, "p");
	const late = bind(s, "late");
	try {
		await entered.promise;
		const w = await activity(s);
		const before = stamps(w, ["p"]);
		release.resolve();
		await late;
		await changed(w, before, ["late"]);
		assert.equal(stamps(w, ["late", "p"]).p, before.p);
		only(w, ["late"]);
		assert.deepEqual((await activity(s)).value, w.value);
	} finally {
		release.resolve();
		await late;
	}
});

for (const name of ["constructor", "prototype"]) {
	test(`activity deltas apply for a late-bound project named ${name}`, async (t) => {
		const s = await setup(t);
		await bind(s, "p");
		const w = await activity(s); // The SSE test client uses Chord's applyImmutable.
		const initial = stamps(w, ["p"]);
		const epoch = w.value.epoch;
		await bind(s, name);
		await w.until(
			(w) => Object.hasOwn(w.value.stamps, name),
			`stamp for ${name}`,
		);
		const bound = stamps(w, [name, "p"].sort());
		assert.equal(bound.p, initial.p);
		assert.deepEqual(w.lastOps, [["s", ["stamps"], bound]]);

		await create(s, name);
		await changed(w, bound, [name]);
		const updated = stamps(w, [name, "p"].sort());
		assert.equal(updated.p, initial.p);
		assert.deepEqual(w.lastOps, [["s", ["stamps"], updated]]);

		await bind(s, "q");
		await changed(w, updated, ["q"]);
		only(w, ["q"]);
		assert.equal(w.value.epoch, epoch);
		assert.deepEqual((await activity(s)).value, w.value);
	});
}

test("selection and reload invalidate affected projects, including global model publication", async (t) => {
	const extension = defineExtension({ name: "notes" });
	let available = false;
	const provider = fauxProvider({
		provider: "extra",
		models: [{ id: "new" }],
	}).provider;
	let providers = [] as readonly (typeof provider)[];
	const s = await setup(t, {
		source: () => ({
			modules: available
				? { notes: { extension, providers: () => providers } }
				: {},
			failures: [],
		}),
	});
	await bind(s, "p");
	await bind(s, "q");
	const w = await activity(s);
	const selected = async (name: string) => {
		const before = stamps(w, ["p", "q"]);
		await ok(s, name, { project: "p", extensions: ["notes"] });
		await changed(w, before, ["p"]);
		assert.equal(w.value.stamps.q, before.q);
		only(w, ["p"]);
	};
	await selected("addExtensions");
	assert.deepEqual((await ok(s, "projects")).items[0].missing, ["notes"]);
	available = true;
	const before = w.value.stamps;
	assert.equal(
		((await s.server.reload()) as { result?: { status: string } }).result
			?.status,
		"applied",
	);
	await changed(w, before, ["p"]);
	assert.deepEqual((await ok(s, "projects")).items[0].missing, []);
	assert.equal(w.value.stamps.q, before.q);
	only(w, ["p"]);
	await selected("removeExtensions");
	const unselected = w.value.stamps;
	providers = [provider];
	assert.equal(
		((await s.server.reload()) as { result?: { status: string } }).result
			?.status,
		"applied",
	);
	await changed(w, unselected, ["p", "q"]);
	assert.ok(
		(await ok(s, "models")).items.some(
			({ model }: { model: string }) => model === "extra/new",
		),
	);
	only(w, ["p", "q"]);
});

test("explicit model refresh invalidates projects even if only some providers publish", async (t) => {
	const models = faux();
	const base = fauxProvider({
		provider: "dynamic",
		models: [{ id: "old" }, { id: "new" }],
	}).provider;
	const broken = fauxProvider({
		provider: "broken",
		models: [{ id: "none" }],
	}).provider;
	let id = "old";
	let fail = false;
	models.models.setProvider({
		...base,
		getModels: () => base.getModels().filter((m) => m.id === id),
		async refreshModels({ allowNetwork, publish }) {
			if (allowNetwork)
				await publish({
					update: () => {
						id = fail ? "new" : "old";
					},
				});
		},
	});
	models.models.setProvider({
		...broken,
		async refreshModels({ allowNetwork }) {
			if (allowNetwork && fail) throw new Error("private provider error");
		},
	});
	const s = await setup(t, { models });
	await bind(s, "p");
	await bind(s, "q");
	const w = await activity(s);
	const before = stamps(w, ["p", "q"]);
	assert.ok(
		(await ok(s, "models")).items.some(
			({ model }: { model: string }) => model === "dynamic/old",
		),
	);
	fail = true;
	assert.equal(
		(await s.call("models", { refresh: true })).body.refused?.code,
		"model_refresh_failed",
	);
	await changed(w, before, ["p", "q"]);
	only(w, ["p", "q"]);
	assert.ok(
		(await ok(s, "models")).items.some(
			({ model }: { model: string }) => model === "dynamic/new",
		),
	);
	const partiallyRefreshed = w.value.stamps;
	fail = false;
	await ok(s, "models", { refresh: true });
	await changed(w, partiallyRefreshed, ["p", "q"]);
	only(w, ["p", "q"]);

	// A batch changing both reserved and ordinary keys also uses just one map set.
	w.close();
	await bind(s, "constructor");
	const mixed = await activity(s);
	const names = ["constructor", "p", "q"];
	const beforeMixed = stamps(mixed, names);
	await ok(s, "models", { refresh: true });
	await changed(mixed, beforeMixed, names);
	assert.deepEqual(mixed.lastOps, [["s", ["stamps"], stamps(mixed, names)]]);
});

test("deferred publication and an autonomous fault signal activity without a timeline event or content leakage", async (t) => {
	const running = latch();
	const release = latch();
	const fault = defineTask({
		name: "notes.fault",
		version: 1,
		initial: (_: Record<string, never>) => ({ phase: "run" as const }),
		phases: {
			run: async () => {
				running.resolve();
				await release.promise;
				throw new Error("private autonomous fault");
			},
		},
		abort: async () => {},
	});
	const extension = defineExtension({ name: "notes", tasks: [fault] });
	const original = Projects.prototype.start;
	let projects!: Projects;
	t.mock.method(Projects.prototype, "start", function (this: Projects) {
		projects = this;
		return original.call(this);
	});
	const s = await setup(t, {
		source: () => ({ modules: { notes: { extension } }, failures: [] }),
	});
	await bind(s, "p", ["notes"]);
	await bind(s, "q");
	const p = await create(s, "p");
	const timeline = s.watch("timeline", { project: "p" });
	await timeline.until((w) => w.value !== undefined);
	const harness = projects.get("p")?.store.harness;
	assert.ok(harness);
	const Progress = defineDoc({
		kind: "notes.progress",
		version: 1,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({ text: "" }),
		checkpointWhen: () => false,
	});
	await harness.commit(async (tx) => {
		await tx.doc(Progress, p.conversation);
	}, context);
	const progress = await activity(s);
	const initial = stamps(progress, ["p", "q"]);
	await harness.commit(
		async (tx) => {
			(await tx.doc(Progress, p.conversation)).text = "private deferred text";
		},
		context,
		{ persistence: { kind: "deferred", withinMs: Infinity } },
	);
	assert.deepEqual(stamps(await activity(s), ["p", "q"]), initial);
	await harness.commit(async (tx) => {
		(await tx.doc(Progress, p.conversation)).text = "private flushed text";
	}, context);
	await changed(progress, initial, ["p"]);
	only(progress, ["p"]);
	assert.doesNotMatch(JSON.stringify(progress.value), /private deferred text/);
	try {
		await harness.commit(
			(tx) =>
				tx.createTask(
					fault,
					{},
					{
						ownership: { kind: "conversation" },
						conversationId: p.conversation,
						background: true,
					},
				),
			context,
		);
		await running.promise;
		const w = await activity(s);
		const before = stamps(w, ["p", "q"]);
		release.resolve();
		await until(
			"the fault is authoritative",
			async () => (await ok(s, "faults", { project: "p" })).items.length === 1,
		);
		await changed(w, before, ["p"]);
		only(w, ["p"]);
		assert.equal(stamps(w, ["p", "q"]).q, before.q);
		assert.equal(timeline.frames, 1);
		assert.doesNotMatch(JSON.stringify(w.value), /private autonomous fault/);
	} finally {
		release.resolve();
	}
});

test("a blocked device folds repeated updates by key without replacing its snapshot or stalling peers", async (t) => {
	const s = await setup(t);
	for (const name of ["p", "q", "idle"]) await bind(s, name);
	const p = await create(s, "p");
	const q = await create(s, "q");
	const write = ServerResponse.prototype.write;
	let blocked: ServerResponse | undefined;
	let intercept = true;
	t.mock.method(
		ServerResponse.prototype,
		"write",
		function (this: ServerResponse, ...args: Parameters<typeof write>) {
			const wrote = write.apply(this, args);
			if (
				intercept &&
				typeof args[0] === "string" &&
				args[0].startsWith('data: {"ops":[["s",["stamps",')
			) {
				blocked = this;
				intercept = false;
				return false;
			}
			return wrote;
		},
	);
	const slow = await activity(s);
	const first = slow.value.stamps;
	await ok(s, "rename", { ...p, name: "block" });
	await changed(slow, first, ["p"]);
	assert.ok(blocked);
	const fast = await activity(s, await s.pair("phone"));
	const stalled = slow.value;
	// Go past Chord's generic pending-op limit with actual delivered commits on the fast peer.
	for (let i = 0; i < 105; i++) {
		const before = fast.value.stamps;
		await ok(s, "rename", { ...p, name: `burst-${i}` });
		await changed(fast, before, ["p"]);
		only(fast, ["p"]);
	}
	await ok(s, "rename", { ...q, name: "another changed project" });
	await changed(fast, stalled.stamps, ["q"]);
	assert.deepEqual(slow.value, stalled);
	blocked.emit("drain");
	await changed(slow, stalled.stamps, ["p", "q"]);
	only(slow, ["p", "q"]);
	assert.deepEqual(slow.value, fast.value);
});

test("one store observer per bound project survives client disconnects and detaches before store shutdown", async (t) => {
	let last: CommitPublication | undefined;
	const observed: { observer: CommitObserver; detached: boolean }[] = [];
	mockObservation(t, (observer, attach) => {
		const row = { observer, detached: false };
		observed.push(row);
		const attached = attach({
			...observer,
			advance(publication, c) {
				last = publication;
				observer.advance(publication, c);
			},
		});
		return {
			detach: () => {
				assert.equal(row.detached, false);
				row.detached = true;
				attached.detach();
			},
		};
	});
	const s = await setup(t);
	assert.equal(observed.length, 0, "no permanent-chat observer");
	await bind(s, "p");
	await bind(s, "q");
	const phone = await s.pair("phone");
	for (let i = 0; i < 3; i++) {
		const a = await activity(s);
		const b = await activity(s, phone);
		a.close();
		b.close();
		await Promise.all([a.until((w) => w.closed), b.until((w) => w.closed)]);
	}
	assert.deepEqual(
		observed.map((o) => o.detached),
		[false, false],
	);
	await create(s, "p");
	assert.ok(last);
	const stale = last;
	await s.close();
	assert.deepEqual(
		observed.map((o) => o.detached),
		[true, true],
	);
	// A retired source cannot change the next host's epoch, stamps or subscription health.
	const next = await s.restart();
	try {
		const w = await activity(next);
		const before = w.value;
		observed[0]?.observer.advance(stale, context);
		observed[0]?.observer.end({
			kind: "failed",
			error: new Error("stale terminal callback"),
		});
		await bind(next, "r");
		await changed(w, before.stamps, ["r"]);
		assert.equal(w.value.stamps.p, before.stamps.p);
		only(w, ["r"]);
	} finally {
		await next.close();
	}
});

for (const mode of ["attach", "end"] as const) {
	test(`an observer ${mode} failure ends existing streams and refuses stale snapshots`, async (t) => {
		let observer: CommitObserver | undefined;
		let fail = false;
		mockObservation(t, (next, attach) => {
			if (fail && mode === "attach")
				throw new Error("private observer failure");
			observer = next;
			return attach(next);
		});
		const s = await setup(t);
		await bind(s, "p");
		const w = await activity(s);
		const peer = await activity(s, await s.pair("phone"));
		fail = true;
		await bind(s, "q");
		if (mode === "end") {
			assert.ok(observer);
			observer.end({
				kind: "failed",
				error: new Error("private observer failure"),
			});
		}
		for (const stream of [w, peer]) {
			await stream.until((w) => w.closed);
			assert.equal(stream.end, "failed");
		}
		const refused = await s.call("projectActivity", {});
		assert.equal(refused.status, 500);
		assert.equal(refused.body.unknown?.code, "storage_failed");
		assert.doesNotMatch(
			JSON.stringify(refused.body),
			/private observer failure/,
		);
		assert.equal((await ok(s, "projects")).items.length, 2);
	});
}
