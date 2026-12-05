import type { DecisionId } from "tau";
import type { ConversationId, EntryId } from "tau/durable";
import type { CheckReport, Sha, Worker } from "./repo/index.ts";
import type {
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
type SlotUse = "init-trunk" | "land";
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
	| { kind: "landed"; landed: Landed; took?: Took | null; review?: string }
	| {
			kind: "returned";
			reason: "conflict" | "checks_failed" | "blocked" | "unsettled";
			detail: string;
			takeTrunk: Sha | null;
			took: Took | null;
	  }
	| { kind: "obstructed"; reason: string; took: Took | null };
export type Procedure =
	| { kind: "start" | "verify" | "land"; run: number }
	| { kind: "worker"; label: string; task: EntryId; base: Sha }
	| { kind: "merge"; id: number; worker: string }
	| { kind: "arena"; n: number; question: string; rubric: string }
	| { kind: "challenge"; n: number; proposal: EntryId; result: EntryId }
	| { kind: "close" };
type Command =
	| {
			kind: "ground";
			name: string;
			playbook: string;
			route: "reference" | "precedent" | "ambiguous";
			reference?: string;
			readings?: readonly [string, string];
	  }
	| { kind: "propose"; document: EntryId }
	| { kind: "arena"; question: string; rubric: string }
	| { kind: "ask"; from: Desk; question: string; choices: Choices }
	| { kind: "request_cancel" }
	| {
			kind: "routed";
			item: ItemId;
			action: RouteAction;
			filedByCoordinator: boolean;
	  }
	| { kind: "unpark"; item: ItemId }
	| { kind: "assign"; task: EntryId; worker?: string }
	| { kind: "merge"; worker: string }
	| { kind: "finish" };
export type Event =
	| (Command & { stamp: number })
	| { kind: "filed"; item: ItemId }
	| { kind: "answered"; key: AskKey; decision: DecisionId; choice: string }
	| { kind: "started"; run: number; build: Build }
	| { kind: "authorize"; by: Procedure; document?: EntryId; worktree?: Worker }
	| { kind: "created"; by: Procedure; conversations: readonly ConversationId[] }
	| {
			kind: "worker_ready";
			label: string;
			conversation: ConversationId;
			worktree: Worker;
			task: EntryId;
	  }
	| {
			kind: "settled";
			about: About;
			answer: string | null;
			failure: string | null;
	  }
	| { kind: "merged"; id: number; result: MergeResult }
	| { kind: "verified"; run: number; outcome: "pass" | "block"; text: string }
	| { kind: "slot_granted"; run: number; use: SlotUse }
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
	  >
	| Extract<Command, { kind: "assign" | "routed" }>
	| { kind: "continue" | "binding" }
	| { kind: "merge_result"; worker: string; result: MergeResult };
type Basis =
	| Of<"ask" | "unpark" | "request_cancel">
	| { kind: "reading"; readings: readonly [string, string] }
	| { kind: "design"; proposal: EntryId; report: string | null }
	| { kind: "stuck"; reason: string }
	| { kind: "handover"; landed: Landed; review?: string };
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
	| { do: "withdraw"; key: AskKey }
	| { do: "start"; procedure: Procedure }
	| { do: "stop"; conversation: ConversationId }
	| { do: "slot"; op: "join" | "leave"; use: SlotUse; run: number }
	| { do: "items"; outcome: "done" | "parked" }
	| { do: "follow_up"; decision: DecisionId }
	| { do: "take_parked"; item: ItemId; decision: DecisionId }
	| { do: "name" | "emit"; text: string };
export type Facts = Readonly<{
	now: number;
	maxWorkers: number;
	stamp: number | null;
}>;
export type Step =
	| { refused: string }
	| { work: Work; actions: readonly Action[] };
export const settled = (w: Readonly<Work>) => w.design.pending === null;
const refuse = (refused: string) => ({ refused });
function current(w: Work, p: Procedure) {
	const d = w.delivery,
		{ arena, pending } = w.design;
	if ("run" in p && (!("run" in d) || p.run !== d.run)) return false;
	switch (p.kind) {
		case "start":
			return d.at === "starting" && d.step === "starting";
		case "worker": {
			const r = "build" in d && d.build?.workers[p.label];
			return r && r.busy && r.tasks.at(-1) === p.task;
		}
		case "verify":
			return d.at === "verify";
		case "land":
			return (
				d.at === "land" &&
				d.step !== "queued" &&
				d.step !== "blocked" &&
				!d.returning
			);
		case "merge": {
			const m = d.at === "build" ? d.build.merging : null;
			return m?.id === p.id && m.worker === p.worker;
		}
		case "arena":
			return arena?.n === p.n && arena.running;
		case "challenge":
			return (
				pending?.at === "challenge" &&
				pending.arena === p.n &&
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
	const slot = (op: "join" | "leave", use: SlotUse, run: number) =>
		actions.push({ do: "slot", op, use, run });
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
	function queue(build: Build | null) {
		const run = ++w.seq,
			waiting = { step: "queued", run } as const;
		w.delivery = build
			? { at: "land", build, ...waiting, returning: false, verifier: null }
			: { at: "starting", ...waiting };
		slot("join", build ? "land" : "init-trunk", run);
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
		for (const key of Object.keys(w.asked) as AskKey[])
			actions.push({ do: "withdraw", key });
		for (const conversation of w.agents)
			actions.push({ do: "stop", conversation });
		if ((d.at === "starting" || d.at === "land") && d.step === "queued")
			slot("leave", d.at === "land" ? "land" : "init-trunk", d.run);
		w.asked = {};
		w.stuck = {};
		design.pending = null;
		w.delivery = {
			at: "closed",
			outcome,
			build: b,
			landed: d.at === "handover" ? d.landed : null,
			cas: d.at === "land" && d.step === "cas" ? d.run : null,
			...(d.at === "land" &&
				["landing", "cas"].includes(d.step) && { holder: d.run }),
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
		if (d.at === "land") {
			if (d.step === "landing") {
				d.returning = true;
				return;
			}
			if (d.step === "queued") slot("leave", "land", d.run);
		}
		w.delivery = { at: "build", build: d.build };
	}
	const stampDesigner = () => actions.push({ do: "stamp", stamp: ++w.seq });
	function bind(route: Route, document: EntryId, decision: DecisionId | null) {
		stampDesigner();
		design.bindings.push({ ...route, document, decision, at: facts.now });
		design.pending = null;
		design.rounds = [];
		design.arena = null;
		design.route = null;
		if (d.at === "unbuilt") queue(null);
		else {
			rescope();
			if (b) desk("coordinator", { kind: "binding" });
		}
	}
	function review(proposal: EntryId, report: string | null) {
		stampDesigner();
		design.pending = { at: "review", proposal };
		ask("design", { kind: "design", proposal, report }, [
			"approve",
			"revise",
			"decline",
		]);
	}
	const unparking =
		e.kind === "unpark" ||
		(e.kind === "answered" && e.key.startsWith("unpark:"));
	if (d.at === "closed" && !unparking) {
		if (e.kind === "landing" && e.step === "cas" && d.cas === e.run)
			return ignored;
		if (
			(e.kind === "landed" || e.kind === "trunk_moved") &&
			e.run === d.holder
		) {
			if (e.kind === "landed" && e.result.kind === "landed") {
				if (e.run !== d.cas) return ignored;
				d.landed = e.result.landed;
			}
			slot("leave", "land", e.run);
			delete d.holder;
			d.cas = null;
		} else if (e.kind === "started") slot("leave", "init-trunk", e.run);
		else if (e.kind === "blocked" && e.procedure.kind === "start")
			slot("leave", "init-trunk", e.procedure.run);
		else if (e.kind === "cleaned")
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
	const locked = d.at === "handover" || (d.at === "land" && d.step === "cas");
	switch (e.kind) {
		case "ground": {
			if (locked || design.pending || design.arena?.running)
				return refuse("Ground needs an open design desk.");
			const { route, reference, readings } = e;
			if (route === "reference") {
				if (!reference?.trim()) return refuse("A reference is required.");
				if (design.rounds.length || design.arena)
					return refuse("Only the owner can bind this round.");
				design.route = { route, reference };
			} else if (route === "precedent") design.route = { route };
			else {
				const [a, b] = readings?.map((r) => r.trim()) ?? [];
				if (!a || !b || a === b || readings?.length !== 2)
					return refuse("Give two distinct readings.");
				design.route = null;
				design.pending = { at: "reading", readings: [...readings] };
				ask("reading", { kind: "reading", readings }, [
					"first",
					"second",
					"decline",
				]);
				rescope();
			}
			stampDesigner();
			design.playbook = e.playbook;
			w.name = e.name;
			actions.push({ do: "name", text: e.name });
			break;
		}
		case "propose": {
			const { pending, route, arena } = design;
			if (locked || !route || arena?.running)
				return refuse("Cannot propose until Ground and any arena finish.");
			if (arena && !arena.result)
				return refuse(
					"The arena has no candidate. Run another arena before proposing.",
				);
			if (pending && pending.at !== "review")
				return refuse("Wait for the reading or challenger.");
			if (route.route === "reference") {
				bind(route, e.document, null);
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
			if (arena?.result && !arena.challenged) {
				design.pending = {
					at: "challenge",
					proposal: e.document,
					arena: arena.n,
				};
				start({
					kind: "challenge",
					n: arena.n,
					proposal: e.document,
					result: arena.result,
				});
			} else review(e.document, null);
			break;
		}
		case "arena":
			if (
				locked ||
				design.pending ||
				design.route?.route !== "precedent" ||
				design.arena?.running
			)
				return refuse("An arena needs a settled precedent route.");
			design.arena = { n: ++w.seq, running: true };
			start({
				kind: "arena",
				n: w.seq,
				question: e.question,
				rubric: e.rubric,
			});
			break;
		case "arena_done":
			if (design.arena?.n !== e.n || !design.arena.running) return ignored;
			design.arena = {
				n: e.n,
				running: false,
				result: e.result.attempts.some((attempt) => attempt.label)
					? e.entry
					: null,
				challenged: false,
			};
			desk("designer", e);
			break;
		case "challenged":
			if (
				design.pending?.at !== "challenge" ||
				design.arena?.n !== e.n ||
				design.arena.running
			)
				return ignored;
			design.arena.challenged = true;
			review(design.pending.proposal, e.report);
			desk("designer", e);
			break;
		case "ask":
			ask(`question:${e.from}:${++w.seq}`, e, e.choices);
			break;
		case "unpark":
			ask(`unpark:${e.item}`, e, ["start", "leave_parked"]);
			break;
		case "request_cancel":
			ask("cancel", e, ["cancel", "continue"]);
			break;
		case "filed":
			desk("designer", e);
			break;
		case "routed":
			if (e.action === "take" && locked)
				return refuse("The design desk cannot take this item.");
			if (e.action === "build") {
				if (!b || locked) return refuse("The build cannot take this item.");
				rescope();
			}
			if (b && (e.action === "build" || e.filedByCoordinator))
				desk("coordinator", e);
			break;
		case "answered": {
			const { key, decision, choice } = e;
			if (w.asked[key] !== decision) return ignored;
			delete w.asked[key];
			const pending = design.pending;
			if (key === "cancel") {
				if (choice === "cancel") close("cancelled");
			} else if (key === "reading" || key === "design") {
				if (pending?.at !== (key === "design" ? "review" : "reading"))
					return ignored;
				if (pending.at === "review")
					design.rounds.push({ proposal: pending.proposal, decision });
				design.pending = null;
				if (choice === "decline") {
					if (!design.bindings.length) close("declined");
					else {
						design.route = null;
						design.rounds = [];
						design.arena = null;
						desk("designer", e);
					}
				} else if (choice === "approve" && pending.at === "review")
					bind({ route: "precedent" }, pending.proposal, decision);
				else {
					if (key === "reading") design.route = null;
					desk("designer", e);
				}
			} else if (key === "handover" && d.at === "handover") {
				if (choice !== "accept" && choice !== "reject") return ignored;
				close(choice === "accept" ? "accepted" : "rejected");
				if (choice === "reject") actions.push({ do: "follow_up", decision });
			} else if (key.startsWith("question:"))
				desk(
					key.startsWith("question:designer:") ? "designer" : "coordinator",
					e,
				);
			else if (key.startsWith("unpark:")) {
				if (choice === "start")
					actions.push({
						do: "take_parked",
						item: Number(key.slice(7)),
						decision,
					});
			} else if (key.startsWith("stuck:")) {
				const n = Number(key.slice(6)),
					r = w.stuck[n];
				delete w.stuck[n];
				if (!r) return ignored;
				if (choice === "cancel") close("cancelled");
				else if (choice === "retry") {
					if ("agent" in r) desk(r.agent, { kind: "continue" });
					else if (
						(d.at === "starting" || d.at === "land") &&
						d.step === "blocked" &&
						(r.procedure.kind === "start" || r.procedure.kind === "land") &&
						d.run === r.procedure.run
					)
						queue(b);
					else if (current(w, r.procedure)) start(r.procedure);
				}
			}
			break;
		}
		case "slot_granted":
			if (d.at !== "starting" && d.at !== "land") return ignored;
			if (d.step !== "queued" || d.run !== e.run) return ignored;
			if (d.at === "starting" && e.use === "init-trunk") {
				d.step = "starting";
				start({ kind: "start", run: e.run });
			} else if (d.at === "land" && e.use === "land" && settled(w)) {
				d.step = "landing";
				start({ kind: "land", run: e.run });
			} else return ignored;
			break;
		case "started":
			if (d.at !== "starting" || d.step !== "starting" || d.run !== e.run)
				return ignored;
			slot("leave", "init-trunk", d.run);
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
			const b = d.build,
				workers = Object.values(b.workers);
			if (workers.filter((r) => r.busy).length >= facts.maxWorkers)
				return refuse("All worker slots are busy.");
			const label = e.worker ?? `w${workers.length + 1}`;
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
				{ kind: "assign", task: e.task },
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
				queue(d.build);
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
				d.returning ||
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
			if (d.returning) {
				w.delivery = { at: "build", build: d.build };
				slot("leave", "land", d.run);
				desk("coordinator", { kind: "binding" });
			} else {
				d.step = "landing";
				d.verifier = null;
				start({ kind: "land", run: d.run });
			}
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
				ask(
					"handover",
					{
						kind: "handover",
						landed: r.landed,
						...(r.review && { review: r.review }),
					},
					["accept", "reject"],
				);
			} else {
				const b = d.build;
				if (r.kind === "obstructed" && !d.returning) {
					d.step = "blocked";
					stuck({ procedure: { kind: "land", run: d.run } }, r.reason);
				} else {
					if (r.kind === "returned") b.takeTrunk = r.takeTrunk;
					w.delivery = { at: "build", build: b };
					desk("coordinator", e);
					nextMerge(b);
				}
			}
			slot("leave", "land", d.run);
			break;
		}
		case "blocked":
			if (!current(w, e.procedure)) return ignored;
			if (
				(e.procedure.kind === "start" || e.procedure.kind === "land") &&
				(d.at === "starting" || d.at === "land")
			) {
				d.step = "blocked";
				slot("leave", d.at === "land" ? "land" : "init-trunk", d.run);
			}
			stuck({ procedure: e.procedure }, e.reason);
			break;
		case "cleaned":
			return ignored;
	}
	return { work: w, actions };
}
