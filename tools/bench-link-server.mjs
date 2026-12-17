// Disposable SQLite fixture and CPU sampler for bench-link.mjs.
import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { configure, defineExtension } from "@earendil-works/pi-durable";
import { int, obj, opt } from "@earendil-works/pi-schema";
import { calls } from "../core/dist/src/host/calls.js";
import { start } from "../core/dist/test/host/helpers.js";

const home = process.argv[2];
const disconnected = once(process, "disconnect");
const project = "bench";
const model = { provider: "faux", modelId: "a" };
let conversation;
const records = [];
let appended;
let serial = 0;
const bench = {
	extension: defineExtension({ name: "bench" }),
	async entry(tx) {
		({ id: conversation } = await tx.createConversation({
			ownership: { kind: "ownerless" },
		}));
		await configure(tx, conversation, { model, cwd: home });
		for (let i = 0; i < 60; i++) {
			// Same arrangement as the research heavy tail: newest assistant and
			// a later 1.4 MB tool result in one indivisible full SSE frame.
			const text = `fixture ${i} `.padEnd(i === 59 ? 1_400_000 : 1600, "x");
			const draft =
				i % 2 === 0
					? { kind: "pi.assistant", model: [fauxAssistantMessage(text)] }
					: {
							kind: "pi.tool-result",
							model: [
								{
									role: "toolResult",
									toolCallId: `tool-${i}`,
									toolName: "read",
									content: [{ type: "text", text }],
									isError: false,
									timestamp: Date.now(),
								},
							],
						};
			records.push(await tx.appendEntry(conversation, draft));
		}
		return { model };
	},
	// A fixture-only entry writer through the public transaction API. No raw SQL
	// or scripted generation; a patch is one commit and returns records via IPC.
	options: {
		schema: obj({ count: opt(int({ minimum: 1, maximum: 180 })) }),
		async get() {
			return {};
		},
		async set(tx, { count }) {
			const batch = [];
			for (let i = 0; i < count; i++) {
				const index = ++serial;
				const data =
					count === 180 && i === count - 1
						? { index, text: "x".repeat(70_000) }
						: { index };
				batch.push(
					await tx.appendEntry(conversation, { kind: "bench.note", data }),
				);
			}
			appended = batch;
		},
	},
};
let server;
try {
	server = await start({
		home,
		source: () => ({ modules: { bench }, failures: [] }),
	});
	async function call(name, body) {
		const reply = await server.call(name, { project, ...body });
		assert.equal(reply.status, 200, `${name}: ${reply.body.refused?.code}`);
		return reply.body.result;
	}
	await call("bind", { workdir: home, extensions: ["bench"] });
	await call("create", { workflow: "bench" });
	assert.ok(
		(await stat(join(home, "projects", project, "store.sqlite"))).isFile(),
	);
	server = await server.restart();
	async function append(count) {
		await call("setOptions", { extension: "bench", patch: { count } });
		assert.equal(appended.length, count);
		return appended;
	}
	let folded;
	const open = calls.open;
	const dispatch = open.dispatch;
	process.on("message", async (command) => {
		if (command === "cpu") process.send(process.cpuUsage());
		else if (command === "folded-records") process.send(folded);
		else if (command === "fold-next-open") {
			// Lifecycle only: hold one attached watch before HTTP starts it, so
			// both real commits are pending together without a timing race.
			open.dispatch = async (...args) => {
				open.dispatch = dispatch;
				const opened = await dispatch(...args);
				if ("result" in opened) {
					try {
						folded = [...(await append(1)), ...(await append(1))];
					} catch (error) {
						await opened.result.stop();
						throw error;
					}
				}
				return opened;
			};
			process.send(true);
		} else if (command.append) {
			process.send(await append(command.append));
		} else throw new Error("unknown benchmark control command");
	});
	process.send({
		url: server.url,
		token: server.token,
		target: { project, conversation },
		records,
	});
	await disconnected;
} finally {
	await server?.close();
	if (process.connected) process.disconnect();
}
