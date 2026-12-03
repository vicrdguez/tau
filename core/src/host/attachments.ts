import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { arr, obj, str } from "@earendil-works/pi-schema";
import {
	InvalidSnapshot,
	MAX_SNAPSHOT_BYTES,
	prepareSnapshot,
	readSnapshot,
	SNAPSHOT_ID,
	snapshotPath,
} from "../attachments.js";
import { type Outcome, refuse } from "./refusals.js";

export const snapshotId = str({ pattern: SNAPSHOT_ID.source });
const namePart = String.raw`(?!\.{1,2}(?:/|$))[^/\\\x00-\x1f\x7f-\x9f]+`;
export const attachmentRefs = arr(
	obj({
		id: snapshotId,
		name: str({ pattern: `^(?![a-zA-Z]:)${namePart}(?:/${namePart})*$` }),
	}),
	{ maxItems: 128 },
);

type Reference = { id: string; name: string };
type Block = ImageContent | TextContent;
const invalid = (path: string, message: string) =>
	refuse("bad_request", message, {
		errors: [{ path, keyword: "format", message }],
	});

export async function decodeUpload(
	mimeType: string,
	data: string,
	path: string,
): Promise<
	Outcome<{ publish: (directory: string) => Promise<string>; size: number }>
> {
	if (Buffer.byteLength(data, "base64") > MAX_SNAPSHOT_BYTES)
		return refuse("too_large", "A snapshot exceeds 16 MiB.");
	const bytes = Buffer.from(data, "base64");
	if (bytes.toString("base64") !== data)
		return invalid(path, "Expected canonical standard base64.");
	try {
		const publish = await prepareSnapshot(mimeType, bytes);
		return { result: { publish, size: bytes.length } };
	} catch (error) {
		if (error instanceof InvalidSnapshot) return invalid(path, error.message);
		throw error;
	}
}

export async function fetchSnapshot(
	directory: string,
	id: string,
	path: string,
): Promise<Outcome<{ mimeType: string; bytes: Buffer }>> {
	try {
		return { result: await readSnapshot(directory, id) };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return invalid(path, "This project has no such snapshot.");
		throw error;
	}
}

export async function namedBlocks(
	directory: string,
	refs: Reference[],
	inlineSize?: number,
): Promise<Outcome<Block[]>> {
	if (refs.length + Number(inlineSize !== undefined) > 128)
		return invalid("/attachments", "A submission accepts at most 128 files.");
	const blocks: Block[] = [];
	let size = inlineSize ?? 0;
	for (const [index, { id, name }] of refs.entries()) {
		const read = await fetchSnapshot(directory, id, `/attachments/${index}/id`);
		if ("refused" in read) return read;
		const { mimeType, bytes } = read.result;
		size += bytes.length;
		if (size > MAX_SNAPSHOT_BYTES)
			return refuse("too_large", "The attached files exceed 16 MiB in total.");
		const label = `Attachment: ${name}`;
		if (mimeType === "image/png") {
			blocks.push(
				{ type: "text", text: label },
				{ type: "image", mimeType, data: bytes.toString("base64") },
			);
		} else {
			const content =
				mimeType === "text/plain"
					? bytes.toString("utf8")
					: snapshotPath(directory, id);
			blocks.push({ type: "text", text: `${label}\n${content}` });
		}
	}
	return { result: blocks };
}
