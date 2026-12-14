// Opt-in #15 loopback benchmark. From the repo root (in each checkout):
//   nix=/nix/var/nix/profiles/default/bin/nix
//   $nix develop -c node node_modules/typescript/bin/tsc -b core --force
//   $nix develop -c env N=5 node tools/bench-conversations.mjs > bench.jsonl
// Copy both bench-conversations*.mjs files to tools/ on older checkouts. On stock
// Tau without initialEntryLimit, pass --old-workaround for the historical high
// `after` probe (benchmark only). For a same-request comparison, use that flag on
// both revisions. Alternate checkouts >=5 times on the same machine, keeping N
// and environment fixed; compare medians and ranges. N=1 is a smoke run.
// One unreported warmup; each round has a fresh faux agent streaming in the same
// SQLite project as the read fixtures. No external providers or real attachments.
// Each round measures `projects-behind-four-history-first` after the first
// streamed partial, then `projects-behind-four-history-repeat` immediately after
// the first burst completes and its replies are checked, on the same stream.
// Compare the labels separately: the repeat is the warmed contention sample,
// not a bound on the first burst after a lull or on a single full history read.
// Bytes are raw body bytes through the first SSE frame or JSON EOF (no HTTP
// framing). Times stop before client JSON parsing. IPC-bracketed server CPU also
// includes streaming work and, for contention, all four histories. Projects is
// sent ~1 ms after history dispatch; outstanding reads are not proof of server
// overlap. Keep missed-overlap samples visible; there are no latency assertions.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { watch } from "../core/dist/test/host/helpers.js";

const args = process.argv.slice(2);
const old = args.length === 1 && args[0] === "--old-workaround";
assert.ok(
	old || args.length === 0,
	"Usage: bench-conversations.mjs [--old-workaround]",
);
const repeats = Number(process.env.N ?? 5);
assert.ok(
	Number.isSafeInteger(repeats) && repeats > 0,
	"N must be a positive integer",
);
const home = await mkdtemp(join(tmpdir(), "tau-bench-conversations-"));
const child = fork(
	new URL("./bench-conversations-server.mjs", import.meta.url),
	[home],
);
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
const fg = new http.Agent({ keepAlive: true, maxSockets: 1 });
const bg = new http.Agent({ keepAlive: true, maxSockets: 4 });
let server;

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

async function request(call, body, agent) {
	const sse = call === "open";
	const payload = JSON.stringify(body);
	const reply = { chunks: [], bytes: 0, started: performance.now() };
	const req = http.request(`${server.url}/v1/${call}`, {
		method: "POST",
		agent,
		signal: deadline(15_000),
		headers: {
			Authorization: `Bearer ${server.token}`,
			"Content-Type": "application/json",
			"Accept-Encoding": "identity",
		},
	});
	const pending = once(req, "response");
	let res;
	// `once` covers request errors before headers; the iterator reads them after.
	req.on("error", (error) => res?.destroy(error));
	req.end(payload);
	[res] = await pending;
	try {
		const media = sse ? "text/event-stream" : "application/json";
		assert.equal(res.statusCode, 200, `${call}: expected HTTP 200`);
		assert.ok(
			res.headers["content-type"]?.startsWith(media),
			`${call}: expected ${media}`,
		);
		assert.equal(res.headers["content-encoding"], undefined);
		let previousLF = false;
		const finish = () => ({ ...reply, complete: performance.now() });
		for await (const chunk of res) {
			reply.first ??= performance.now();
			const cut = sse ? chunk.indexOf("\n\n") : -1;
			const end =
				sse && previousLF && chunk[0] === 10 ? 1 : cut >= 0 ? cut + 2 : 0;
			const part = end ? chunk.subarray(0, end) : chunk;
			reply.bytes += part.length;
			assert.ok(reply.bytes <= 24_000_000, `${call}: oversized response`);
			reply.chunks.push(part);
			if (end) return finish();
			previousLF = chunk.at(-1) === 10;
		}
		assert.ok(
			!sse && res.complete && reply.bytes,
			`${call}: incomplete response`,
		);
		return finish();
	} finally {
		if (!res.complete) res.destroy();
	}
}

const text = ({ chunks, bytes }) =>
	Buffer.concat(chunks, bytes).toString("utf8");
function result(reply) {
	const { result } = JSON.parse(text(reply));
	assert.ok(result, "missing result");
	return result;
}
const timing = ({ started, first, complete, bytes }) => ({
	firstBodyMs: first - started,
	completeMs: complete - started,
	bytes,
});
const target = ({ conversation }) => ({
	project: server.project,
	conversation,
});
function checkPayload(reply, entry, size) {
	assert.equal(entry.kind, "bench.result");
	assert.equal(entry.data.text.length, size);
	assert.ok(reply.bytes > size && reply.bytes < size + 32_000);
}

