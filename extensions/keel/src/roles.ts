import { modelChoice, prose, type RoleSettings } from "tau";
import {
	type AgentDoc,
	Codemode,
	CodingTools,
	type Extension,
} from "tau/durable";
import { body } from "./guidance.ts";
import type { JudgeOption, KeelOptions, SeatModel } from "./options.ts";
import { type Role, toolRoles } from "./work.ts";

const dir = `${import.meta.dirname}/prose/agents`;
const text = {
	designer: prose(dir, "designer.md", []),
	coordinator: prose(dir, "coordinator.md", ["max_workers"]),
	worker: prose(dir, "worker.md", []),
	verifier: prose(dir, "verifier.md", ["playbook"]),
	seat: prose(dir, "seat.md", []),
	judge: prose(dir, "judge.md", []),
	challenger: prose(dir, "challenger.md", []),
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
	arenaModel?: SeatModel | JudgeOption,
	// Closed roles get the web tools of a bound `webkit`, never other project tools such as memory.
	web?: Extension,
): RoleSettings {
	const model = arenaModel
		? o[arenaModel]
		: role === "seat" || role === "judge"
			? undefined
			: o[role];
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
						? [CodingTools, extension, ...(web ? [web] : [])]
						: [CodingTools, Codemode, extension, ...(web ? [web] : [])],
				tools: [
					...coding.filter(
						(t) => t.name === "read" || (role !== "judge" && t.name === "bash"),
					),
					...(role === "judge" ? [] : (Codemode.tools ?? [])),
					...keel.filter((t) => permitted(t.name)),
					...(web?.tools ?? []),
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
				? text.verifier({ playbook: body(cwd, "playbook", "verify") ?? "" })
				: role === "coordinator"
					? text.coordinator({ max_workers: String(o.max_workers) })
					: text[role]({}),
	};
}
