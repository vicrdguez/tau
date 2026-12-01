import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type TestContext, test } from "node:test";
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
