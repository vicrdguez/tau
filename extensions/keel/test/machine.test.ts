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
	type WorkerRecord,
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
	facts = { now: 99, stamp, running: null };
const ground = {
	kind: "ground",
	stamp,
	name: "Feature",
	playbook: "refactoring",
	route: "precedent",
} as const;
const reference = {
	...ground,
	route: "reference",
	reference: "entry:1/2",
} as const;
const propose = { kind: "propose", stamp, document: doc } as const;
const arena = {
	kind: "arena",
	stamp,
	lead: "designer",
	brief: { kind: "architecture", task: "How?", rubric: "Cost" },
} as const;
const finish = { kind: "finish", stamp, report: next } as const;
const assign = {
	kind: "assign",
	stamp,
	task: doc,
	text: "Work on this.",
} as const;
const merge = { kind: "merge", stamp, worker: "w1" } as const;
const routed = {
	kind: "routed",
	stamp,
	action: "build",
	item: 2,
	note: "Change scope.",
	text: "Change scope.",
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
const atLand = (
	step: "landing" | "cas",
): Extract<Delivery, { at: "land" }> => ({
	at: "land",
	step,
	run: 4,
	verifier,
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
	] satisfies Event[])
		refused(w, e);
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
	assert.deepEqual(starts(first.actions), ["start"]);
});
test("only the current owner round binds, including after revise or supersession", () => {
	const first = accepted(after(fresh(), ground), propose);
	assert.deepEqual(ask(first.actions, "design").choices, [
		"approve",
		"revise",
		"decline",
		"send to backlog",
	]);
	const w = { ...first.work, asked: { design: "desk#2" as DecisionId } };
	for (const e of [ground, arena]) refused(w, e);
	const revised = answer(w, "design", "revise").work;
	refused(revised, reference);
	refused(revised, {
		...ground,
		route: "decide",
		reason: "Avoid an owner decision",
	});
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
	refused(declined.work, reference);
});
test("only the current unbuilt review can be deferred, without changing build authority", () => {
	const question = { ...ground, route: "question" } as const;
	const initial = accepted(after(fresh(), question), propose);
	assert.deepEqual(ask(initial.actions, "design").choices, [
		"approve",
		"revise",
		"decline",
		"send to backlog",
	]);
	const w = { ...initial.work, asked: { design: "desk#3" as DecisionId } };
	const save = {
		kind: "answered",
		key: "design",
		decision: "desk#3",
		choice: "send to backlog",
	} as const;
	ignored(w, { ...save, choice: "unknown" });
	ignored(w, { ...save, decision: "desk#2" });
	const deferred = accepted(w, save);
	assert.deepEqual(deferred.work.delivery, { at: "unbuilt" });
	assert.deepEqual(deferred.work.design, {
		...w.design,
		pending: { at: "deferred", proposal: doc },
		rounds: [{ proposal: doc, decision: "desk#3" }],
	});
	assert.deepEqual(deferred.work.asked, {});
	assert.ok(deferred.actions.some((a) => a.do === "stamp"));
	assert.ok(
		!deferred.actions.some((a) =>
			["tell", "start", "ask", "items"].includes(a.do),
		),
	);
	ignored(deferred.work, save);
	for (const e of [
		ground,
		propose,
		{ ...routed, designer: true, action: "take" },
	] satisfies Event[])
		refused(deferred.work, e);

	const amendment = accepted(withBuild(), propose);
	assert.deepEqual(ask(amendment.actions, "design").choices, [
		"approve",
		"revise",
		"decline",
	]);
	ignored({ ...amendment.work, asked: w.asked }, save);
});

