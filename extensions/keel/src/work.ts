import type {
	DecisionId,
	DecisionPublication,
	EventData,
	WorkflowInputData,
} from "tau";
import {
	type ConversationId,
	defineDoc,
	defineEntry,
	type EntryId,
	type TaskId,
} from "tau/durable";
import type { MergeResult, Procedure } from "./machine.ts";
import type {
	BranchName,
	Check,
	CheckReport,
	RepoInfo,
	Sha,
	Worker,
} from "./repo/index.ts";

declare const brand: unique symbol;
export type WorkId = ConversationId & { readonly [brand]: "work" };
export type ItemId = number;
export type Origin = { item: ItemId; kind: "parked" | "filed" };
export const routeActions = {
	coordinator: ["build", "apply", "park", "drop", "design"],
	designer: ["take", "apply", "park", "drop"],
} as const;
export type Desk = keyof typeof routeActions;
export type RouteAction = (typeof routeActions)[Desk][number];
export const arenaKinds = [
	"architecture",
	"implementation",
	"interrogate",
	"explore",
] as const;
export type ArenaKind = (typeof arenaKinds)[number];
export type ChoosingKind = "architecture" | "implementation";
export type ArenaBrief =
	| { kind: ChoosingKind; task: string; rubric: string }
	| ({ kind: Exclude<ArenaKind, ChoosingKind> } & (
			| { task: string }
			| { tasks: string[] }
	  ));
export type Role = (typeof all)[number];
export type GuidanceKind = "principle" | "playbook";
export type Filer = Role | "owner";
const designer = ["designer"] as const,
	coordinator = ["coordinator"] as const;
const desks = [...designer, ...coordinator] as const,
	open = [...desks, "worker", "verifier"] as const;
const all = [...open, "seat", "judge", "challenger"] as const;
export const toolRoles = {
	ground: designer,
	checks: designer,
	propose: designer,
	arena: desks,
	request_cancel: designer,
	route: desks,
	unpark: designer,
	assign: coordinator,
	steer: coordinator,
	merge: coordinator,
	finish: coordinator,
	read_design: open,
	status: desks,
	file: open,
	backlog: open,
	verdict: ["verifier"],
	judge: ["judge"],
	principle: all,
	playbook: all,
} as const satisfies Record<string, readonly Role[]>;
export type Judgement = {
	base: string;
	scores: Record<string, number>;
	report: string;
};
export type ArenaResult = {
	lead: Desk;
	brief: ArenaBrief;
	attempts: {
		seat: string;
		job?: number;
		model: string;
		conversation: ConversationId;
		label: string | null;
		answer: string | null;
		error: string | null;
	}[];
	judgement: Judgement | null;
	judgeFailure: string | null;
};
export type Seat = {
	work: WorkId | null;
	role: Role | null;
	label: string | null;
	stamp: number | null;
	verdict: { outcome: "pass" | "block"; text: string } | null;
	judgement: Judgement | null;
	review?: { by: Procedure; document: EntryId };
	candidates?: string[];
};
export type Route =
	| { route: "reference"; reference: string }
	| { route: "decide"; reason: string }
	| { route: "question" }
	| { route: "precedent" };
export type Binding = Route & {
	document: EntryId;
	decision: DecisionId | null;
	at: number;
};
export type Pending =
	| { at: "challenge"; proposal: EntryId; run: number }
	| { at: "resolve"; proposal: EntryId; report: string }
	| { at: "review"; proposal: EntryId }
	| { at: "deferred"; proposal: EntryId };
export type Design = {
	reviewRequired?: true;
	escalated?: ItemId[];
	decisions?: { item: ItemId; note: string }[];
	playbook: string | null;
	route: Route | null;
	bindings: Binding[];
	pending: Pending | null;
	rounds: { proposal: EntryId; decision: DecisionId }[];
	arena: { result: EntryId; hasCandidates: boolean }[];
};
export const bound = (d: Design) => d.bindings.at(-1) ?? null;
export type WorkerRecord = {
	tasks: [EntryId, ...EntryId[]];
	merged: Sha | null;
	lastReturn?: Exclude<MergeResult, { kind: "merged" }>;
} & (
	| { busy: true; conversation: null; worktree: Worker | null; report?: string }
	| {
			busy: true;
			conversation: ConversationId;
			worktree: Worker;
			report?: string;
	  }
	| {
			busy: false;
			conversation: ConversationId;
			worktree: Worker;
			report: string;
	  }
);
export type MergeGroup = { worker: string; companions?: string[] };
export type Build = {
	proofs?: EntryId[];
	report?: EntryId;
	fullPass?: Sha;
	repo: RepoInfo;
	branch: BranchName;
	trunk: Sha;
	checks: (Check & { argv: string[] })[];
	head: Sha;
	receipts: { sha: Sha; reports: CheckReport[] } | null;
	coordinator: ConversationId;
	workers: Record<string, WorkerRecord>;
	merging: ({ id: number } & MergeGroup) | null;
	queue: (string | MergeGroup)[];
	queuedAt?: Record<string, number>;
	takeTrunk: Sha | null;
};
export type Landed = {
	sha: Sha;
	from: Sha;
	changed: boolean;
	verifiedHead?: Sha;
};
export type Publication =
	| {
			kind: "published";
			sha: Sha;
			promotion: { kind: "pr"; url: string } | { kind: "already_promoted" };
			text: string;
	  }
	| { kind: "pr_failed"; sha: Sha; text: string }
	| {
			kind: "skipped";
			reason: "not_accepted" | "local" | "unchanged" | "upstream_moved";
	  };
