import { globSync, lstatSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { prose } from "tau";
import { AgentDoc, defineTool, type Extension } from "tau/durable";
import { obj, str } from "tau/schema";
import { isDesignerEntry } from "./roles.ts";
import { toolPrompts } from "./tool-prompts.ts";
import {
	type GuidanceKind as Kind,
	type Role,
	SeatDoc,
	toolRoles,
} from "./work.ts";

const kinds = ["principle", "playbook"] as const;
type Guidance = {
	description: string;
	body: string;
	render?: (part: string) => string;
};

function parse(source: string): Guidance {
	const [, description, text] =
		/^---\r?\ndescription:[ \t]*([^\r\n]+)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(
			source,
		) ?? [];
	if (!description?.trim() || !text?.trim())
		throw Error("Expected a single description line and a body");
	return { description: description.trim(), body: text.trim() };
}

function load(
	root: string,
	kind: Kind,
	source: "bundled" | "project",
	bundledDocs?: ReadonlyMap<string, Guidance>,
) {
	const docs = new Map<string, Guidance>();
	const errors: string[] = [];
	const dir = join(root, `${kind}s`);
	function unavailable(path: string, error: unknown) {
		const reason = error instanceof Error ? error.message : String(error);
		errors.push(`Unavailable ${source} ${kind} ${path}: ${reason}`);
	}
	try {
		for (const path of [root, dir]) {
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (!stat && source === "project") return { docs, errors };
			if (!stat?.isDirectory()) throw Error(`${path} is not a directory`);
		}
		// Unlike recursive readdir, glob does not descend into symlinked directories.
		const paths = globSync("**/*.md", { cwd: dir, withFileTypes: true })
			.filter((file) => file.isFile())
			.map((file) => join(file.parentPath, file.name))
			.sort();
		for (const path of paths) {
			const name = relative(dir, path).slice(0, -3).split(sep).join("/");
			try {
				docs.set(name, parse(readFileSync(path, "utf8")));
			} catch (error) {
				unavailable(path, error);
			}
		}
	} catch (error) {
		unavailable(dir, error);
	}
	if (kind === "playbook") {
		for (const [name, doc] of docs) {
			if (name.includes("/") || bundledDocs?.has(name)) continue;
			const file = `${name}.md`;
			try {
				if (toolRoles.playbook.some((role) => docs.has(`${name}/${role}`))) {
					const fill = prose(dir, file, ["role"]);
					if (doc.description.includes("{{role}}"))
						throw Error("Expected {{role}} in the playbook body");
					doc.render = (role) => parse(fill({ role })).body;
				} else {
					prose(dir, file, []);
				}
			} catch (error) {
				if (source === "bundled") throw error;
				docs.delete(name);
				unavailable(join(dir, file), error);
			}
		}
	}
	return { docs, errors };
}

const proseDir = join(import.meta.dirname, "prose");
const bundled = {
	principle: load(proseDir, "principle", "bundled"),
	playbook: load(proseDir, "playbook", "bundled"),
};

function catalog(cwd: string | null, kind: Kind) {
	const keel = bundled[kind];
	if (!cwd) return keel;
	const local = load(join(cwd, ".keel"), kind, "project", keel.docs);
	const docs = new Map(keel.docs);
	for (const [name, project] of local.docs) {
		const base = docs.get(name);
		if (base) {
			project.description = base.description;
			const additions = `\n\n## Project additions\n\n${project.body}`;
			const { render } = base;
			if (render) project.render = (part) => render(part) + additions;
			else project.body = base.body + additions;
		}
		docs.set(name, project);
	}
	return { docs, errors: [...keel.errors, ...local.errors] };
}

function render(
	docs: ReadonlyMap<string, Guidance>,
	name: string,
	role: Role | null = null,
) {
	const doc = docs.get(name);
	if (!doc?.render) return doc?.body;
	const part = role && docs.get(`${name}/${role}`);
	return doc.render(
		part
			? part.body
			: toolRoles.playbook
					.flatMap((owner) => {
						const part = docs.get(`${name}/${owner}`);
						return part ? [`#### For the ${owner}\n\n${part.body}`] : [];
					})
					.join("\n\n"),
	);
}

export function body(
	cwd: string | null,
	kind: Kind,
	name: string,
): string | undefined {
	return render(catalog(cwd, kind).docs, name);
}

export function index(
	cwd: string | null,
	offered: readonly Kind[] = kinds,
): string {
	return offered
		.map((kind) => {
			const { docs, errors } = catalog(cwd, kind);
			const lines = [`Use ${kind}({name}) to read a ${kind} by name.`];
			for (const [name, doc] of docs)
				if (!name.includes("/")) lines.push(`${name}: ${doc.description}`);
			return [lines.join("\n"), ...errors].join("\n\n");
		})
		.join("\n\n");
}

function tool(kind: Kind) {
	return defineTool({
		name: kind,
		description: `Read a ${kind} by name.`,
		...toolPrompts[kind],
		parameters: obj({ name: str({ minLength: 1 }) }),
		callers: ["model"],
		replay: "safe",
		executionMode: "sequential",
		async execute({ name }, api, ctx) {
			const { docs } = catalog((await api.agent(ctx)).cwd ?? null, kind);
			let role: Role | null | undefined;
			if (docs.get(name)?.render) {
				role = (await api.snapshot(SeatDoc, api.conversationId, ctx))?.role;
				if (!role) {
					const agent = await api.snapshot(AgentDoc, api.conversationId, ctx);
					if (agent && isDesignerEntry(agent)) role = "designer";
				}
			}
			const text = render(docs, name, role);
			if (text !== undefined) {
				// The shell also uses this catalog while setting up role tools.
				const { recordGuidance } = await import("./shell.ts");
				await api.commit(
					(tx) => recordGuidance(tx, api.conversationId, kind, name),
					ctx,
				);
				return { output: [{ type: "text", text }] };
			}
			const known = [...docs.keys()].join(", ");
			const error = `Unknown ${kind} ${JSON.stringify(name)}. Known names: ${known}.`;
			return { isError: true, output: [{ type: "text", text: error }] };
		},
	});
}

export const principleTool = tool("principle");
export const playbookTool = tool("playbook");

export const guidanceSection: NonNullable<Extension["sections"]>[number] = {
	key: "keel-guidance",
	render({ agent }) {
		const offered = kinds.filter((kind) =>
			agent.tools.some(({ name }) => name === kind),
		);
		return offered.length ? index(agent.cwd ?? null, offered) : undefined;
	},
};
