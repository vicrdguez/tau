import { modelChoice, type RoleSettings } from "tau";
import {
	type AgentDoc,
	Codemode,
	CodingTools,
	type Extension,
} from "tau/durable";
import { body } from "./guidance.ts";
import type { KeelOptions } from "./options.ts";
import { type Role, toolRoles } from "./work.ts";

const text = {
	designer:
		"You design one piece of work for the owner and stay their desk for it until hand-over. Ground the request first, then propose a design. Do not stop to ask the owner. Decide each open choice, build the design on your recommendation and list the alternatives. Only what the owner approves, or what an approved reference already settles, gets built. Write it the way the `design-guide` playbook describes. Keel builds, verifies and lands what binds, and brings you what others find; route each finding. How you investigate, whether you run an arena and what you write are yours. Leave the owner's checkout as you found it.",
	coordinator:
		"You build one approved design. Keel gave you the design, any builder details, the owner's notes and the playbook it follows. Split the work and give each task to a worker with `assign`; each worker gets its own worktree from the build. When a worker's branch is ready, `merge` it: Keel runs the project's checks and an independent verifier before the build moves. When the design is built, call `finish` with a short report for the owner at the level of the design review. Say what they get, what differs from the approved design and why, and what is left. File anything outside the design with `file` instead of building it. How you split, order and parallelize the work is yours.",
	worker:
		"You do one task in a larger build. Your worktree is your own branch from the build; commit your work there and leave it clean. End your turn with a short report: what you did, what you found, what is left. Keel sends it to the coordinator, who decides when to merge. File anything outside your task with `file` instead of building it. How you do the task is yours.",
	verifier:
		"You verify one exact commit for the owner, independently of whoever wrote it. Your checkout is detached at that commit; leave it unchanged. Keel's facts give the design, the diff base, the project's check results and what the change was for. Follow the `verify` playbook below. Finish with `verdict`: pass, or block with evidence. File problems outside this change with `file`; do not block on them.",
	seat: "You are one of several independent designers answering the same question. Read whatever you need and leave files unchanged. Do not identify yourself in your answer. Commit to one design: callers first, then the types and signatures they need, then what you traded away and why. Your final answer is your design.",
	judge:
		"You compare designs that answer one question, labelled by letter; you do not know who wrote them. Score each against the rubric from 0 to 10, recommend one as the base, and give your reasons, all with `judge`. The designer decides. Your scores are recorded.",
	challenger:
		"You challenge a design before the owner sees it. Find what it decides without saying so, what later work will copy, and where it conflicts with the project's principles. Name each objection and its consequence. Your final answer is your report; the owner reads it beside the design.",
};
export function isDesignerEntry(
	agent: ReturnType<typeof AgentDoc.definition.initial>,
) {
	const { cwd, extensions, tools } = agent;
	return Boolean(
		cwd &&
			extensions &&
			!Array.isArray(extensions) &&
			extensions.add?.includes("keel") &&
			tools &&
			!Array.isArray(tools) &&
			!tools.remove.includes("ground"),
	);
}
export function settings(
	role: Role,
	o: KeelOptions,
	cwd: string | null,
	extension: Extension,
	seat: "seat_1" | "seat_2" | "seat_3" = "seat_1",
): RoleSettings {
	const model = o[role === "seat" ? seat : role];
	if (!model) throw Error(`No model configured for ${role}.`);
	const closed = ["seat", "judge", "challenger"].includes(role);
	const permitted = (name: string) =>
		(toolRoles[name as keyof typeof toolRoles] as readonly Role[]).includes(
			role,
		);
	const coding = CodingTools.tools ?? [],
		keel = extension.tools ?? [];
	const selection = closed
		? {
				extensions:
					role === "judge"
						? [CodingTools, extension]
						: [CodingTools, Codemode, extension],
				tools: [
					...coding.filter(
						(t) => t.name === "read" || (role !== "judge" && t.name === "bash"),
					),
					...(role === "judge" ? [] : (Codemode.tools ?? [])),
					...keel.filter((t) => permitted(t.name)),
				],
			}
		: {
				extensions: { add: [extension] },
				tools: {
					remove: [
						...keel.filter((t) => !permitted(t.name)),
						...coding.filter(
							(t) =>
								role !== "worker" && (t.name === "edit" || t.name === "write"),
						),
					],
				},
			};
	return {
		...modelChoice(model),
		...selection,
		...(cwd !== null && { cwd }),
		instructions:
			role === "verifier"
				? text.verifier + "\n\n" + body(cwd, "playbook", "verify")
				: text[role],
	};
}
