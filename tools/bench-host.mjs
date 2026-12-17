// Opt-in #30331 benchmark. Compile with node node_modules/typescript/bin/tsc
// -b core --force, or stage both bench-host*.mjs with installed core/dist/src,
// node_modules and compiled core/dist/test/host/helpers.js.
//   N=1 node tools/bench-host.mjs [search|stream|list]   # smoke; omit selector for all
//   N=7 node tools/bench-host.mjs > host.jsonl         # full offset cycle per arm
// Alternate installed arms >=5 times with the same selectors and N=7. Compare
// nearest-rank tails and ranges (not an SLO proof). One unreported warmup per
// scenario. Give the child CPU/disk headroom (~421 MB of stored entry records).
// Search targets: >50x median history improvement; p95 <10 ms live and history.
// Stream targets: p95 <10 ms first provider text → decoded local SSE, <50 ms gaps.
// No latency gates. A dispatch outside the observed tool window invalidates the
// workload, not its timing. A queued socket on stock still counts as overlap;
// the client cannot know when the server accepted it. See completedDuringMiss.
// Cold list = restarted host session, not a cold filesystem cache. Warm list =
// immediate repeat. List runs before any turns, on an unchanged fixture.
// Stream-with-miss submits the miss 45 ms after the first partial to exercise
// gaps; first-text latency precedes the miss. CPU is process-wide over IPC
// brackets, including the miss where present. Bytes are identity HTTP body bytes
// through the observed frame or EOF. Parent and child share the host's
// monotonic clock on Linux and Darwin. No UI or network model.
// For a separate child-only profile, set PROFILE_DIR to an existing directory.
// Supplemental only: N=1 node tools/bench-host.mjs stream-trace (no PROFILE_DIR).
// Admission = Pi's stored-submission publication callback, not the SQL commit
// instant. Watch text = just before the host's SSE listener runs, after live
// state reaches the watch; not the Pi mutation itself. SSE write = entry to
// ServerResponse.write, not socket flush. Client chunk = the async reader's
// chunk completing the text frame; decoded = JSON + delta applied, not paint.
// Publication may be observed after provider startup, so that split can be
// negative. Don't pool with primary samples.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { applyImmutable } from "@earendil-works/chord/delta";

const repeats = Number(process.env.N);
assert.ok(
	Number.isSafeInteger(repeats) && repeats > 0,
	"Set N to a positive trial count",
);
const [selector = "all", ...extra] = process.argv.slice(2);
const stageTrace = selector === "stream-trace";
assert.ok(
	!extra.length &&
		(stageTrace || ["all", "search", "stream", "list"].includes(selector)),
	"Usage: bench-host.mjs [search|stream|list|stream-trace]",
);
assert.ok(
	!stageTrace || !process.env.PROFILE_DIR,
	"Run stage tracing separately from profiling",
);
const selected = (name) =>
	selector === "all" || name === selector || (stageTrace && name === "stream");
const answer = "streaming ".repeat(128);
const finalReply = "Final reply";
const missReply = '{"hits":[],"nextBefore":null}';
const now = () => Number(process.hrtime.bigint()) / 1e6;

const home = await mkdtemp(join(tmpdir(), "tau-bench-host-"));
const child = fork(
	new URL("./bench-host-server.mjs", import.meta.url),
	[home],
	{
		execArgv: process.env.PROFILE_DIR
			? ["--cpu-prof", `--cpu-prof-dir=${resolve(process.env.PROFILE_DIR)}`]
			: [],
	},
);
const stopping = new AbortController();
const exited = new Promise((resolve) => {
	child.once("exit", (code, signal) => {
		stopping.abort(new Error(`benchmark child exited (${code ?? signal})`));
		resolve(code);
	});
	child.once("error", (error) => {
		stopping.abort(error);
		if (!child.pid) resolve(null);
	});
});
for (const signal of ["SIGINT", "SIGTERM"]) {
	process.once(signal, () => stopping.abort(new Error(signal)));
}
const agent = new http.Agent({ keepAlive: true });
const deadline = (ms) =>
	AbortSignal.any([stopping.signal, AbortSignal.timeout(ms)]);
let server;

async function control(command, timeoutMs = 30_000) {
	const pending = once(child, "message", { signal: deadline(timeoutMs) });
	if (command) {
		child.send(command, (error) => {
			if (error) stopping.abort(error);
		});
	}
	return (await pending)[0];
}