export type Cleanup = { removed: string[]; kept: string[] };
export type Outcome = "accepted" | "rejected" | "declined" | "cancelled";
export type Delivery =
	| { at: "unbuilt" }
	| {
			at: "starting";
			step: "starting" | "creating" | "blocked";
			run: number;
	  }
	| { at: "starting"; step: "checks"; run: number; task: TaskId }
	| { at: "build"; build: Build }
	| { at: "verify"; build: Build; run: number; verifier: ConversationId | null }
	| {
			at: "land";
			build: Build;
			run: number;
			step: "landing" | "cas" | "blocked";
			accepted?: Landed;
			verifier: ConversationId | null;
	  }
	| { at: "handover"; build: Build; landed: Landed }
	| {
			at: "closed";
			outcome: Outcome;
			publication?: Publication | string; // Legacy text is display only.
			cleanup?: Cleanup;
			build: Build | null;
			landed: Landed | null;
			cas: number | null;
	  };
export type AskKey =
	| "design"
	| "handover"
	| "cancel"
	| `stuck:${number | Desk}`
	| `unpark:${number}`;
export type Retry =
	| { agent: Desk; undelivered: string[] }
	| { procedure: Procedure };
export type Work = {
	root: string;
	name: string;
	origin?: Origin;
	lastReview?: DecisionId;
	// Absent for legacy work with unknown history; null before the first publication.
	designHead?: DecisionPublication["previous"];
	checksFile?: string;
	extraChecks?: (Check & { argv: string[] })[];
	checksAdded?: { ids: string[] };
	guidance: { role: Role; kind: GuidanceKind; name: string }[];
	seq: number;
	started: number;
	design: Design;
	activeArenas: Record<
		number,
		{ lead: Desk; kind: ArenaKind; agents?: ConversationId[] }
	>;
	arenas?: EntryId[];
	delivery: Delivery;
	stuck: Record<string, Retry>;
	agents: ConversationId[];
	asked: Record<string, DecisionId>;
	procedures: TaskId[];
};
const latest = {
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => true,
} as const;
type PreviousWork = Omit<Work, "design" | "activeArenas"> & {
	design: Omit<Design, "arena" | "pending"> & {
		arena?: { result: EntryId | null; challenged: boolean } | null;
		pending:
			| Exclude<Pending, { at: "challenge" }>
			| { at: "challenge"; proposal: EntryId; arena: number };
	};
	activeArenas?: Partial<Record<Desk, { n: number; kind: ArenaKind }>>;
};
// Version 3 did not keep the message an agent failed to receive.
function keepUndelivered<W extends Pick<Work, "stuck">>(w: W): W {
	const lost =
		"The owner chose retry. Keel did not keep the message that failed to reach you.";
	for (const r of Object.values(w.stuck))
		if ("agent" in r) r.undelivered ??= [lost];
	return w;
}
export const WorkDoc = defineDoc<Work>({
	...latest,
	kind: "keel.work",
	version: 4,
	initial: () => ({
		root: "",
		name: "",
		guidance: [],
		seq: 0,
		started: 0,
		design: {
			playbook: null,
			route: null,
			bindings: [],
			pending: null,
			rounds: [],
			arena: [],
		},
		activeArenas: {},
		arenas: [],
		delivery: { at: "unbuilt" },
		stuck: {},
		agents: [],
		asked: {},
		procedures: [],
	}),
	migrate: (value, version) => {
		if (version === 3) return keepUndelivered(value as Work);
		if (version !== 2)
			throw Error(
				"Finish this conversation in Keel v1 or start a new Keel conversation.",
			);
		const old = keepUndelivered(value as PreviousWork);
		const { arena, pending } = old.design;
		const activeArenas: Work["activeArenas"] = {};
		for (const lead of desks) {
			const active = old.activeArenas?.[lead];
			if (active) activeArenas[active.n] = { lead, kind: active.kind };
		}
		return {
			...old,
			activeArenas,
			design: {
				...old.design,
				arena: arena?.result
					? [{ result: arena.result, hasCandidates: true }]
					: [],
				pending:
					pending?.at === "challenge"
						? {
								at: "challenge",
								proposal: pending.proposal,
								run: pending.arena,
							}
						: pending,
			},
		};
	},
});
export const SeatDoc = defineDoc<Seat>({
	...latest,
	kind: "keel.seat",
	version: 1,
	initial: () => ({
		work: null,
		role: null,
		label: null,
		stamp: null,
		verdict: null,
		judgement: null,
	}),
});
export const ReceiptDoc = defineDoc<{
	reply: string | null;
	isError: boolean;
	terminate: boolean;
}>({
	kind: "keel.receipt",
	version: 1,
	scope: "task",
	initial: () => ({ reply: null, isError: false, terminate: false }),
	checkpointWhen: () => true,
});
export type Proposal = { text: string; details?: string };
export const revision = (d: Design) =>
	d.pending?.proposal ?? d.rounds.at(-1)?.proposal ?? bound(d)?.document;
export const DocumentEntry = defineEntry<Proposal>("keel.document");
export const TaskEntry = defineEntry<{ text: string }>("keel.task");
export const ReportEntry = defineEntry<{ text: string }>("keel.report");
export const ProofEntry = defineEntry<{
	subject: `merge of ${string}` | "full build" | "landing";
	outcome: "pass" | "block";
	verifier: ConversationId;
}>("keel.proof");
export const ItemEntry = defineEntry<{
	text: string;
	item: ItemId;
	from: WorkId;
	role: Filer;
	evidence: EntryId;
}>("keel.item");
export const BasisEntry = defineEntry<{
	text: string;
	resumeDesigner?: true;
}>("keel.basis");
export const ArenaEntry = defineEntry<ArenaResult>("keel.arena");
export const InputEntry = defineEntry<WorkflowInputData & { stamp: number }>(
	"keel.input",
);
export const KeelEvent = defineEntry<EventData>("keel.event");
