import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";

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

export async function decodePng(data: string): Promise<Buffer | undefined> {
	const bytes = Buffer.from(data, "base64");
	if (bytes.toString("base64") !== data || !isStaticPng(bytes))
		return undefined;
	const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const decoded = await (await decoder).prepare(view, "image/png", {
		maxWidth: maxPixels,
		maxHeight: maxPixels,
		maxBytes: data.length,
	});
	return decoded === undefined ? undefined : bytes;
}

export async function saveAttachment(projectDirectory: string, bytes: Buffer) {
	const directory = path.join(projectDirectory, "attachments");
	const digest = createHash("sha256").update(bytes).digest("hex");
	const pending = path.join(directory, `.${randomUUID()}.tmp`);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	try {
		await writeFile(pending, bytes, { flag: "wx", mode: 0o400 });
		await link(pending, path.join(directory, `${digest}.png`)).catch(
			(error) => {
				if (error.code !== "EEXIST") throw error;
			},
		);
	} finally {
		await rm(pending, { force: true });
	}
}
