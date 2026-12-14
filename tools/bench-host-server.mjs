// Child for bench-host.mjs. Seeds only the parent's disposable home.
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { on } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	configure,
	defineExtension,
	defineTask,
	wrapTool,
} from "@earendil-works/pi-durable";
import { setConversationName } from "../core/dist/src/store/index.js";
import { start } from "../core/dist/test/host/helpers.js";

const home = process.argv[2];
assert.ok(home && process.send);
const commands = on(process, "message", { close: ["disconnect"] });
const now = () => Number(process.hrtime.bigint()) / 1e6;
const project = "bench";
const model = { provider: "faux", modelId: "stream" };
const faux = fauxProvider({
	models: ["stream", "search"].map((id) => ({ id })),
	tokensPerSecond: 800,
	tokenSize: { min: 8, max: 8 },
});
const models = createModels();
models.setProvider(faux.provider);

let provider, miss, notifyMissStart, stages;
const streamSimple = models.streamSimple.bind(models);
models.streamSimple = (model, ...args) => {
	const started = now();
	const output = streamSimple(model, ...args);
	if (model.id !== "stream") return output;
	assert.equal(provider, undefined, "unexpected extra streaming request");
	const trace = { started, chunks: 0 };
	provider = trace;
	const events = output[Symbol.asyncIterator]();
	output[Symbol.asyncIterator] = async function* () {
		for await (const event of events) {
			const at = now();
			trace.firstEvent ??= at;
			if (event.type === "text_delta" && event.delta.length > 0) {
				trace.firstText ??= at;
				trace.chunks++;
			}
			if (event.type === "done") trace.done = at;
			yield event;
		}
	};
	return output;
};

// Trace only the armed text turn. Neither the concurrent search watch nor the
// primary/profile runs get these taps. The taps retain only timestamps.
async function traceStream(conversation) {
	const trace = {};
	const {
		calls: { open },
	} = await import("../core/dist/src/host/calls.js");
	const dispatch = open.dispatch;
	open.dispatch = async function (host, device, body) {
		if (body?.project !== project || body.conversation !== conversation)
			return dispatch.call(this, host, device, body);
		open.dispatch = dispatch;
		const outcome = await dispatch.call(this, host, device, body);
		if (!("result" in outcome)) return outcome;
		const watch = outcome.result;
		const harness = host.projects.get(project).store.harness;
		const admission = harness.observeCommits({
			advance({ changes }) {
				if (
					changes.some(
						({ type, value }) =>
							type === "submission" &&
							value.type === "input" &&
							value.conversationId === conversation,
					)
				) {
					trace.admissionPublished = now();
					admission.detach();
				}
			},
			end() {},
		});
		void watch.closed.then(() => admission.detach());
		const start = watch.start;
		watch.start = function (listener) {
			return start.call(this, (call, context) => {
				if (
					trace.watchText === undefined &&
					call.kind === "value" &&
					call.ops.length > 0 &&
					call.value.docs["pi.live"]?.generation?.message?.content[0]?.text
				)
					trace.watchText = now();
				return listener(call, context);
			});
		};
		return outcome;
	};

	// Tag one response via Node's request diagnostic channel, not a prototype
	// patch or an assumption about which request reaches the server next.
	const requests = channel("http.server.request.start");
	const tap = ({ request, response }) => {
		if (
			request.url !== "/v1/open" ||
			request.headers["x-tau-bench-stage"] !== String(conversation)
		)
			return;
		requests.unsubscribe(tap);
		const write = response.write;
		response.write = function (chunk, ...args) {
			// Watch delivery is serial. Ignore the initial frame and heartbeats;
			// the next data write after the text notification is its SSE frame.
			if (trace.watchText !== undefined && chunk.startsWith("data: ")) {
				trace.firstWrite = now();
				response.write = write;
			}
			return write.call(this, chunk, ...args);
		};
	};
	requests.subscribe(tap);
	return trace;
}

// Observe the real scheduled tool at its execution boundary, without changing
// its arguments, result, scheduling, or the installed source.
const timing = defineExtension({
	name: "timing",
	wraps: [
		wrapTool({ name: "memory_search" }, (base) => ({
			...base,
			async execute(...args) {
				assert.equal(miss, undefined, "unexpected extra Memory call");
				const trace = { started: now() };
				miss = trace;
				if (notifyMissStart) process.send({ missStarted: trace.started });
				try {
					return await base.execute(...args);
				} finally {
					trace.done = now();
				}
			},
		})),
	],
});

const taskCount = 2287;
const task = defineTask({
	name: "bench.finished",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: (_, runtime, context) =>
			runtime.commit(
				() => ({
					status: "terminal",
					outcome: { status: "completed", result: null },
				}),
				context,
			),
	},
	abort: async () => {},
});

