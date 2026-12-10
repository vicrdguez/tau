import type { DecisionId } from "tau";
import type { ConversationId, EntryId } from "tau/durable";
import type { CheckReport, RepoInfo, Sha, Worker } from "./repo/index.ts";
import type {
	ArenaBrief,
	ArenaResult,
	AskKey,
	Build,
	Desk,
	ItemId,
	Landed,
	Outcome,
	Retry,
	Route,
	RouteAction,
	Work,
} from "./work.ts";

type Choices = readonly [string, ...string[]];
export type Took = Pick<Build, "head" | "trunk" | "checks"> & {
	receipts: readonly CheckReport[];
};
export type About =
	| { role: Desk }
	| { role: "worker"; label: string; task: EntryId };
export type MergeResult =
	| {
			kind: "merged";
			sha: Sha;
			workerHead: Sha;
			reports: readonly CheckReport[];
			verdict: string;
	  }
	| { kind: "blocked"; text: string }
	| { kind: "checks_failed"; reports: readonly CheckReport[] }
	| { kind: "conflict"; paths: readonly string[] }
	| { kind: "dirty"; files: readonly string[] }
	| { kind: "not_descendant" }
	| { kind: "obstructed"; reason: string };
export type LandResult =
	| { kind: "landed"; landed: Landed; took?: Took | null }
	| {
			kind: "returned";
			reason: "conflict" | "checks_failed" | "blocked";
			detail: string;
			takeTrunk: Sha | null;
			took: Took | null;
	  }
	| { kind: "obstructed"; reason: string; took: Took | null };
type ChecksPlan = { repo: RepoInfo; file: string };
export type Procedure =
	| { kind: "checks"; n: number; plan: ChecksPlan }
	| { kind: "start" | "verify" | "land"; run: number }
	| { kind: "worker"; label: string; task: EntryId; base: Sha }
	| { kind: "merge"; id: number; worker: string }
	| { kind: "arena"; n: number; lead: Desk; brief: ArenaBrief }
	| ({ kind: "challenge"; n: number; proposal: EntryId } & (
			| { results: EntryId[] }
			| { result: EntryId } // A v2 challenge can still be in flight.
	  ))
	| { kind: "close" };
type Command =
	| {
			kind: "ground";
			name: string;
			playbook: string;
			route: "reference" | "precedent";
			reference?: string;
	  }
	| { kind: "checks"; plan: ChecksPlan | null }
	| { kind: "propose"; document: EntryId; text?: string }
	| { kind: "arena"; lead: Desk; brief: ArenaBrief }
	| { kind: "request_cancel" }
	| {
			kind: "routed";
			item: ItemId;
			action: RouteAction;
			note: string;
			text: string;
	  }
	| { kind: "unpark"; item: ItemId; text: string }
	| { kind: "assign"; task: EntryId; worker?: string; text: string }
	| { kind: "merge"; worker: string }
	| { kind: "finish"; report: EntryId };
export type Event =
	| (Command & { stamp: number })
	| { kind: "filed"; to: Desk; text: string }
	| { kind: "answered"; key: string; decision: DecisionId; choice: string }
	| { kind: "started"; run: number; build: Build }
	| { kind: "checks_needed"; run: number; text: string }
	| {
			kind: "checks_finished";
			n: number;
			text: string;
			added?: NonNullable<Work["checksAdded"]>;
	  }
	| { kind: "authorize"; by: Procedure; document?: EntryId; worktree?: Worker }
	| { kind: "created"; by: Procedure; conversations: readonly ConversationId[] }
	| {
			kind: "worker_ready";
			label: string;
			conversation: ConversationId;
			worktree: Worker;
			task: EntryId;
			text: string;
	  }
	| {
			kind: "settled";
			about: About;
			answer: string | null;
			failure: string | null;
	  }
	| { kind: "merged"; id: number; result: MergeResult }
	| { kind: "verified"; run: number; outcome: "pass" | "block"; text: string }
	| { kind: "landing"; run: number; step: "take" | "cas" }
	| { kind: "trunk_moved"; run: number; took?: Took | null }
	| { kind: "landed"; run: number; result: LandResult }
	| { kind: "arena_done"; n: number; entry: EntryId; result: ArenaResult }
	| { kind: "challenged"; n: number; report: string }
	| { kind: "blocked"; procedure: Procedure; reason: string }
	| { kind: "cleaned"; kept: readonly string[] };