// onFrame returns true at the last frame needed by this probe. A client that
// sees a refusal, broken delta, or premature EOF cannot yield a latency sample.
async function request(call, body, onFrame, trace = false) {
	const payload = JSON.stringify({ project: server.project, ...body });
	const started = now();
	const req = http.request(`${server.url}/v1/${call}`, {
		method: "POST",
		agent,
		signal: deadline(15_000),
		headers: {
			Authorization: `Bearer ${server.token}`,
			"Content-Type": "application/json",
			"Accept-Encoding": "identity",
			...(trace && { "X-Tau-Bench-Stage": body.conversation }),
		},
	});
	const pending = once(req, "response");
	let res, sent;
	req.once("finish", () => {
		sent = now();
	});
	req.on("error", (error) => res?.destroy(error));
	req.end(payload);
	[res] = await pending;
	let first,
		text = "",
		bytes = 0,
		frames = 0,
		value;
	const reply = () => ({
		started,
		sent,
		first,
		complete: now(),
		bytes,
		frames,
		value,
	});
	try {
		assert.equal(res.statusCode, 200, `${call}: expected HTTP 200`);
		assert.equal(res.headers["content-encoding"], undefined);
		assert.ok(
			res.headers["content-type"]?.startsWith(
				onFrame ? "text/event-stream" : "application/json",
			),
		);
		res.setEncoding("utf8");
		for await (const chunk of res) {
			first ??= now();
			const received = trace ? now() : undefined;
			text += chunk;
			if (!onFrame) continue;
			for (
				let cut = text.indexOf("\n\n");
				cut >= 0;
				cut = text.indexOf("\n\n")
			) {
				const frame = text.slice(0, cut);
				text = text.slice(cut + 2);
				bytes += Buffer.byteLength(frame) + 2;
				if (frame.startsWith(":")) continue;
				assert.ok(frame.startsWith("data: "), "invalid SSE frame");
				const { ops } = JSON.parse(frame.slice(6));
				assert.ok(ops?.length, "stream ended without the requested view");
				if (frames === 0) assert.equal(ops[0][0], "r");
				value = applyImmutable(value, ops);
				if (onFrame(value, now(), ++frames, received)) return reply();
			}
		}
		assert.ok(
			!onFrame && res.complete && first !== undefined,
			`${call}: incomplete response`,
		);
		bytes = Buffer.byteLength(text);
		value = JSON.parse(text).result;
		assert.ok(value, `${call}: missing result`);
		return reply();
	} finally {
		res.destroy();
	}
}

const metrics = (r) => ({
	firstBodyMs: r.first - r.started,
	completeMs: r.complete - r.started,
	bytes: r.bytes,
});
const cpuMs = (before, after) =>
	(after.user - before.user + after.system - before.system) / 1000;
let round;
async function measure(work) {
	const before = await control("sample");
	const client = process.cpuUsage();
	const start = now();
	const value = await work();
	const wallMs = now() - start;
	const clientCpuMs = cpuMs(client, process.cpuUsage());
	const after = await control("sample");
	return {
		value,
		...after,
		cpu: { wallMs, clientCpuMs, serverCpuMs: cpuMs(before.cpu, after.cpu) },
	};
}

function report(scenario, fields) {
	if (round >= 0)
		console.log(JSON.stringify({ scenario, round: round + 1, ...fields }));
}

async function list() {
	const expected = new Set(server.conversations);
	for (const scenario of ["cold-list", "warm-list"]) {
		const { value: reply, cpu } = await measure(() =>
			request("conversations", { limit: expected.size + 1 }),
		);
		const { items, next } = reply.value;
		assert.equal(next, undefined);
		assert.equal(items.length, expected.size);
		assert.ok(
			items.every(
				({ state, model }) => state === "idle" && model === "faux/stream",
			),
		);
		assert.deepEqual(
			new Set(items.map(({ conversation }) => conversation)),
			expected,
		);
		report(scenario, { ...cpu, ...metrics(reply), items: items.length });
	}
}

async function create(model) {
	const {
		value: { conversation },
	} = await request("create", { model });
	assert.ok(Number.isSafeInteger(conversation) && conversation > 0);
	return conversation;
}

