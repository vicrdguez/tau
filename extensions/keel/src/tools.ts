import { type DecisionId, decision, qualifyWorkflowReference } from "tau";
import {
	AgentDoc,
	type ConversationId,
	type Cursor,
	defineTool,
	type EntryId,
	type ToolExecutionApi,
	type ToolRegistration,
	type Tx,
} from "tau/durable";
import { arr, int, num, obj, oneOf, opt, str } from "tau/schema";
import { browse } from "./backlog.ts";
import {
	buildChecks,
	parseChecks,
	readChecks,
	requestChecks,
} from "./checks.ts";
import { body } from "./guidance.ts";
import { authority, designerDraft } from "./messages.ts";
import { options } from "./options.ts";
import { Git, nodeExec } from "./repo/git.ts";
import { readRepo } from "./repo/index.ts";
import { isDesignerEntry } from "./roles.ts";
import { adopt, type Command, publish, Refused, workIsOpen } from "./shell.ts";
import { toolPrompts } from "./tool-prompts.ts";
import {
	arenaKinds,
	BasisEntry,
	bound,
	InputEntry,
	ReceiptDoc,
	type Role,
	routeActions,
	SeatDoc,
	toolRoles,
	WorkDoc,
	type WorkId,
} from "./work.ts";

type Caller = {
	id: WorkId;
	stamp: number;
	assistant: EntryId;
	cwd: string;
};
type Name = keyof typeof toolRoles;
async function callStamp(tx: Tx, api: ToolExecutionApi) {
	const task = await tx.task(api.taskId),
		input = task?.input;
	if (
		task?.kind !== "pi.tool" ||
		task.conversationId !== api.conversationId ||
		!input ||
		typeof input !== "object" ||
		!("kind" in input) ||
		input.kind !== "model" ||
		!("assistant" in input) ||
		typeof input.assistant !== "number" ||
		!Number.isSafeInteger(input.assistant)
	)
		throw new Refused("A model turn is required.");
	const assistant = input.assistant as EntryId;
	const query = {
		conversationId: api.conversationId,
		maxEntryId: assistant,
		order: "descending" as const,
	};
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries(query, 32, cursor);
		for (const e of page.items) {
			if (e.kind !== InputEntry.kind) continue;
			return { stamp: (e.data as { stamp: number }).stamp, assistant };
		}
		cursor = page.next;
	} while (cursor);
	// Before the first Keel-tagged input, the desk starts at stamp zero.
	return { stamp: 0, assistant };
}
async function caller(
	tx: Tx,
	api: ToolExecutionApi,
	name: Name,
): Promise<Caller> {
	const to = api.conversationId,
		seat = await tx.doc(SeatDoc, to),
		agent = await tx.doc(AgentDoc, to),
		situation = await callStamp(tx, api);
	const { stamp } = situation;
	if (!agent.cwd) throw new Refused("Ground needs a project directory.");
	if (!seat.work) {
		const record = await tx.conversation(to);
		if (
			!["ground", "checks", "backlog", "file", "route", "unpark"].includes(
				name,
			) ||
			!record ||
			record.owner ||
			record.parent ||
			stamp !== 0 ||
			!isDesignerEntry(agent)
		)
			throw new Refused("This tool needs an ownerless Keel entry.");
		return { id: to as WorkId, cwd: agent.cwd, ...situation };
	}
	if (
		!seat.role ||
		!(toolRoles[name] as readonly Role[]).includes(seat.role) ||
		(seat.role === "designer" && seat.work !== to)
	)
		throw new Refused(`This role cannot call ${name}.`);
	if (seat.stamp !== stamp)
		throw new Refused("This turn belongs to an older situation.");
	return { id: seat.work, cwd: agent.cwd, ...situation };
}
type Args<P extends object> = Parameters<ToolRegistration<P>["execute"]>[0];
function keelTool<P extends object, O>(
	name: Name,
	description: string,
	parameters: P,
	reply: string,
	command: (
		args: Args<P>,
		c: Caller,
		tx: Tx,
		observed: NoInfer<O> | undefined,
	) => Command | Promise<Command>,
	observe?: (
		args: Args<P>,
		cwd: string,
		branches: { base?: string; trunk?: string },
	) => Promise<O>,
) {
	return defineTool<P>({
		name,
		description,
		...toolPrompts[name],
		parameters,
		callers: ["model"],
		executionMode: "sequential",
		replay: "safe",
		async execute(args, api, ctx) {
			const output = (reply: string, isError: boolean, terminate: boolean) => ({
				output: [{ type: "text" as const, text: reply }],
				isError,
				control: { terminate },
			});
			const saved = await api.snapshot(ReceiptDoc, api.taskId, ctx);
			if (saved?.reply != null)
				return output(saved.reply, saved.isError, saved.terminate);
			const finish = async (tx: Tx, reply: string, isError: boolean) => {
				const terminate =
					!isError &&
					["propose", "request_cancel", "finish", "verdict", "judge"].includes(
						name,
					);
				Object.assign(await tx.doc(ReceiptDoc, api.taskId), {
					reply,
					isError,
					terminate,
				});
				return output(reply, isError, terminate);
			};
			try {
				let observed: Caller | undefined;
				let observation: O | undefined;
				if (observe) {
					// A v1 work must surface its migration refusal before checking its v1 role settings.
					if (name === "ground")
						await api.snapshot(WorkDoc, api.conversationId, ctx);
					const read = await api.commit(
						async (tx) => ({
							caller: await caller(tx, api, name),
							branches: await options.get(tx),
						}),
						ctx,
					);
					observed = read.caller;
					observation = await observe(args, observed.cwd, read.branches);
				}
				return await api.commit(async (tx) => {
					const c = await caller(tx, api, name);
					if (
						observed &&
						(c.id !== observed.id ||
							c.cwd !== observed.cwd ||
							c.stamp !== observed.stamp)
					)
						throw new Refused("Situation changed during observation.");
					const seat = await tx.doc(SeatDoc, api.conversationId);
					if (!seat.work && name !== "unpark")
						await adopt(tx, c.id, c.cwd, api.now());
					const published = await publish(
						tx,
						c.id,
						api.conversationId,
						await command(args, c, tx, observation),
						c.stamp,
						api.now(),
					);
					return finish(
						tx,
						published ??
							reply +
								(name === "ground" && typeof observation === "string"
									? `\n\n${observation}`
									: ""),
						false,
					);
				}, ctx);
			} catch (error) {
				if (!(error instanceof Refused)) throw error;
				return api.commit((tx) => finish(tx, error.message, true), ctx);
			}
		},
	});
}
const words = str({ pattern: "\\S" });
const checksArgs = obj({ file: str(), extend: opt(oneOf([true, false])) });
async function gitReference(ref: string, cwd: string) {
	const match = /^git:([a-f0-9]{40}|[a-f0-9]{64}):(.+)$/.exec(ref);
	if (match) {
		const [, sha, path] = match;
		const g = new Git(nodeExec, cwd);
		if (
			(await g.run("rev-parse", "--verify", `${sha}^{commit}`)).code === 0 &&
			(await g.run("cat-file", "-t", `${sha}:${path}`)).stdout.trim() === "blob"
		)
			return;
	}
	throw new Refused(`Not a blob at the cited commit: ${ref}`);
}
async function storeReference(tx: Tx, ref: string) {
	if (ref.startsWith("git:")) return;
	if (ref.startsWith("decision:")) {
		const d = await decision(tx, ref.slice(9) as DecisionId);
		if (
			d?.status === "answered" &&
			d.choice === "approve" &&
			d.subject === `keel:${d.conversation}:design` &&
			d.then.task === "keel.answer" &&
			(await tx.entry(BasisEntry, d.basis))
		)
			return;
	}
	const m = /^entry:([1-9]\d*)\/([1-9]\d*)$/.exec(ref);
	if (
		m &&
		(await tx.entry(Number(m[2]) as EntryId))?.conversationId ===
			(Number(m[1]) as ConversationId)
	)
		return;
	throw new Refused(`Cannot resolve an immutable design reference: ${ref}`);
}
const readDesignTool = defineTool({
	name: "read_design",
	description:
		"Read the binding requirements and owner notes. Designers see the current editable revision and private details. This replaces the former `design` tool named in older role instructions.",
	...toolPrompts.read_design,
	parameters: obj({}),
	callers: ["model"],
	replay: "safe",
	executionMode: "sequential",
	outputLimits: {
		maxBytes: Number.MAX_SAFE_INTEGER,
		maxLines: Number.MAX_SAFE_INTEGER,
	},
	async execute(_args, api, ctx) {
		const to = api.conversationId;
		const seat = await api.snapshot(SeatDoc, to, ctx);
		const empty = {
			output: [{ type: "text" as const, text: "No saved design yet." }],
		};
		if (
			!seat?.work &&
			(await api.commit(async (tx) => {
				const record = await tx.conversation(to);
				return (
					record &&
					!record.owner &&
					!record.parent &&
					isDesignerEntry(await tx.doc(AgentDoc, to))
				);
			}, ctx))
		)
			return empty;
		if (
			!seat?.work ||
			!seat.role ||
			!(toolRoles.read_design as readonly Role[]).includes(seat.role)
		)
			return {
				isError: true,
				output: [{ type: "text", text: "This role cannot call read_design." }],
			};
		const id = seat.work;
		const work = await api.snapshot(WorkDoc, id, ctx);
		if (seat.role === "designer") {
			const draft =
				work && (await api.commit((tx) => designerDraft(tx, work), ctx));
			return draft ? { output: [{ type: "text", text: draft }] } : empty;
		}
		if (!work || !bound(work.design))
			return {
				isError: true,
				output: [{ type: "text", text: "No bound design yet." }],
			};
		const text = await api.commit((tx) => authority(tx, id, work), ctx);
		return { output: [{ type: "text", text }] };
	},
});