type Of<K extends Event["kind"]> = Extract<Event, { kind: K }>;
type Message =
	| Of<
			| "answered"
			| "filed"
			| "settled"
			| "verified"
			| "landed"
			| "arena_done"
			| "challenged"
			| "checks_needed"
			| "checks_finished"
	  >
	| Extract<Command, { kind: "assign" | "routed" }>
	| { kind: "binding"; text?: string }
	| { kind: "merge_result"; worker: string; result: MergeResult };
type Basis =
	| Of<"unpark" | "request_cancel">
	| { kind: "design"; proposal: EntryId; report: string | null; text?: string }
	| { kind: "stuck"; reason: string }
	| { kind: "handover" };
export type Action =
	| { do: "stamp"; stamp: number }
	| {
			do: "tell";
			to: Desk | { worker: string };
			stamp: number;
			message: Message;
			about: About;
	  }
	| { do: "ask"; key: AskKey; basis: Basis; choices: Choices }
	| { do: "withdraw"; key: string }
	| { do: "start"; procedure: Procedure }
	| { do: "stop"; conversation: ConversationId }
	| { do: "items"; outcome?: "done" | "parked" }
	| { do: "follow_up"; decision: DecisionId }
	| { do: "take_parked"; item: ItemId }
	| { do: "emit"; text: string };
export type Facts = Readonly<{
	now: number;
	stamp: number | null;
}>;
export type Step =
	| { refused: string }
	| { work: Work; actions: readonly Action[] };
export const settled = (w: Readonly<Work>) =>
	w.design.pending === null && !w.design.reviewRequired;