async function turn(conversation, expected, onFirstText) {
	const search = expected === finalReply;
	const ready = Promise.withResolvers();
	const partials = [];
	let partial = "",
		firstTextChunk,
		terminal;
	const stream = request(
		"open",
		{ conversation, initialEntryLimit: 0 },
		(view, at, frame, received) => {
			const live = view.docs["pi.live"];
			assert.equal(live?.runFailure, undefined, "run failed");
			if (frame === 1) {
				assert.equal(view.conversation.id, conversation);
				assert.deepEqual(view.entries, []);
				assert.equal(live?.run, undefined);
				ready.resolve();
				return false;
			}
			const text = live?.generation?.message?.content[0]?.text;
			if (!search && text && text !== partial) {
				assert.ok(
					text.startsWith(partial) && expected.startsWith(text),
					"partial is not a growing prefix",
				);
				partial = text;
				partials.push(at);
				if (partials.length === 1) {
					firstTextChunk = received;
					onFirstText?.(at);
				}
			}
			if (live?.run || view.entries.at(-1)?.kind !== "pi.assistant")
				return false;
			assert.equal(
				live?.generation,
				undefined,
				"terminal view still has a partial",
			);
			terminal = at;
			return true;
		},
		stageTrace && !search,
	);
	const input = (async () => {
		await Promise.race([ready.promise, stream]);
		return request("input", {
			conversation,
			requestId: "bench",
			text: search ? "Search the project." : "Stream a reply.",
		});
	})();
	const [reply, ack] = await Promise.all([stream, input]);
	assert.ok(ack.value.submission.id, "input was not admitted");
	const { entries } = reply.value;
	assert.equal(new Set(entries.map(({ id }) => id)).size, entries.length);
	assert.equal(entries.filter(({ kind }) => kind === "pi.user").length, 1);
	const assistants = entries.filter(({ kind }) => kind === "pi.assistant");
	assert.equal(assistants.length, search ? 2 : 1);
	const [final] = assistants.at(-1).model;
	assert.equal(final.stopReason, "stop");
	assert.deepEqual(final.content, [{ type: "text", text: expected }]);
	const results = entries.filter(({ kind }) => kind === "pi.tool-result");
	assert.equal(results.length, search ? 1 : 0);
	if (search) {
		const [tool] = results[0].model;
		assert.equal(tool.toolName, "memory_search");
		assert.equal(tool.isError, false);
		assert.deepEqual(tool.content, [{ type: "text", text: missReply }]);
	} else {
		assert.ok(partials.length >= 2, "stream had no measurable partial gap");
	}
	return {
		partials,
		firstTextChunk,
		terminal,
		started: ack.started,
		ackMs: ack.complete - ack.started,
		sseBytes: reply.bytes,
		sseFrames: reply.frames,
	};
}

function missMetrics(trace, turn) {
	assert.ok(trace?.done >= trace?.started && turn.terminal >= trace.done);
	return {
		toolMs: trace.done - trace.started,
		inputToToolMs: trace.started - turn.started,
		inputToTerminalMs: turn.terminal - turn.started,
		ackMs: turn.ackMs,
		sseBytes: turn.sseBytes,
		resultBytes: Buffer.byteLength(missReply),
	};
}

async function readDuringMiss(offsetMs) {
	const { missStarted } = await control();
	assert.ok(Number.isFinite(missStarted), "scheduled tool did not start");
	await wait(offsetMs, undefined, { signal: stopping.signal });
	const conversation = server.conversations[0];
	const [live, history] = await Promise.all([
		request("open", { conversation, initialEntryLimit: 0 }, () => true),
		request("history", {
			conversation,
			maxEntryId: server.latest[0].id,
			limit: 6,
		}),
	]);
	return { missStarted, live, history };
}

async function search() {
	const conversation = await create("faux/search");
	await control({ arm: { search: finalReply } });
	const offsetMs = 1 + (Math.max(round, 0) % 7) * 35;
	const {
		value: [{ missStarted, live, history }, background],
		cpu,
		miss,
	} = await measure(() =>
		Promise.all([readDuringMiss(offsetMs), turn(conversation, finalReply)]),
	);
	const view = live.value;
	assert.equal(view.conversation.id, server.conversations[0]);
	assert.equal(view.name, server.name);
	assert.equal(view.docs["pi.agent"].model.modelId, "stream");
	assert.deepEqual(view.entries, []);
	assert.equal(view.before, server.latest[0].id);
	assert.deepEqual(
		history.value.items.map(({ id, kind, data }) => ({ id, kind, data })),
		server.latest,
	);
	assert.ok(
		history.value.next && history.bytes >= 24_600 && history.bytes < 27_000,
	);
	assert.equal(miss.started, missStarted);
	const dispatch = (reply) => {
		assert.ok(
			reply.sent >= missStarted && reply.sent < miss.done,
			"foreground request was not dispatched during the scheduled miss",
		);
		return {
			...metrics(reply),
			sentAfterToolStartMs: reply.sent - missStarted,
			completedDuringMiss: reply.complete < miss.done,
		};
	};
	report("scheduled-search", {
		...cpu,
		offsetMs,
		live: dispatch(live),
		history: dispatch(history),
		miss: missMetrics(miss, background),
	});
}

