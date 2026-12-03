import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	type ConversationId,
	defineDoc,
	type Tx,
} from "@earendil-works/pi-durable";
import {
	MAX_SNAPSHOT_BYTES,
	readSnapshot,
	saveSnapshot,
} from "../attachments.js";
import type { Annotation } from "./types.js";

export const SnapshotLocation = defineDoc<{ directory?: string }>({
	kind: "tau.attachment.location",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => false,
});

async function directory(tx: Tx) {
	const location = await tx.doc(SnapshotLocation);
	if (!location.directory)
		throw new Error("This store has no project attachment directory.");
	return location.directory;
}

export async function saveProjectSnapshot(
	tx: Tx,
	mimeType: string,
	bytes: Buffer,
) {
	return saveSnapshot(await directory(tx), mimeType, bytes);
}

export async function readProjectSnapshot(tx: Tx, id: string) {
	return readSnapshot(await directory(tx), id);
}

export async function saveWorkspaceSnapshot(
	tx: Tx,
	conversation: ConversationId,
	source: string,
	mimeType: string,
	remaining = MAX_SNAPSHOT_BYTES,
) {
	const cwd = (await tx.doc(AgentDoc, conversation)).cwd;
	if (!cwd) throw new Error("The conversation has no working directory.");
	if (
		path.isAbsolute(source) ||
		/^[a-z][a-z0-9+.-]*:/i.test(source) ||
		source.split("/").some((part) => part === ".." || part === "")
	)
		throw new Error("Use a relative workspace file.");
	const file = path.resolve(await realpath(cwd), source);
	// Darwin can refuse symlinks in every component at open. Linux exposes the
	// opened file's real path, so check the handle before reading any bytes.
	const noLinks =
		process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;
	const handle = await open(
		file,
		constants.O_RDONLY | constants.O_NONBLOCK | noLinks,
	);
	try {
		if (
			process.platform !== "darwin" &&
			(await realpath(`/proc/self/fd/${handle.fd}`)) !== file
		)
			throw new Error("A snapshot path cannot follow a symlink.");
		const stat = await handle.stat();
		if (
			!stat.isFile() ||
			stat.size <= 0 ||
			stat.size > Math.min(MAX_SNAPSHOT_BYTES, remaining)
		)
			throw new Error(
				"Expected a regular file within the snapshot byte limit.",
			);
		const chunks: Buffer[] = [];
		for await (const chunk of handle.createReadStream({
			end: stat.size - 1,
			autoClose: false,
		}))
			chunks.push(chunk);
		const bytes = Buffer.concat(chunks);
		return {
			id: await saveProjectSnapshot(tx, mimeType, bytes),
			size: bytes.length,
		};
	} finally {
		await handle.close();
	}
}

/** Text-only decisions keep their original input shape. A caption immediately precedes its image. */
export async function withAnnotationImages(
	tx: Tx,
	prompt: string,
	notes: readonly Annotation[],
) {
	const parts: (TextContent | ImageContent)[] = [
		{ type: "text", text: prompt },
	];
	for (const [index, note] of notes.entries()) {
		for (const { id, name } of note.attachments ?? []) {
			const image = await readProjectSnapshot(tx, id);
			parts.push(
				{
					type: "text",
					text: `Annotation ${index}: ${note.text}\nImage: ${name}`,
				},
				{
					type: "image",
					mimeType: image.mimeType,
					data: image.bytes.toString("base64"),
				},
			);
		}
	}
	return parts.length === 1 ? prompt : parts;
}
