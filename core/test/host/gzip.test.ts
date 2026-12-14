import assert from "node:assert/strict";
import { type IncomingMessage, request } from "node:http";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { requestAdmin } from "../../src/host/index.js";
import { faux, type Running, start, until } from "./helpers.js";

const threshold = 8 * 1024;

function post(
	s: Running,
	call: string,
	input: object,
	encoding?: string,
	token: string | null = s.token,
): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		const req = request(
			`${s.url}/v1/${call}`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(token === null ? {} : { Authorization: `Bearer ${token}` }),
					...(encoding === undefined ? {} : { "Accept-Encoding": encoding }),
				},
			},
			resolve,
		);
		req.on("error", reject);
		req.end(JSON.stringify(input));
	});
}

async function wire(...args: Parameters<typeof post>) {
	const response = await post(...args);
	return {
		status: response.statusCode,
		headers: response.headers,
		body: await buffer(response),
	};
}

test("large model lists negotiate only explicitly accepted gzip", async (t) => {
	const ids = Array.from(
		{ length: 32 },
		(_, i) => `model-${i}-${"x".repeat(120)}`,
	);
	const s = await start({ models: faux(ids) });
	t.after(() => s.close());
	const identity = await wire(s, "models", {});
	assert.ok(identity.body.length >= threshold);
	assert.equal(
		JSON.parse(identity.body.toString()).result.items.length,
		ids.length,
	);
	for (const [encoding, gzip] of [
		[undefined, false],
		["gzip", true],
		[" br, GZip ; Q=0.001, *;q=0 ", true],
		["gzip;q=1.000", true],
		["gzip;q=0", false],
		["*;q=1, gzip;q=0.000", false],
		["gzip, gzip;q=0", false],
		["br, *", false],
		["x-gzip", false],
		["gzip;q=", false],
		["gzip;q=.5", false],
		["gzip;q=1.001", false],
		["gzip;q=0.0001", false],
		["gzip;q=0.5junk", false],
	] as const) {
		const reply =
			encoding === undefined ? identity : await wire(s, "models", {}, encoding);
		assert.equal(reply.status, 200, encoding);
		assert.equal(reply.headers.vary, "Accept-Encoding", encoding);
		assert.equal(reply.headers["content-type"], "application/json", encoding);
		assert.equal(reply.headers["cache-control"], "no-store", encoding);
		assert.equal(reply.headers["tau-protocol"], "1", encoding);
		assert.equal(
			reply.headers["content-encoding"],
			gzip ? "gzip" : undefined,
			encoding,
		);
		assert.deepEqual(
			gzip ? gunzipSync(reply.body) : reply.body,
			identity.body,
			encoding,
		);
	}

	const checkUnauthorized = async (token: string | null) => {
		const reply = await wire(s, "models", {}, "gzip", token);
		assert.equal(reply.status, 401);
		assert.equal(reply.headers["content-encoding"], undefined);
		assert.equal(reply.headers.vary, undefined);
		assert.equal(
			JSON.parse(reply.body.toString()).refused.code,
			"unauthorized",
		);
	};
	await checkUnauthorized(null);
	assert.deepEqual(
		await requestAdmin(s.home, { command: "revoke", device: "laptop" }),
		{
			done: true,
		},
	);
	await checkUnauthorized(s.token);
});

async function bind(s: Running) {
	assert.equal(
		(await s.call("bind", { project: "p", workdir: s.home, extensions: [] }))
			.status,
		200,
	);
}

async function create(s: Running) {
	const reply = await s.call("create", { project: "p", model: "faux/a" });
	assert.equal(reply.status, 200);
	return {
		project: "p",
		conversation: reply.body.result.conversation as number,
	};
}

test("conversations use the UTF-8 byte threshold and leave small pages and refusals alone", async (t) => {
	const s = await start();
	t.after(() => s.close());
	await bind(s);
	const name = "🧪".repeat(80);
	for (let i = 0; i < 24; i++) {
		const chat = await create(s);
		assert.equal((await s.call("rename", { ...chat, name })).status, 200);
	}
	const identity = await wire(s, "conversations", { project: "p" });
	assert.equal(identity.status, 200);
	assert.equal(identity.headers.vary, "Accept-Encoding");
	assert.ok(identity.body.length >= threshold);
	assert.ok(identity.body.toString().length < threshold);
	assert.equal(JSON.parse(identity.body.toString()).result.items.length, 24);
	const encoded = await wire(s, "conversations", { project: "p" }, "gzip");
	assert.equal(encoded.status, 200);
	assert.equal(encoded.headers["content-encoding"], "gzip");
	assert.equal(encoded.headers.vary, "Accept-Encoding");
	assert.deepEqual(gunzipSync(encoded.body), identity.body);

	const small = await wire(
		s,
		"conversations",
		{ project: "p", limit: 2 },
		"gzip",
	);
	assert.equal(small.status, 200);
	assert.ok(small.body.length < threshold);
	assert.equal(small.headers["content-encoding"], undefined);
	assert.equal(small.headers.vary, undefined);
	assert.equal(JSON.parse(small.body.toString()).result.items[0].name, name);
	const missing = await wire(
		s,
		"conversations",
		{ project: "missing" },
		"gzip",
	);
	assert.equal(missing.status, 404);
	assert.equal(missing.headers["content-encoding"], undefined);
	assert.equal(missing.headers.vary, undefined);
	assert.equal(
		JSON.parse(missing.body.toString()).refused.code,
		"unknown_project",
	);
});

test("large history and SSE stay uncompressed even when gzip is accepted", async (t) => {
	const s = await start();
	t.after(() => s.close());
	await bind(s);
	const chat = await create(s);
	s.faux.setResponses([fauxAssistantMessage("Done.")]);
	const text = "x".repeat(threshold);
	assert.equal(
		(await s.call("input", { ...chat, text, requestId: "large" })).status,
		200,
	);
	await until("the submitted text is in history", async () =>
		JSON.stringify((await s.call("history", chat)).body).includes(text),
	);

	const history = await wire(s, "history", chat, "gzip");
	assert.equal(history.status, 200);
	assert.equal(history.headers["content-encoding"], undefined);
	assert.equal(history.headers.vary, undefined);
	assert.ok(history.body.toString().includes(text));

	const stream = await post(s, "open", chat, "gzip");
	try {
		assert.equal(stream.statusCode, 200);
		assert.equal(stream.headers["content-type"], "text/event-stream");
		assert.equal(stream.headers["content-encoding"], undefined);
		assert.equal(stream.headers.vary, undefined);
		stream.setEncoding("utf8");
		let frame = "";
		for await (const chunk of stream) {
			frame += chunk;
			if (frame.includes("\n\n")) break;
		}
		assert.match(frame, /^data: /);
		assert.ok(frame.split("\n\n", 1)[0]?.includes(text));
	} finally {
		stream.destroy();
	}
});
