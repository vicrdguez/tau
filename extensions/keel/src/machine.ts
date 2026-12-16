import type { DecisionId } from "tau";
import type { ConversationId, EntryId, TaskId } from "tau/durable";
import type { CheckReport, Sha, Worker } from "./repo/index.ts";
import type {
	ArenaBrief,
	ArenaResult,
	AskKey,
	Build,
	Cleanup,
	Desk,
	ItemId,
	Landed,
	MergeGroup,
	Outcome,
	Publication,
	Retry,
	Route,
	RouteAction,
	Work,
} from "./work.ts";
export const mergeMembers = (group: MergeGroup | string) =>
	typeof group === "string"
		? [group]
		: [group.worker, ...(group.companions ?? [])];

type Choices = readonly [string, ...string[]];
export type Took = Pick<Build, "head" | "trunk" | "checks"> & {
	receipts: readonly CheckReport[];
};
export type About =
	| { role: Desk }
	| { role: "worker"; label: string; task: EntryId };
type WorkerAddress = Extract<About, { role: "worker" }> & {
	conversation: ConversationId;
};
export type MergeResult =
	| {
			kind: "merged";
			sha: Sha;
			workerHead: Sha;
			companionHeads?: readonly Sha[];
			reports: readonly CheckReport[];
			verdict: string;
	  }
	| { kind: "blocked"; text: string }
	| { kind: "checks_failed"; reports: CheckReport[] }
	| { kind: "conflict"; paths: string[] }
	| { kind: "dirty"; files: string[] }
	| { kind: "not_descendant" }
	| { kind: "obstructed"; reason: string };
export type LandResult =
	| {
			kind: "landed";
			landed: Landed;
			took?: Took | null;
			publication?: Publication;
	  }
	| {
			kind: "returned";
			reason: "conflict" | "checks_failed" | "blocked";
			detail: string;
			takeTrunk: Sha | null;
			took: Took | null;
	  }
	| { kind: "obstructed"; reason: string; took: Took | null };
export type Procedure =
	| { kind: "start" | "verify" | "land"; run: number }
	| ({ kind: "worker"; label: string; task: EntryId } & (
			| { base: Sha }
			| { reuse: Worker }
	  ))
	| ({ kind: "merge"; id: number } & MergeGroup)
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
			route: Route["route"];
			reason?: string;
			reference?: string;
	  }
	| { kind: "checks"; file: string; extra?: Work["extraChecks"] }
	| {
			kind: "propose";
			document: EntryId;
			text?: string;
			challenge?: boolean;
			resolution?: string;
	  }
	| { kind: "arena"; lead: Desk; brief: ArenaBrief; replace?: boolean }
	| { kind: "request_cancel"; reason?: string }
	| {
			kind: "routed";
			item: ItemId;
			action: RouteAction;
			designer?: boolean;
			note: string;
			text: string;
	  }
	| { kind: "unpark"; item: ItemId; text: string }
	| { kind: "assign"; task: EntryId; worker?: string }
	| { kind: "steer"; worker: string; text: string }
	| ({ kind: "merge" } & MergeGroup)
	| { kind: "finish"; report: EntryId };
export type Event =
	| (Command & { stamp: number })
	| { kind: "reopen_design"; decision: DecisionId }
	| { kind: "filed"; to: Desk; text: string }
	| {
			kind: "answered";
			key: string;
			decision: DecisionId;
			choice: string;
			resumeDesigner?: true;
	  }
	| {
			kind: "started";
			run: number;
			build: Build;
			checksAdded?: NonNullable<Work["checksAdded"]>;
	  }
	| { kind: "checks_needed"; run: number; task: TaskId; text: string }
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
			input: string;
			answer: string | null;
			failure: string | null;
	  }
	| {
			kind: "worker_notice";
			from: WorkerAddress;
			notice: "not_delivered" | "late_answer" | "unanswered";
			text: string;
	  }
	| { kind: "merged"; id: number; result: MergeResult }
	| {
			kind: "verified";
			run: number;
			outcome: "pass" | "block";
			text: string;
			reports?: CheckReport[];
	  }
	| { kind: "landing"; run: number; step: "take" | "cas" }
	| { kind: "trunk_moved"; run: number; took?: Took | null }
	| { kind: "landed"; run: number; result: LandResult }
	| { kind: "arena_done"; n: number; entry: EntryId; result: ArenaResult }
	| { kind: "challenged"; n: number; report: string }
	| { kind: "blocked"; procedure: Procedure; reason: string }
	| ({ kind: "cleaned" } & Cleanup);
