import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { Watch } from "@earendil-works/chord/watch";
import type { EndReason } from "../../src/host/devices.js";
import { pipe } from "../../src/host/streams.js";

class Reader extends EventEmitter {
	readonly frames: string[] = [];
	blocked = true;
	destroyed = false;
	writableEnded = false;
	writeHead() {}
	write(frame: string) {
		this.frames.push(frame);
		return !this.blocked;
	}
	end(frame: string) {
		this.writableEnded = true;
		this.frames.push(frame);
	}
	destroy() {
		this.destroyed = true;
	}
	get value() {
		let value: JsonValue = null;
		for (const frame of this.frames) {
			if (!frame.startsWith("data: ")) continue;
			const parsed: { ops?: Op[] } = JSON.parse(frame.slice(6));
			if (parsed.ops) value = applyImmutable(value, parsed.ops);
		}
		return value;
	}
}

function streaming() {
	const reader = new Reader();
	let watched = true;
	const watch = new Watch<JsonValue>(
		{ n: 0 },
		() => {
			watched = false;
		},
		(error) => assert.fail(String(error)),
	);
	let end: ((reason: EndReason) => void) | undefined;
	pipe(watch, reader as unknown as ServerResponse, (finish) => {
		end = finish;
		return () => {
			end = undefined;
		};
	});
	return {
		reader,
		watch,
		publish: (n: number) =>
			watch.advance(
				{
					kind: "value",
					value: { n },
					ops: [["s", ["n"], n]],
					retired: false,
				},
				context,
			),
		revoke: () => end?.("revoked"),
		assertDetached() {
			assert.equal(watched, false);
			assert.equal(end, undefined);
			assert.equal(reader.listenerCount("close"), 0);
			assert.equal(reader.listenerCount("drain"), 0);
		},
	};
}

test("a blocked initial frame folds updates without writing them or heartbeats before drain", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stream = streaming();
	const { reader, publish } = stream;
	try {
		publish(1);
		await setImmediate();
		publish(2);
		t.mock.timers.tick(15_000);
		await setImmediate();
		assert.equal(reader.frames.length, 1);
		assert.deepEqual(reader.value, { n: 0 });
		reader.blocked = false;
		reader.emit("drain");
		await setImmediate();
		assert.equal(reader.frames.length, 2);
		assert.deepEqual(reader.value, { n: 2 });
		t.mock.timers.tick(15_000);
		assert.equal(reader.frames.at(-1), ":\n\n");
	} finally {
		reader.emit("close");
	}
	stream.assertDetached();
});

test("repeated slow writes remove their listeners on drain, then close removes the pending wait", async () => {
	const stream = streaming();
	const { reader, publish } = stream;
	try {
		for (let n = 1; n <= 12; n++) {
			assert.equal(reader.listenerCount("drain"), 1);
			reader.emit("drain");
			await setImmediate();
			assert.equal(reader.listenerCount("drain"), 0);
			assert.equal(reader.listenerCount("close"), 1, `after drain ${n}`);
			publish(n);
			await setImmediate();
			assert.deepEqual(reader.value, { n });
		}
	} finally {
		reader.emit("close");
	}
	stream.assertDetached();
});

test("a watch failure call sends a terminal frame and stops the stream", async () => {
	const stream = streaming();
	try {
		stream.reader.emit("drain");
		stream.watch.fail(new Error("could not read the watch"), context);
		await setImmediate();
		stream.assertDetached();
		assert.equal(
			stream.reader.frames.at(-1),
			'data: {"end":{"reason":"failed"}}\n\n',
		);
	} finally {
		stream.reader.emit("close");
	}
});

for (const reason of ["revoked", "failed", "timeout"] as const) {
	test(`a blocked stream settles on ${reason} without waiting for socket close`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const stream = streaming();
		const { reader, watch } = stream;
		try {
			if (reason === "revoked") stream.revoke();
			else if (reason === "failed")
				watch.end({ kind: "failed", error: new Error("source failed") });
			else {
				t.mock.timers.tick(59_999);
				assert.equal(reader.destroyed, false);
				t.mock.timers.tick(1);
			}
			await setImmediate();
			stream.assertDetached();
			assert.deepEqual(
				reader.frames.slice(1),
				reason === "timeout"
					? []
					: [`data: ${JSON.stringify({ end: { reason } })}\n\n`],
			);
			assert.equal(reader.destroyed, reason === "timeout");
		} finally {
			reader.emit("close");
		}
	});
}
