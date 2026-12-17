// Opt-in #30331 benchmark; run in the project shell from the checkout root:
//   node node_modules/typescript/bin/tsc -b core --force
//   env N=5 node tools/bench-link.mjs > link.jsonl
// On the pre-compact core: env N=1 node tools/bench-link.mjs --old-control
// One warmup; alternate arm order. Compare medians and ranges, not a timing gate.
// Fresh connections, warm store, synthetic data. Body bytes exclude HTTP/TCP framing
// (the shaper counts HTTP framing). Times include parse/adoption, not UI paint.
// CPU is process-wide; clientCpuMs includes the local relay. For compact,
// complete hydration sums request phases, excluding IPC and reader think time.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, shapedLink } from "./bench-link-http.mjs";

const args = process.argv.slice(2);
const old = args.length === 1 && args[0] === "--old-control";
assert.ok(old || args.length === 0, "Usage: bench-link.mjs [--old-control]");
const repeats = Number(process.env.N ?? 5);
assert.ok(
	Number.isSafeInteger(repeats) && repeats > 0,
	"N must be a positive integer",
);
const home = await mkdtemp(join(tmpdir(), "tau-bench-link-"));
const child = fork(new URL("./bench-link-server.mjs", import.meta.url), [home]);
const stopping = new AbortController();
const exited = new Promise((resolve) => {
	child.once("exit", (code, signal) => {
		stopping.abort(new Error(`benchmark server exited (${code ?? signal})`));
		resolve(code);
	});
	child.once("error", (error) => {
		stopping.abort(error);
		if (!child.pid) resolve(null);
	});
});
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => stopping.abort(new Error(signal)));
const deadline = (ms) =>
	AbortSignal.any([stopping.signal, AbortSignal.timeout(ms)]);
async function control(command) {
	const reply = once(child, "message", { signal: deadline(30_000) });
	if (command)
		child.send(command, (error) => {
			if (error) stopping.abort(error);
		});
	return (await reply)[0];
}
const output = (row) => console.log(JSON.stringify(row));
const compact = { entryView: "compact" };
const full = (entry) => ({ type: "full", entry });
const id = (slot) => (slot.type === "full" ? slot.entry.id : slot.id);
const ids = (entries) => entries.map(id);
const lastId = (entries) => id(entries.at(-1));
const exact = (entry) => ({ minEntryId: entry, maxEntryId: entry, limit: 1 });
const text = (entry) => entry?.model?.[0]?.content?.[0]?.text;
const cpuMs = ({ user, system }) => (user + system) / 1000;
function ok(reply) {
	assert.equal(
		reply.status,
		200,
		`HTTP refusal: ${reply.body?.refused?.code ?? reply.status}`,
	);
	return reply;
}
const history = (api) => async (query) => {
	const { body, bytes } = ok(await api.read("history", query));
	return { ...body.result, bytes };
};

// One held map for this viewed conversation. Apply deltas to wire state, never to
// the upgraded entries. A before is an exclusive window boundary, not a saved ID.
function reference(conversation) {
	const held = new Map();
	let checkpoint;
	const merge = (slots) => {
		for (const slot of slots) {
			const key = id(slot);
			assert.ok(Number.isSafeInteger(key));
			if (slot.type === "deferred") {
				assert.equal(slot.conversationId, conversation);
				assert.ok(
					Number.isSafeInteger(slot.storedBytes) && slot.storedBytes > 0,
				);
			} else {
				assert.equal(slot.type, "full");
				assert.equal(slot.entry.conversationId, conversation);
			}
			if (held.get(key)?.type !== "full") held.set(key, slot);
		}
	};
	return {
		held,
		merge,
		get checkpoint() {
			return checkpoint;
		},
		observe(view) {
			assert.equal(view.conversation.id, conversation);
			const positions = ids(view.entries);
			assert.ok(
				positions.every(
					(key, index) => index === 0 || key > positions[index - 1],
				),
				"open positions must be unique and ascending",
			);
			merge(view.entries);
			const newest = view.entries.at(-1);
			if (
				newest &&
				(checkpoint === undefined || (view.before ?? 0) <= checkpoint)
			)
				checkpoint = Math.max(checkpoint ?? 0, id(newest));
		},
		finishGap(through, view) {
			// Called only at cursor EOF for the saved bounds, never on a partial page.
			assert.ok(held.has(through));
			checkpoint = through;
			this.observe(view);
		},
		async expand(key, read) {
			if (held.get(key)?.type !== "deferred") return;
			const page = await read(exact(key));
			if (page.items.length === 0) return;
			assert.deepEqual(ids(page.items), [key]);
			merge(page.items.map(full));
			return page;
		},
	};
}

