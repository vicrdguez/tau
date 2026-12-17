// Synthetic file-backed host and counters for bench-projects.mjs. No external providers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { on } from "node:events";
import { readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai";
import {
	configure,
	defineExtension,
	Harness,
} from "@earendil-works/pi-durable";
import { setConversationName } from "../core/dist/src/store/index.js";
import { start, until } from "../core/dist/test/host/helpers.js";
import { recordText, replyText } from "./bench-projects-client.mjs";

assert.ok(process.send, "run bench-projects.mjs instead");
const [home, size, count] = process.argv.slice(2);
const root = join(realpathSync(home), "projects");
const clock = () => Number(process.hrtime.bigint()) / 1e6;
const model = { provider: "faux", modelId: "a" };
const faux = fauxProvider({
	models: [{ id: "a" }],
	tokenSize: { min: 8, max: 8 },
	tokensPerSecond: 200,
});
const models = createModels();
models.setProvider(faux.provider);
const firstPage = Promise.withResolvers();
faux.setResponses([
	async () => {
		await firstPage.promise;
		return fauxAssistantMessage(replyText);
	},
]);
// Failure before dispatch must still let the real host shut down.
process.once("disconnect", firstPage.resolve);
let firstTextAt;
const streamSimple = models.streamSimple.bind(models);
models.streamSimple = (...args) => {
	const stream = streamSimple(...args);
	const iter = stream[Symbol.asyncIterator]();
	stream[Symbol.asyncIterator] = async function* () {
		for await (const event of iter) {
			if (event.type === "text_delta" && event.delta) firstTextAt ??= clock();
			yield event;
		}
	};
	return stream;
};

const rows = {};
const ids = [];
let project;
const fixture = {
	extension: defineExtension({ name: "bench" }),
	async entry(tx) {
		for (let i = 0; i < 11; i++) {
			const { id: conversation } = await tx.createConversation({
				ownership: { kind: "ownerless" },
			});
			await configure(tx, conversation, { model, cwd: home });
			const name = `Row ${i}`;
			await setConversationName(tx, conversation, name);
			rows[project].push({ conversation, name });
			if (project === "p000" && i === 0)
				for (let j = 0; j < 6; j++) {
					const entry = await tx.appendEntry(conversation, {
						kind: "bench.result",
						data: { text: recordText(j) },
					});
					ids.push(entry.id);
				}
		}
		return { model };
	},
};

// Observe the existing Pi entry points; don't substitute fake handles or count
// SSE subscribers as underlying watches. Scope instrumentation to this child.
let commitObservers = 0;
let peakCommitObservers = 0;
let decisionWatches = 0;
let peakDecisionWatches = 0;
const open = Harness.open;
Harness.open = async function (...args) {
	const harness = await open.apply(this, args);
	const observe = harness.observeCommits;
	harness.observeCommits = function (observer) {
		let attached = true;
		const release = () => {
			if (attached) commitObservers--;
			attached = false;
		};
		const handle = observe.call(this, {
			advance: (...args) => observer.advance(...args),
			end: (...args) => {
				release();
				return observer.end(...args);
			},
		});
		commitObservers++;
		peakCommitObservers = Math.max(peakCommitObservers, commitObservers);
		return {
			detach: () => {
				handle.detach();
				release();
			},
		};
	};
	const watch = harness.watchDoc;
	harness.watchDoc = function (token, ...args) {
		const reply = watch.call(this, token, ...args);
		if (token.definition.kind !== "tau.decision.open") return reply;
		return reply.then((handle) => {
			if (!handle) return handle;
			decisionWatches++;
			peakDecisionWatches = Math.max(peakDecisionWatches, decisionWatches);
			void handle.closed.then(() => decisionWatches--);
			return handle;
		});
	};
	return harness;
};

let port,
	sockets = 0,
	peakSockets = 0,
	streams = 0,
	peakStreams = 0;
const requests = {};
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, ...args) {
	if (port && this.address()?.port === port) {
		if (event === "connection") {
			sockets++;
			peakSockets = Math.max(peakSockets, sockets);
			args[0].once("close", () => sockets--);
		} else if (event === "request") {
			const [req, res] = args;
			const call = req.url.slice(4);
			requests[call] = (requests[call] ?? 0) + 1;
			const writeHead = res.writeHead;
			res.writeHead = function (...args) {
				if (
					args[0] === 200 &&
					args[1]?.["Content-Type"] === "text/event-stream"
				) {
					streams++;
					peakStreams = Math.max(peakStreams, streams);
					res.once("close", () => streams--);
				}
				return writeHead.apply(this, args);
			};
		}
	}
	return emit.call(this, event, ...args);
};

