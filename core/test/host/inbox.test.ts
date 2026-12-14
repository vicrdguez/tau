import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { Watch, type WatchHandle } from "@earendil-works/chord/watch";
import type { ConversationId } from "@earendil-works/pi-durable";
import { loadExtensions } from "../../src/host/extensions.js";
import { watchInbox } from "../../src/host/inbox.js";
import { type OpenProject, Projects } from "../../src/host/projects.js";
import { StructuralQueue } from "../../src/host/structural.js";
import type { OpenDecisions } from "../../src/store/host.js";
import { faux, newHome } from "./helpers.js";

function latch<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function projectsFor(t: TestContext) {
	const home = await newHome();
	const { models } = faux();
	const source = () => ({ modules: {}, failures: [] });
	const { catalogue } = await loadExtensions(source, models);
	const projects = new Projects({ home, models, source }, catalogue, {
		structural: new StructuralQueue(),
		excludesModel: () => false,
	});
	t.after(async () => {
		await projects.close();
		await rm(home, { recursive: true, force: true });
	});
	return projects;
}

async function bind(projects: Projects, name: string) {
	assert.ok(
		"result" in
			(await projects.bind(
				{ project: name, workdir: "/tmp", extensions: [] },
				projects.catalogue,
			)),
	);
	const open = projects.get(name);
	assert.ok(open);
	return open;
}

function source(t: TestContext, open: OpenProject, hold?: Promise<void>) {
	const acquired = latch<Watch<OpenDecisions>>();
	const active = new Set<Watch<OpenDecisions>>();
	const attach = t.mock.method(open.store.harness, "watchDoc", async () => {
		const watch = new Watch<OpenDecisions>(
			{},
			() => active.delete(watch),
			() => {},
		);
		active.add(watch);
		acquired.resolve(watch);
		await hold;
		return watch;
	});
	return { attach, active, acquired: acquired.promise };
}

function decision(key: string): OpenDecisions {
	return {
		[key]: {
			id: `${key}#1`,
			title: key,
			requestedAt: 1,
			conversation: 1 as ConversationId,
		},
	};
}

function publish(watch: Watch<OpenDecisions>, value: OpenDecisions) {
	watch.advance(
		{ kind: "value", ops: [["r", value]], value, retired: false },
		context,
	);
}

function receive(handle: WatchHandle<JsonValue>, hold?: Promise<void>) {
	const frames = [handle.value];
	const entered = latch<void>();
	handle.start(async (call) => {
		assert.equal(call.kind, "value");
		if (call.kind !== "value") return;
		const next = applyImmutable(frames.at(-1), [...call.ops]);
		assert.deepEqual(next, call.value);
		frames.push(next);
		entered.resolve();
		if (frames.length === 2) await hold;
	});
	return { frames, entered: entered.promise };
}

test("simultaneous inboxes share one watch per project, fold for a slow reader, and detach on last stop", {
	timeout: 5000,
}, async (t) => {
	const projects = await projectsFor(t);
	const p = source(t, await bind(projects, "p"));
	const q = source(t, await bind(projects, "q"));
	const [fast, slow] = await Promise.all([
		watchInbox(projects),
		watchInbox(projects),
	]);
	const held = latch<void>();
	try {
		assert.deepEqual(
			[p.attach.mock.callCount(), q.attach.mock.callCount()],
			[1, 1],
		);
		const probe = await p.acquired;
		const other = await q.acquired;
		const quick = receive(fast);
		const blocked = receive(slow, held.promise);
		const first = decision("first");
		const latest = decision("latest");
		const elsewhere = decision("elsewhere");
		publish(probe, first);
		await blocked.entered;
		publish(probe, decision("superseded"));
		await setImmediate();
		publish(other, elsewhere);
		await setImmediate();
		publish(probe, latest);
		await setImmediate();
		assert.deepEqual(blocked.frames, [
			{ p: {}, q: {} },
			{ p: first, q: {} },
		]);
		assert.equal(quick.frames.length, 5);
		assert.deepEqual(quick.frames.at(-1), { p: latest, q: elsewhere });
		held.resolve();
		await setImmediate();
		assert.deepEqual(blocked.frames, [
			{ p: {}, q: {} },
			{ p: first, q: {} },
			{ p: latest, q: elsewhere },
		]);
		assert.equal((await slow.stop()).kind, "stopped");
		assert.deepEqual([p.active.size, q.active.size], [1, 1]);
		assert.equal((await fast.stop()).kind, "stopped");
		assert.deepEqual([p.active.size, q.active.size], [0, 0]);

		const reopened = await watchInbox(projects);
		assert.deepEqual(reopened.value, { p: {}, q: {} });
		assert.deepEqual(
			[p.attach.mock.callCount(), q.attach.mock.callCount()],
			[2, 2],
		);
		await reopened.stop();
		assert.deepEqual([p.active.size, q.active.size], [0, 0]);
	} finally {
		held.resolve();
		await slow.stop();
		await fast.stop();
	}
});