async function trial(api, fixture, useCompact) {
	const expected = fixture.records.slice(-50);
	const heavy = expected.at(-1);
	const answer = expected.at(-2);
	const ref = reference(fixture.target.conversation);
	const readHistory = history(api);
	const phase = async (run) => {
		const before = await control("cpu");
		const cpu = process.cpuUsage();
		const started = performance.now();
		const responseBytes = await run();
		const ms = performance.now() - started;
		const clientCpuMs = cpuMs(process.cpuUsage(cpu));
		const after = await control("cpu");
		return {
			ms,
			responseBytes,
			clientCpuMs,
			serverCpuMs: cpuMs(after) - cpuMs(before),
		};
	};
	const inline = await phase(async () => {
		const opened = ok(
			await api.read("open", {
				initialEntryLimit: 50,
				...(useCompact && compact),
			}),
		);
		try {
			const { view, bytes } = await opened.next();
			assert.equal(view.before, fixture.records.at(-51).id);
			assert.equal(view.docs["pi.agent"].model.modelId, "a");
			ref.observe(
				useCompact ? view : { ...view, entries: view.entries.map(full) },
			);
			const entry = ref.held.get(answer.id)?.entry;
			assert.equal(entry?.kind, "pi.assistant");
			assert.ok(
				text(entry) === text(answer),
				"newest assistant text must match exactly",
			);
			return bytes;
		} finally {
			opened.close();
		}
	});
	assert.deepEqual([...ref.held.keys()], ids(expected));
	const deferred = [...ref.held.values()].filter(
		(slot) => slot.type === "deferred",
	);
	const sample = { inline, deferred: deferred.length };
	const phases = [inline];
	if (useCompact) {
		assert.ok(
			ref.held.get(heavy.id).storedBytes > 65_536,
			"large tool must be deferred",
		);
		sample.expansion = await phase(async () => {
			const expanded = await ref.expand(heavy.id, readHistory);
			assert.ok(
				expanded && text(expanded.items[0]) === text(heavy),
				"expanded tool must match exactly",
			);
			return expanded.bytes;
		});
		const rest = deferred.filter((slot) => id(slot) !== heavy.id);
		assert.ok(rest.length > 0, "fixture must exercise remaining hydration");
		sample.remainingHydration = await phase(async () => {
			const page = await readHistory({
				minEntryId: id(rest[0]),
				maxEntryId: lastId(rest),
				limit: 50,
			});
			assert.equal(page.next, undefined);
			ref.merge(page.items.map(full));
			return page.bytes;
		});
		phases.push(sample.expansion, sample.remainingHydration);
	}
	assert.deepEqual(
		[...ref.held.values()].map((slot) => slot.entry),
		expected,
	);
	sample.completeHydration = Object.fromEntries(
		Object.keys(inline).map((key) => [
			key,
			phases.reduce((sum, part) => sum + part[key], 0),
		]),
	);
	return sample;
}