type Of<K extends Event["kind"]> = Extract<Event, { kind: K }>;
type DeskMessage =
	| Of<
			| "answered"
			| "filed"
			| "settled"
			| "verified"
			| "landed"
			| "arena_done"
			| "challenged"
			| "checks_needed"
			| "worker_notice"
	  >
	| Extract<Command, { kind: "routed" }>
	| { kind: "binding"; text?: string }
	| { kind: "resend"; texts: readonly string[]; decision: DecisionId }
	| { kind: "merge_result"; members: string[]; result: MergeResult };
type WorkerMessage = { kind: "assign" } | { kind: "steer"; text: string };
type Basis =
	| Of<"unpark">
	| (Of<"request_cancel"> & { resumeDesigner?: true })
	| ({ kind: "design"; proposal: EntryId } & ReviewContext)
	| { kind: "stuck"; reason: string }
	| { kind: "handover" };
type ReviewContext = { text?: string; reopened?: true };
export type Action =
	| { do: "stamp"; stamp: number }
	| ({ do: "tell"; stamp: number } & (
			| { to: Desk; message: DeskMessage }
			| { to: WorkerAddress; message: WorkerMessage }
	  ))
	| { do: "ask"; key: AskKey; basis: Basis; choices: Choices }
	| { do: "withdraw"; key: string }
	| { do: "start"; procedure: Procedure }
	| { do: "stop"; conversation: ConversationId }
	| { do: "items"; outcome?: "done" | "parked" }
	| { do: "follow_up"; decision: DecisionId }
	| { do: "take_parked"; item: ItemId }
	| { do: "save_design"; decision: DecisionId }
	| { do: "emit"; text: string };
export type Facts = Readonly<{
	now: number;
	stamp: number | null;
	running: ConversationId | null;
	maxWorkers?: number;
}>;
export type Step =
	| { refused: string }
	| { work: Work; actions: readonly Action[] };
export const settled = (w: Readonly<Work>) =>
	w.design.pending === null &&
	!w.design.reviewRequired &&
	!w.design.escalated?.length;
