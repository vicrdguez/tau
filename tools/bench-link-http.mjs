import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { applyImmutable } from "@earendil-works/chord/delta";

// Schedule data and FIN in wire order. Independent timers can fire out of order
// even when their nominal deadlines are ordered.
function forward(from, to, cap) {
	const queue = [];
	let tail = 0;
	let timer;
	function flush() {
		while (queue.length) {
			const { at, chunk } = queue[0];
			const wait = at - performance.now();
			if (wait > 0) {
				timer = setTimeout(flush, Math.ceil(wait));
				return;
			}
			queue.shift();
			if (chunk === null) to.end();
			else to.write(chunk);
		}
		timer = undefined;
	}
	function schedule(chunk) {
		tail = Math.max(tail, performance.now() + 20) + (chunk?.length ?? 0) / cap;
		queue.push({ at: tail, chunk });
		if (timer === undefined) flush();
	}
	from.setNoDelay(true);
	from.on("data", schedule);
	from.once("end", () => schedule(null));
	return () => {
		clearTimeout(timer);
		queue.length = 0;
	};
}

// Per-connection TCP relay: 20 ms each way, then serialize downstream HTTP bytes
// at 1250 bytes/ms. No shared bottleneck, TLS, loss, or delayed TCP handshake.
export async function shapedLink(upstream) {
	const connections = new Set();
	const proxy = net.createServer({ allowHalfOpen: true }, (down) => {
		const up = net.createConnection({
			host: "127.0.0.1",
			port: Number(new URL(upstream).port),
			allowHalfOpen: true,
		});
		const cancelUp = forward(down, up, Infinity);
		const cancelDown = forward(up, down, 1250);
		const close = () => {
			if (!connections.delete(close)) return;
			cancelUp();
			cancelDown();
			down.destroy();
			up.destroy();
		};
		connections.add(close);
		let closed = 0;
		for (const socket of [up, down]) {
			socket.once("error", close);
			socket.once("close", () => {
				// A clean close can still leave bytes and FIN queued for the peer.
				if (++closed === 2 || !socket.readableEnded || !socket.writableFinished)
					close();
			});
		}
	});
	proxy.listen(0, "127.0.0.1");
	await once(proxy, "listening");
	return {
		url: `http://127.0.0.1:${proxy.address().port}`,
		async close() {
			for (const close of connections) close();
			await new Promise((resolve) => proxy.close(resolve));
		},
	};
}

async function* frames(response) {
	response.setEncoding("utf8");
	let view;
	let pending = "";
	let searchFrom = 0;
	for await (const chunk of response) {
		pending += chunk;
		assert.ok(pending.length <= 4_000_000, "SSE frame too large for fixture");
		for (;;) {
			const cut = pending.indexOf("\n\n", searchFrom);
			if (cut < 0) break;
			const frame = pending.slice(0, cut + 2);
			pending = pending.slice(cut + 2);
			searchFrom = 0;
			if (frame.startsWith(":")) continue;
			assert.ok(frame.startsWith("data: "), "expected SSE data");
			const { end, ops } = JSON.parse(frame.slice(6));
			assert.ok(
				!end && ops?.length > 0,
				`stream ended: ${end?.reason ?? "invalid frame"}`,
			);
			if (view === undefined) assert.equal(ops[0][0], "r");
			view = applyImmutable(view, ops);
			yield { view, bytes: Buffer.byteLength(frame) };
		}
		searchFrom = Math.max(0, pending.length - 1);
	}
	throw new Error("unexpected SSE EOF");
}

export function client({ token, target }, url, deadline) {
	return {
		async read(call, query, authorized = true) {
			const request = http.request(`${url}/v1/${call}`, {
				method: "POST",
				agent: false,
				signal: deadline(15_000),
				headers: {
					...(authorized && { Authorization: `Bearer ${token}` }),
					"Content-Type": "application/json",
					"Accept-Encoding": "identity",
				},
			});
			let response;
			const incoming = once(request, "response");
			request.on("error", (error) => response?.destroy(error));
			request.end(JSON.stringify({ ...target, ...query }));
			[response] = await incoming;
			const status = response.statusCode;
			const stream = call === "open" && status === 200;
			const close = () => request.destroy();
			try {
				assert.equal(response.headers["content-encoding"], undefined);
				const media = stream ? "text/event-stream" : "application/json";
				assert.ok(response.headers["content-type"]?.startsWith(media));
				if (stream) {
					const events = frames(response);
					return {
						status,
						close,
						next: async () => (await events.next()).value,
					};
				}
				const chunks = [];
				let bytes = 0;
				for await (const chunk of response) {
					bytes += chunk.length;
					assert.ok(bytes <= 4_000_000, "reply too large for fixture");
					chunks.push(chunk);
				}
				assert.ok(response.complete && bytes);
				return {
					status,
					bytes,
					body: JSON.parse(Buffer.concat(chunks, bytes)),
				};
			} catch (error) {
				close();
				throw error;
			}
		},
	};
}