test("a held live join neither stalls existing subscribers nor permits an incomplete first frame", {
	timeout: 5000,
}, async (t) => {
	const projects = await projectsFor(t);
	const p = source(t, await bind(projects, "p"));
	const held = latch<void>();
	const joining = latch<Watch<OpenDecisions>>();
	const uninstall = projects.onBind((open) => {
		if (open.name === "q")
			void source(t, open, held.promise).acquired.then(joining.resolve);
	});
	const live = await watchInbox(projects);
	const seen = receive(live);
	let newcomer: WatchHandle<JsonValue> | undefined;
	let opening: Promise<WatchHandle<JsonValue>> | undefined;
	try {
		await bind(projects, "q");
		const q = await joining.promise;
		opening = watchInbox(projects).then((handle) => (newcomer = handle));
		const pDecision = decision("while-joining");
		const qDecision = decision("before-join-returns");
		const [pWatch] = p.active;
		assert.ok(pWatch);
		publish(pWatch, pDecision);
		publish(q, qDecision);
		await bind(projects, "r");
		await setImmediate();
		assert.deepEqual(seen.frames.at(-1), { p: pDecision, r: {} });
		assert.equal(newcomer, undefined);
		held.resolve();
		const late = await opening;
		assert.deepEqual(late.value, { p: pDecision, q: qDecision, r: {} });
		await setImmediate();
		assert.deepEqual(seen.frames.at(-1), late.value);
	} finally {
		held.resolve();
		await (await opening)?.stop();
		await live.stop();
		uninstall();
	}
});

test("failed setup releases acquired and late-returning watches and permits retry", {
	timeout: 5000,
}, async (t) => {
	const projects = await projectsFor(t);
	const p = source(t, await bind(projects, "p"));
	const q = await bind(projects, "q");
	const fault = new Error("decision watch failed");
	const reject = latch<void>();
	const failing = t.mock.method(q.store.harness, "watchDoc", async () => {
		await reject.promise;
		throw fault;
	});
	const held = latch<void>();
	let racing: ReturnType<typeof source> | undefined;
	const uninstall = projects.onBind((open) => {
		if (open.name === "r") racing = source(t, open, held.promise);
	});
	const opening = watchInbox(projects);
	const failed = assert.rejects(opening, fault);
	try {
		await p.acquired;
		await bind(projects, "r");
		assert.ok(racing);
		// The new watch is acquired, but its attachment has not returned to the inbox.
		reject.resolve();
		const late = [...racing.active];
		assert.equal(late.length, 1);
		await failed;
		assert.equal(p.active.size, 0);
		held.resolve();
		await Promise.all(late.map((w) => w.closed));
		assert.equal(racing.active.size, 0);
		failing.mock.restore();
		const retried = await watchInbox(projects);
		assert.deepEqual(retried.value, { p: {}, q: {}, r: {} });
		assert.deepEqual([p.active.size, racing.active.size], [1, 1]);
		await retried.stop();
		assert.deepEqual([p.active.size, racing.active.size], [0, 0]);
	} finally {
		uninstall();
		reject.resolve();
		held.resolve();
		await failed;
	}
});

test("last stop detaches a late join even if a fresh inbox has already opened", {
	timeout: 5000,
}, async (t) => {
	const projects = await projectsFor(t);
	const p = source(t, await bind(projects, "p"));
	const held = latch<void>();
	const joining = latch<Watch<OpenDecisions>>();
	const uninstall = projects.onBind((open) => {
		const q = source(t, open, held.promise);
		void q.acquired.then(joining.resolve);
		// Only the original acquisition is held. The next inbox sees the real store.
		queueMicrotask(() => q.attach.mock.restore());
	});
	const original = await watchInbox(projects);
	try {
		await bind(projects, "q");
		const late = await joining.promise;
		await original.stop();
		assert.equal(p.active.size, 0);
		const reopened = await watchInbox(projects);
		try {
			assert.deepEqual(reopened.value, { p: {}, q: {} });
			held.resolve();
			assert.equal((await late.closed).kind, "stopped");
			assert.equal(p.active.size, 1);
		} finally {
			await reopened.stop();
		}
	} finally {
		held.resolve();
		uninstall();
		await original.stop();
	}
});

test("inbox lifetimes are isolated across Projects with identical bind names", async (t) => {
	const left = await projectsFor(t);
	const right = await projectsFor(t);
	const p = source(t, await bind(left, "p"));
	const other = source(t, await bind(right, "p"));
	const a = await watchInbox(left);
	const b = await watchInbox(right);
	try {
		const seen = receive(a);
		const untouched = receive(b);
		const value = decision("left");
		publish(await p.acquired, value);
		await seen.entered;
		assert.deepEqual(seen.frames, [{ p: {} }, { p: value }]);
		assert.deepEqual(untouched.frames, [{ p: {} }]);
		await a.stop();
		assert.equal(p.active.size, 0);
		assert.equal(other.active.size, 1);
	} finally {
		await a.stop();
		await b.stop();
	}
});
