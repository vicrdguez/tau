// Reference client for bench-projects.mjs, not an app client or SDK.
import assert from "node:assert/strict";
import http from "node:http";
import { applyImmutable } from "@earendil-works/chord/delta";
import { until } from "../core/dist/test/host/helpers.js";

export const replyText = "12345678".repeat(128);
export const recordText = (i) => `${i}`.padEnd(4100, "x");
const clock = () => Number(process.hrtime.bigint()) / 1e6;
const legacyWidth = 8; // per device, including fallback
const activityWidth = 1; // per device, to leave room for foreground requests
const detail = ([call]) => call === "conversations" || call === "faults";
const sorted = (keys) => [...keys].sort();

export function checkEntries(items, ids, compact) {
	assert.equal(items.length, 6);
	for (const [i, id] of ids.entries()) {
		const slot = items[i];
		if (compact) assert.equal(slot.type, "full");
		const entry = compact ? slot.entry : slot;
		assert.equal(entry.id, id);
		assert.equal(entry.kind, "bench.result");
		assert.ok(entry.data.text === recordText(i), "wrong selected record body");
	}
}

class Refused extends Error {
	constructor(call, status, refusal) {
		super(`${call}: HTTP ${status}${refusal ? ` ${refusal.code}` : ""}`);
		this.status = status;
		this.refusal = refusal;
	}
}

// Legacy open's union may add branch diagnostics; require the actual unknown-field
// diagnostic, not just a 400. The retry is intentionally not a general error path.
const missingCompact = (error) =>
	error instanceof Refused &&
	error.status === 400 &&
	error.refusal?.code === "bad_request" &&
	error.refusal.errors?.some(
		({ path, keyword }) =>
			path === "/entryView" && keyword === "additionalProperties",
	);

export class Client {
	constructor(url, token, rows, mode) {
		Object.assign(this, { url, token, rows, mode });
		this.calls = [];
		this.cache = new Map();
		this.inFlight = new Set();
		this.holds = new Map();
		this.streams = new Set();
		this.agent = new http.Agent({ maxSockets: Infinity, keepAlive: true });
	}

	request(call, body, frame) {
		this.calls.push([call, body.project]);
		const first = Promise.withResolvers();
		const req = http.request(`${this.url}/v1/${call}`, {
			method: "POST",
			agent: this.agent,
			headers: {
				Authorization: `Bearer ${this.token}`,
				"Content-Type": "application/json",
				"Accept-Encoding": "identity",
			},
		});
		let closed = false;
		let received = false;
		const timer = setTimeout(
			() => req.destroy(new Error(`${call}: response deadline`)),
			15_000,
		);
		const close = () => {
			closed = true;
			clearTimeout(timer);
			req.destroy();
			this.streams.delete(close);
		};
		const fail = (error) => {
			if (!received) first.reject(error);
			else if (!closed) {
				if (call === "projectActivity") this.snapshot = undefined;
				this.error ??= error;
			}
			close();
		};
		if (frame) this.streams.add(close);
		req.on("error", fail);
		req.on("response", async (res) => {
			try {
				let pending = "";
				let value;
				const streaming = frame && res.statusCode === 200;
				assert.ok(
					res.headers["content-type"]?.startsWith(
						streaming ? "text/event-stream" : "application/json",
					),
					`${call}: incorrect response media`,
				);
				res.setEncoding("utf8");
				for await (const chunk of res) {
					pending += chunk;
					if (!streaming) continue;
					for (
						let cut = pending.indexOf("\n\n");
						cut >= 0;
						cut = pending.indexOf("\n\n")
					) {
						const block = pending.slice(0, cut);
						pending = pending.slice(cut + 2);
						if (block.startsWith(":")) continue;
						assert.ok(block.startsWith("data: "), `${call}: invalid SSE frame`);
						const { ops, end } = JSON.parse(block.slice(6));
						assert.ok(
							!end && Array.isArray(ops),
							`${call}: stream ended or sent invalid ops`,
						);
						if (!received) {
							assert.equal(ops.length, 1);
							assert.equal(ops[0][0], "r");
						}
						value = applyImmutable(value, ops);
						frame(value, received ? ops : undefined);
						if (!received) {
							received = true;
							clearTimeout(timer);
							first.resolve(value);
						}
					}
				}
				if (streaming) throw new Error(`${call}: stream closed`);
				const reply = JSON.parse(pending);
				if (res.statusCode !== 200)
					throw new Refused(call, res.statusCode, reply.refused);
				assert.ok(reply.result && !frame, `${call}: missing result`);
				clearTimeout(timer);
				first.resolve(reply.result);
			} catch (error) {
				fail(error);
			}
		});
		req.end(JSON.stringify(body));
		if (
			call === "conversations" &&
			this.detailGate &&
			(this.detailGate.project === undefined ||
				body.project === this.detailGate.project)
		) {
			this.detailGate.finish();
		}
		return { first: first.promise, close };
	}
	call(name, body) {
		return this.request(name, body).first;
	}
	watch(name, body, frame = () => {}) {
		return this.request(name, body, frame);
	}
	check() {
		if (this.error) throw this.error;
	}
	mark() {
		return this.calls.length;
	}
	since(mark) {
		return this.calls.slice(mark);
	}
	detailsSince(mark) {
		return this.since(mark).filter(detail);
	}
	detailReads(project) {
		return this.detailsSince(0).filter(([, p]) => p === project);
	}
	detailStarted(project) {
		assert.equal(this.detailGate, undefined);
		const { promise, resolve, reject } = Promise.withResolvers();
		const finish = (error) => {
			clearTimeout(timer);
			this.detailGate = undefined;
			if (error) reject(error);
			else resolve(clock());
		};
		const timer = setTimeout(
			() => finish(new Error("first detail request deadline")),
			15_000,
		);
		this.detailGate = { project, finish };
		return promise;
	}
	stamp(project) {
		return this.snapshot?.stamps[project];
	}
	fresh(project) {
		const saved = this.cache.get(project);
		return Boolean(
			this.snapshot &&
				saved &&
				saved.epoch === this.snapshot.epoch &&
				saved.stamp === this.stamp(project),
		);
	}
	async changed(project, stamp) {
		await until("activity stamp changed", () => {
			this.check();
			return this.stamp(project) !== undefined && this.stamp(project) !== stamp;
		});
	}

