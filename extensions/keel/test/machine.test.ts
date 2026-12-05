import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecisionId } from "tau";
import type { ConversationId, EntryId } from "tau/durable";
import {
	type Action,
	type Event,
	type MergeResult,
	settled,
	step,
} from "../src/machine.ts";
import type { BranchName, Sha, Worker } from "../src/repo/index.ts";
import {
	type AskKey,
	type Build,
	bound,
	type Delivery,
	type Role,
	toolRoles,
	type Work,
	WorkDoc,
} from "../src/work.ts";

const doc = 10 as EntryId,
	next = 11 as EntryId,
	coordinator = 2 as ConversationId,
	verifier = 3 as ConversationId;
const sha = "base" as Sha,
	candidate = "candidate" as Sha,
	itemHead = "item" as Sha,
	branch = "build" as BranchName;
const tree: Worker = {
	kind: "worktree",
	key: "worker",
	path: "/worker",
	branch,
	from: branch,
	base: sha,
};
const checks = [{ id: "check", argv: ["check"], timeoutMs: 1 }];
const build: Build = {
	repo: {
		root: "/repo",
		commonDir: "/repo/.git",
		base: branch,
		trunk: branch,
		baseHead: sha,
		trunkHead: sha,
	},
	branch,
	trunk: sha,
	checks,
	head: sha,
	receipts: null,
	coordinator,
	workers: {},
	merging: null,
	queue: [],
	takeTrunk: null,
};
const fresh = () => WorkDoc.definition.initial();
const stamp = 7,
	facts = { now: 99, maxWorkers: 2, stamp };
const ground = {
	kind: "ground",
	stamp,
	name: "Feature",
	playbook: "feature",
	route: "precedent",
} as const;
const reference = {
	...ground,
	route: "reference",
	reference: "entry:1/2",
} as const;
const ambiguous = {
	...ground,
	route: "ambiguous",
	readings: ["First", "Second"],
} as const;
const propose = { kind: "propose", stamp, document: doc } as const;
const arena = {
	kind: "arena",
	stamp,
	question: "How?",
	rubric: "Cost",
} as const;
const finish = { kind: "finish", stamp } as const;
const assign = { kind: "assign", stamp, task: doc } as const;
const merge = { kind: "merge", stamp, worker: "w1" } as const;
const routed = {
	kind: "routed",
	stamp,
	action: "build",
	item: 2,
	filedByCoordinator: false,
} as const;
const landed = { sha: candidate, from: sha, changed: true };
const pass = { kind: "verified", run: 4, outcome: "pass", text: "ok" } as const;
const merged = {
	kind: "merged",
	sha: candidate,
	workerHead: itemHead,
	reports: [{ id: "check", code: 0, tail: "ok" }],
	verdict: "ok",
} as const;
const accepted = (w: Work, e: Event) => {
	const r = step(w, e, facts);
	assert.ok(!("refused" in r), JSON.stringify(r));
	return r;
};
const refused = (w: Work, e: Event) =>
	assert.ok("refused" in step(w, e, facts), e.kind);
const ignored = (w: Work, e: Event) =>
	assert.deepEqual(accepted(w, e), { work: w, actions: [] });
const answer = (
	w: Work,
	key: AskKey,
	choice: string,
	decision = w.asked[key]!,
) => accepted(w, { kind: "answered", key, decision, choice });
const ask = (actions: readonly Action[], key: AskKey) => {
	const a = actions.find((a) => a.do === "ask" && a.key === key);
	assert.ok(a?.do === "ask");
	return a;
};
const starts = (actions: readonly Action[]) =>
	actions.filter((a) => a.do === "start").map((a) => a.procedure.kind);
const after = (w: Work, ...events: Event[]) =>
	events.reduce((w, e) => accepted(w, e).work, w);
