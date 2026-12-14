// Child fixture for bench-conversations.mjs. All benchmark reads use HTTP.
import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
} from "@earendil-works/pi-ai";
import { configure, defineExtension } from "@earendil-works/pi-durable";
import { setConversationName } from "../core/dist/src/store/index.js";
import { start } from "../core/dist/test/host/helpers.js";

const home = process.argv[2];
const disconnected = once(process, "disconnect");
const project = "bench";
const model = { provider: "faux", modelId: "a" };
const faux = fauxProvider({
	models: [{ id: model.modelId }],
	tokensPerSecond: 1000,
	tokenSize: { min: 8, max: 8 },
});
const models = createModels();
models.setProvider(faux.provider);

async function seed(tx, size, name) {
	const { id: conversation } = await tx.createConversation({
		ownership: { kind: "ownerless" },
	});
	await configure(tx, conversation, { model, cwd: home });
	await setConversationName(tx, conversation, name);
	const ids = [];
	for (let i = 0; i < 75; i++) {
		const entry = await tx.appendEntry(conversation, {
			kind: "bench.result",
			data: { text: "x".repeat(i === 74 ? size : 200) },
		});
		ids.push(entry.id);
	}
	return { conversation, ids, size, name };
}

let tail, history;
const fixture = {
	extension: defineExtension({ name: "bench" }),
	async entry(tx) {
		tail = await seed(tx, 20_000_000, "Attachment-sized tail");
		history = await seed(tx, 5_440_000, "Large history");
		return { model };
	},
};
let server;
try {
	server = await start({
		home,
		models: { faux, models },
		source: () => ({ modules: { bench: fixture }, failures: [] }),
	});
	async function call(name, body) {
		const { status, body: reply } = await server.call(name, {
			project,
			...body,
		});
		assert.equal(status, 200, `${name}: ${JSON.stringify(reply)}`);
		return reply.result;
	}
	await call("bind", { workdir: home, extensions: ["bench"] });
	await call("create", { workflow: "bench" });
	assert.ok(tail && history);
	assert.ok(
		(await stat(join(home, "projects", project, "store.sqlite"))).isFile(),
	);
	server = await server.restart();
	if (process.connected) {
		process.on("message", (message) => {
			if (message === "cpu") process.send(process.cpuUsage());
			if (message === "arm") {
				faux.setResponses([fauxAssistantMessage("streaming ".repeat(640))]);
				process.send(true);
			}
		});
		process.send({
			url: server.url,
			token: server.token,
			project,
			tail,
			history,
		});
	}
	await disconnected;
} finally {
	await server?.close();
	if (process.connected) process.disconnect();
}