async function lifecycle(api, fixture) {
	const ref = reference(fixture.target.conversation);
	const recent = fixture.records.slice(-50);
	const heavy = lastId(recent);
	let live;
	const reopen = async (query) => {
		live?.close();
		live = ok(await api.read("open", { ...query, ...compact }));
		return (await live.next()).view;
	};
	const readHistory = history(api);
	try {
		const empty = await reopen({ initialEntryLimit: 0 });
		assert.equal(empty.before, heavy);
		assert.deepEqual(empty.entries, []);
		ref.observe(empty);
		assert.equal(ref.checkpoint, undefined, "live-only before is not held");
		const first = await reopen({ initialEntryLimit: 50 });
		assert.deepEqual(ids(first.entries), ids(recent));
		ref.observe(first);
		assert.ok(!ref.held.has(first.before));
		assert.equal(ref.checkpoint, heavy);
		assert.equal(ref.held.get(heavy).type, "deferred");

		// Count one live append's frame while the heavy window is still open.
		const [heavyAppend] = await control({ append: 1 });
		const appendedUpdate = await live.next();
		assert.equal(
			appendedUpdate.view.entries.find((slot) => id(slot) === heavy)?.type,
			"deferred",
		);
		assert.deepEqual(appendedUpdate.view.entries.at(-1), full(heavyAppend));
		ref.observe(appendedUpdate.view);
		const checkpoint = heavyAppend.id;
		assert.equal(ref.checkpoint, checkpoint);
		live.close();
		const offline = await control({ append: 180 });
		const deferred = lastId(offline);
		const resumed = await reopen({ after: ref.checkpoint });
		assert.deepEqual(ids(resumed.entries), ids(offline.slice(-50)));
		const gap = offline.slice(0, -50);
		assert.equal(resumed.before, lastId(gap));
		ref.observe(resumed);
		assert.equal(
			ref.checkpoint,
			checkpoint,
			"receiving the tail does not fill the gap",
		);

		// Inject a missing result at the expansion read seam; no persisted row is
		// deleted. Retry the same exact-ID request against the unmodified server.
		const missing = ref.held.get(deferred);
		assert.equal(missing.type, "deferred");
		assert.equal(
			await ref.expand(deferred, async (query) => {
				assert.deepEqual(query, exact(deferred));
				return { items: [] };
			}),
			undefined,
		);
		assert.equal(ref.held.get(deferred), missing);
		assert.ok(await ref.expand(deferred, readHistory));
		assert.deepEqual(ref.held.get(deferred), full(offline.at(-1)));

		// Disconnect with a hole: reconnect from the same held checkpoint. The
		// server folds two attach-time commits before starting this stream.
		live.close();
		await control("fold-next-open");
		let view = await reopen({ after: ref.checkpoint });
		assert.equal(
			view.entries.find((slot) => id(slot) === deferred).type,
			"deferred",
		);
		ref.observe(view);
		const folded = await control("folded-records");
		const foldedUpdate = await live.next();
		view = foldedUpdate.view;
		assert.deepEqual(ids(view.entries).slice(-2), ids(folded));
		assert.equal(
			view.entries.find((slot) => id(slot) === deferred).type,
			"deferred",
		);
		ref.observe(view);
		assert.deepEqual(ref.held.get(deferred), full(offline.at(-1)));
		assert.equal(ref.checkpoint, checkpoint);

		let page = await readHistory({
			...compact,
			minEntryId: checkpoint + 1,
			maxEntryId: resumed.before,
			order: "ascending",
			limit: 100,
		});
		assert.equal(page.items.length, 100);
		assert.ok(page.next);
		const repaired = ids(page.items);
		ref.merge(page.items);
		const newer = await control({ append: 1 });
		ok(await api.read("rename", { name: "During gap repair" }));
		while (
			view.name !== "During gap repair" ||
			lastId(view.entries) !== lastId(newer)
		) {
			({ view } = await live.next());
			ref.observe(view);
		}
		assert.equal(
			ref.checkpoint,
			checkpoint,
			"live progress does not close a paged gap",
		);
		page = await readHistory({ ...compact, cursor: page.next, limit: 100 });
		assert.equal(page.next, undefined);
		repaired.push(...ids(page.items));
		assert.deepEqual(repaired, ids(gap));
		ref.merge(page.items);
		ref.finishGap(resumed.before, view);
		assert.equal(ref.checkpoint, lastId(newer));
		const caughtUp = await reopen({ after: ref.checkpoint });
		assert.deepEqual(caughtUp.entries, []);
		assert.equal(caughtUp.before, lastId(newer));
		const all = [...recent, heavyAppend, ...offline, ...folded, ...newer];
		assert.deepEqual(
			[...ref.held.keys()].sort((a, b) => a - b),
			ids(all),
		);
		for (const record of all) {
			const slot = ref.held.get(record.id);
			if (slot.type === "full") assert.deepEqual(slot.entry, record);
		}
		assert.deepEqual(ref.held.get(deferred), full(offline.at(-1)));
		output({
			scenario: "compact-lifecycle",
			held: all.length,
			gapPositions: repaired.length,
			gapPages: 2,
			foldedCommits: folded.length,
			foldedResponseBytes: foldedUpdate.bytes,
			heavyAppendResponseBytes: appendedUpdate.bytes,
			missingExpansionRetries: 1,
		});
	} finally {
		live?.close();
	}
}