async function measure(run) {
	const before = await control("cpu");
	const value = await run();
	const after = await control("cpu");
	return [
		value,
		(after.user - before.user + after.system - before.system) / 1000,
	];
}

// Only sent when explicitly probing the older API. Never a production sentinel.
const liveWindow = old
	? { after: Number.MAX_SAFE_INTEGER - 1 }
	: { initialEntryLimit: 0 };
const liveScenario = old ? "old-workaround-open" : "live-only-open";
async function open(live) {
	const fixture = server.tail;
	const [reply, serverCpuMs] = await measure(() =>
		request("open", { ...target(fixture), ...(live && liveWindow) }, false),
	);
	const frame = text(reply);
	assert.ok(frame.startsWith("data: "));
	const { ops } = JSON.parse(frame.slice(6));
	assert.equal(ops.length, 1);
	const [[op, view]] = ops;
	assert.equal(op, "r");
	assert.equal(view.conversation.id, fixture.conversation);
	assert.equal(view.name, fixture.name);
	assert.equal(view.docs["pi.agent"].model.modelId, "a");
	assert.deepEqual(
		view.entries.map(({ id }) => id),
		live ? [] : fixture.ids.slice(-50),
	);
	assert.equal(view.before, fixture.ids.at(live ? -1 : -51));
	if (live) assert.ok(reply.bytes < 4096);
	else checkPayload(reply, view.entries.at(-1), fixture.size);
	return {
		scenario: live ? liveScenario : "default-open",
		...timing(reply),
		serverCpuMs,
	};
}

function checkProjects(reply) {
	assert.deepEqual(
		result(reply).items.map(({ project }) => project),
		[server.project],
	);
}
async function contention(phase) {
	const fixture = server.history;
	const [[foreground, ...history], serverCpuMs] = await measure(() => {
		const reads = Array.from({ length: 4 }, () =>
			request(
				"history",
				{
					...target(fixture),
					maxEntryId: fixture.ids.at(-1),
					limit: 6,
				},
				bg,
			),
		);
		return Promise.all([
			wait(1).then(() => request("projects", {}, fg)),
			...reads,
		]);
	});
	checkProjects(foreground);
	for (const reply of history) {
		const { items, next } = result(reply);
		assert.deepEqual(
			items.map(({ id }) => id),
			fixture.ids.slice(-6).reverse(),
		);
		assert.ok(typeof next === "string" && next.length > 0);
		checkPayload(reply, items[0], fixture.size);
	}
	return {
		scenario: `projects-behind-four-history-${phase}`,
		...timing(foreground),
		serverCpuMs,
		historyBytes: history.reduce((sum, reply) => sum + reply.bytes, 0),
		projectsDispatchAfterHistoryMs: foreground.started - history[0].started,
		lastHistoryMs:
			Math.max(...history.map(({ complete }) => complete)) - history[0].started,
		historyDoneBeforeProjects: history.filter(
			({ complete }) => complete <= foreground.started,
		).length,
	};
}

const liveState = (w) => w.value?.docs["pi.live"];
const partial = (w) =>
	liveState(w)?.generation?.message?.content[0]?.text?.length ?? 0;
async function round(index) {
	const created = result(
		await request("create", { project: server.project, model: "faux/a" }, fg),
	);
	const body = target(created);
	const agent = watch(server.url, "open", body, server.token);
	try {
		await control("arm");
		const input = result(
			await request(
				"input",
				{ ...body, text: "Stream a reply.", requestId: "stream" },
				fg,
			),
		);
		assert.ok(input.submission.id);
		await agent.until((w) => partial(w) > 0, "a non-empty streamed partial");
		const run = liveState(agent).run.taskId;
		const samples = [await contention("first"), await contention("repeat")];
		for (const live of index % 2 ? [false, true] : [true, false])
			samples.push(await open(live));
		const observed = partial(agent);
		assert.equal(
			liveState(agent).run?.taskId,
			run,
			"agent ended during the read batch",
		);
		await agent.until(
			(w) => partial(w) > observed,
			"streaming progress after the read batch",
		);
		assert.equal(liveState(agent).run?.taskId, run);
		await agent.until(
			(w) => liveState(w)?.run === undefined,
			"agent completion",
		);
		assert.equal(liveState(agent).runFailure, undefined);
		if (index >= 0)
			for (const sample of samples)
				console.log(JSON.stringify({ round: index + 1, ...sample }));
	} finally {
		agent.close();
	}
}

try {
	server = await control();
	for (let i = -1; i < repeats; i++) await round(i);
} finally {
	fg.destroy();
	bg.destroy();
	if (child.connected) child.disconnect();
	const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
	await exited;
	clearTimeout(kill);
	await rm(home, { recursive: true, force: true });
}
assert.equal(await exited, 0, "benchmark server failed to shut down cleanly");