const refuse = (refused: string) => ({ refused });
function current(w: Work, p: Procedure) {
	const d = w.delivery,
		{ pending } = w.design;
	if ("run" in p && (!("run" in d) || p.run !== d.run)) return false;
	switch (p.kind) {
		case "start":
			return (
				d.at === "starting" && (d.step === "starting" || d.step === "creating")
			);
		case "checks":
			return w.checksRun?.n === p.n;
		case "worker": {
			const r = "build" in d && d.build?.workers[p.label];
			return r && r.busy && r.tasks.at(-1) === p.task;
		}
		case "verify":
			return d.at === "verify";
		case "land":
			return d.at === "land" && d.step !== "blocked";
		case "merge": {
			const m = d.at === "build" ? d.build.merging : null;
			return m?.id === p.id && m.worker === p.worker;
		}
		case "arena": {
			const arena = w.activeArenas[p.n];
			return arena?.lead === p.lead && arena.kind === p.brief.kind;
		}
		case "challenge":
			return (
				pending?.at === "challenge" &&
				pending.run === p.n &&
				pending.proposal === p.proposal
			);
		case "close":
			return d.at === "closed";
	}
}
function applyTake(b: Build, t?: Took | null) {
	if (!t) return;
	b.head = t.head;
	b.trunk = t.trunk;
	b.checks = t.checks;
	b.receipts = { sha: t.head, reports: [...t.receipts] };
	b.takeTrunk = null;
}
export function step(work: Readonly<Work>, e: Event, facts: Facts): Step {
	const ignored = { work, actions: [] };
	if ("stamp" in e && e.stamp !== facts.stamp)
		return refuse("This input belongs to an older situation.");
	const w: Work = structuredClone(work),
		design = w.design,
		d = w.delivery,
		b = "build" in d ? d.build : null;
	const actions: Action[] = [];
	const start = (procedure: Procedure) =>
		actions.push({ do: "start", procedure });
	const ask = (key: AskKey, basis: Basis, choices: Choices) =>
		actions.push({ do: "ask", key, basis, choices });
	const tell = (about: About, message: Message) =>
		actions.push({
			do: "tell",
			to: about.role === "worker" ? { worker: about.label } : about.role,
			stamp: ++w.seq,
			about,
			message,
		});
	const desk = (role: Desk, message: Message) => tell({ role }, message);
	const stuck = (retry: Retry, reason: string) => {
		const n = ++w.seq;
		w.stuck[n] = retry;
		ask(`stuck:${n}`, { kind: "stuck", reason }, ["retry", "cancel"]);
	};
	function begin(build: Build | null) {
		const run = ++w.seq;
		w.delivery = build
			? { at: "land", build, step: "landing", run, verifier: null }
			: { at: "starting", step: w.checksRun ? "checks" : "starting", run };
		if (build || !w.checksRun) start({ kind: build ? "land" : "start", run });
	}
	const nextMerge = (b: Build) => {
		if (b.merging) return;
		const worker = b.queue.shift();
		if (worker) {
			b.merging = { id: ++w.seq, worker };
			start({ kind: "merge", ...b.merging });
		}
	};
	function close(outcome: Outcome) {
		for (const key of Object.keys(w.asked))
			actions.push({ do: "withdraw", key });
		for (const conversation of w.agents)
			actions.push({ do: "stop", conversation });
		w.asked = {};
		w.stuck = {};
		design.pending = null;
		w.activeArenas = {};
		if (w.checksRun) w.checksRun = null;
		w.delivery = {
			at: "closed",
			outcome,
			build: b,
			landed: d.at === "handover" ? d.landed : null,
			cas: d.at === "land" && d.step === "cas" ? d.run : null,
		};
		actions.push({
			do: "items",
			outcome:
				outcome === "accepted" || outcome === "rejected" ? "done" : "parked",
		});
		start({ kind: "close" });
		stampDesigner();
	}
	function rescope() {
		if (d.at !== "verify" && d.at !== "land") return;
		if (d.verifier !== null) {
			actions.push({ do: "stop", conversation: d.verifier });
			d.verifier = null;
		}
		w.delivery = { at: "build", build: d.build };
	}
	const stampDesigner = () => actions.push({ do: "stamp", stamp: ++w.seq });
	function resetArenas() {
		design.arena = [];
		design.challenged = false;
	}
	function bind(
		route: Route,
		document: EntryId,
		decision: DecisionId | null,
		text?: string,
	) {
		stampDesigner();
		design.bindings.push({ ...route, document, decision, at: facts.now });
		design.pending = null;
		delete design.reviewRequired;
		design.rounds = [];
		resetArenas();
		design.route = null;
		if (d.at === "unbuilt") begin(null);
		else {
			rescope();
			if (b)
				desk("coordinator", {
					kind: "binding",
					...(text === undefined ? {} : { text }),
				});
		}
	}
	function review(proposal: EntryId, report: string | null, text?: string) {
		stampDesigner();
		design.pending = { at: "review", proposal };
		ask(
			"design",
			{
				kind: "design",
				proposal,
				report,
				...(text === undefined ? {} : { text }),
			},
			["approve", "revise", "decline"],
		);
	}
	const unparking =
		e.kind === "unpark" ||
		(e.kind === "answered" && e.key.startsWith("unpark:"));
	if (d.at === "closed" && !unparking) {
		if (e.kind === "landing" && e.step === "cas" && d.cas === e.run)
			return ignored;
		if (
			d.cas !== null &&
			(e.kind === "landed" || e.kind === "trunk_moved") &&
			e.run === d.cas
		) {
			if (e.kind === "landed" && e.result.kind === "landed")
				d.landed = e.result.landed;
			d.cas = null;
		} else if (e.kind === "cleaned")
			actions.push({
				do: "emit",
				text: `Closed ${d.outcome}. ${d.landed ? `Trunk held ${d.landed.sha}. ` : ""}Branches retained. Kept: ${e.kept.join(", ") || "no worktrees"}.`,
			});
		else if (
			"stamp" in e ||
			e.kind === "created" ||
			e.kind === "authorize" ||
			e.kind === "landing"
		)
			return refuse("The work is closed.");
		else return ignored;
		return { work: w, actions };
	}
	const locked =
		d.at === "handover" || (d.at === "land" && d.step !== "blocked");
	if (
		locked &&
		(e.kind === "ground" ||
			e.kind === "propose" ||
			(e.kind === "routed" && (e.action === "take" || e.action === "build")))
	)
		return refuse("The design cannot change during landing or hand-over.");
	const architecting = Object.values(w.activeArenas).some(
		(arena) => arena?.lead === "designer" && arena.kind === "architecture",
	);
	switch (e.kind) {
		case "ground": {
			if (design.pending || architecting)
				return refuse("Ground needs an open design desk.");
			const { route, reference } = e;
			if (route === "reference") {
				if (!reference?.trim()) return refuse("A reference is required.");
				if (!design.reviewRequired && design.rounds.length)
					return refuse("Only the owner can bind this round.");
				design.route = design.reviewRequired
					? { route: "precedent" }
					: { route, reference };
			} else design.route = { route };
			stampDesigner();
			design.playbook = e.playbook;
			break;
		}
		case "checks":
			if (d.at !== "unbuilt" && (d.at !== "starting" || d.step === "creating"))
				return refuse(
					"The build has already started. File changes to checks in the backlog.",
				);
			if (w.checksRun?.publishing)
				return refuse(
					"Keel is publishing the proven checks. Wait for its message.",
				);
			if (e.plan) {
				w.checksRun = { n: ++w.seq };
				if (d.at === "starting" && d.step === "starting") d.step = "checks";
				start({ kind: "checks", n: w.seq, plan: e.plan });
			} else {
				if (d.at !== "starting" || d.step !== "checks")
					return refuse("The pinned commit already has project checks.");
				w.checksRun = null;
				begin(null);
			}
			break;
		case "checks_needed":
			if (d.at !== "starting" || d.step !== "starting" || d.run !== e.run)
				return ignored;
			d.step = "checks";
			desk("designer", e);
			break;
		case "checks_finished":
			if (w.checksRun?.n !== e.n) return ignored;
			w.checksRun = null;
			if (e.added) {
				w.checksAdded = e.added;
				if (d.at === "starting" && d.step === "checks") begin(null);
			}
			desk("designer", e);
			break;
		case "propose": {
			const { pending, route, arena } = design;
			if (!route) return refuse("Ground the design before proposing.");
			if (architecting)
				return refuse("Wait for the architecture arena before proposing.");
			const hasCandidates = arena.some((result) => result.hasCandidates);
			if (arena.length && !hasCandidates)
				return refuse(
					"The architecture arena has no candidate. Run another before proposing.",
				);
			if (
				route.route === "precedent" &&
				design.playbook === "feature" &&
				!hasCandidates
			)
				return refuse(
					"Run an architecture arena and get a candidate before proposing a feature for owner review.",
				);
			if (pending && pending.at !== "review")
				return refuse("Wait for the challenger.");
			if (route.route === "reference") {
				bind(route, e.document, null, e.text);
				break;
			}
			if (pending && w.asked.design) {
				design.rounds.push({
					proposal: pending.proposal,
					decision: w.asked.design,
				});
				delete w.asked.design;
			}
			rescope();
			if (hasCandidates && !design.challenged) {
				const n = ++w.seq;
				design.pending = { at: "challenge", proposal: e.document, run: n };
				start({
					kind: "challenge",
					n,
					proposal: e.document,
					results: arena.map(({ result }) => result),
				});
			} else review(e.document, null, e.text);
			break;
		}
		case "arena": {
			const { lead, brief } = e;
			if (lead === "designer" && brief.kind === "implementation")
				return refuse("The coordinator runs implementation arenas.");
			if (
				lead === "designer" &&
				brief.kind === "architecture" &&
				(locked || design.pending || !design.route)
			)
				return refuse(
					"An architecture arena needs an open, grounded design desk.",
				);
			const n = ++w.seq;
			w.activeArenas[n] = { lead, kind: brief.kind };
			start({ kind: "arena", n, lead, brief });
			break;
		}
		case "arena_done": {
			const { lead, brief, attempts } = e.result;
			const active = w.activeArenas[e.n];
			if (active?.lead !== lead || active.kind !== brief.kind) return ignored;
			delete w.activeArenas[e.n];
			w.arenas ??= [];
			w.arenas.push(e.entry);
			if (lead === "designer" && brief.kind === "architecture")
				design.arena.push({
					result: e.entry,
					hasCandidates: attempts.some((attempt) => attempt.label !== null),
				});
			desk(lead, e);
			break;
		}
		case "challenged":
			if (design.pending?.at !== "challenge" || design.pending.run !== e.n)
				return ignored;
			design.challenged = true;
			review(design.pending.proposal, e.report);
			desk("designer", e);
			break;
		case "unpark":
			ask(`unpark:${e.item}`, e, ["start", "leave_parked"]);
			break;
		case "request_cancel":
			ask("cancel", e, ["cancel", "continue"]);
			break;
		case "filed":
			desk(e.to, e);
			break;
		case "routed":
			if (e.action === "build") {
				if (!b) return refuse("The build cannot take this item.");
				rescope();
				desk("coordinator", e);
			} else if (e.action === "design") {
				desk("designer", e);
			} else if (e.action === "take") {
				design.reviewRequired = true;
				if (design.playbook) design.route = { route: "precedent" };
				if (design.pending?.at === "review" && w.asked.design) {
					design.rounds.push({
						proposal: design.pending.proposal,
						decision: w.asked.design,
					});
					delete w.asked.design;
					actions.push({ do: "withdraw", key: "design" });
				}
				design.pending = null;
				rescope();
			}
			break;
		case "answered": {
			const { key, decision, choice } = e;
			if (key.startsWith("question:") || w.asked[key] !== decision)
				return ignored;
			delete w.asked[key];
			const pending = design.pending;
			if (key === "cancel") {
				if (choice === "cancel") close("cancelled");
			} else if (key === "design") {
				if (pending?.at !== "review") return ignored;
				design.rounds.push({ proposal: pending.proposal, decision });
				design.pending = null;
				if (choice === "decline") {
					delete design.reviewRequired;
					resetArenas();
					if (!design.bindings.length) close("declined");
					else {
						design.route = null;
						design.rounds = [];
						desk("designer", e);
					}
				} else if (choice === "approve")
					bind({ route: "precedent" }, pending.proposal, decision);
				else desk("designer", e);
			} else if (key === "handover" && d.at === "handover") {
				if (choice !== "accept" && choice !== "reject") return ignored;
				close(choice === "accept" ? "accepted" : "rejected");
				if (choice === "reject") actions.push({ do: "follow_up", decision });
			} else if (key.startsWith("unpark:")) {
				if (choice === "start")
					actions.push({
						do: "take_parked",
						item: Number(key.slice(7)),
					});
			} else if (key.startsWith("stuck:")) {
				const n = Number(key.slice(6)),
					r = w.stuck[n];
				delete w.stuck[n];
				if (!r) return ignored;
				if (choice === "cancel") close("cancelled");
				else if (choice === "retry") {
					if ("agent" in r) desk(r.agent, e);
					else if (
						(d.at === "starting" || d.at === "land") &&
						d.step === "blocked" &&
						(r.procedure.kind === "start" || r.procedure.kind === "land") &&
						d.run === r.procedure.run
					)
						begin(b);
					else if (current(w, r.procedure)) start(r.procedure);
				}
			}
			break;
		}
		case "started":
			if (!current(w, { kind: "start", run: e.run }) || d.at !== "starting")
				return ignored;
			if (!e.build.checks.length) {
				d.step = "blocked";
				stuck(
					{ procedure: { kind: "start", run: d.run } },
					"No checks at the pinned trunk.",
				);
			} else {
				w.delivery = { at: "build", build: e.build };
				desk("coordinator", { kind: "binding" });
			}
			break;
		case "authorize":
			if (
				!current(w, e.by) ||
				(e.document !== undefined &&
					design.bindings.at(-1)?.document !== e.document)
			)
				return refuse("This procedure no longer owns this design.");
			if (e.by.kind === "checks") {
				w.checksRun!.publishing = true;
				break;
			}
			if (e.by.kind === "start" && d.at === "starting") {
				d.step = "creating";
				break;
			}
			if (b && e.worktree && e.by.kind === "worker") {
				b.workers[e.by.label]!.worktree = e.worktree;
				break;
			}
			return ignored;
		case "created":
			if (!current(w, e.by))
				return refuse("This procedure no longer owns the work.");
			w.agents = [...new Set([...w.agents, ...e.conversations])];
			if (
				(e.by.kind === "verify" || e.by.kind === "land") &&
				(d.at === "verify" || d.at === "land")
			)
				d.verifier = e.conversations.at(-1) ?? d.verifier;
			break;
		case "assign": {
			if (d.at !== "build")
				return refuse("Workers can only be assigned during Build.");
			const b = d.build;
			const label = e.worker ?? `w${Object.keys(b.workers).length + 1}`;
			if (e.worker !== undefined && !Object.hasOwn(b.workers, label))
				return refuse("Unknown worker.");
			const r = b.workers[label] ?? {
				conversation: null,
				worktree: null,
				tasks: [],
				busy: false,
				merged: null,
			};
			if (r.busy || b.merging?.worker === label || b.queue.includes(label))
				return refuse("This worker has unfinished work.");
			r.busy = true;
			r.tasks.push(e.task);
			b.workers[label] = r;
			if (r.worktree) tell({ role: "worker", label, task: e.task }, e);
			else start({ kind: "worker", label, task: e.task, base: b.head });
			break;
		}
		case "worker_ready": {
			const r = b?.workers[e.label];
			if (!r?.busy || r.tasks.at(-1) !== e.task || r.conversation)
				return ignored;
			r.worktree = e.worktree;
			r.conversation = e.conversation;
			tell(
				{ role: "worker", label: e.label, task: e.task },
				{ kind: "assign", task: e.task, text: e.text },
			);
			break;
		}
		case "settled": {
			const a = e.about;
			if (a.role === "worker") {
				const r = b?.workers[a.label];
				if (!r?.busy || r.tasks.at(-1) !== a.task) return ignored;
				r.busy = false;
				r.report = e.failure ?? e.answer ?? "";
				desk("coordinator", e);
			} else if (e.failure !== null) stuck({ agent: a.role }, e.failure);
			else return ignored;
			break;
		}
		case "merge": {
			if (d.at !== "build") return refuse("Merge requires Build.");
			const b = d.build,
				r = b.workers[e.worker];
			if (
				!r?.worktree ||
				!r.conversation ||
				r.busy ||
				b.merging?.worker === e.worker ||
				b.queue.includes(e.worker)
			)
				return refuse("Worker is not ready to merge.");
			b.queue.push(e.worker);
			nextMerge(b);
			break;
		}
		case "merged": {
			if (d.at !== "build" || d.build.merging?.id !== e.id) return ignored;
			const b = d.build,
				worker = b.merging!.worker,
				r = e.result;
			if (r.kind === "merged") {
				b.head = r.sha;
				b.receipts = { sha: r.sha, reports: [...r.reports] };
				b.workers[worker]!.merged = r.workerHead;
			}
			b.merging = null;
			desk("coordinator", { kind: "merge_result", worker, result: r });
			nextMerge(b);
			break;
		}
		case "finish":
			if (
				d.at !== "build" ||
				!settled(w) ||
				d.build.receipts?.sha !== d.build.head ||
				d.build.merging ||
				d.build.queue.length
			)
				return refuse(
					"Finish needs a merged, settled build with no merge in flight.",
				);
			d.build.report = e.report;
			w.delivery = {
				at: "verify",
				build: d.build,
				run: ++w.seq,
				verifier: null,
			};
			start({ kind: "verify", run: w.seq });
			break;
		case "verified":
			if (d.at !== "verify" || d.run !== e.run) return ignored;
			if (e.outcome === "pass" && settled(w)) {
				d.build.fullPass = d.build.head;
				begin(d.build);
			} else {
				w.delivery = { at: "build", build: d.build };
				desk("coordinator", e);
			}
			break;
		case "landing":
			if (
				d.at === "land" &&
				d.run === e.run &&
				d.step === "cas" &&
				e.step === "cas"
			)
				return ignored;
			if (
				d.at !== "land" ||
				d.step !== "landing" ||
				d.run !== e.run ||
				!settled(w)
			)
				return refuse("This landing is no longer authorized.");
			if (e.step === "cas") d.step = "cas";
			break;
		case "trunk_moved":
			if (
				d.at !== "land" ||
				!["cas", "landing"].includes(d.step) ||
				d.run !== e.run
			)
				return ignored;
			applyTake(d.build, e.took);
			d.step = "landing";
			d.verifier = null;
			start({ kind: "land", run: d.run });
			break;
		case "landed": {
			if (
				d.at !== "land" ||
				d.run !== e.run ||
				(d.step !== "cas" && d.step !== "landing")
			)
				return ignored;
			const r = e.result;
			applyTake(d.build, r.took);
			if (r.kind === "landed") {
				if (d.step !== "cas") return ignored;
				w.delivery = { at: "handover", build: d.build, landed: r.landed };
				actions.push({ do: "items" });
				ask("handover", { kind: "handover" }, ["accept", "reject"]);
			} else {
				const b = d.build;
				if (r.kind === "obstructed") {
					d.step = "blocked";
					stuck({ procedure: { kind: "land", run: d.run } }, r.reason);
				} else {
					b.takeTrunk = r.takeTrunk;
					w.delivery = { at: "build", build: b };
					desk("coordinator", e);
					nextMerge(b);
				}
			}
			break;
		}
		case "blocked":
			if (!current(w, e.procedure)) return ignored;
			if (
				(e.procedure.kind === "start" || e.procedure.kind === "land") &&
				(d.at === "starting" || d.at === "land")
			)
				d.step = "blocked";
			stuck({ procedure: e.procedure }, e.reason);
			break;
		case "cleaned":
			return ignored;
	}
	return { work: w, actions };
}
