// #30331 scale workload. Compile core/test helpers first (see bench-conversations.mjs).
// N=1 PROJECTS=4 CLIENTS=1 MODES=legacy,fallback node tools/bench-projects.mjs
// N=7 node tools/bench-projects.mjs > projects.jsonl  # integrated candidate
// Defaults: PROJECTS=4,32,128 CLIENTS=1,2 MODES=legacy,activity N=5.
// fallback requires an old server; activity requires both opt-ins. Legacy and
// fallback use the old calls with width eight per device, not the app's burst.
// Activity admits one background project refresh per device to favor foreground
// latency over complete readiness.
// Six-row list pages (both arms) force continuations. Each foreground sample
// includes a live-only open and full six-record history dispatched just after
// the first background list request. This also releases the scripted provider;
// firstTextDuringDiscovery records actual overlap, not an assertion. Dispatch
// overlap is not server overlap. Use the same selectors on each candidate.
// Timings are loopback through decode, not paint; warm SQLite files, separate
// host process per trial. Parent and child share the host's monotonic clock
// on Linux and Darwin. FD sampling (Linux /proc or Darwin lsof) is outside
// timed intervals. No latency gates.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { until } from "../core/dist/test/host/helpers.js";
import { Client, replyText } from "./bench-projects-client.mjs";

const select = (key, defaults, allowed = defaults) => {
	const values = (process.env[key] ?? defaults.join(",")).split(",");
	assert.ok(
		values.every((v) => allowed.includes(v)),
		`invalid ${key}`,
	);
	assert.equal(new Set(values).size, values.length, `duplicate ${key}`);
	return values;
};
const sizes = select("PROJECTS", ["4", "32", "128"]).map(Number);
const devices = select("CLIENTS", ["1", "2"]).map(Number);
const modes = select(
	"MODES",
	["legacy", "activity"],
	["legacy", "activity", "fallback"],
);
const n = Number(process.env.N ?? 5);
assert.ok(Number.isSafeInteger(n) && n > 0, "N must be a positive integer");
const stopping = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => stopping.abort(new Error(signal)));
const deadline = () =>
	AbortSignal.any([stopping.signal, AbortSignal.timeout(30_000)]);
const clock = () => Number(process.hrtime.bigint()) / 1e6;
const samples = (times) => times.slice(1).map((t, i) => t - times[i]);

