import { type DecisionId, decision } from "tau";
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
import { ownerWatch } from "./agent.ts";
import { body } from "./guidance.ts";
import { Git, nodeExec } from "./repo/git.ts";
import { adopt, background, type Command, publish, Refused } from "./shell.ts";
import {
	BasisEntry,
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
	role: Role;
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
			const d = e.data;
			if (
				!d ||
				typeof d !== "object" ||
				!("stamp" in d) ||
				typeof d.stamp !== "number"
			)
				throw new Refused("Malformed situation stamp.");
			return { stamp: d.stamp, assistant };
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
		const record = await tx.conversation(to),
			ext = agent.extensions;
		if (
			!["ground", "backlog", "file", "unpark"].includes(name) ||
			!record ||
			record.owner ||
			record.parent ||
			!ext ||
			Array.isArray(ext) ||
			!ext.add?.includes("keel") ||
			stamp !== 0 ||
			!agent.tools ||
			Array.isArray(agent.tools) ||
			agent.tools.remove.includes("ground")
		)
			throw new Refused("This tool needs an ownerless Keel entry.");
		return { id: to as WorkId, role: "designer", cwd: agent.cwd, ...situation };
	}
	if (
		!seat.role ||
		!(toolRoles[name] as readonly Role[]).includes(seat.role) ||
		(seat.role === "designer" && seat.work !== to)
	)
		throw new Refused(`This role cannot call ${name}.`);
	if (seat.stamp !== stamp)
		throw new Refused("This turn belongs to an older situation.");
	return { id: seat.work, role: seat.role, cwd: agent.cwd, ...situation };
}
type Args<P extends object> = Parameters<ToolRegistration<P>["execute"]>[0];
function keelTool<P extends object>(
	name: Name,
	description: string,
	parameters: P,
	reply: string,
	command: (args: Args<P>, c: Caller, tx: Tx) => Command | Promise<Command>,
	observe?: (args: Args<P>, cwd: string) => Promise<void>,
) {
	return defineTool<P>({
		name,
		description,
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
				if (observe) {
					// A v1 work must surface its migration refusal before checking its v1 role settings.
					if (name === "ground")
						await api.snapshot(WorkDoc, api.conversationId, ctx);
					observed = await api.commit((tx) => caller(tx, api, name), ctx);
					await observe(args, observed.cwd);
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
					const first = !seat.work && name !== "backlog";
					if (first) await adopt(tx, c.id, c.cwd, api.now());
					const published = await publish(
						tx,
						c.id,
						api.conversationId,
						await command(args, c, tx),
						c.stamp,
						api.now(),
					);
					if (first)
						await tx.createTask(ownerWatch, { work: c.id }, background(c.id));
					return finish(tx, published ?? reply, false);
				}, ctx);
			} catch (error) {
				if (!(error instanceof Refused)) throw error;
				return api.commit((tx) => finish(tx, error.message, true), ctx);
			}
		},
	});
}
const words = str({ pattern: "\\S" });
async function gitReference(ref: string, cwd: string) {
	const match = /^git:([a-f0-9]{40}|[a-f0-9]{64}):(.+)$/.exec(ref);
	if (match) {
		const sha = match[1]!,
			path = match[2]!;
		const g = new Git(nodeExec, cwd);
		try {
			if ((await g.output("cat-file", "-t", sha)).trim() === "commit") {
				const file = await g.output(
					"--literal-pathspecs",
					"ls-tree",
					"--full-tree",
					"-z",
					sha,
					"--",
					path,
				);
				const blob = /^100(?:644|755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(file);
				if (
					blob?.[2] === path &&
					(await g.run("cat-file", "-e", blob[1]!)).code === 0
				)
					return;
			}
		} catch (error) {
			throw new Refused(`Cannot resolve ${ref}: ${error}`);
		}
	}
	throw new Refused(`Not a regular blob at the cited commit: ${ref}`);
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
export const tools = [
	keelTool(
		"assign",
		"Assign a task to a new worker or send rework to an existing worker.",
		obj({ task: words, worker: opt(words) }),
		"Assignment recorded; Keel will deliver the worker's report.",
		({ task, worker }) => ({
			kind: "assign",
			text: task,
			...(worker && { worker }),
		}),
	),
	keelTool(
		"merge",
		"Check and verify the worker branch before merging it into the build.",
		obj({ worker: words }),
		"Merge queued.",
		({ worker }) => ({ kind: "merge", worker }),
	),
	keelTool(
		"finish",
		"Verify the assembled build for landing.",
		obj({}),
		"Full verification started.",
		() => ({ kind: "finish" }),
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
		"Name the work, choose its playbook and ground its route.",
		obj({
			name: words,
			playbook: words,
			route: oneOf(["reference", "precedent", "ambiguous"]),
			reference: opt(words),
			readings: opt(arr(words, { minItems: 2, maxItems: 2 })),
		}),
		"Ground recorded. Wait for a reading if requested; otherwise read design-guide and propose.",
		async ({ readings, ...a }, _c, tx) => {
			if (a.route === "reference") await storeReference(tx, a.reference ?? "");
			return {
				kind: "ground",
				...a,
				...(readings && { readings: readings as [string, string] }),
			};
		},
		async (a, cwd) => {
			if (!body(cwd, "playbook", a.playbook))
				throw new Refused(`Unknown playbook: ${a.playbook}`);
			if (a.route === "reference" && a.reference?.startsWith("git:"))
				await gitReference(a.reference, cwd);
		},
	),
	keelTool(
		"propose",
		"Publish the exact design document.",
		obj({ document: words }),
		"Proposal recorded.",
		(a) => ({ kind: "propose", text: a.document }),
	),
	keelTool(
		"arena",
		"Compare independent designs for this question under one rubric.",
		obj({ question: words, rubric: words }),
		"Arena started. Keel will deliver the candidates and judgement.",
		(a) => ({ kind: "arena", ...a }),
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
		"ask",
		"Ask the owner to choose.",
		obj({
			question: words,
			choices: arr(words, { minItems: 1, maxItems: 6, uniqueItems: true }),
		}),
		"Keel will deliver the owner's answer.",
		(a, c) => ({
			kind: "ask",
			question: a.question,
			choices: a.choices as [string, ...string[]],
			from: c.role === "coordinator" ? "coordinator" : "designer",
		}),
	),
	keelTool(
		"request_cancel",
		"Ask the owner whether to cancel this work.",
		obj({}),
		"Cancellation requested.",
		() => ({ kind: "request_cancel" }),
	),
	keelTool(
		"file",
		"File a finding outside your current task or design. Include why it matters.",
		obj({ text: words }),
		"Filed.",
		({ text }, { assistant }) => ({ kind: "file", text, evidence: assistant }),
	),
	keelTool(
		"route",
		"Route a finding. Build stays in scope; take brings it into this work's design. Split starts a separate design. Use unpark to start a parked item.",
		obj({
			item: int({ minimum: 1 }),
			action: oneOf(routeActions),
			note: words,
		}),
		"Item routed.",
		(a) => ({ kind: "route", ...a }),
	),
	keelTool(
		"backlog",
		"List open, parked, and taken items newest first. Search their text or pass before to read the next page.",
		obj({
			query: opt(str({ maxLength: 400 })),
			before: opt(int({ minimum: 1 })),
		}),
		"No matching backlog items.",
		(a) => ({ kind: "backlog", ...a }),
	),
	keelTool(
		"unpark",
		"Ask the owner to start a parked item.",
		obj({ item: int({ minimum: 1 }) }),
		"The owner chooses whether to start this item.",
		(a) => ({ kind: "unpark", item: a.item }),
	),
];
