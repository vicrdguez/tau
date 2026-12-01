import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";

export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
export const SNAPSHOT_ID = /^[a-f0-9]{64}\.(png|txt|bin)$/;
const mimeTypes = {
	png: "image/png",
	txt: "text/plain",
	bin: "application/octet-stream",
} as const;

export class InvalidSnapshot extends Error {}

const signature = Buffer.from("89504e470d0a1a0a", "hex");
const maxPixels = 16 * 1024 * 1024;
const decoder = createNodePhotonImages();

function isStaticPng(bytes: Buffer): boolean {
	if (
		bytes.length < 33 ||
		!bytes.subarray(0, 8).equals(signature) ||
		bytes.readUInt32BE(8) !== 13 ||
		bytes.toString("latin1", 12, 16) !== "IHDR"
	)
		return false;
	const pixels = bytes.readUInt32BE(16) * bytes.readUInt32BE(20);
	if (pixels === 0 || pixels > maxPixels) return false;

	// Photon decodes the pixels but does not check the entire IEND chunk.
	for (let offset = 8; offset + 12 <= bytes.length; ) {
		const size = bytes.readUInt32BE(offset);
		const end = offset + 8 + size;
		if (end + 4 > bytes.length) return false;
		const type = bytes.toString("latin1", offset + 4, offset + 8);
		if (type === "acTL") return false;
		if (crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end))
			return false;
		if (type === "IEND") return size === 0 && end + 4 === bytes.length;
		offset = end + 4;
	}
	return false;
}

async function validPng(bytes: Buffer) {
	if (!isStaticPng(bytes)) return false;
	const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const decoded = await (await decoder).prepare(view, "image/png", {
		maxWidth: maxPixels,
		maxHeight: maxPixels,
		maxBytes: 4 * Math.ceil(bytes.length / 3),
	});
	return decoded !== undefined;
}

const digestOf = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

export function snapshotPath(directory: string, id: string): string {
	if (!SNAPSHOT_ID.test(id)) throw new InvalidSnapshot("Invalid snapshot ID.");
	return path.resolve(directory, "attachments", id);
}

function extensionOf(bytes: Buffer): keyof typeof mimeTypes {
	if (bytes.subarray(0, signature.length).equals(signature)) return "png";
	return isUtf8(bytes) && !bytes.includes(0) ? "txt" : "bin";
}

export async function prepareSnapshot(mimeType: string, bytes: Buffer) {
	if (bytes.length > MAX_SNAPSHOT_BYTES)
		throw new InvalidSnapshot("Snapshot exceeds 16 MiB.");
	const ext = extensionOf(bytes);
	if (mimeTypes[ext] !== mimeType)
		throw new InvalidSnapshot(
			"The snapshot bytes do not match the media type.",
		);
	if (ext === "png" && !(await validPng(bytes)))
		throw new InvalidSnapshot("Expected a static PNG within the pixel limit.");
	const id = `${digestOf(bytes)}.${ext}`;
	return (projectDirectory: string) => publish(projectDirectory, id, bytes);
}

async function publish(
	projectDirectory: string,
	id: string,
	bytes: Buffer,
): Promise<string> {
	const filename = snapshotPath(projectDirectory, id);
	const directory = path.dirname(filename);
	const pending = path.join(directory, `.${randomUUID()}.tmp`);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	try {
		await writeFile(pending, bytes, { flag: "wx", mode: 0o400 });
		await link(pending, filename).catch((error) => {
			if (error.code !== "EEXIST") throw error;
		});
	} finally {
		await rm(pending, { force: true });
	}
	return id;
}

export async function saveSnapshot(
	projectDirectory: string,
	mimeType: string,
	bytes: Buffer,
): Promise<string> {
	const publish = await prepareSnapshot(mimeType, bytes);
	return publish(projectDirectory);
}

export async function readSnapshot(
	directory: string,
	id: string,
): Promise<{ mimeType: string; bytes: Buffer }> {
	const filename = snapshotPath(directory, id);
	const bytes = await readFile(filename);
	const ext = extensionOf(bytes);
	if (bytes.length > MAX_SNAPSHOT_BYTES || `${digestOf(bytes)}.${ext}` !== id)
		throw new Error("Stored snapshot does not match its ID.");
	return { mimeType: mimeTypes[ext], bytes };
}