const withBuild = (delivery: Delivery = { at: "build", build }): Work => ({
	...fresh(),
	seq: 10,
	delivery,
	design: {
		...fresh().design,
		route: { route: "precedent" },
		bindings: [
			{ route: "precedent", decision: "desk#1", document: doc, at: 1 },
		],
	},
});
const atVerify = (): Delivery => ({ at: "verify", build, run: 4, verifier });
const atLand = (step: "queued" | "landing" | "cas"): Delivery => ({
	at: "land",
	step,
	run: 4,
	verifier,
	returning: false,
	build,
});
const review = (w: Work) => ({
	...after(w, ground, propose),
	asked: { design: "desk#3" as DecisionId },
});

test("Ground chooses a route before a proposal can bind", () => {
	const w = fresh();
	refused(w, propose);
	for (const e of [
		{ ...reference, reference: " " },
		{ ...ground, route: "reference" },
		{ ...ambiguous, readings: ["a", " a "] },
		{ ...ambiguous, readings: [" ", "b"] },
		{ ...ground, route: "ambiguous" },
	] satisfies Event[])
		refused(w, e);
	const reading = accepted(w, ambiguous);
	assert.deepEqual(ask(reading.actions, "reading").choices, [
		"first",
		"second",
		"decline",
	]);
	for (const e of [propose, ground, arena]) refused(reading.work, e);
	const picked = answer(
		{ ...reading.work, asked: { reading: "desk#1" } },
		"reading",
		"second",
	);
	refused(picked.work, propose);
	assert.ok(picked.actions.some((a) => a.do === "tell" && a.to === "designer"));
	const first = accepted(after(w, reference), propose);
	assert.deepEqual(bound(first.work.design), {
		route: "reference",
		reference: reference.reference,
		document: doc,
		decision: null,
		at: 99,
	});
	assert.ok(!first.actions.some((a) => a.do === "ask"));
	assert.equal(first.work.delivery.at, "starting");
	assert.ok(
		first.actions.some(
			(a) => a.do === "slot" && a.op === "join" && a.use === "init-trunk",
		),
	);
});
test("only the current owner round binds, including after revise or supersession", () => {
	const first = accepted(after(fresh(), ground), propose);
	assert.deepEqual(ask(first.actions, "design").choices, [
		"approve",
		"revise",
		"decline",
	]);
	const w = { ...first.work, asked: { design: "desk#2" as DecisionId } };
	for (const e of [ground, arena]) refused(w, e);
	const revised = answer(w, "design", "revise").work;
	refused(revised, reference);
	const decline = answer(w, "design", "decline");
	assert.deepEqual(decline.work.delivery.at, "closed");
	if (decline.work.delivery.at === "closed")
		assert.equal(decline.work.delivery.outcome, "declined");
	const replacement = accepted(w, { ...propose, document: next });
	ask(replacement.actions, "design");
	const current = {
		...replacement.work,
		asked: { design: "desk#4" as DecisionId },
	};
	ignored(current, {
		kind: "answered",
		key: "design",
		decision: "desk#2",
		choice: "approve",
	});
	const ok = answer(current, "design", "approve");
	assert.equal(bound(ok.work.design)?.document, next);
	assert.equal(bound(ok.work.design)?.decision, "desk#4");
	ignored(ok.work, {
		kind: "answered",
		key: "design",
		decision: "desk#4",
		choice: "approve",
	});
	const change = review(withBuild());
	const declined = answer(change, "design", "decline");
	assert.deepEqual(bound(declined.work.design), bound(withBuild().design));
	assert.equal(declined.work.delivery.at, "build");
	accepted(declined.work, reference);
});
test("the first proposal after an arena waits for its own challenge", () => {
	refused(fresh(), arena);
	refused(after(fresh(), reference), arena);
	const running = after(fresh(), ground, arena);
	const n = running.design.arena!.n;
	for (const e of [arena, propose, ground]) refused(running, e);
	const done = {
		kind: "arena_done",
		n,
		entry: doc,
		result: {
			question: "How?",
			rubric: "Cost",
			attempts: [
				{
					seat: "seat_1",
					model: "p/1",
					conversation: coordinator,
					label: "A",
					answer: "A",
					error: null,
				},
			],
			judgement: { report: "A", base: "A", scores: { A: 4 } },
			judgeFailure: null,
		},
	} satisfies Event;
	ignored(running, { ...done, n: n + 1 });
	const challenge = accepted(after(running, done), propose);
	assert.deepEqual(starts(challenge.actions), ["challenge"]);
	for (const e of [propose, arena, ground]) refused(challenge.work, e);
	const report = { kind: "challenged", n, report: "Check X" } as const;
	ignored(challenge.work, { ...report, n: n + 1 });
	const reviewed = accepted(challenge.work, report);
	const basis = ask(reviewed.actions, "design").basis;
	assert.ok(basis.kind === "design" && basis.report === report.report);
	const revised = answer(
		{ ...reviewed.work, asked: { design: "desk#2" } },
		"design",
		"revise",
	).work;
	ask(accepted(revised, propose).actions, "design");
});
test("role permissions, input stamps and the owner's unpark decision", () => {
	const open: Role[] = ["designer", "coordinator", "worker", "verifier"];
	assert.deepEqual(toolRoles.ask, ["designer", "coordinator"]);
	for (const key of ["file", "backlog"] as const)
		assert.deepEqual(toolRoles[key], open);
	assert.deepEqual(toolRoles.unpark, ["designer"]);
	refused(after(fresh(), ground), { ...propose, stamp: stamp - 1 });
	refused(pool(), { ...merge, stamp: stamp - 1 });
	const e = { kind: "unpark", item: 3, stamp } as const;
	const request = accepted(fresh(), e);
	assert.deepEqual(ask(request.actions, "unpark:3").choices, [
		"start",
		"leave_parked",
	]);
	assert.ok(!request.actions.some((a) => a.do === "take_parked"));
	const w = { ...request.work, asked: { "unpark:3": "desk#9" as DecisionId } };
	assert.ok(
		!answer(w, "unpark:3", "leave_parked").actions.some(
			(a) => a.do === "take_parked",
		),
	);
	const start = answer(w, "unpark:3", "start");
	assert.ok(start.actions.some((a) => a.do === "take_parked" && a.item === 3));
	ignored(start.work, {
		kind: "answered",
		key: "unpark:3",
		decision: "desk#9",
		choice: "start",
	});
	const q1 = accepted(withBuild(), {
		kind: "ask",
		stamp,
		from: "coordinator",
		question: "Which?",
		choices: ["one", "two"],
	});
	const q = q1.actions.find((a) => a.do === "ask")!;
	const reply = answer(
		{ ...q1.work, asked: { [q.key]: "desk#5" } },
		q.key,
		"one",
	);
	const tell = reply.actions.find((a) => a.do === "tell")!;
	assert.equal(tell.to, "coordinator");
	const again = answer(
		{ ...reply.work, asked: { [q.key]: "desk#6" } },
		q.key,
		"two",
	);
	assert.notEqual(
		again.actions.find((a) => a.do === "tell")?.stamp,
		tell.stamp,
	);
});
test("a setup failure releases the start slot and retry queues a new start", () => {
	const queued = after(fresh(), reference, propose);
	assert.ok(queued.delivery.at === "starting");
	const run = queued.delivery.run;
	const grant = { kind: "slot_granted", use: "init-trunk", run } as const;
	ignored(queued, { ...grant, use: "land" });
	const start = accepted(queued, grant);
	const p = start.actions.find((a) => a.do === "start")!.procedure;
	assert.equal(p.kind, "start");
	const blocked = accepted(start.work, {
		kind: "blocked",
		procedure: p,
		reason: "missing .keel/checks.json",
	});
	const q = blocked.actions.find((a) => a.do === "ask")!;
	assert.deepEqual(q.choices, ["retry", "cancel"]);
	assert.match(JSON.stringify(q.basis), /missing .keel\/checks.json/);
	assert.ok(
		blocked.actions.some(
			(a) => a.do === "slot" && a.op === "leave" && a.use === "init-trunk",
		),
	);
	const retry = answer(
		{ ...blocked.work, asked: { [q.key]: "desk#6" } },
		q.key,
		"retry",
	);
	assert.ok(
		retry.actions.some(
			(a) => a.do === "slot" && a.op === "join" && a.use === "init-trunk",
		),
	);
	ignored(retry.work, grant);
	const created = accepted(start.work, {
		kind: "created",
		by: p,
		conversations: [coordinator],
	});
	assert.deepEqual(created.work.agents, [coordinator]);
	refused(queued, { kind: "created", by: p, conversations: [coordinator] });
	const ready = accepted(created.work, { kind: "started", run, build });
	assert.equal(ready.work.delivery.at, "build");
	assert.ok(ready.actions.some((a) => a.do === "slot" && a.op === "leave"));
});
const idleWorker = {
	conversation: 4 as ConversationId,
	worktree: tree,
	tasks: [doc],
	busy: false,
	merged: null,
};
const workers = {
	w1: idleWorker,
	w2: { ...idleWorker, conversation: 5 as ConversationId },
	w3: { ...idleWorker, conversation: 6 as ConversationId },
};
const pool = () => withBuild({ at: "build", build: { ...build, workers } });
test("only available workers take rework; a failed task frees exactly its own worker", () => {
	refused(fresh(), assign);
	refused(withBuild(), { ...assign, worker: "missing" });
	const one = after(withBuild(), assign);
	refused(one, { ...assign, worker: "w1" });
	refused(one, merge);
	const two = after(one, assign);
	refused(two, assign);
	refused(two, { ...merge, worker: "unknown" });
	refused(
		withBuild({
			at: "build",
			build: { ...build, workers: { w1: { ...idleWorker, worktree: null } } },
		}),
		merge,
	);
	const ready = after(two, {
		kind: "worker_ready",
		label: "w1",
		conversation: idleWorker.conversation,
		worktree: tree,
		task: doc,
	});
	const failed = {
		kind: "settled",
		about: { role: "worker", label: "w1", task: doc },
		answer: null,
		failure: "run failed",
	} as const;
	ignored(ready, { ...failed, about: { ...failed.about, task: next } });
	const result = accepted(ready, failed);
	assert.ok(
		result.actions.some(
			(a) =>
				a.do === "tell" &&
				a.to === "coordinator" &&
				JSON.stringify(a).includes("run failed"),
		),
	);
	accepted(result.work, merge);
	const reused = after(result.work, { ...assign, worker: "w1", task: next });
	ignored(reused, failed);
});
test("merge outcomes release one FIFO position, and only success changes the head", () => {
	const w = after(
		pool(),
		merge,
		{ ...merge, worker: "w3" },
		{ ...merge, worker: "w2" },
	);
	assert.ok(w.delivery.at === "build");
	const id = w.delivery.build.merging!.id;
	for (const worker of ["w1", "w3", "w2"]) {
		refused(w, { ...merge, worker });
		refused(w, { ...assign, worker });
	}
	refused(w, finish);
	ignored(w, { kind: "merged", id: id - 1, result: merged });
	for (const result of [
		merged,
		{ kind: "dirty", files: ["a"] },
		{ kind: "checks_failed", reports: [] },
		{ kind: "blocked", text: "no" },
		{ kind: "conflict", paths: ["c"] },
		{ kind: "not_descendant" },
		{ kind: "obstructed", reason: "moved" },
	] satisfies MergeResult[]) {
		const out = accepted(w, { kind: "merged", id, result });
		assert.ok(out.work.delivery.at === "build");
		const b = out.work.delivery.build;
		assert.equal(b.head, result.kind === "merged" ? candidate : sha);
		assert.equal(
			b.workers.w1!.merged,
			result.kind === "merged" ? itemHead : null,
		);
		assert.equal(b.merging?.worker, "w3");
		assert.deepEqual(b.queue, ["w2"]);
		assert.deepEqual(starts(out.actions), ["merge"]);
		assert.ok(
			out.actions.some(
				(a) =>
					a.do === "tell" &&
					a.to === "coordinator" &&
					JSON.stringify(a).includes(result.kind),
			),
		);
	}
});
test("finish requires a settled build with a merge and an empty queue", () => {
	const w = after(pool(), merge);
	assert.ok(w.delivery.at === "build");
	const complete = after(w, {
		kind: "merged",
		id: w.delivery.build.merging!.id,
		result: merged,
	});
	assert.ok(complete.delivery.at === "build");
	for (const invalid of [
		fresh(),
		pool(),
		w,
		review(complete),
		withBuild({
			at: "build",
			build: { ...complete.delivery.build, queue: ["w1"] },
		}),
	])
		refused(invalid, finish);
	const verify = accepted(complete, finish);
	assert.ok(verify.work.delivery.at === "verify");
	const run = verify.work.delivery.run;
	assert.deepEqual(starts(verify.actions), ["verify"]);
	for (const [state, outcome] of [
		[verify.work, "block"],
		[{ ...verify.work, design: review(complete).design }, "pass"],
	] as const) {
		const r = accepted(state, { ...pass, run, outcome });
		assert.equal(r.work.delivery.at, "build");
		assert.ok(!r.actions.some((a) => a.do === "slot"));
		assert.ok(r.actions.some((a) => a.do === "tell" && a.to === "coordinator"));
	}
	const q = accepted(verify.work, { ...pass, run });
	assert.ok(q.work.delivery.at === "land" && q.work.delivery.step === "queued");
	assert.ok(
		q.actions.some(
			(a) => a.do === "slot" && a.use === "land" && a.op === "join",
		),
	);
	const grant = {
		kind: "slot_granted",
		use: "land",
		run: q.work.delivery.run,
	} as const;
	ignored(q.work, { ...grant, use: "init-trunk" });
	assert.deepEqual(starts(accepted(q.work, grant).actions), ["land"]);
});
test("scope changes revoke verification or queue membership, but drain a held landing", () => {
	const scoped = [ambiguous, propose, routed] as const;
	for (const delivery of [atVerify(), atLand("queued"), atLand("landing")])
		for (const e of [...scoped, { ...propose, document: next }]) {
			let w = withBuild(delivery);
			if ("document" in e && e.document === next) w = after(w, reference);
			const changed = accepted(w, e);
			if ("document" in e && e.document === next) {
				assert.equal(changed.work.design.bindings.length, 2);
				assert.equal(bound(changed.work.design)?.document, next);
			}
			const d = changed.work.delivery;
			if (delivery.at === "land" && delivery.step === "landing") {
				assert.ok(d.at === "land" && d.returning);
				assert.ok(!changed.actions.some((a) => a.do === "slot"));
				for (const op of ["take", "cas"] as const)
					refused(changed.work, { kind: "landing", run: 4, step: op });
			} else {
				assert.equal(d.at, "build");
				ignored(changed.work, pass);
				if (delivery.at === "land")
					assert.ok(
						changed.actions.some((a) => a.do === "slot" && a.op === "leave"),
					);
			}
			if (
				delivery.at === "verify" ||
				(delivery.at === "land" && delivery.step === "landing")
			)
				assert.ok(
					changed.actions.some(
						(a) => a.do === "stop" && a.conversation === verifier,
					),
				);
		}
	const holding = withBuild({
		at: "land",
		step: "landing",
		run: 4,
		verifier,
		returning: false,
		build: { ...build, workers, queue: ["w2"] },
	});
	const returning = after(holding, propose);
	refused(returning, merge);
	const r = accepted(returning, {
		kind: "landed",
		run: 4,
		result: {
			kind: "returned",
			reason: "conflict",
			detail: "a",
			takeTrunk: itemHead,
			took: { head: candidate, trunk: sha, checks, receipts: merged.reports },
		},
	});
	assert.ok(r.work.delivery.at === "build");
	const b = r.work.delivery.build;
	assert.equal(b.head, candidate);
	assert.equal(b.takeTrunk, itemHead);
	assert.deepEqual(b.receipts, { sha: candidate, reports: merged.reports });
	assert.equal(b.merging?.worker, "w2");
	assert.ok(r.actions.some((a) => a.do === "slot" && a.op === "leave"));
});
test("only a current, settled landing can write; hand-over accepts or rejects once", () => {
	const w = withBuild(atLand("landing"));
	for (const op of ["take", "cas"] as const) {
		const e = { kind: "landing", run: 4, step: op } as const;
		refused(w, { ...e, run: 5 });
		refused({ ...w, design: review(w).design }, e);
		accepted(w, e);
	}
	const cas = after(w, { kind: "landing", run: 4, step: "cas" });
	for (const e of [ground, propose, routed, arena]) refused(cas, e);
	const success = {
		kind: "landed",
		run: 4,
		result: { kind: "landed", landed },
	} as const;
	ignored(w, success);
	ignored(cas, { ...success, run: 5 });
	const h = accepted(cas, success);
	assert.equal(h.work.delivery.at, "handover");
	ask(h.actions, "handover");
	for (const choice of ["accept", "reject"]) {
		const r = answer(
			{ ...h.work, asked: { handover: "desk#1" } },
			"handover",
			choice,
		);
		assert.ok(
			r.work.delivery.at === "closed" &&
				r.work.delivery.landed?.sha === candidate,
		);
		assert.equal(
			r.actions.filter((a) => a.do === "follow_up").length,
			choice === "reject" ? 1 : 0,
		);
		assert.ok(r.actions.some((a) => a.do === "items" && a.outcome === "done"));
		ignored(r.work, {
			kind: "answered",
			key: "handover",
			decision: "desk#1",
			choice,
		});
	}
});
test("cancel closes every phase without freeing a live writer's slot", () => {
	for (const delivery of [
		fresh().delivery,
		{ at: "starting", step: "queued", run: 4 },
		{ at: "starting", step: "starting", run: 4 },
		{ at: "build", build },
		atVerify(),
		atLand("queued"),
		atLand("landing"),
		atLand("cas"),
		{ at: "handover", build, landed },
	] satisfies Delivery[]) {
		const w = {
			...withBuild(delivery),
			agents: [coordinator, verifier],
			asked: { cancel: "desk#2", "question:designer:2": "desk#3" },
		} satisfies Work;
		const close = answer(w, "cancel", "cancel");
		assert.ok(
			close.work.delivery.at === "closed" &&
				close.work.delivery.outcome === "cancelled",
		);
		assert.deepEqual(close.work.asked, {});
		assert.ok(
			close.actions.some(
				(a) => a.do === "withdraw" && a.key === "question:designer:2",
			),
		);
		assert.deepEqual(
			close.actions.filter((a) => a.do === "stop").map((a) => a.conversation),
			[coordinator, verifier],
		);
		assert.ok(
			close.actions.some((a) => a.do === "items" && a.outcome === "parked"),
		);
		assert.equal(
			close.actions.some((a) => a.do === "slot" && a.op === "leave"),
			"step" in delivery && delivery.step === "queued",
		);
		refused(close.work, ground);
		ignored(close.work, pass);
		const late = {
			kind: "landed",
			run: 4,
			result: { kind: "landed", landed },
		} as const;
		ignored(close.work, { ...late, run: 8 });
		if (delivery.at === "land" && delivery.step === "cas") {
			const saved = accepted(close.work, late);
			assert.ok(saved.work.delivery.at === "closed");
			assert.deepEqual(saved.work.delivery.landed, landed);
			assert.ok(saved.actions.some((a) => a.do === "slot" && a.op === "leave"));
			ignored(saved.work, late);
		} else ignored(close.work, late);
	}
});
test("agent failures ask to continue that role or cancel", () => {
	for (const role of ["coordinator", "designer"] as const) {
		const e = {
			kind: "settled",
			about: { role },
			answer: null,
			failure: "stranded input",
		} as const;
		const failure = accepted(withBuild(), e);
		const q = failure.actions.find((a) => a.do === "ask")!;
		assert.deepEqual(q.choices, ["retry", "cancel"]);
		assert.match(JSON.stringify(q.basis), /stranded input/);
		const w = { ...failure.work, asked: { [q.key]: "desk#7" as DecisionId } };
		const retry = answer(w, q.key, "retry");
		assert.ok(
			retry.actions.some(
				(a) =>
					a.do === "tell" && a.to === role && a.message.kind === "continue",
			),
		);
		assert.equal(answer(w, q.key, "cancel").work.delivery.at, "closed");
	}
});
test("seeded walks preserve ownership of the design, decision, and build ref", () => {
	let seed = 4738;
	const draw = (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * n);
	};
	const seen = new Set<string>();
	for (let walk = 0; walk < 100; walk++) {
		let w = [
			fresh(),
			pool(),
			withBuild(atVerify()),
			withBuild(atLand("landing")),
		][walk % 4]!;
		let id = 0;
		for (let i = 0; i < 60; i++) {
			const d = w.delivery;
			const events: Event[] = [
				ground,
				reference,
				ambiguous,
				arena,
				propose,
				merge,
				assign,
				finish,
				{ kind: "request_cancel", stamp },
				routed,
			];
			if (d.at === "verify") events.push({ ...pass, run: d.run });
			if (d.at === "land")
				events.push(
					{ kind: "slot_granted", use: "land", run: d.run },
					{ kind: "landing", run: d.run, step: "cas" },
					{ kind: "landed", run: d.run, result: { kind: "landed", landed } },
				);
			if (d.at === "build" && d.build.merging)
				events.push({ kind: "merged", id: d.build.merging.id, result: merged });
			if (d.at === "starting")
				events.push(
					{ kind: "slot_granted", use: "init-trunk", run: d.run },
					{ kind: "started", run: d.run, build },
				);
			for (const [key, decision] of Object.entries(w.asked))
				events.push({
					kind: "answered",
					key: key as AskKey,
					decision,
					choice:
						key === "cancel"
							? "cancel"
							: key === "design"
								? "approve"
								: key === "reading"
									? "first"
									: "accept",
				});
			const before = structuredClone(w);
			const r = step(w, events[draw(events.length)]!, facts);
			assert.deepEqual(w, before);
			if ("refused" in r) continue;
			w = r.work;
			for (const a of r.actions)
				if (a.do === "ask")
					w = {
						...w,
						asked: { ...w.asked, [a.key]: `walk#${++id}` as DecisionId },
					};
			seen.add(w.delivery.at);
			const current = w.delivery;
			if (d.at === "closed") assert.equal(current.at, "closed");
			if (
				current.at === "verify" ||
				(current.at === "land" && !current.returning)
			)
				assert.ok(settled(w));
			assert.deepEqual(bound(w.design), w.design.bindings.at(-1) ?? null);
			if ("build" in current && current.build) {
				const b = current.build;
				assert.equal(new Set(b.queue).size, b.queue.length);
				if (b.merging) {
					assert.equal(current.at === "build" || current.at === "closed", true);
					assert.ok(!b.queue.includes(b.merging.worker));
				}
			}
			assert.equal(
				!!w.asked.design,
				w.design.pending?.at === "review" && current.at !== "closed",
			);
			assert.equal(
				!!w.asked.reading,
				w.design.pending?.at === "reading" && current.at !== "closed",
			);
			assert.equal(!!w.asked.handover, current.at === "handover");
			if (current.at === "closed") assert.deepEqual(w.asked, {});
		}
	}
	assert.deepEqual([...seen].sort(), [
		"build",
		"closed",
		"handover",
		"land",
		"starting",
		"unbuilt",
		"verify",
	]);
});
