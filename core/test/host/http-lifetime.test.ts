import assert from "node:assert/strict";
import { type IncomingMessage, Server, type ServerResponse } from "node:http";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { LiveDoc } from "@earendil-works/pi-durable";
import { calls } from "../../src/host/calls.js";
import { requestAdmin } from "../../src/host/index.js";
import { modules } from "./extensions.js";
import { type Running, start } from "./helpers.js";

/** Resolve on the server's close, not the client's earlier destroy. */
function observeResponses(t: TestContext, name: string) {
	const emit = Server.prototype.emit;
	let response: ServerResponse | undefined;
	let closed: Promise<void> | undefined;
	t.mock.method(
		Server.prototype,
		"emit",
		function (this: Server, event: string, ...args: unknown[]) {
			if (
				event === "request" &&
				(args[0] as IncomingMessage).url === `/v1/${name}`
			) {
				response = args[1] as ServerResponse;
				const close = deferred();
				response.once("close", close.resolve);
				closed = close.promise;
			}
			return Reflect.apply(emit, this, [event, ...args]);
		},
	);
	return () => {
		assert.ok(response && closed);
		return { response, closed };
	};
}

async function create(s: Running) {
	const reply = await s.call("create", { project: "p", model: "faux/a" });
	assert.equal(reply.status, 200, JSON.stringify(reply.body));
	return {
		project: "p",
		conversation: reply.body.result.conversation as number,
	};
}

test("HTTP stops watches that attach after disconnect or device revocation", {
	timeout: 5000,
}, async (t) => {
	const s = await start();
	const disconnected: ServerResponse[] = [];
	try {
		assert.equal(
			(await s.call("bind", { project: "p", workdir: s.home, extensions: [] }))
				.status,
			200,
		);
		const target = await create(s);
		const phone = await s.pair("phone");
		const observed = observeResponses(t, "open");
		const open = calls.open;
		assert.ok(open?.stream);
		const dispatch = open.dispatch;
		const active = new Set();
		const detached: string[] = [];
		let gate: ReturnType<typeof latch>;
		t.mock.method(
			open,
			"dispatch",
			async (...args: Parameters<typeof dispatch>) => {
				const current = gate;
				const opened = await dispatch(...args);
				assert.ok("result" in opened);
				active.add(opened.result);
				void opened.result.closed.then((end) => {
					active.delete(opened.result);
					detached.push(end.kind);
				});
				await current.hold();
				return opened;
			},
		);
		for (const action of [
			"normal",
			...Array<string>(5).fill("disconnect"),
			"revoke",
		]) {
			gate = latch();
			const client = s.watch(
				"open",
				{ ...target, initialEntryLimit: 0 },
				action === "revoke" ? phone : s.token,
			);
			try {
				await gate.entered.promise;
				const { closed, response } = observed();
				if (action === "normal") {
					gate.release.resolve();
					await client.until((w) => w.value !== undefined);
					client.close();
					await closed;
				} else if (action === "disconnect") {
					client.close();
					await closed;
					gate.release.resolve();
					await setImmediate();
					disconnected.push(response);
				} else {
					assert.deepEqual(
						await requestAdmin(s.home, { command: "revoke", device: "phone" }),
						{ done: true },
					);
					gate.release.resolve();
					await client.until((w) => w.closed);
					assert.equal(client.status, 401);
					assert.equal(client.refused?.refused?.code, "unauthorized");
				}
			} finally {
				gate.release.resolve();
				client.close();
			}
		}
		assert.equal(active.size, 0, "active watches after five early disconnects");
		assert.deepEqual(detached, Array<string>(7).fill("stopped"));
		assert.ok(disconnected.every((response) => !response.headersSent));
	} finally {
		// Release any leaked waits when testing the unfixed server.
		for (const response of disconnected) response.emit("close");
		await s.close();
	}
});

function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function latch() {
	const entered = deferred();
	const release = deferred();
	return {
		entered,
		release,
		hold: () => {
			entered.resolve();
			return release.promise;
		},
	};
}

test("HTTP disconnect does not cancel an accepted mutation", {
	timeout: 5000,
}, async (t) => {
	const s = await start();
	const gate = latch();
	try {
		assert.equal(
			(await s.call("bind", { project: "p", workdir: s.home, extensions: [] }))
				.status,
			200,
		);
		const target = await create(s);
		const observe = observeResponses(t, "rename");
		const call = calls.rename;
		assert.ok(call && !call.stream);
		const dispatch = call.dispatch;
		const finished = deferred();
		t.mock.method(
			call,
			"dispatch",
			async (...args: Parameters<typeof dispatch>) => {
				await gate.hold();
				try {
					return await dispatch(...args);
				} finally {
					finished.resolve();
				}
			},
		);
		const client = s.watch("rename", {
			...target,
			name: "Saved after disconnect",
		});
		await gate.entered.promise;
		client.close();
		await observe().closed;
		gate.release.resolve();
		await finished.promise;
		const list = await s.call("conversations", { project: "p" });
		assert.equal(list.body.result.items[0].name, "Saved after disconnect");
	} finally {
		gate.release.resolve();
		await s.close();
	}
});

for (const name of ["conversations", "faults"] as const) {
	test(`HTTP disconnect stops the ${name} walk at the next read boundary`, {
		timeout: 5000,
	}, async (t) => {
		const s = await start({ source: () => ({ modules, failures: [] }) });
		const gate = latch();
		const finished = deferred();
		try {
			assert.equal(
				(
					await s.call("bind", {
						project: "p",
						workdir: s.home,
						extensions: ["flow"],
					})
				).status,
				200,
			);
			await create(s);
			await create(s);
			const observe = observeResponses(t, name);
			const call = calls[name];
			assert.ok(call && !call.stream);
			const dispatch = call.dispatch;
			let reads = 0;
			async function afterRead() {
				if (++reads === 1) await gate.hold();
			}
			const hook = t.mock.method(
				call,
				"dispatch",
				async (...args: Parameters<typeof dispatch>) => {
					const harness = args[0].projects.get("p")?.store.harness;
					assert.ok(harness);
					const snapshot = harness.snapshot.bind(harness);
					const commit = harness.commit.bind(harness);
					if (name === "conversations") {
						t.mock.method(
							harness,
							"snapshot",
							async (...args: Parameters<typeof snapshot>) => {
								const result = await snapshot(...args);
								if (Object.is(args[0], LiveDoc)) await afterRead();
								return result;
							},
						);
					} else {
						t.mock.method(
							harness,
							"commit",
							async (...args: Parameters<typeof commit>) => {
								const result = await commit(...args);
								await afterRead();
								return result;
							},
						);
					}
					try {
						return await dispatch(...args);
					} finally {
						finished.resolve();
					}
				},
			);
			const client = s.watch(name, { project: "p" });
			await gate.entered.promise;
			const { closed, response } = observe();
			client.close();
			await closed;
			gate.release.resolve();
			await finished.promise;
			await setImmediate();
			assert.equal(reads, 1);
			assert.equal(response.headersSent, false);

			hook.mock.restore();
			const control = await s.call(name, { project: "p" });
			assert.equal(control.status, 200);
			assert.equal(
				control.body.result.items.length,
				name === "conversations" ? 2 : 0,
			);
			assert.ok(reads > 2, "the connected control scans beyond the first read");
		} finally {
			gate.release.resolve();
			await s.close();
		}
	});
}