export const tools = [
	readDesignTool,
	keelTool(
		"status",
		"Show this work's decisions, checks, worker states, and integration queue with wait times.",
		obj({}),
		"",
		() => ({ kind: "status" }),
	),
	keelTool(
		"assign",
		"Start a worker on a task in a fresh conversation. Without `worker`, Keel creates a new worker with its own worktree from the build. With `worker`, Keel reworks that worker's unmerged task in a fresh conversation in the same worktree. The task is the worker's whole brief. State the goal and the part of the design it builds, the paths it may and must not change, the exact commits and relevant evidence it depends on, the evidence that proves it done, and what it must not do.",
		obj({ task: words, worker: opt(words) }),
		"Assignment recorded; Keel will deliver the worker's report.",
		({ task, worker }) => ({
			kind: "assign",
			text: task,
			...(worker && { worker }),
		}),
	),
	keelTool(
		"steer",
		"Send new information about its task to a running worker. Keel refuses a worker that is not running.",
		obj({ worker: words, text: words }),
		"Steer queued. Keel tells you if it does not reach the worker.",
		({ worker, text }) => ({ kind: "steer", worker, text }),
	),
	keelTool(
		"merge",
		"Check and verify the worker branch before merging it into the build.",
		obj({ worker: words, companions: opt(arr(words)) }),
		"Merge queued.",
		(args) => ({ kind: "merge", ...args }),
	),
	keelTool(
		"finish",
		"Verify the assembled build for landing. Give the owner a short report at the level of the design review. Say what they get, what differs from the approved design and why, and what is left.",
		obj({ report: words }),
		"Full verification started.",
		({ report }) => ({ kind: "finish", report }),
	),
	keelTool(
		"verdict",
		"Pass or block this exact commit with evidence.",
		obj({ outcome: oneOf(["pass", "block"]), text: words }),
		"Verdict recorded.",
		(args) => ({ kind: "verdict", ...args }),
	),
	keelTool(
		"ground",
		"Record the playbook and decision route before proposing. Use the supplied name only if the conversation has none.",
		obj({
			name: str({
				pattern: "\\S",
				maxLength: 50,
				description:
					'Fallback title for the work if its conversation is unnamed (at most 50 characters). For example: "Showing agent prompts in tau-app".',
			}),
			playbook: words,
			route: oneOf(["reference", "decide", "question", "precedent"]),
			reason: opt(words),
			reference: opt(words),
		}),
		"Ground recorded. Read design-guide and propose.",
		async (a, _c, tx) => {
			if (a.route === "reference") await storeReference(tx, a.reference ?? "");
			return { kind: "ground", ...a };
		},
		async (a, cwd, branches) => {
			if (!body(cwd, "playbook", a.playbook))
				throw new Refused(`Unknown playbook: ${a.playbook}`);
			if (a.route === "reference" && a.reference?.startsWith("git:"))
				await gitReference(a.reference, cwd);
			try {
				const repo = await readRepo(nodeExec, cwd, {
					...branches,
					forBuild: true,
				});
				const checks = await readChecks(nodeExec, repo);
				if ("missing" in checks) return requestChecks(repo);
				if ("invalid" in checks) return checks.invalid;
				return `Build checks at ${(repo.trunkHead ?? repo.baseHead).slice(0, 7)}: ${checks.map((c) => c.id).join(", ")}. Add required commands with checks({file, extend:true}) before proposing. Editing the manifest during the build does not change this plan.`;
			} catch (error) {
				return `Build setup needs attention: ${String(error)}`;
			}
		},
	),
	keelTool<typeof checksArgs, ReturnType<typeof buildChecks>>(
		"checks",
		"Submit a missing manifest as JSON text. With extend:true, supply only extra checks needed for this build, such as a test command introduced by the first task. Existing checks cannot be replaced.",
		checksArgs,
		"Project checks recorded for build start.",
		({ file, extend }, _c, _tx, checks) => ({
			kind: "checks",
			file,
			...(extend && { extra: checks }),
		}),
		async ({ file, extend }, cwd, branches) => {
			const parsed = parseChecks(file);
			if ("invalid" in parsed) throw new Refused(parsed.invalid);
			if (!extend) return buildChecks(parsed);
			try {
				const repo = await readRepo(nodeExec, cwd, {
					...branches,
					forBuild: true,
				});
				const pinned = await readChecks(nodeExec, repo);
				if ("invalid" in pinned) throw Error(pinned.invalid);
				buildChecks(pinned, parsed);
				return buildChecks(parsed);
			} catch (error) {
				throw new Refused(String(error));
			}
		},
	),
	keelTool(
		"propose",
		"Submit the brief or owner decision. Give a document or the revision number from read_design as base and optional exact edits. Supply figures as workspace-relative PNG paths with alt text. Put {{figure:1}} in its own paragraph in the document or edit replacement to place the first figure. Unused figures are appended. Details replace private guidance. challenge:true requests independent feedback first. Then give a resolution explaining what changed or why not.",
		obj({
			document: opt(words),
			details: opt(words),
			base: opt(int({ minimum: 1 })),
			edits: opt(arr(obj({ before: words, after: str() }), { minItems: 1 })),
			figures: opt(
				arr(
					obj({
						path: words,
						alt: str({
							pattern:
								"^(?!.*\\{\\{figure:)(?=.*\\S)[^\\[\\]\\\\\\r\\n\\u2028\\u2029]+$",
						}),
					}),
					{ maxItems: 128 },
				),
			),
			challenge: opt(oneOf([true, false])),
			resolution: opt(words),
		}),
		"Proposal recorded.",
		(args) => ({ kind: "propose", ...args }),
	),
	keelTool(
		"arena",
		"Compare independent candidates (architecture or implementation) or gather independent answers (interrogate or explore). Choosing takes a shared task and rubric. Interrogate takes a shared task or one per configured seat. Explore runs one explorer per task on the explorer model. Use replace:true to stop your still-running arenas of the same kind when the brief is obsolete.",
		obj({
			kind: oneOf(arenaKinds),
			replace: opt(oneOf([true, false])),
			task: opt(words),
			tasks: opt(arr(words, { minItems: 1 })),
			rubric: opt(words),
		}),
		"Arena started. Keel will deliver the result here.",
		({ kind: arenaKind, ...a }) => ({ kind: "arena", arenaKind, ...a }),
	),
	keelTool(
		"judge",
		"Score each lettered candidate once and recommend one as the base.",
		obj({
			base: words,
			scores: arr(
				obj({ candidate: words, score: num({ minimum: 0, maximum: 10 }) }),
				{ minItems: 1, maxItems: 3 },
			),
			report: words,
		}),
		"Judgement recorded.",
		({ base, scores, report }) => ({ kind: "judge", base, scores, report }),
	),
	keelTool(
		"request_cancel",
		"Ask the owner whether to cancel this work. An optional reason can include evidence.",
		obj({ reason: opt(words) }),
		"Cancellation requested.",
		({ reason }) => ({ kind: "request_cancel", ...(reason && { reason }) }),
	),
	keelTool(
		"file",
		"File a finding outside your task and explain why it matters. The coordinator routes build findings. The designer routes its own. Findings filed at hand-over or after close are parked.",
		obj({ text: words }),
		"Filed.",
		({ text }, { assistant }) => ({ kind: "file", text, evidence: assistant }),
	),
	keelTool(
		"route",
		"Use build for routine work. Either desk can apply an existing rule with a handover note. Use design to escalate an unresolved choice to the designer. Take expands scope and requires review. Park defers and drop dismisses.",
		obj({
			item: int({ minimum: 1 }),
			action: oneOf([
				...new Set([...routeActions.coordinator, ...routeActions.designer]),
			]),
			note: words,
		}),
		"Item routed.",
		(a) => ({ kind: "route", ...a }),
	),
	defineTool({
		name: "backlog",
		description:
			"List open, parked, and taken findings and saved design reviews newest first. Search finding text or the title and public text of a saved design. Pass before to read the next page. An open designer in a bound project gets start references only for parked findings.",
		...toolPrompts.backlog,
		parameters: obj({
			query: opt(str({ maxLength: 400 })),
			before: opt(int({ minimum: 1 })),
		}),
		callers: ["model"],
		executionMode: "sequential",
		replay: "safe",
		async execute(args, api, ctx) {
			try {
				const rows = await api.commit(async (tx) => {
					const { id } = await caller(tx, api, "backlog");
					const designer =
						id === api.conversationId && (await workIsOpen(tx, id));
					return browse(tx, args, designer);
				}, ctx);
				// Qualify against the committed binding, outside the tool's commit.
				const key = rows.find((row) => row.startKey)?.startKey;
				const ref =
					key === undefined
						? undefined
						: await qualifyWorkflowReference(api, "keel", key, ctx).catch(
								() => undefined,
							); // Unbound harnesses can still browse.
				const text = rows
					.map(({ text, startKey }) =>
						ref && startKey
							? `${text}\nStart reference: ${JSON.stringify({ ...ref, key: startKey })}`
							: text,
					)
					.join("\n\n");
				return {
					output: [
						{ type: "text", text: text || "No matching backlog items." },
					],
				};
			} catch (error) {
				if (!(error instanceof Refused)) throw error;
				return {
					output: [{ type: "text", text: error.message }],
					isError: true,
				};
			}
		},
	}),
	keelTool(
		"unpark",
		"Reopen a saved design for owner review in its original conversation, or ask the owner to start an ordinary parked finding as new work.",
		obj({ item: int({ minimum: 1 }) }),
		"The owner chooses whether to start this item.",
		(a, c) => ({ kind: "unpark", item: a.item, cwd: c.cwd }),
	),
];