export function deferredProposal(w: Readonly<Work>, decision: DecisionId) {
	const { pending, rounds } = w.design;
	const round = rounds.at(-1);
	if (
		w.delivery.at === "unbuilt" &&
		pending?.at === "deferred" &&
		round?.decision === decision &&
		round.proposal === pending.proposal
	)
		return pending.proposal;
}
const refuse = (refused: string) => ({ refused });
function availability(b: Build, label: string, running: ConversationId | null) {
	const r = Object.hasOwn(b.workers, label) && b.workers[label];
	if (!r) return { at: "unknown" } as const;
	if (
		(b.merging && mergeMembers(b.merging).includes(label)) ||
		b.queue.some((slot) => mergeMembers(slot).includes(label))
	)
		return { at: "merging" } as const;
	if (r.conversation === null) return { at: "opening" } as const;
	if (r.conversation === running) return { at: "running", r } as const;
	if (r.busy) return { at: "assigned" } as const;
	if (r.merged !== null) return { at: "merged" } as const;
	return { at: "reported", r } as const;
}
function current(w: Work, p: Procedure) {
	const d = w.delivery,
		{ pending } = w.design;
	if ("run" in p && (!("run" in d) || p.run !== d.run)) return false;
	switch (p.kind) {
		case "start":
			return d.at === "starting" && d.step !== "blocked";
		case "worker": {
			const r = "build" in d && d.build?.workers[p.label];
			return (
				r && r.busy && r.conversation === null && r.tasks.at(-1) === p.task
			);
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
export function publicationText(publication?: Publication | string) {
	return typeof publication === "string"
		? publication
		: publication && "text" in publication
			? publication.text
			: "";
}
export function cleanupLines(result: Cleanup) {
	return [
		`Removed: ${result.removed.join(", ") || "none"}.`,
		`Kept: ${result.kept.join("; ") || "none"}.`,
	];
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
	const desk = (to: Desk, message: DeskMessage) =>
		actions.push({ do: "tell", to, stamp: ++w.seq, message });
	const worker = (to: WorkerAddress, message: WorkerMessage) =>
		actions.push({ do: "tell", to, stamp: ++w.seq, message });
	const stuck = (id: number | Desk, retry: Retry, reason: string) => {
		w.stuck[id] = retry;
		ask(`stuck:${id}`, { kind: "stuck", reason }, ["retry", "cancel"]);
	};
	const blocked = (procedure: Procedure, reason: string) =>
		stuck(++w.seq, { procedure }, reason);
	function begin(build: Build | null, accepted?: Landed) {
		const run = ++w.seq;
		w.delivery = build
			? {
					at: "land",
					build,
					step: "landing",
					run,
					verifier: null,
					...(accepted && { accepted }),
				}
			: { at: "starting", step: "starting", run };
		start({ kind: build ? "land" : "start", run });
	}
	const nextMerge = (b: Build) => {
		if (b.merging) return;
		const slot = b.queue.shift();
		if (slot) {
			b.merging = {
				id: ++w.seq,
				...(typeof slot === "string" ? { worker: slot } : slot),
			};
			if (b.queuedAt) delete b.queuedAt[b.merging.worker];
			start({ kind: "merge", ...b.merging });
		}
	};
	function close(outcome: Outcome, published?: Publication) {
		for (const key of Object.keys(w.asked))
			actions.push({ do: "withdraw", key });
		for (const conversation of w.agents)
			actions.push({ do: "stop", conversation });
		w.asked = {};
		w.stuck = {};
		design.pending = null;
		w.activeArenas = {};
		w.delivery = {
			at: "closed",
			outcome,
			build: b,
			landed:
				d.at === "handover"
					? d.landed
					: d.at === "land"
						? (d.accepted ?? null)
						: null,
			publication: published ?? {
				kind: "skipped",
				reason:
					outcome !== "accepted"
						? "not_accepted"
						: d.at === "handover" && !d.landed.changed
							? "unchanged"
							: "local",
			},
			cas: !published && d.at === "land" && d.step === "cas" ? d.run : null,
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
		design.arena = [];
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
	const canDefer = d.at === "unbuilt" && !design.bindings.length;
	const designChoices: Choices = canDefer
		? ["approve", "revise", "decline", "send to backlog"]
		: ["approve", "revise", "decline"];
	function review(proposal: EntryId, context: ReviewContext = {}) {
		stampDesigner();
		design.pending = { at: "review", proposal };
		ask("design", { kind: "design", proposal, ...context }, designChoices);
	}
	if (e.kind === "reopen_design") {
		const proposal = deferredProposal(w, e.decision);
		if (proposal === undefined)
			return refuse("This saved design is no longer available.");
		review(proposal, { reopened: true });
		return { work: w, actions };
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
			if (e.kind === "landed" && e.result.kind === "landed") {
				d.landed = e.result.landed;
				if (e.result.publication) d.publication = e.result.publication;
			}
			d.cas = null;
		} else if (e.kind === "cleaned") {
			d.cleanup = { removed: e.removed, kept: e.kept };
			actions.push({
				do: "emit",
				text: [
					`Closed ${d.outcome}.`,
					d.landed && `Revision ${d.landed.sha}.`,
					publicationText(d.publication),
					...cleanupLines(d.cleanup),
				]
					.filter(Boolean)
					.join(" "),
			});
		} else if (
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
			(e.kind === "routed" &&
				(e.action === "take" ||
					e.action === "build" ||
					e.action === "apply" ||
					e.action === "design")))
	)
		return refuse("The design cannot change during landing or hand-over.");
	if (
		design.pending?.at === "deferred" &&
		(e.kind === "propose" || (e.kind === "routed" && e.action === "take"))
	)
		return refuse("Reopen this saved design with unpark before changing it.");
	const canResumeDesign = d.at === "unbuilt" && design.pending === null;
	const architecting = Object.values(w.activeArenas).some(
		(arena) => arena?.lead === "designer" && arena.kind === "architecture",
	);
	switch (e.kind) {
		case "ground": {
			if (design.pending || architecting)
				return refuse("Ground needs an open design desk.");
			const { route, reference } = e;
			if (route === "reference" || route === "decide") {
				if (design.rounds.length)
					return refuse("Only the owner can bind this round.");
				if (design.bindings.at(-1)?.decision)
					return refuse(
						"An owner decision is in force. Use apply for choices it covers, or ask the owner to change it.",
					);
				if (route === "reference") {
					if (!reference?.trim()) return refuse("A reference is required.");
					design.route = { route, reference };
				} else {
					if (!e.reason?.trim())
						return refuse(
							"Explain the decision and why it fits the owner's request.",
						);
					design.route = { route, reason: e.reason };
				}
				if (design.reviewRequired) design.route = { route: "precedent" };
			} else design.route = { route };
			stampDesigner();
			design.playbook = e.playbook;
			break;
		}
		case "checks":
			if (d.at !== "unbuilt" && (d.at !== "starting" || d.step !== "checks"))
				return refuse(
					"The build has already started. Fix checks by hand and retry.",
				);
			if (design.pending && d.at === "unbuilt")
				return refuse("Set checks before submitting the design.");
			if (e.extra) {
				if (d.at !== "unbuilt")
					return refuse("Extend checks before submitting the design.");
				w.extraChecks = e.extra;
			} else w.checksFile = e.file;
			break;
		case "checks_needed":
			if (d.at !== "starting" || d.step !== "starting" || d.run !== e.run)
				return ignored;
			w.delivery = { at: "starting", step: "checks", run: e.run, task: e.task };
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
			if (pending?.at === "challenge")
				return refuse("Wait for the challenger.");
			if (pending?.at === "resolve" && !e.resolution?.trim())
				return refuse(
					"Explain how you resolved the challenge before submitting.",
				);
			if (e.challenge) {
				if (pending)
					return refuse(
						"Settle the current proposal before requesting another challenge.",
					);
				const n = ++w.seq;
				design.pending = { at: "challenge", proposal: e.document, run: n };
				rescope();
				start({
					kind: "challenge",
					n,
					proposal: e.document,
					results: arena.map(({ result }) => result),
				});
				break;
			}
			if (route.route === "reference" || route.route === "decide") {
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
			review(e.document, e.text === undefined ? {} : { text: e.text });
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
			if (e.replace) {
				for (const [key, active] of Object.entries(w.activeArenas)) {
					if (active.lead !== lead || active.kind !== brief.kind) continue;
					delete w.activeArenas[Number(key)];
					for (const conversation of active.agents ?? [])
						actions.push({ do: "stop", conversation });
				}
			}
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
			design.pending = {
				at: "resolve",
				proposal: design.pending.proposal,
				report: e.report,
			};
			desk("designer", e);
			break;
		case "unpark":
			ask(`unpark:${e.item}`, e, ["start", "leave_parked"]);
			break;
		case "request_cancel":
			ask(
				"cancel",
				{ ...e, ...(e.reason && canResumeDesign && { resumeDesigner: true }) },
				["cancel", "continue"],
			);
			break;
		case "filed":
			desk(e.to, e);
			break;
		case "routed":
			if (e.designer) {
				const escalated = design.escalated?.includes(e.item);
				if (escalated)
					design.escalated = design.escalated!.filter(
						(item) => item !== e.item,
					);
				if (e.action === "apply" || (escalated && e.action !== "take"))
					desk("coordinator", e);
			}
			if (e.action === "build" || e.action === "apply") {
				if (!b) return refuse("The build cannot take this item.");
				if (e.action === "apply") {
					design.decisions ??= [];
					design.decisions.push({ item: e.item, note: e.note });
				} else rescope();
			} else if (e.action === "design") {
				if (!b) return refuse("Escalation needs an active build.");
				design.escalated ??= [];
				design.escalated.push(e.item);
				rescope();
				desk("designer", e);
			} else if (e.action === "take") {
				if (design.pending && design.pending.at !== "review")
					return refuse("Resolve the challenge before changing scope.");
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
				else if (choice === "continue" && e.resumeDesigner && canResumeDesign)
					desk("designer", e);
			} else if (key === "design") {
				if (pending?.at !== "review" || !designChoices.includes(choice))
					return ignored;
				design.rounds.push({ proposal: pending.proposal, decision });
				design.pending = null;
				if (choice === "send to backlog") {
					design.pending = { at: "deferred", proposal: pending.proposal };
					stampDesigner();
					actions.push({ do: "save_design", decision });
				} else if (choice === "decline") {
					delete design.reviewRequired;
					design.arena = [];
					if (!design.bindings.length) close("declined");
					else {
						design.route = null;
						design.rounds = [];
						desk("designer", e);
					}
				} else if (choice === "approve")
					bind(
						design.route?.route === "question"
							? design.route
							: { route: "precedent" },
						pending.proposal,
						decision,
					);
				else desk("designer", e);
			} else if (key === "handover" && d.at === "handover") {
				if (choice !== "accept" && choice !== "reject") return ignored;
				if (choice === "accept" && d.build.repo.github && d.landed.changed) {
					begin(d.build, d.landed);
					break;
				}
				close(choice === "accept" ? "accepted" : "rejected");
				if (choice === "reject") actions.push({ do: "follow_up", decision });
			} else if (key.startsWith("unpark:")) {
				if (choice === "start")
					actions.push({
						do: "take_parked",
						item: Number(key.slice(7)),
					});
			} else if (key.startsWith("stuck:")) {
				const id = key.slice(6),
					r = w.stuck[id];
				delete w.stuck[id];
				if (!r) return ignored;
				if (choice === "cancel") close("cancelled");
				else if (choice === "retry") {
					if ("agent" in r)
						desk(r.agent, { kind: "resend", texts: r.undelivered, decision });
					else if (
						(d.at === "starting" || d.at === "land") &&
						d.step === "blocked" &&
						(r.procedure.kind === "start" || r.procedure.kind === "land") &&
						d.run === r.procedure.run
					)
						begin(b, d.at === "land" ? d.accepted : undefined);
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
				blocked(
					{ kind: "start", run: d.run },
					"No checks at the pinned trunk.",
				);
			} else {
				if (e.checksAdded) w.checksAdded = e.checksAdded;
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
			if (e.by.kind === "start" && d.at === "starting") {
				w.delivery = { at: "starting", step: "creating", run: d.run };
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
			if (e.by.kind === "arena") {
				const a = w.activeArenas[e.by.n]!;
				a.agents = [...new Set([...(a.agents ?? []), ...e.conversations])];
			}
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
			const max = facts.maxWorkers;
			const full =
				max !== undefined &&
				Object.values(b.workers).filter((r) => r.busy).length >= max
					? refuse(
							`All ${max} worker slots are busy. Steer a running worker or wait for a report.`,
						)
					: null;
			if (e.worker === undefined) {
				if (full) return full;
				const label = `w${Object.keys(b.workers).length + 1}`;
				b.workers[label] = {
					conversation: null,
					worktree: null,
					tasks: [e.task],
					busy: true,
					merged: null,
				};
				start({ kind: "worker", label, task: e.task, base: b.head });
				break;
			}
			const label = e.worker,
				state = availability(b, label, facts.running);
			switch (state.at) {
				case "unknown":
					return refuse("Unknown worker.");
				case "merging":
					return refuse("Wait for this worker's merge.");
				case "merged":
					return refuse(
						"This branch has merged. Assign without worker for a fresh worker.",
					);
				case "opening":
					return refuse("This worker is still starting.");
				case "assigned":
				case "running":
					return refuse("This worker is busy. Use steer for its current task.");
				case "reported": {
					if (full) return full;
					const { r } = state;
					actions.push({ do: "stop", conversation: r.conversation });
					b.workers[label] = {
						...r,
						busy: true,
						conversation: null,
						tasks: [...r.tasks, e.task],
					};
					start({ kind: "worker", label, task: e.task, reuse: r.worktree });
				}
			}
			break;
		}
		case "worker_ready": {
			const r = b?.workers[e.label];
			if (
				!b ||
				!r?.busy ||
				r.tasks.at(-1) !== e.task ||
				r.conversation !== null
			)
				return ignored;
			b.workers[e.label] = {
				...r,
				worktree: e.worktree,
				conversation: e.conversation,
			};
			worker(
				{
					role: "worker",
					label: e.label,
					task: e.task,
					conversation: e.conversation,
				},
				{ kind: "assign" },
			);
			break;
		}
		case "steer": {
			if (!b) return refuse("Steer needs a build.");
			const label = e.worker,
				state = availability(b, label, facts.running);
			switch (state.at) {
				case "unknown":
					return refuse("Unknown worker.");
				case "merging":
					return refuse("Wait for this worker's merge.");
				case "merged":
					return refuse(
						"This branch has merged. Assign new work to a fresh worker.",
					);
				case "reported":
					return refuse(
						"This worker is idle. Use assign with worker for rework.",
					);
				case "opening":
				case "assigned":
					return refuse("This worker is not running yet.");
				case "running": {
					const { r } = state;
					worker(
						{
							role: "worker",
							label,
							task: r.tasks.at(-1)!,
							conversation: r.conversation,
						},
						{ kind: "steer", text: e.text },
					);
				}
			}
			break;
		}
		case "worker_notice":
			if (!b) return ignored;
			desk("coordinator", e);
			break;
		case "settled": {
			const a = e.about;
			if (a.role === "worker") {
				const r = b?.workers[a.label];
				if (
					!b ||
					!r?.busy ||
					r.conversation === null ||
					r.tasks.at(-1) !== a.task
				)
					return ignored;
				b.workers[a.label] = {
					...r,
					busy: false,
					report: e.failure ?? e.answer ?? "",
				};
				desk("coordinator", e);
			} else if (e.failure !== null) {
				const open = w.stuck[a.role];
				if (open && "agent" in open) open.undelivered.push(e.input);
				else
					stuck(a.role, { agent: a.role, undelivered: [e.input] }, e.failure);
			} else return ignored;
			break;
		}
		case "merge": {
			if (d.at !== "build") return refuse("Merge requires Build.");
			const b = d.build;
			const members = mergeMembers(e);
			if (new Set(members).size !== members.length)
				return refuse("Duplicate worker in merge.");
			for (const label of members)
				switch (availability(b, label, facts.running).at) {
					case "reported":
					case "merged":
						break;
					case "running":
						return refuse("Wait for this worker's run to end before merging.");
					default:
						return refuse("Worker is not ready to merge.");
				}
			b.queue.push(
				e.companions?.length
					? { worker: e.worker, companions: e.companions }
					: e.worker,
			);
			b.queuedAt ??= {};
			b.queuedAt[e.worker] = facts.now;
			nextMerge(b);
			break;
		}
		case "merged": {
			if (d.at !== "build" || d.build.merging?.id !== e.id) return ignored;
			const b = d.build,
				members = mergeMembers(b.merging!),
				r = e.result;
			if (r.kind === "merged") {
				b.head = r.sha;
				b.receipts = { sha: r.sha, reports: [...r.reports] };
				const heads = [r.workerHead, ...(r.companionHeads ?? [])];
				for (const [i, label] of members.entries()) {
					const record = b.workers[label]!;
					record.merged = heads[i]!;
					delete record.lastReturn;
				}
			} else {
				for (const label of members) b.workers[label]!.lastReturn = r;
			}
			b.merging = null;
			desk("coordinator", {
				kind: "merge_result",
				members,
				result: r,
			});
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
				if (e.reports)
					d.build.receipts = { sha: d.build.head, reports: e.reports };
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
			delete d.accepted;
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
				if (
					d.accepted &&
					r.publication &&
					r.publication.kind !== "skipped" &&
					r.publication.sha === d.accepted.sha &&
					d.accepted.sha === r.landed.sha
				) {
					close("accepted", r.publication);
					break;
				}
				w.delivery = { at: "handover", build: d.build, landed: r.landed };
				actions.push({ do: "items" });
				ask("handover", { kind: "handover" }, ["accept", "reject"]);
			} else {
				const b = d.build;
				if (r.kind === "obstructed") {
					d.step = "blocked";
					blocked({ kind: "land", run: d.run }, r.reason);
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
				w.delivery =
					d.at === "starting"
						? { at: "starting", step: "blocked", run: d.run }
						: { ...d, step: "blocked" };
			blocked(e.procedure, e.reason);
			break;
		case "cleaned":
			return ignored;
	}
	return { work: w, actions };
}