async function trial(P, count, mode, row) {
	const home = await mkdtemp(join(tmpdir(), "tau-bench-projects-"));
	const child = fork(
		new URL("./bench-projects-server.mjs", import.meta.url),
		[home, P, count],
		{
			env: { PATH: process.env.PATH, HOME: home },
		},
	);
	const died = new AbortController();
	const exited = once(child, "exit");
	void exited.then(
		([code, signal]) =>
			died.abort(new Error(`server exited (${code ?? signal})`)),
		(error) => died.abort(error),
	);
	const control = async (command) => {
		const reply = once(child, "message", {
			signal: AbortSignal.any([deadline(), died.signal]),
		});
		if (command)
			child.send(command, (error) => {
				if (error) died.abort(error);
			});
		return (await reply)[0];
	};
	const clients = [];
	let phase = "setup";
	try {
		const { url, tokens, rows, ids, startupMs, startup } = await control();
		const names = Object.keys(rows);
		assert.equal(names.length, P);
		assert.ok(
			startup.fd.projects >= P,
			"descriptor probe missed the project stores",
		);
		const [selected, other] = names;
		const target = {
			project: selected,
			conversation: rows[selected][0].conversation,
		};
		const runner = new Client(url, tokens[0], rows, "legacy");
		clients.push(runner);
		const fleet = tokens.map((token) => new Client(url, token, rows, mode));
		clients.push(...fleet);
		const output = { startupMs, startup };
		row.output = output;

		phase = "discovery";
		// Keep the paced run outside the bound projects so it cannot muddy B's
		// isolated invalidation or continuously dirty the cold sweep.
		const { project, conversation } = await runner.call("serverChat", {});
		assert.equal(project, "@tau");
		const runTarget = { project, conversation };
		await runner.call("setModel", { ...runTarget, model: "faux/a" });
		const partials = [];
		let length = 0;
		let finished;
		const stream = runner.watch(
			"open",
			{ ...runTarget, initialEntryLimit: 0 },
			(view) => {
				const live = view.docs["pi.live"];
				assert.equal(live?.runFailure, undefined);
				const text = live?.generation?.message?.content[0]?.text ?? "";
				assert.ok(replyText.startsWith(text));
				if (text && text.length !== length) {
					assert.ok(text.length > length, "partial text went backwards");
					length = text.length;
					partials.push(clock());
				}
				if (partials.length && !live?.run) finished ??= clock();
			},
		);
		await stream.first;
		const inputAt = clock();
		assert.ok(
			(
				await runner.call("input", {
					...runTarget,
					text: "Bench reply",
					requestId: "bench",
				})
			).submission.id,
		);
		const began = clock();
		let released;
		const discovery = await Promise.all(
			fleet.map(async (c) => {
				const probe = c.detailStarted().then(async (at) => {
					released ??= control("release-text");
					const [, foreground] = await Promise.all([
						released,
						c.foreground(target, ids, true),
					]);
					return { firstDetailMs: at - began, ...foreground };
				});
				// Activity can open the known chat before discovery; controls need the directory.
				const direct =
					mode === "activity" ? c.foreground(target, ids) : undefined;
				const ready = c.connect();
				const selected = direct ?? c.foreground(target, ids);
				const [readyAt, { started, selectedMs, ...timing }, foreground] =
					await Promise.all([ready, selected, probe]);
				return {
					...timing,
					selectedMs: selectedMs + started - began,
					readyMs: readyAt - began,
					clientRequests: c.mark(),
					foreground,
				};
			}),
		);
		const readyAt = began + Math.max(...discovery.map((d) => d.readyMs));
		output.discovery = discovery;

		phase = "isolated-change";
		const activity = mode === "activity";
		const initial = fleet.map((c) => c.detailReads(other));
		const rename = async (name) => {
			await fleet[0].call("rename", {
				project: other,
				conversation: rows[other][0].conversation,
				name,
			});
		};
		const isolated = fleet.map((c) => c.mark());
		const old = fleet.map((c) => c.stamp(other));
		const changedAt = clock();
		const probes = Promise.all(
			fleet.map((c) =>
				c.detailStarted(other).then(() => c.foreground(target, ids, true)),
			),
		);
		const mutation = (async () => {
			await rename("Isolated");
			rows[other][0].name = "Isolated";
			return Promise.all(
				fleet.map(async (c, i) => {
					if (activity) await c.changed(other, old[i]);
					else await c.refresh(other);
					await c.ready();
					c.checkRows(other);
					return clock() - changedAt;
				}),
			);
		})();
		const [foreground, refreshMs] = await Promise.all([probes, mutation]);
		output.isolated = {
			foreground,
			refreshMs,
			detailRequests: initial.map((calls) => calls.length),
		};
		for (const [i, c] of fleet.entries()) {
			assert.deepEqual(c.detailsSince(isolated[i]), initial[i]);
		}

		phase = "idle";
		await until("completed scripted reply", () => {
			runner.check();
			return finished !== undefined;
		});
		assert.ok(partials.length >= 2, "script did not deliver a partial cadence");
		const { items } = await runner.call("history", { ...runTarget, limit: 1 });
		assert.equal(items[0]?.kind, "pi.assistant");
		assert.equal(items[0]?.model[0]?.content[0]?.text, replyText);
		runner.disconnect();
		const expectedStreams = count * (activity ? 4 : P + 2);
		const { firstTextAt, ...active } = await control({ expectedStreams });
		output.active = active;
		assert.equal(active.streams, expectedStreams);
		assert.ok(
			Number.isFinite(firstTextAt),
			"provider did not emit scripted text",
		);
		const intervals = (from, to) =>
			samples(partials).filter(
				(_, i) => partials[i + 1] >= from && partials[i] <= to,
			);
		const firstProviderOffsetMs = firstTextAt - began;
		const firstDetailMs = Math.min(
			...discovery.map((d) => d.foreground.firstDetailMs),
		);
		output.generation = {
			firstProviderOffsetMs,
			firstPartialOffsetMs: partials[0] - began,
			firstTextDuringDiscovery:
				firstProviderOffsetMs >= firstDetailMs && partials[0] <= readyAt,
			firstPartialMs: partials[0] - inputAt,
			firstProviderToPartialMs: partials[0] - firstTextAt,
			completedMs: finished - inputAt,
			partialOffsetsMs: partials.map((t) => t - began),
			gapsMs: samples(partials),
			discoveryGapsMs: intervals(began, readyAt),
			isolatedGapsMs: intervals(changedAt, changedAt + Math.max(...refreshMs)),
		};
		if (activity) {
			assert.equal(active.commitObservers, P);
			assert.equal(active.peakCommitObservers, P);
			assert.equal(active.decisionWatches, P);
			assert.equal(active.peakDecisionWatches, P);
		}
		const idle = fleet.map((c) => c.mark());
		await wait(150, undefined, { signal: stopping.signal });
		for (const [i, c] of fleet.entries()) {
			c.check();
			assert.deepEqual(c.since(idle[i]), [], "idle requests");
		}

		if (activity) {
			phase = "change-during-paging";
			const marks = fleet.map((c) => c.mark());
			const pages = fleet.map((c) => c.holdPage(other));
			await Promise.all([
				rename("During first pass"),
				...pages.map((p) => p.reached),
			]);
			const before = fleet.map((c) => c.stamp(other));
			for (const c of fleet)
				assert.ok(!c.fresh(other), "first page is not complete");
			await rename("During refresh");
			rows[other][0].name = "During refresh";
			await Promise.all(fleet.map((c, i) => c.changed(other, before[i])));
			for (const c of fleet)
				assert.ok(!c.fresh(other), "new stamp is not fresh");
			// Hold the follow-up too: completion of the obsolete pass must not publish.
			const followups = fleet.map((c) => c.holdPage(other));
			for (const page of pages) page.release();
			await Promise.all(followups.map((p) => p.reached));
			for (const c of fleet)
				assert.ok(!c.fresh(other), "obsolete pass published");
			for (const page of followups) page.release();
			await Promise.all(fleet.map((c) => c.ready()));
			fleet.forEach((c, i) => {
				c.checkRows(other);
				assert.deepEqual(c.detailsSince(marks[i]), [
					...initial[i],
					...initial[i],
				]);
			});
		}

		phase = "disconnects";
		output.drained = [];
		for (let cycle = 0; cycle <= 3; cycle++) {
			for (const c of fleet) c.disconnect();
			if (activity)
				for (const c of fleet) assert.ok(names.every((p) => !c.fresh(p)));
			const drained = await control("drain");
			assert.equal(drained.commitObservers, startup.commitObservers);
			output.drained.push(drained);
			assert.deepEqual(
				drained.fd,
				startup.fd,
				"descriptors did not return to the startup count",
			);
			if (cycle === 3) break;
			const marks = fleet.map((c) => c.mark());
			await Promise.all(
				fleet.flatMap((c) => [c.connect(), c.foreground(target, ids)]),
			);
			if (activity)
				fleet.forEach((c, i) => {
					assert.deepEqual(
						c.detailsSince(marks[i]),
						[],
						"matching stamps rescanned",
					);
					assert.equal(
						c.since(marks[i]).filter(([call]) => call === "timeline").length,
						1,
					);
				});
		}
		phase = "shutdown";
		const { shutdownMs, stopped } = await control("stop");
		assert.equal(stopped.commitObservers, 0);
		assert.equal(stopped.fd.projects, 0);
		if (activity) {
			assert.equal(stopped.peakCommitObservers, P);
			assert.equal(stopped.peakDecisionWatches, P);
		}
		assert.equal((await exited)[0], 0);
		Object.assign(output, { shutdownMs, stopped });
	} catch (error) {
		row.failedPhase = phase;
		throw error;
	} finally {
		for (const c of clients) c.disconnect();
		if (child.connected) child.disconnect();
		const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
		await exited.catch(() => {});
		clearTimeout(kill);
		await rm(home, { recursive: true, force: true });
	}
}

for (let round = 1; round <= n; round++) {
	for (const P of sizes)
		for (const clients of devices) {
			for (const mode of round % 2 ? modes : [...modes].reverse()) {
				const row = { round, projects: P, clients, mode };
				try {
					await trial(P, clients, mode, row);
					console.log(JSON.stringify(row));
				} catch (error) {
					// Do not dump requests, auth headers or response bodies on failure.
					console.log(JSON.stringify({ ...row, failure: error.message }));
					process.exitCode = 1;
					if (stopping.signal.aborted) break;
				}
			}
			if (stopping.signal.aborted) break;
		}
	if (stopping.signal.aborted) break;
}