	async foreground(target, ids, probe = false) {
		if (!probe && this.mode !== "activity") await this.directory;
		const began = clock();
		const compact = !probe && this.mode !== "legacy" && !this.oldOpen;
		let stream = this.watch("open", {
			...target,
			initialEntryLimit: compact ? 6 : 0,
			...(compact && { entryView: "compact" }),
		});
		const history = this.call("history", {
			...target,
			order: "ascending",
			limit: 6,
		}).then((result) => {
			checkEntries(result.items, ids, false);
			assert.equal(result.next, undefined);
			return clock() - began;
		});
		const opened = (async () => {
			let view;
			let inline = compact;
			try {
				view = await stream.first;
				assert.ok(
					!compact || this.mode !== "fallback",
					"expected compact refusal",
				);
			} catch (error) {
				if (!compact || this.mode !== "fallback" || !missingCompact(error))
					throw error;
				this.oldOpen = true;
				inline = false;
				stream = this.watch("open", { ...target, initialEntryLimit: 0 });
				view = await stream.first;
			}
			assert.equal(view.conversation.id, target.conversation);
			assert.equal(view.name, "Row 0");
			assert.equal(view.docs["pi.agent"].model.modelId, "a");
			if (inline) checkEntries(view.entries, ids, true);
			else assert.deepEqual(view.entries, []);
			assert.equal(view.before, inline ? undefined : ids.at(-1));
			return { inline, openMs: clock() - began };
		})();
		try {
			const [{ inline, openMs }, historyMs] = await Promise.all([
				opened,
				history,
			]);
			return {
				started: began,
				openMs,
				historyMs,
				selectedMs: inline ? openMs : Math.max(openMs, historyMs),
			};
		} finally {
			if (probe) stream.close();
		}
	}

