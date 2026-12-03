import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { crc32 } from "node:zlib";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	type TranscriptContext,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { newHome, type Running, start, until } from "./helpers.js";

const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==";
const image = { mimeType: "image/png", data: png };
const text = "What colors are these pixels?";
const content = [
	{ type: "text", text },
	{ type: "image", ...image },
];

async function project(t: TestContext) {
	const home = await newHome();
	const workdir = path.join(home, "working-repo");
	const attachments = path.join(home, "projects", "p", "attachments");
	await mkdir(workdir);
	const faux = fauxProvider({
		models: [
			{ id: "text", input: ["text"] },
			{ id: "vision", input: ["text", "image"] },
		],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	let s = await start({ home, models: { faux, models } });
	t.after(async () => {
		await s.close();
		await rm(home, { recursive: true, force: true });
	});
	assert.equal(
		(await s.call("bind", { project: "p", workdir, extensions: [] })).status,
		200,
	);
	const created = await s.call("create", {
		project: "p",
		model: "faux/vision",
	});
	assert.equal(created.status, 200);
	const chat = {
		project: "p",
		conversation: created.body.result.conversation as number,
	};
	const input = { ...chat, text, image, requestId: "paste" };
	return {
		s,
		chat,
		input,
		attachments,
		workdir,
		restart: async () => {
			s = await s.restart();
			return s;
		},
	};
}

async function users(
	s: Running,
	chat: { project: string; conversation: number },
	token?: string,
) {
	const history = await s.call(
		"history",
		{ ...chat, order: "ascending" },
		token,
	);
	assert.equal(history.status, 200);
	return history.body.result.items.filter(
		(entry: EntryRecord) => entry.kind === "pi.user",
	) as EntryRecord[];
}

const idle = (s: Running) =>
	until(
		"the conversation is idle",
		async () =>
			(await s.call("conversations", { project: "p" })).body.result.items[0]
				.state === "idle",
	);

async function upload(s: Running, mimeType: string, bytes: Buffer) {
	const data = bytes.toString("base64");
	const reply = await s.call("putAttachment", { project: "p", mimeType, data });
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
	return reply.body.result.id as string;
}

function largePng() {
	const original = Buffer.from(png, "base64");
	const chunk = Buffer.alloc(1024 * 1024 + 12, 97);
	chunk.writeUInt32BE(chunk.length - 12, 0);
	chunk.write("tEXtcaption\0", 4, "latin1");
	chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
	return Buffer.concat([
		original.subarray(0, -12),
		chunk,
		original.subarray(-12),
	]);
}

test("an existing chat gets named snapshots in selection order and retries once after a model change", async (t) => {
	const { s, chat, attachments: directory, restart } = await project(t);
	const bytes = largePng();
	const figure = await upload(s, "image/png", bytes);
	assert.equal(
		figure,
		`${createHash("sha256").update(bytes).digest("hex")}.png`,
	);
	assert.equal(await upload(s, "image/png", bytes), figure);
	const notes = "Original draft.\n日本語\n";
	const doc = await upload(s, "text/plain", Buffer.from(notes));
	const binary = Buffer.from([0, 255, 0, 11]);
	const blob = await upload(s, "application/octet-stream", binary);
	const snap = {
		...chat,
		text,
		requestId: "selection",
		attachments: [
			{ id: figure, name: "ui/before.png" },
			{ id: doc, name: "notes.txt" },
			{ id: blob, name: "raw/file.dat" },
		],
	};
	let seen: UserMessage["content"] | undefined;
	s.faux.setResponses([
		({ messages }) => {
			seen = messages.findLast((m) => m.role === "user")?.content;
			return fauxAssistantMessage("Done.");
		},
	]);
	const first = await s.call("input", snap);
	assert.equal(first.status, 200, JSON.stringify(first.body));
	await idle(s);
	assert.ok(Array.isArray(seen));
	const parts = seen.map((p) => (p.type === "text" ? p.text : p));
	const imageIndex = parts.findIndex((p) => typeof p !== "string");
	assert.match(parts.slice(0, imageIndex).join("\n"), /ui\/before\.png/);
	assert.deepEqual(parts[imageIndex], {
		type: "image",
		mimeType: "image/png",
		data: bytes.toString("base64"),
	});
	const rest = parts.slice(imageIndex + 1).join("\n");
	assert.ok(rest.includes(notes) && rest.includes("notes.txt"));
	assert.ok(rest.indexOf("raw/file.dat") > rest.indexOf(notes));
	assert.ok(rest.includes(path.join(directory, blob)));
	assert.deepEqual(await readFile(path.join(directory, blob)), binary);
	const reopened = await restart();
	const phone = await reopened.pair("second");
	assert.deepEqual(
		(await reopened.call("getAttachment", { project: "p", id: figure }, phone))
			.body.result,
		{ mimeType: "image/png", data: bytes.toString("base64") },
	);
	assert.equal(
		(await reopened.call("setModel", { ...chat, model: "faux/text" })).status,
		200,
	);
	const retry = await reopened.call("input", snap);
	assert.equal(
		retry.body.result?.submission.id,
		first.body.result.submission.id,
	);
	assert.equal(
		(await reopened.call("input", { ...snap, requestId: "new" })).body.refused
			?.code,
		"image_unsupported",
	);
	assert.equal((await users(reopened, chat)).length, 1);
});

test("snapshot boundaries reject invalid content, names, absent or foreign files and oversized selections", async (t) => {
	const { s, chat, workdir } = await project(t);
	for (const [mimeType, data] of [
		["image/png", "YQ=="],
		["text/plain", "/w=="],
		["text/plain", "YR=="],
		["text/html", "YQ=="],
		["text/plain", "AA=="],
		["application/octet-stream", "YQ=="],
		["application/octet-stream", png],
	]) {
		assert.equal(
			(await s.call("putAttachment", { project: "p", mimeType, data })).status,
			400,
		);
	}
	const ref = {
		id: await upload(
			s,
			"application/octet-stream",
			Buffer.alloc(1024 * 1024 + 1, 255),
		),
		name: "folder/item",
	};
	const input = (attachments: unknown[]) =>
		s.call("input", { ...chat, text, requestId: "invalid", attachments });
	for (const name of [
		"",
		"a//b",
		"a/./b",
		"../front",
		"/host/file",
		"C:/file",
		"a\\b",
		"a\nb",
	]) {
		assert.equal((await input([{ ...ref, name }])).status, 400, name);
	}
	const other = path.join(workdir, "other");
	await mkdir(other);
	assert.equal(
		(await s.call("bind", { project: "other", workdir: other, extensions: [] }))
			.status,
		200,
	);
	assert.equal(
		(await s.call("getAttachment", { project: "other", id: ref.id })).status,
		400,
	);
	for (const id of [
		`../${ref.id}`,
		ref.id.toUpperCase(),
		`${"0".repeat(64)}.bin`,
	]) {
		assert.equal((await input([{ ...ref, id }])).status, 400);
	}
	assert.equal((await input(Array(129).fill(ref))).status, 400);
	assert.equal((await input(Array(16).fill(ref))).status, 413);
	assert.equal(
		(
			await s.call("putAttachment", {
				project: "p",
				mimeType: "application/octet-stream",
				data: Buffer.alloc(16 * 1024 * 1024 + 1).toString("base64"),
			})
		).status,
		413,
	);
	const over = { data: "A".repeat(24 * 1024 * 1024) };
	assert.equal((await s.call("putAttachment", over, "")).status, 401);
	assert.equal((await s.call("putAttachment", over)).status, 413);
	assert.deepEqual(await users(s, chat), []);
	assert.equal(s.faux.state.callCount, 0);
});

test("models lists imageInput only for models that accept images", async (t) => {
	const { s } = await project(t);
	const reply = await s.call("models", {});
	assert.equal(reply.status, 200);
	assert.deepEqual(reply.body.result.items, [
		{ model: "faux/text", name: "text" },
		{ model: "faux/vision", name: "vision", imageInput: true },
	]);
});

test("a pasted PNG reaches the model and a second paired device can reopen it after restart", async (t) => {
	const { s, chat, input, attachments, workdir, restart } = await project(t);
	const phone = await s.pair("phone");
	const received: UserMessage["content"][][] = [];
	const capture = ({ messages }: TranscriptContext) => {
		received.push(
			messages
				.filter((message) => message.role === "user")
				.map((message) => message.content),
		);
		return fauxAssistantMessage("Done.");
	};
	s.faux.setResponses([capture, capture]);

	const reply = await s.call("input", input);
	assert.equal(reply.status, 200);
	await idle(s);
	assert.deepEqual(received, [[content]]);
	const bytes = Buffer.from(png, "base64");
	const filename = `${createHash("sha256").update(bytes).digest("hex")}.png`;
	assert.deepEqual(await readdir(attachments), [filename]);
	assert.deepEqual(await readFile(path.join(attachments, filename)), bytes);
	assert.deepEqual(await readdir(workdir), []);

	const reopened = await restart();
	assert.equal(
		(await reopened.call("setModel", { ...chat, model: "faux/text" }, phone))
			.status,
		200,
	);
	const retry = await reopened.call("input", input);
	assert.equal(retry.status, 200);
	assert.equal(
		retry.body.result.submission.id,
		reply.body.result.submission.id,
	);
	assert.deepEqual(await readdir(attachments), [filename]);
	const entries = await users(reopened, chat, phone);
	assert.equal(entries.length, 1);
	assert.deepEqual(entries[0]?.model?.[0]?.content, content);
	const open = reopened.watch("open", chat, phone);
	try {
		await open.until((watch) => watch.value !== undefined);
		assert.deepEqual(
			open.value.entries.filter(
				(entry: EntryRecord) => entry.kind === "pi.user",
			),
			entries,
		);
	} finally {
		open.close();
	}
	assert.equal(
		(await reopened.call("setModel", { ...chat, model: "faux/vision" }, phone))
			.status,
		200,
	);
	const followUp = "What was the second color?";
	assert.equal(
		(
			await reopened.call(
				"input",
				{ ...chat, text: followUp, requestId: input.requestId },
				phone,
			)
		).status,
		200,
	);
	await idle(reopened);
	assert.deepEqual(received, [[content], [content, followUp]]);
});

test("image input uses the current model and does not fall back to text", async (t) => {
	const { s, chat, input, attachments } = await project(t);
	assert.equal(
		(await s.call("setModel", { ...chat, model: "faux/text" })).status,
		200,
	);
	const refused = await s.call("input", input);
	assert.equal(refused.status, 409);
	assert.equal(refused.body.refused?.code, "image_unsupported");
	assert.deepEqual(await users(s, chat), []);
	assert.equal(s.faux.state.callCount, 0);
	await assert.rejects(readdir(attachments), { code: "ENOENT" });
});

test("invalid PNG inputs do not create a submission or file and keep the HTTP limit", async (t) => {
	const { s, chat, input, attachments } = await project(t);
	for (const [name, invalid] of Object.entries({
		"non-PNG media type": { ...image, mimeType: "image/jpeg" },
		"client-supplied path": { ...image, path: "../file.png" },
		"noncanonical base64": { ...image, data: png.replace(/=+$/, "") },
		"invalid base64": { ...image, data: `!${png}` },
		"not PNG bytes": { ...image, data: "aGVsbG8=" },
		"truncated PNG": {
			...image,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJg",
		},
		"corrupt PNG pixels with valid chunk CRC": {
			...image,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAA0lEQVQBAgNTNxetAAAAAElFTkSuQmCC",
		},
	})) {
		const refused = await s.call("input", { ...input, image: invalid });
		assert.equal(refused.status, 400, name);
		assert.equal(refused.body.refused?.code, "bad_request", name);
		assert.ok(
			refused.body.refused?.errors.some((error: { path: string }) =>
				error.path.startsWith("/image"),
			),
			name,
		);
	}
	const tooLarge = await s.call("input", {
		...input,
		image: { ...image, data: "A".repeat(1024 * 1024) },
	});
	assert.equal(tooLarge.status, 413);
	assert.equal(tooLarge.body.refused?.code, "too_large");
	assert.deepEqual(await users(s, chat), []);
	assert.equal(s.faux.state.callCount, 0);
	await assert.rejects(readdir(attachments), { code: "ENOENT" });
});

test("idle rejection writes nothing and a file failure leaves the request ID retryable", async (t) => {
	const { s, chat, input, attachments } = await project(t);
	const rejected = await s.call("input", {
		...input,
		whenBusy: "steer",
		whenIdle: "reject",
	});
	assert.equal(rejected.body.refused?.code, "idle");
	await assert.rejects(readdir(attachments), { code: "ENOENT" });

	await writeFile(attachments, "not a directory");
	const failed = await s.call("input", input);
	assert.equal(failed.status, 500);
	assert.equal(failed.body.unknown?.code, "storage_failed");
	assert.deepEqual(await users(s, chat), []);
	assert.equal(s.faux.state.callCount, 0);
	await rm(attachments);
	s.faux.setResponses([fauxAssistantMessage("Done.")]);
	assert.equal((await s.call("input", input)).status, 200);
	await idle(s);
	assert.equal(s.faux.state.callCount, 1);
	assert.equal((await users(s, chat)).length, 1);
});

test("busy image inputs preserve their follow-up and steer submission modes", async (t) => {
	const { s, chat, input, attachments } = await project(t);
	let enter = () => {};
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	s.faux.setResponses([
		async () => {
			enter();
			await held;
			return fauxAssistantMessage("First answer.");
		},
		fauxAssistantMessage("Second answer."),
		fauxAssistantMessage("Third answer."),
	]);
	try {
		assert.equal(
			(
				await s.call("input", {
					...chat,
					text: "First turn.",
					requestId: "first",
				})
			).status,
			200,
		);
		await entered;
		for (const whenBusy of ["steer", "followUp"]) {
			const queued = await s.call("input", {
				...input,
				whenBusy,
				requestId: whenBusy,
			});
			assert.equal(queued.status, 200);
			assert.equal(queued.body.result.submission.status, "queued");
		}
		const open = s.watch("open", chat);
		try {
			await open.until((watch) => watch.value !== undefined);
			assert.deepEqual(
				open.value.docs["pi.inbox"].items.map(
					({ mode }: { mode: string }) => mode,
				),
				["steer", "followUp"],
			);
		} finally {
			open.close();
		}
		assert.equal((await readdir(attachments)).length, 1);
		release();
		await idle(s);
		assert.deepEqual(
			(await users(s, chat)).map((entry) => entry.model?.[0]?.content),
			["First turn.", content, content],
		);
	} finally {
		release();
	}
});