function unsupported({ status, body }) {
	const errors = body?.refused?.errors;
	return (
		status === 400 &&
		body?.refused?.code === "bad_request" &&
		Array.isArray(errors) &&
		errors.length === 1 &&
		errors[0].path === "/entryView" &&
		errors[0].keyword === "additionalProperties"
	);
}

async function oldControl(api, fixture) {
	async function fallback(call, query, authorized = true) {
		const first = await api.read(call, { ...query, ...compact }, authorized);
		return unsupported(first)
			? [first, await api.read(call, query, authorized)]
			: [first];
	}
	const [refused, opened] = await fallback("open", { initialEntryLimit: 50 });
	assert.ok(unsupported(refused));
	try {
		assert.deepEqual(
			(await ok(opened).next()).view.entries,
			fixture.records.slice(-50),
		);
	} finally {
		opened?.close();
		refused.close?.();
	}
	const [historyRefused, expanded] = await fallback(
		"history",
		exact(lastId(fixture.records)),
	);
	assert.ok(unsupported(historyRefused));
	assert.deepEqual(ok(expanded).body.result.items, fixture.records.slice(-1));
	for (const [query, authorized, status] of [
		[{ initialEntryLimit: 101 }, true, 400],
		[{ initialEntryLimit: 50 }, false, 401],
	]) {
		const replies = await fallback("open", query, authorized);
		assert.deepEqual(
			replies.map((reply) => reply.status),
			[status],
		);
	}
	output({
		scenario: "old-fallback",
		retried: ["open", "history"],
		notRetried: [400, 401],
	});
}

let link;
try {
	const fixture = await control();
	link = await shapedLink(fixture.url);
	const shaped = client(fixture, link.url, deadline);
	const local = client(fixture, fixture.url, deadline);
	for (let index = -1; index < repeats; index++) {
		for (const useCompact of old
			? [false]
			: index % 2 === 0
				? [false, true]
				: [true, false]) {
			const sample = await trial(shaped, fixture, useCompact);
			if (index >= 0)
				output({
					scenario: useCompact ? "compact-open" : "full-open",
					round: index + 1,
					positions: 50,
					rttMs: 40,
					downstreamMbit: 10,
					...sample,
				});
		}
	}
	// Contract checks are not timed on the proxy.
	if (old) await oldControl(local, fixture);
	else await lifecycle(local, fixture);
} catch (error) {
	output({ scenario: "link-benchmark", failed: true });
	throw error;
} finally {
	await link?.close();
	if (child.connected) child.disconnect();
	const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
	await exited;
	clearTimeout(kill);
	await rm(home, { recursive: true, force: true });
}
assert.equal(await exited, 0, "benchmark server failed to shut down cleanly");