	async timeline(project) {
		const view = await this.watch("timeline", { project }).first;
		assert.deepEqual(view.entries, [], "expected empty event log");
	}
	async connect() {
		const names = Object.keys(this.rows);
		const activity = this.mode === "activity";
		const probe = this.mode !== "legacy" && !this.oldActivity;
		this.directory = this.call("projects", {}).then(({ items }) => {
			assert.deepEqual(
				items.map((p) => p.project),
				names,
			);
		});
		const metadata = ["models", "extensions", "telemetry"].map(async (call) => {
			const { items } = await this.call(call, {});
			assert.ok(
				items.some((v) =>
					call === "models"
						? v.model === "faux/a"
						: call === "extensions"
							? v.name === "bench"
							: v.source === "tau",
				),
				`${call}: missing fixture metadata`,
			);
		});
		const inbox = this.watch("inbox", {}).first.then((value) => {
			assert.deepEqual(sorted(Object.keys(value)), names);
			for (const list of Object.values(value)) assert.deepEqual(list, {});
		});
		const hints =
			probe &&
			this.watch("projectActivity", {}, (value, ops) => {
				assert.equal(typeof value.epoch, "string");
				assert.ok(value.epoch.length);
				assert.deepEqual(sorted(Object.keys(value.stamps)), names);
				assert.ok(
					Object.values(value.stamps).every(
						(stamp) => typeof stamp === "string" && stamp.length,
					),
				);
				if (ops) {
					assert.equal(value.epoch, this.snapshot.epoch);
					for (const [op, path] of ops) {
						assert.equal(op, "s");
						assert.ok(
							path.length === 2 &&
								path[0] === "stamps" &&
								Object.hasOwn(this.rows, path[1]),
						);
					}
				}
				this.snapshot = value;
				this.pump();
			}).first.then(
				() => assert.ok(activity, "expected unsupported projectActivity"),
				(error) => {
					if (
						activity ||
						!(error instanceof Refused) ||
						error.status !== 404 ||
						error.refusal?.code !== "unknown_call"
					)
						throw error;
					assert.ok(
						["timeline", "conversations", "faults", "inbox"].every((name) =>
							error.refusal.calls?.includes(name),
						),
					);
					assert.ok(!error.refusal.calls.includes("projectActivity"));
					this.oldActivity = true;
				},
			);
		const global = Promise.all([
			this.directory,
			inbox,
			hints,
			...metadata,
		]).then(clock);
		const details = (async () => {
			await Promise.all([this.directory, hints]);
			if (activity) {
				this.discovered = true;
				this.pump();
				await this.timeline(names[0]);
				return clock();
			}
			const remaining = [...names];
			await Promise.all(
				Array.from(
					{ length: Math.min(legacyWidth, names.length) },
					async () => {
						while (remaining.length) {
							const project = remaining.shift();
							await this.timeline(project);
							await this.refresh(project);
							this.checkRows(project);
						}
					},
				),
			);
			return clock();
		})();
		const complete = await Promise.all([global, details]);
		if (activity) {
			complete.push(await this.ready());
			for (const project of names) this.checkRows(project);
		}
		this.check();
		return Math.max(...complete);
	}

	async pages(call, project) {
		const items = [];
		const seen = new Set();
		let cursor;
		do {
			const result = await this.call(call, {
				project,
				limit: 6,
				...(cursor && { cursor }),
			});
			assert.ok(Array.isArray(result.items));
			items.push(...result.items);
			cursor = result.next;
			if (cursor !== undefined) {
				assert.ok(
					typeof cursor === "string" && cursor.length && !seen.has(cursor),
					`${call}: invalid continuation`,
				);
				seen.add(cursor);
			}
			if (
				call === "conversations" &&
				seen.size === 1 &&
				this.holds.has(project)
			) {
				const hold = this.holds.get(project);
				this.holds.delete(project);
				await hold;
			}
		} while (cursor !== undefined);
		return items;
	}
	async refresh(project) {
		const epoch = this.snapshot?.epoch;
		const stamp = this.stamp(project);
		const rows = await this.pages("conversations", project);
		assert.deepEqual(await this.pages("faults", project), []);
		assert.deepEqual(
			sorted(rows.map((r) => r.conversation)),
			sorted(this.rows[project].map((r) => r.conversation)),
		);
		assert.ok(
			rows.every(
				(r) => r.model === "faux/a" && ["idle", "running"].includes(r.state),
			),
		);
		if (
			this.mode !== "activity" ||
			(this.snapshot?.epoch === epoch && this.stamp(project) === stamp)
		)
			this.cache.set(project, { epoch, stamp, rows });
	}
	pump() {
		if (!this.discovered || !this.snapshot || this.error) return;
		for (const project of Object.keys(this.rows)) {
			if (this.inFlight.size >= activityWidth) break;
			if (this.fresh(project) || this.inFlight.has(project)) continue;
			this.readyAt = undefined;
			this.inFlight.add(project);
			void this.refresh(project)
				.catch((error) => {
					// Fail the sample visibly, rather than publishing partial results or spinning on a refusal.
					this.error ??= error;
				})
				.finally(() => {
					this.inFlight.delete(project);
					this.pump();
				});
		}
		if (this.inFlight.size === 0 && !this.error) this.readyAt ??= clock();
	}
	async ready() {
		if (this.mode !== "activity") return;
		await until("all stamped results complete", () => {
			this.check();
			return this.readyAt !== undefined;
		});
		return this.readyAt;
	}
	checkRows(project) {
		assert.deepEqual(
			this.cache
				.get(project)
				?.rows.map(({ conversation, name }) => [conversation, name])
				.sort(),
			this.rows[project]
				.map(({ conversation, name }) => [conversation, name])
				.sort(),
		);
	}
	holdPage(project) {
		const open = Promise.withResolvers();
		assert.ok(!this.holds.has(project));
		this.holds.set(project, open.promise);
		return {
			reached: until("first project page", () => {
				this.check();
				return !this.holds.has(project);
			}),
			release: open.resolve,
		};
	}
	disconnect() {
		this.discovered = false;
		this.snapshot = undefined;
		this.readyAt = undefined;
		this.detailGate?.finish(
			new Error("disconnected before first detail request"),
		);
		for (const close of this.streams) close();
		this.agent.destroy();
	}
}
