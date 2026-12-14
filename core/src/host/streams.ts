import type { ServerResponse } from "node:http";
import type { JsonValue } from "@earendil-works/chord/json";
import type { WatchHandle } from "@earendil-works/chord/watch";
import type { EndReason } from "./devices.js";

const HEARTBEAT = 15_000;
const DRAIN = 60_000;

/** Writes a watch as server-sent events: the value first, then its ops. The watch folds what lands while a write
 * waits to drain. `attach` registers the stream's end with its device. */
export function pipe(
	watch: WatchHandle<JsonValue>,
	response: ServerResponse,
	attach: (end: (reason: EndReason) => void) => () => void,
): void {
	let done = false;
	let heartbeat: ReturnType<typeof setTimeout> | undefined;
	let drain: Promise<void> | undefined;
	let settleDrain: (() => void) | undefined;
	const finish = (reason: EndReason | "cut" | "gone") => {
		if (done) return;
		done = true;
		detach();
		response.off("close", gone);
		clearTimeout(heartbeat);
		settleDrain?.();
		void watch.stop();
		if (reason === "cut") response.destroy();
		else if (reason !== "gone")
			response.end(`data: ${JSON.stringify({ end: { reason } })}\n\n`);
	};
	const gone = () => finish("gone");
	const failed = () => finish("failed");
	const detach = attach(finish);
	const write = async (chunk: string) => {
		// A heartbeat can fill the buffer too. No further writes until it drains.
		if (drain !== undefined) await drain;
		if (done) return;
		clearTimeout(heartbeat);
		if (!response.write(chunk)) {
			drain = new Promise<void>((resolve) => {
				const cut = setTimeout(() => finish("cut"), DRAIN);
				const settle = () => {
					clearTimeout(cut);
					response.off("drain", settle);
					settleDrain = undefined;
					resolve();
				};
				settleDrain = settle;
				response.once("drain", settle);
			});
			await drain;
			drain = undefined;
		}
		if (!done)
			heartbeat = setTimeout(
				() => void write(":\n\n").catch(failed),
				HEARTBEAT,
			);
	};
	const send = (frame: object) => write(`data: ${JSON.stringify(frame)}\n\n`);

	response.once("close", gone);
	response.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-store",
		"Tau-Protocol": "1",
	});
	void watch.closed.then((end) => {
		if (end.kind !== "stopped") failed();
	});
	const start = async () => {
		await send({ ops: [["r", watch.value]] });
		if (done) return;
		watch.start(async (call) => {
			if (call.kind === "failed") failed();
			else if (call.ops.length > 0) await send({ ops: call.ops });
		});
	};
	void start().catch(failed);
}