test("the first proposal after an arena waits for its own challenge", () => {
	refused(fresh(), arena);
	const feature = { ...ground, playbook: "feature" };
	ask(accepted(after(fresh(), feature), propose).actions, "design");
	const started = accepted(after(withBuild(), feature), arena);
	const job = started.actions.find((a) => a.do === "start")?.procedure;
	assert.ok(job?.kind === "arena");
	const { n } = job;
	const running = started.work;
	for (const e of [propose, ground]) refused(running, e);
	const done = {
		kind: "arena_done",
		n,
		entry: doc,
		result: {
			lead: "designer",
			brief: arena.brief,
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
	refused(running, {
		kind: "created",
		by: { ...job, n: n + 1 },
		conversations: [verifier],
	});
	const additional = accepted(running, arena);
	const second = additional.actions.find((a) => a.do === "start")?.procedure;
	assert.ok(second?.kind === "arena");
	for (const e of [propose, ground]) refused(after(additional.work, done), e);
	const empty = {
		...done,
		n: second.n,
		entry: next,
		result: { ...done.result, attempts: [], judgement: null },
	};
	const cancelled = answer(
		{ ...additional.work, asked: { cancel: "desk#2" } },
		"cancel",
		"cancel",
	).work;
	for (const entry of [done, empty]) ignored(cancelled, entry);
	for (const by of [job, second]) {
		refused(cancelled, { kind: "created", by, conversations: [verifier] });
		refused(after(additional.work, done, empty), {
			kind: "created",
			by,
			conversations: [verifier],
		});
	}
	const compared = after(additional.work, done, empty);
	ask(accepted(compared, propose).actions, "design");
	const challenge = accepted(compared, { ...propose, challenge: true });
	assert.deepEqual(starts(challenge.actions), ["challenge"]);
	const challenger = challenge.actions.find((a) => a.do === "start")?.procedure;
	assert.ok(challenger?.kind === "challenge");
	for (const e of [propose, arena, ground]) refused(challenge.work, e);
	const report = {
		kind: "challenged",
		n: challenger.n,
		report: "Check X",
	} as const;
	ignored(challenge.work, { ...report, n: report.n + 1 });
	const privateDraft = accepted(challenge.work, report);
	assert.ok(!privateDraft.actions.some((a) => a.do === "ask"));
	refused(privateDraft.work, propose);
	const reviewed = accepted(privateDraft.work, {
		...propose,
		resolution: "Fixed X",
	});
	ask(reviewed.actions, "design");
	const revised = answer(
		{ ...reviewed.work, asked: { design: "desk#2" } },
		"design",
		"revise",
	).work;
	const revisedReview = accepted(revised, propose);
	ask(revisedReview.actions, "design");
	const declined = answer(
		{ ...revisedReview.work, asked: { design: "desk#3" } },
		"design",
		"decline",
	).work;
	ask(accepted(after(declined, feature), propose).actions, "design");
});
test("v2 work keeps its candidate and running arena numbers when loaded", () => {
	const old = withBuild();
	const load = (activeArenas: object) => {
		const previous = JSON.parse(
			JSON.stringify({
				...old,
				activeArenas,
				design: {
					...old.design,
					playbook: "feature",
					arena: { n: 12, result: doc, challenged: false },
				},
			}),
		);
		return WorkDoc.definition.migrate!(previous, 2);
	};
	const idle = load({});
	assert.deepEqual(idle.activeArenas, {});
	assert.deepEqual(
		starts(accepted(idle, { ...propose, challenge: true }).actions),
		["challenge"],
	);
	const running = load({ designer: { n: 13, kind: "architecture" } });
	refused(running, propose);
	accepted(running, {
		kind: "created",
		by: { ...arena, n: 13 },
		conversations: [verifier],
	});
});
test("v3 work with an open agent stuck decision still resends on retry", () => {
	const legacy = JSON.parse(
		JSON.stringify({
			...withBuild(),
			stuck: { 9: { agent: "coordinator" } },
			asked: { "stuck:9": "desk#9" },
		}),
	);
	const retry = answer(
		WorkDoc.definition.migrate!(legacy, 3),
		"stuck:9",
		"retry",
	);
	const told = retry.actions.find((a) => a.do === "tell");
	assert.ok(told?.do === "tell" && told.message.kind === "resend");
	assert.equal(told.to, "coordinator");
	assert.match(told.message.texts.join(), /did not keep/);
});
test("arenas run independently for each lead without gating build or gathering", () => {
	const exploration = {
		...arena,
		brief: { kind: "explore", task: "Trace the relevant caller." },
	} as const;
	const implementation = {
		...arena,
		lead: "coordinator",
		brief: {
			kind: "implementation",
			task: "Sketch the error handler.",
			rubric: "Clarity",
		},
	} as const;
	const designer = accepted(withBuild(), exploration);
	const coordinator = accepted(designer.work, implementation);
	const second = accepted(coordinator.work, implementation);
	accepted(second.work, assign);
	ask(accepted(second.work, propose).actions, "design");
	let w = second.work;
	for (const [start, to] of [
		[second, "coordinator"],
		[designer, "designer"],
		[coordinator, "coordinator"],
	] as const) {
		const p = start.actions.find((a) => a.do === "start")?.procedure;
		assert.ok(p?.kind === "arena");
		const done = accepted(w, {
			kind: "arena_done",
			n: p.n,
			entry: doc,
			result: {
				lead: p.lead,
				brief: p.brief,
				attempts: [],
				judgement: null,
				judgeFailure: null,
			},
		});
		assert.deepEqual(
			done.actions.flatMap((a) => (a.do === "tell" ? [a.to] : [])),
			[to],
		);
		w = done.work;
	}
	const ready = withBuild({
		at: "build",
		build: { ...build, receipts: { sha: build.head, reports: [] } },
	});
	assert.deepEqual(
		starts(accepted(after(ready, implementation), finish).actions),
		["verify"],
	);
});
test("role permissions, input stamps and the owner's unpark decision", () => {
	const open: Role[] = ["designer", "coordinator", "worker", "verifier"];
	assert.deepEqual(toolRoles.arena, ["designer", "coordinator"]);
	for (const key of ["file", "backlog"] as const)
		assert.deepEqual(toolRoles[key], open);
	assert.deepEqual(toolRoles.unpark, ["designer"]);
	refused(after(fresh(), ground), { ...propose, stamp: stamp - 1 });
	refused(pool(), { ...merge, stamp: stamp - 1 });
	const e = { kind: "unpark", item: 3, stamp, text: "Parked item." } as const;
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
});
test("a setup failure asks for retry and starts a fresh attempt", () => {
	const start = accepted(after(fresh(), reference), propose);
	assert.ok(start.work.delivery.at === "starting");
	const run = start.work.delivery.run;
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
	const retry = answer(
		{ ...blocked.work, asked: { [q.key]: "desk#6" } },
		q.key,
		"retry",
	);
	assert.deepEqual(starts(retry.actions), ["start"]);
	ignored(retry.work, { kind: "started", run, build });
	refused(retry.work, { kind: "created", by: p, conversations: [coordinator] });
	const created = accepted(start.work, {
		kind: "created",
		by: p,
		conversations: [coordinator],
	});
	assert.deepEqual(created.work.agents, [coordinator]);
	const ready = accepted(created.work, { kind: "started", run, build });
	assert.equal(ready.work.delivery.at, "build");
	assert.ok(
		ready.actions.some((a) => a.do === "tell" && a.to === "coordinator"),
	);
});
const idleWorker = {
	conversation: 4 as ConversationId,
	worktree: tree,
	tasks: [doc],
	busy: false,
	report: "Ready.",
	merged: null,
} satisfies WorkerRecord;
const workers = {
	w1: idleWorker,
	w2: { ...idleWorker, conversation: 5 as ConversationId },
	w3: { ...idleWorker, conversation: 6 as ConversationId },
};
const pool = () => withBuild({ at: "build", build: { ...build, workers } });
const steer = {
	kind: "steer",
	worker: "w1",
	text: "Keep the index.",
	stamp,
} as const;
const rework = { ...assign, worker: "w1", task: next };
for (const [name, event] of [
	["a new worker", assign],
	["rework", rework],
] as const) {
	test(`assigning ${name} requires a free worker slot`, () => {
		const w = withBuild({
			at: "build",
			build: {
				...build,
				workers: {
					w1: idleWorker,
					w2: { ...workers.w2, busy: true, conversation: null, worktree: null },
					w3: { ...workers.w3, busy: true },
				},
			},
		});
		const available = { ...facts, maxWorkers: 3 };
		const result = step(w, event, available);
		assert.ok("actions" in result, JSON.stringify(result));
		assert.deepEqual(starts(result.actions), ["worker"]);
		for (const maxWorkers of [2, 1]) {
			const capped = { ...facts, maxWorkers };
			assert.deepEqual(step(w, event, capped), {
				refused: `All ${maxWorkers} worker slots are busy. Steer a running worker or wait for a report.`,
			});
		}
	});
}
test("assign to a starting worker says it is still starting", () => {
	const w = after(withBuild(), assign);
	assert.deepEqual(step(w, rework, facts), {
		refused: "This worker is still starting.",
	});
});
test("only the current assignment can open and report once", () => {
	refused(fresh(), assign);
	refused(withBuild(), rework);
	refused(withBuild(), steer);
	const opened = accepted(withBuild(), assign);
	assert.deepEqual(opened.actions, [
		{
			do: "start",
			procedure: { kind: "worker", label: "w1", task: doc, base: sha },
		},
	]);
	const ready = {
		kind: "worker_ready",
		label: "w1",
		task: doc,
		conversation: idleWorker.conversation,
		worktree: tree,
	} as const;
	const failed = {
		kind: "settled",
		about: { role: "worker", label: "w1", task: doc },
		input: "task",
		answer: null,
		failure: "run failed",
	} as const;
	ignored(opened.work, failed);
	const assigned = accepted(opened.work, ready);
	ignored(assigned.work, ready);
	ignored(assigned.work, { ...failed, about: { ...failed.about, task: next } });
	assert.deepEqual(step(assigned.work, rework, facts), {
		refused: "This worker is busy. Use steer for its current task.",
	});
	for (const work of [opened.work, assigned.work]) {
		refused(work, steer);
		refused(work, merge);
	}
	const reported = accepted(assigned.work, failed);
	ignored(reported.work, failed);
	assert.equal(reported.actions.length, 1);
	assert.match(JSON.stringify(reported.actions[0]), /coordinator.*run failed/);
	refused(reported.work, steer);
	accepted(reported.work, merge);
	const round = accepted(reported.work, rework);
	assert.deepEqual(round.actions, [
		{ do: "stop", conversation: ready.conversation },
		{
			do: "start",
			procedure: { kind: "worker", label: "w1", task: next, reuse: tree },
		},
	]);
	ignored(round.work, failed);
	ignored(round.work, ready);
	const newId = 8 as ConversationId;
	const nextReady = { ...ready, task: next, conversation: newId };
	const delivery = accepted(round.work, nextReady);
	assert.equal(delivery.actions.length, 1);
	assert.ok(
		delivery.actions[0]?.do === "tell" &&
			typeof delivery.actions[0].to === "object" &&
			delivery.actions[0].to.conversation === newId,
	);
	ignored(delivery.work, nextReady);
	const notice = accepted(delivery.work, {
		kind: "worker_notice",
		from: { ...failed.about, conversation: ready.conversation },
		notice: "late_answer",
		text: "A previous answer.",
	});
	assert.deepEqual(notice.work.delivery, delivery.work.delivery);
	assert.equal(notice.actions.length, 1);
	assert.ok(
		notice.actions[0]?.do === "tell" && notice.actions[0].to === "coordinator",
	);
});
test("a live run on an old multi-task worker permits steer, not rework or merge", () => {
	const w = withBuild({
		at: "build",
		build: {
			...build,
			workers: { w1: { ...idleWorker, tasks: [9 as EntryId, doc] } },
		},
	});
	const live = { ...facts, running: idleWorker.conversation };
	const r = step(w, steer, live);
	assert.ok("actions" in r);
	assert.deepEqual(r.work.delivery, w.delivery);
	assert.equal(r.actions.length, 1);
	const a = r.actions[0];
	assert.ok(a?.do === "tell");
	assert.deepEqual(a.to, {
		role: "worker",
		label: "w1",
		task: doc,
		conversation: live.running,
	});
	for (const e of [merge, rework]) assert.ok("refused" in step(w, e, live));
	refused(w, steer);
	assert.deepEqual(starts(accepted(w, rework).actions), ["worker"]);
});
const previouslyMerged = {
	...idleWorker,
	tasks: [doc, next],
	merged: itemHead,
} satisfies WorkerRecord;
test("a previously merged worker that reported more work can merge again", () => {
	const w = withBuild({
		at: "build",
		build: { ...build, head: candidate, workers: { w1: previouslyMerged } },
	});
	refused(w, rework);
	refused(w, steer);
	assert.deepEqual(starts(accepted(w, merge).actions), ["merge"]);
});
test("a running previously merged worker can be steered but not merged", () => {
	const w = withBuild({
		at: "build",
		build: {
			...build,
			head: candidate,
			workers: { w1: { ...previouslyMerged, busy: true } },
		},
	});
	const live = { ...facts, running: previouslyMerged.conversation };
	const r = step(w, steer, live);
	assert.ok("actions" in r, JSON.stringify(r));
	assert.equal(r.actions.length, 1);
	const a = r.actions[0];
	assert.ok(a?.do === "tell");
	assert.deepEqual(a.to, {
		role: "worker",
		label: "w1",
		task: next,
		conversation: live.running,
	});
	assert.deepEqual(a.message, { kind: "steer", text: steer.text });
	assert.deepEqual(step(w, merge, live), {
		refused: "Wait for this worker's run to end before merging.",
	});
	assert.deepEqual(step(w, rework, live), {
		refused: "This worker is busy. Use steer for its current task.",
	});
});
test("a group reserves one FIFO slot and releases every member together", () => {
	const w = after(pool(), merge);
	const group = { ...merge, worker: "w2", companions: ["w3"] };
	for (const companions of [
		["w2"],
		["w3", "w3"],
		["w1"],
		["unknown"],
		["__proto__"],
	])
		refused(w, { ...group, companions });
	assert.ok(
		"refused" in step(w, group, { ...facts, running: workers.w3.conversation }),
	);
	const busy = after(w, { ...rework, worker: "w3" });
	refused(busy, group);
	const queued = after(w, group);
	assert.ok(queued.delivery.at === "build");
	assert.equal(queued.delivery.build.queue.length, 1);
	const active = after(queued, {
		kind: "merged",
		id: queued.delivery.build.merging!.id,
		result: merged,
	});
	assert.ok(active.delivery.at === "build");
	assert.equal(active.delivery.build.queue.length, 0);
	for (const state of [queued, active])
		for (const worker of ["w2", "w3"]) {
			refused(state, { ...assign, worker });
			refused(state, { ...merge, worker });
			assert.ok(
				"refused" in
					step(
						state,
						{ ...steer, worker },
						{ ...facts, running: workers.w3.conversation },
					),
			);
		}
	const result = { kind: "blocked", text: "Fix the combination." } as const;
	const retry = after(active, {
		kind: "merged",
		id: active.delivery.build.merging!.id,
		result,
	});
	assert.ok(retry.delivery.at === "build");
	for (const worker of ["w2", "w3"]) {
		assert.deepEqual(retry.delivery.build.workers[worker]!.lastReturn, result);
		assert.equal(retry.delivery.build.workers[worker]!.merged, null);
		accepted(retry, { ...merge, worker });
	}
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
		refused(w, { ...steer, worker });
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
		assert.deepEqual(
			b.workers.w1!.lastReturn,
			result.kind === "merged" ? undefined : result,
		);
		assert.equal(b.workers.w2!.lastReturn, undefined);
		if (result.kind === "merged") {
			const r = step(out.work, rework, facts);
			assert.ok("refused" in r && /fresh worker/i.test(r.refused));
		}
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
		assert.deepEqual(starts(r.actions), []);
		assert.ok(r.actions.some((a) => a.do === "tell" && a.to === "coordinator"));
	}
	const land = accepted(verify.work, { ...pass, run });
	assert.ok(
		land.work.delivery.at === "land" && land.work.delivery.step === "landing",
	);
	assert.deepEqual(starts(land.actions), ["land"]);
});
test("an escalated choice must be settled before finish, without re-binding for an applied rule", () => {
	const before = withBuild({
		at: "build",
		build: { ...build, receipts: { sha: build.head, reports: [] } },
	});
	const open = after(before, { ...routed, action: "design" });
	refused(open, finish);
	const resolved = after(open, { ...routed, action: "apply", designer: true });
	assert.deepEqual(bound(resolved.design), bound(before.design));
	assert.deepEqual(starts(accepted(resolved, finish).actions), ["verify"]);
	refused(fresh(), { ...ground, route: "decide" });
});

test("taking a finding on a grounded reference needs owner review", () => {
	const grounded = after(fresh(), reference);
	const taken = after(grounded, { ...routed, action: "take" });
	const proposal = accepted(taken, propose);
	assert.equal(bound(proposal.work.design), null);
	ask(proposal.actions, "design");
});
test("taking a finding while a proposal waits supersedes that proposal", () => {
	const reviewing = review(after(fresh(), ground));
	const taken = accepted(reviewing, { ...routed, action: "take" });
	assert.ok(
		taken.actions.some((a) => a.do === "withdraw" && a.key === "design"),
	);
	const oldApproval = answer(
		taken.work,
		"design",
		"approve",
		reviewing.asked.design,
	);
	assert.equal(bound(oldApproval.work.design), null);
	ask(accepted(taken.work, propose).actions, "design");
});
test("scope changes revoke full verification and its old pass", () => {
	for (const e of [propose, routed, { ...propose, document: next }]) {
		let w = withBuild(atVerify());
		if ("document" in e && e.document === next) {
			w.design.bindings = [
				{
					route: "reference",
					reference: reference.reference,
					document: doc,
					decision: null,
					at: 1,
				},
			];
			w = after(w, reference);
		}
		const changed = accepted(w, e);
		if ("document" in e && e.document === next) {
			assert.equal(changed.work.design.bindings.length, 2);
			assert.equal(bound(changed.work.design)?.document, next);
		}
		assert.equal(changed.work.delivery.at, "build");
		ignored(changed.work, pass);
		assert.ok(
			changed.actions.some(
				(a) => a.do === "stop" && a.conversation === verifier,
			),
		);
	}
});
test("a failed landing returns the actual build head, receipts and opposing tip", () => {
	const landing = withBuild({
		...atLand("landing"),
		build: { ...build, workers, queue: ["w2"] },
	});
	refused(landing, merge);
	const r = accepted(landing, {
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
});
test("only a current, settled landing can write; hand-over accepts or rejects once", () => {
	const w = withBuild(atLand("landing"));
	for (const op of ["take", "cas"] as const) {
		const e = { kind: "landing", run: 4, step: op } as const;
		refused(w, { ...e, run: 5 });
		refused({ ...w, design: review(withBuild()).design }, e);
		accepted(w, e);
	}
	const cas = after(w, { kind: "landing", run: 4, step: "cas" });
	for (const work of [w, cas]) {
		for (const e of [
			ground,
			propose,
			routed,
			{ ...routed, action: "take" },
		] as const) {
			assert.match(
				(step(work, e, facts) as { refused: string }).refused,
				/landing/i,
			);
		}
		refused(work, arena);
	}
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
test("only acceptance can publish a hosted candidate and replacement commits need fresh approval", () => {
	const hosted = { ...build, repo: { ...build.repo, github: "example/book" } };
	const review = {
		...withBuild({ at: "handover", build: hosted, landed }),
		asked: { handover: "desk#1" as DecisionId },
	};
	assert.deepEqual(starts(answer(review, "handover", "reject").actions), [
		"close",
	]);
	const approval = answer(review, "handover", "accept");
	assert.deepEqual(starts(approval.actions), ["land"]);
	const d = approval.work.delivery;
	assert.ok(d.at === "land");
	assert.deepEqual(d.accepted, landed);
	const claimed = after(approval.work, {
		kind: "landing",
		step: "cas",
		run: d.run,
	});
	const retry = after(claimed, { kind: "trunk_moved", run: d.run });
	assert.ok(retry.delivery.at === "land" && !retry.delivery.accepted);
	const next = accepted(
		after(retry, { kind: "landing", step: "cas", run: d.run }),
		{
			kind: "landed",
			run: d.run,
			result: { kind: "landed", landed: { ...landed, sha: itemHead } },
		},
	);
	ask(next.actions, "handover");
	const publication = {
		kind: "published",
		sha: landed.sha,
		promotion: { kind: "pr", url: "review" },
		text: "PR: review",
	} as const;
	const published = accepted(claimed, {
		kind: "landed",
		run: d.run,
		result: { kind: "landed", landed, publication },
	});
	assert.ok(published.work.delivery.at === "closed");
	assert.deepEqual(published.work.delivery.publication, publication);
	assert.deepEqual(starts(published.actions), ["close"]);
});

test("cancel closes every phase and still records a claimed CAS", () => {
	for (const delivery of [
		fresh().delivery,
		{ at: "starting", step: "starting", run: 4 },
		{ at: "build", build },
		atVerify(),
		atLand("landing"),
		atLand("cas"),
		{ at: "handover", build, landed },
	] satisfies Delivery[]) {
		const w = {
			...withBuild(delivery),
			agents: [coordinator, verifier],
			asked: { cancel: "desk#2", "question:2": "desk#3" },
		} satisfies Work;
		const close = answer(w, "cancel", "cancel");
		assert.ok(
			close.work.delivery.at === "closed" &&
				close.work.delivery.outcome === "cancelled",
		);
		assert.deepEqual(close.work.asked, {});
		assert.ok(
			close.actions.some((a) => a.do === "withdraw" && a.key === "question:2"),
		);
		assert.deepEqual(
			close.actions.filter((a) => a.do === "stop").map((a) => a.conversation),
			[coordinator, verifier],
		);
		assert.ok(
			close.actions.some((a) => a.do === "items" && a.outcome === "parked"),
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
			ignored(saved.work, late);
		} else ignored(close.work, late);
	}
});
test("agent failures collect in one decision per role that resends them or cancels", () => {
	for (const role of ["coordinator", "designer"] as const) {
		const e = (input: string) =>
			({
				kind: "settled",
				about: { role },
				input,
				answer: null,
				failure: "stranded input",
			}) as const;
		const failure = accepted(withBuild(), e("First message"));
		const q = failure.actions.find((a) => a.do === "ask")!;
		assert.deepEqual(q.choices, ["retry", "cancel"]);
		assert.match(JSON.stringify(q.basis), /stranded input/);
		assert.doesNotMatch(JSON.stringify(q.basis), /First message/);
		const w = { ...failure.work, asked: { [q.key]: "desk#7" as DecisionId } };
		const again = accepted(w, e("Second message"));
		assert.deepEqual(again.actions, []);
		const retry = answer(again.work, q.key, "retry");
		assert.deepEqual(
			retry.actions.flatMap((a) =>
				a.do === "tell" && a.to === role && a.message.kind === "resend"
					? [a.message.texts]
					: [],
			),
			[["First message", "Second message"]],
		);
		const next = accepted(retry.work, e("Third message"));
		assert.ok(next.actions.some((a) => a.do === "ask" && a.key === q.key));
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
				arena,
				propose,
				merge,
				{ ...assign, task: (100 + i) as EntryId },
				{ ...rework, task: (100 + i) as EntryId },
				steer,
				{
					kind: "worker_notice",
					from: {
						role: "worker",
						label: "w1",
						task: doc,
						conversation: idleWorker.conversation,
					},
					notice: "late_answer",
					text: "Late",
				},
				finish,
				{ kind: "request_cancel", stamp },
				routed,
			];
			const target = "build" in d && d.build?.workers.w1;
			if (target && target.busy) {
				const task = target.tasks.at(-1)!;
				if (target.conversation === null)
					events.push({
						kind: "worker_ready",
						label: "w1",
						task,
						worktree: tree,
						conversation: (1000 + i) as ConversationId,
					});
				else
					events.push({
						kind: "settled",
						about: { role: "worker", label: "w1", task },
						input: "Task",
						answer: "Done",
						failure: null,
					});
			}
			if (d.at === "verify") events.push({ ...pass, run: d.run });
			if (d.at === "land")
				events.push(
					{ kind: "landing", run: d.run, step: "cas" },
					{ kind: "landed", run: d.run, result: { kind: "landed", landed } },
				);
			if (d.at === "build" && d.build.merging)
				events.push({ kind: "merged", id: d.build.merging.id, result: merged });
			if (d.at === "starting")
				events.push({ kind: "started", run: d.run, build });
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
								: "accept",
				});
			const before = structuredClone(w);
			const event = events[draw(events.length)]!;
			const r = step(w, event, {
				...facts,
				running: draw(2) && target ? target.conversation : null,
			});
			assert.deepEqual(w, before);
			if ("refused" in r) continue;
			w = r.work;
			if (event.kind === "steer" || event.kind === "worker_notice")
				assert.deepEqual(w.delivery, before.delivery);
			if (event.kind === "assign") {
				assert.ok(!r.actions.some((a) => a.do === "tell"));
				assert.deepEqual(starts(r.actions), ["worker"]);
			}
			for (const a of r.actions) {
				if (
					a.do === "tell" &&
					typeof a.to !== "string" &&
					a.message.kind !== "steer"
				) {
					assert.equal(event.kind, "worker_ready");
					assert.ok(target && target.conversation === null && target.busy);
				}
				if (a.do === "tell" && a.message.kind === "settled")
					assert.ok(target && target.busy && target.conversation !== null);
				if (a.do === "ask")
					w = {
						...w,
						asked: { ...w.asked, [a.key]: `walk#${++id}` as DecisionId },
					};
			}
			seen.add(w.delivery.at);
			const current = w.delivery;
			if (d.at === "closed") assert.equal(current.at, "closed");
			if (current.at === "verify" || current.at === "land")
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