const toolResult = (prefix, index, size) => ({
	kind: "pi.tool-result",
	model: [
		{
			role: "toolResult",
			toolCallId: `${prefix}${index}`,
			toolName: "read",
			content: [{ type: "text", text: `${prefix}${index}`.padEnd(size, "z") }],
			isError: false,
			timestamp: 0,
		},
	],
});
const bulk = [
	...Array.from({ length: 12 }, (_, i) => toolResult("data", i, 8000)),
	...Array.from({ length: 90 }, (_, i) =>
		i % 2
			? toolResult("info", i, 12500)
			: {
					kind: "pi.assistant",
					model: [
						fauxAssistantMessage(`info${i}`.padEnd(5240, "z"), {
							timestamp: 0,
						}),
					],
				},
	),
];
const conversations = [];
const latest = [];
const name = "Six-entry history target";
const seed = {
	extension: defineExtension({ name: "seed", tasks: [task] }),
	async entry(tx) {
		for (let i = 0; i <= 456; i++) {
			const { id } = await tx.createConversation({
				ownership: { kind: "ownerless" },
			});
			await configure(tx, id, {
				model,
				cwd: home,
				instructions: `bench ${"example ".repeat(171)}`,
			});
			await setConversationName(
				tx,
				id,
				i === 0 ? name : `Synthetic conversation ${i}`,
			);
			conversations.push(id);
			if (i > 0) {
				for (const record of bulk) await tx.appendEntry(id, record);
				continue;
			}
			for (let j = 0; j < 110; j++) {
				const record = {
					kind: "bench.result",
					data: { text: `row:${j}`.padEnd(j < 104 ? 5600 : 4100, "x") },
				};
				const entry = await tx.appendEntry(id, record);
				if (j >= 104) latest.unshift({ id: entry.id, ...record });
			}
			const input = { padding: "bench".repeat(470) };
			for (let j = 0; j < taskCount; j++) {
				await tx.createTask(task, input, {
					conversationId: id,
					ownership: { kind: "conversation" },
					background: true,
				});
			}
		}
		return { model };
	},
};

let server;
try {
	server = await start({
		home,
		models: { models, faux },
		source: () => ({
			modules: { seed, timing: { extension: timing } },
			failures: [],
		}),
	});
	async function call(name, body) {
		const reply = await server.call(name, { project, ...body });
		assert.equal(reply.status, 200, `fixture ${name} failed`);
		assert.ok(reply.body.result, `fixture ${name} refused`);
		return reply.body.result;
	}
	await call("bind", { workdir: home, extensions: ["seed", "timing"] });
	const root = await call("create", { workflow: "seed" });
	conversations.push(root.conversation);

	const db = new DatabaseSync(join(home, "projects", project, "store.sqlite"), {
		readOnly: true,
	});
	let fixture;
	try {
		const count = db.prepare(
			"SELECT count(*) AS n FROM tasks WHERE status = 'terminal' AND kind = 'bench.finished'",
		);
		for (let i = 0; i < 1500 && count.get().n < taskCount; i++) await wait(20);
		assert.equal(count.get().n, taskCount, "fixture tasks did not finish");
		fixture = db
			.prepare(
				"SELECT count(*) AS entries, sum(octet_length(record)) AS storedBytes FROM entries",
			)
			.get();
		assert.equal(fixture.entries, 46_622);
		assert.ok(
			fixture.storedBytes >= 420_000_000 && fixture.storedBytes < 423_000_000,
		);
	} finally {
		db.close();
	}
	server = await server.restart();
	process.send({
		url: server.url,
		token: server.token,
		project,
		conversations,
		latest,
		name,
		fixture: { ...fixture, tasks: taskCount },
	});
	for await (const [command] of commands) {
		if (command === "restart") {
			server = await server.restart();
			process.send({ url: server.url });
		} else if (command === "sample") {
			process.send({ cpu: process.cpuUsage(), provider, miss, stages });
		} else {
			const { stream, search, traceConversation } = command.arm;
			provider = miss = undefined;
			notifyMissStart = Boolean(search && !stream);
			if (traceConversation !== undefined)
				stages = await traceStream(traceConversation);
			faux.setResponses([
				...(stream ? [fauxAssistantMessage(stream)] : []),
				...(search
					? [
							fauxAssistantMessage(
								[fauxToolCall("memory_search", { query: "notanyhit017462" })],
								{ stopReason: "toolUse" },
							),
							fauxAssistantMessage(search),
						]
					: []),
			]);
			process.send(true);
		}
	}
} finally {
	await server?.close();
	if (process.connected) process.disconnect();
}
