import type { toolRoles } from "./work.ts";

const readGuidance = [
	"Use playbook and principle to read guidance from the keel-guidance index before you apply it.",
];

export const toolPrompts = {
	status: {
		promptSnippet:
			"Read current decisions, worker progress, check plan and merge queue",
	},
	ground: {
		promptSnippet: "Choose the work's playbook and route before designing",
		promptGuidelines: [
			"Use ground before you propose. Follow settled evidence with reference. Use decide with a reason for reversible work, question for one owner choice, and precedent for design review.",
		],
	},
	checks: {
		promptSnippet: "Submit the project's checks file before the build starts",
	},
	propose: {
		promptSnippet: "Propose the design for owner review or binding",
		promptGuidelines: [
			"Keep builder details separate. Use base and edits to revise. Request a private challenge only when an independent objection could change the decision.",
		],
	},
	request_cancel: {
		promptSnippet: "Ask the owner whether to cancel this work",
	},
	unpark: {
		promptSnippet: "Ask the owner to start a parked item as new work",
	},
	arena: {
		promptSnippet: "Run independent candidates or reviews in parallel",
		promptGuidelines: [
			"Use arena with kind architecture for design sketches, implementation for competing code shapes, explore for angles of a question and interrogate for independent reviews.",
		],
	},
	route: {
		promptSnippet: "Route a finding or record an in-scope decision at handover",
		promptGuidelines: [
			"Use apply to record a consequential choice within the current design. Escalate with design only when the owner's intent does not settle it.",
		],
	},
	assign: {
		promptSnippet: "Start a worker on a task in a fresh conversation",
		promptGuidelines: [
			"Use assign for new work, or with worker for rework of that worker's unmerged task. Write a brief the worker can act on alone.",
		],
	},
	steer: {
		promptSnippet: "Send new information to a running worker",
		promptGuidelines: [
			"Use steer only for new information about a running worker's current task. Give new work to a new worker with assign.",
		],
	},
	merge: {
		promptSnippet: "Check, verify and merge a worker's branch into the build",
		promptGuidelines: [
			"Use merge after you read the worker's diff, not only its report.",
		],
	},
	finish: {
		promptSnippet: "Verify the assembled build and hand it to the owner",
	},
	design: {
		promptSnippet: "Read the approved design and the owner's notes",
		promptGuidelines: [
			"Use design before you start a task and again after the design changes.",
		],
	},
	file: {
		promptSnippet: "File a finding outside your task",
		promptGuidelines: [
			"Use file for anything outside your task instead of building it.",
		],
	},
	backlog: {
		promptSnippet: "Search open, parked and taken findings",
	},
	verdict: {
		promptSnippet: "Pass or block the candidate commit with evidence",
	},
	judge: {
		promptSnippet: "Score lettered candidates and recommend a base",
	},
	playbook: {
		promptSnippet: "Read a playbook by name",
		promptGuidelines: readGuidance,
	},
	principle: {
		promptSnippet: "Read a principle by name",
		promptGuidelines: readGuidance,
	},
} satisfies Record<
	keyof typeof toolRoles,
	{ promptSnippet: string; promptGuidelines?: readonly string[] }
>;