async function streaming(loaded) {
	const conversation = await create("faux/stream");
	const searchConversation = loaded ? await create("faux/search") : undefined;
	await control({
		arm: {
			stream: answer,
			search: loaded ? finalReply : undefined,
			traceConversation: stageTrace ? conversation : undefined,
		},
	});
	const {
		value: [result, background],
		cpu,
		provider,
		miss,
		stages,
	} = await measure(() => {
		const visible = Promise.withResolvers();
		const text = turn(conversation, answer, visible.resolve);
		const search =
			loaded &&
			(async () => {
				await Promise.race([visible.promise, text]);
				await wait(45, undefined, { signal: stopping.signal });
				return turn(searchConversation, finalReply);
			})();
		return Promise.all([text, search]);
	});
	const { started, ackMs, terminal, partials, sseBytes, sseFrames } = result;
	const [first, ...rest] = partials;
	assert.equal(provider.chunks, 40, "scripted provider did not emit 40 chunks");
	assert.ok(
		provider.started >= started &&
			provider.firstEvent >= provider.started &&
			provider.firstText >= provider.firstEvent &&
			provider.done >= provider.firstText &&
			terminal >= provider.done &&
			first >= provider.firstText,
	);
	const gapsMs = rest.map((at, i) => at - partials[i]);
	let load;
	if (loaded) {
		assert.ok(
			miss.started >= first && miss.started < provider.done,
			"scheduled miss did not overlap ongoing provider output",
		);
		load = {
			...missMetrics(miss, background),
			startedAfterFirstSseTextMs: miss.started - first,
		};
	} else assert.equal(miss, undefined);
	if (stageTrace) {
		const { admissionPublished, watchText, firstWrite } = stages;
		assert.ok(Number.isFinite(admissionPublished), "missing input publication");
		assert.ok(
			watchText >= provider.firstText && firstWrite >= watchText,
			"missing or unordered watch text / SSE write",
		);
		assert.ok(first >= result.firstTextChunk, "missing client text chunk");
		return report("stream-stage-trace", {
			loaded,
			inputToAdmissionPublicationMs: admissionPublished - started,
			admissionPublicationToProviderMs: provider.started - admissionPublished,
			providerToFirstEventMs: provider.firstEvent - provider.started,
			firstEventToTextMs: provider.firstText - provider.firstEvent,
			firstTextToWatchMs: watchText - provider.firstText,
			watchToSseWriteMs: firstWrite - watchText,
			sseWriteToClientChunkMs: result.firstTextChunk - firstWrite,
			clientChunkToDecodedMs: first - result.firstTextChunk,
			firstTextToDecodedMs: first - provider.firstText,
		});
	}
	report(loaded ? "stream-with-miss" : "stream-plain", {
		...cpu,
		ackMs,
		inputToProviderMs: provider.started - started,
		providerToFirstEventMs: provider.firstEvent - provider.started,
		firstEventToTextMs: provider.firstText - provider.firstEvent,
		firstTextToSseMs: first - provider.firstText,
		inputToFirstTextSseMs: first - started,
		providerMs: provider.done - provider.started,
		providerEndToTerminalMs: terminal - provider.done,
		inputToTerminalMs: terminal - started,
		gapsMs,
		maxGapMs: Math.max(...gapsMs),
		partials: partials.length,
		sseBytes,
		sseFrames,
		miss: load,
	});
}

try {
	server = await control(undefined, 120_000);
	console.log(JSON.stringify({ scenario: "fixture", ...server.fixture }));
	for (round = -1; selected("list") && round < repeats; round++) {
		if (round >= 0) Object.assign(server, await control("restart"));
		await list();
	}
	for (round = -1; round < repeats && selector !== "list"; round++) {
		if (selected("search")) await search();
		if (selected("stream")) {
			for (const loaded of round % 2 === 0 ? [false, true] : [true, false])
				await streaming(loaded);
		}
	}
} finally {
	agent.destroy();
	if (child.connected) child.disconnect();
	const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
	await exited;
	clearTimeout(kill);
	await rm(home, { recursive: true, force: true });
}
assert.equal(await exited, 0, "benchmark child failed to shut down cleanly");