function descriptors() {
	let paths;
	if (process.platform === "linux") {
		paths = readdirSync("/proc/self/fd").flatMap((fd) => {
			try {
				return [readlinkSync(`/proc/self/fd/${fd}`)];
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
				return [];
			}
		});
	} else {
		assert.equal(
			process.platform,
			"darwin",
			"descriptor probes require Linux or Darwin",
		);
		const records = execFileSync(
			"lsof",
			["-nP", "-a", "-p", String(process.pid), "-Ffn"],
			{ encoding: "utf8", timeout: 5000 },
		);
		paths = [...records.matchAll(/^f\d+\n(?:n(.*)\n)?/gm)].map(
			(m) => m[1] ?? "",
		);
	}
	return {
		total: paths.length,
		projects: paths.filter((path) => path.startsWith(`${root}/`)).length,
	};
}
function snapshot() {
	return {
		fd: descriptors(),
		rssBytes: process.memoryUsage.rss(),
		sockets,
		peakSockets,
		streams,
		peakStreams,
		decisionWatches,
		peakDecisionWatches,
		commitObservers,
		peakCommitObservers,
		requests,
	};
}

const commands = on(process, "message", { close: ["disconnect"] });
let server;
try {
	server = await start({
		home,
		models: { models, faux },
		source: () => ({ modules: { bench: fixture }, failures: [] }),
	});
	async function seed(call, body) {
		const { status, body: reply } = await server.call(call, {
			project,
			...body,
		});
		assert.equal(status, 200, `fixture ${call}`);
		return reply.result;
	}
	for (let i = 0; i < Number(size); i++) {
		project = `p${String(i).padStart(3, "0")}`;
		rows[project] = [];
		await seed("bind", { workdir: home, extensions: ["bench"] });
		const { conversation } = await seed("create", { workflow: "bench" });
		rows[project].push({ conversation });
		assert.ok(statSync(join(root, project, "store.sqlite")).isFile());
	}
	const tokens = [server.token];
	if (Number(count) === 2) tokens.push(await server.pair("second"));
	await server.close();
	peakDecisionWatches = peakCommitObservers = 0;
	const started = clock();
	server = await server.restart();
	const startupMs = clock() - started;
	assert.equal(server.server.skipped.length, 0);
	port = server.server.address.port;
	if (process.connected)
		process.send({
			url: server.url,
			tokens,
			rows,
			ids,
			startupMs,
			startup: snapshot(),
		});
	for await (const [command] of commands) {
		if (command === "release-text") {
			firstPage.resolve();
			process.send(true);
			continue;
		}
		if (command === "stop") {
			const started = clock();
			await server.close();
			process.send({
				shutdownMs: clock() - started,
				stopped: snapshot(),
			});
			break;
		}
		if (command === "drain")
			await until(
				"HTTP sockets and decision watches drained",
				() => !sockets && !streams && !decisionWatches,
			);
		if (typeof command?.expectedStreams === "number")
			await until(
				"transient streams drained",
				() => streams <= command.expectedStreams,
			);
		process.send({
			...snapshot(),
			...(typeof command === "object" && { firstTextAt }),
		});
	}
} finally {
	await server?.close();
	if (process.connected) process.disconnect();
}
