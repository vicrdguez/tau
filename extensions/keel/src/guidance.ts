import { globSync, lstatSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { defineTool, type Extension } from "tau/durable";
import { obj, str } from "tau/schema";

const kinds = ["principle", "playbook"] as const;
const roles = [
	"designer",
	"coordinator",
	"worker",
	"verifier",
	"seat",
	"judge",
	"challenger",
] as const;
export type Kind = (typeof kinds)[number];
type Role = (typeof roles)[number];
type Guidance = {
	description: string;
	body: string;
	roles: string[];
	paths: string[];
};

function scalar(value: string): string {
	const v = value.trim();
	if (v.startsWith('"')) return JSON.parse(v);
	if (!v.startsWith("'")) return v;
	if (v.length < 2 || !v.endsWith("'")) throw Error("Expected a closing quote");
	return v.slice(1, -1).replaceAll("''", "'");
}

function parse(source: string, kind: Kind): Guidance {
	const [, header, text] =
		/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(source) ?? [];
	if (header === undefined || text === undefined)
		throw Error("Expected frontmatter with a description");
	const doc: Guidance = {
		description: "",
		body: text.trim(),
		roles: [],
		paths: [],
	};
	let block: string[] | undefined;
	for (const line of header.split(/\r?\n/)) {
		if (!line.trim() || line.trimStart().startsWith("#")) continue;
		const item = /^\s*-\s+(.+)$/.exec(line)?.[1];
		if (block && item) {
			block.push(scalar(item));
			continue;
		}
		block = undefined;
		const [, key, raw] = /^(description|roles|paths):\s*(.*)$/.exec(line) ?? [];
		if (raw === undefined) throw Error(`Invalid frontmatter: ${line}`);
		const value = raw.trim();
		if (key === "description") {
			doc.description = scalar(value).trim();
			continue;
		}
		if (kind !== "principle") throw Error(`Only principles can bind ${key}`);
		const list = key === "roles" ? doc.roles : doc.paths;
		if (!value) {
			block = list;
			continue;
		}
		if (!value.startsWith("[") || !value.endsWith("]"))
			throw Error(`Expected a list: ${line}`);
		const inside = value.slice(1, -1).trim();
		if (!inside) continue;
		const items: unknown = inside.startsWith('"')
			? JSON.parse(value)
			: inside.split(",").map(scalar);
		if (
			!Array.isArray(items) ||
			!items.every((item) => typeof item === "string" && item)
		)
			throw Error(`Expected a list of strings: ${line}`);
		list.push(...items);
	}
	if (!doc.description || !doc.body)
		throw Error("Expected a description and a body");
	const unknown = doc.roles.find(
		(name) => !roles.some((role) => role === name),
	);
	if (unknown !== undefined)
		throw Error(`Unknown role ${JSON.stringify(unknown)}`);
	return doc;
}

function load(root: string, kind: Kind, source: "bundled" | "project") {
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
				docs.set(name, parse(readFileSync(path, "utf8"), kind));
			} catch (error) {
				unavailable(path, error);
			}
		}
	} catch (error) {
		unavailable(dir, error);
	}
	return { docs, errors };
}

const prose = join(import.meta.dirname, "prose");
const bundled = {
	principle: load(prose, "principle", "bundled"),
	playbook: load(prose, "playbook", "bundled"),
};

function catalog(cwd: string | null, kind: Kind) {
	const keel = bundled[kind];
	if (!cwd) return keel;
	const local = load(join(cwd, ".keel"), kind, "project");
	const docs = new Map(keel.docs);
	for (const [name, project] of local.docs) {
		const base = docs.get(name);
		if (base) {
			project.description = base.description;
			project.body = `${base.body}\n\n## Project additions\n\n${project.body}`;
		}
		docs.set(name, project);
	}
	return { docs, errors: [...keel.errors, ...local.errors] };
}

export function body(
	cwd: string | null,
	kind: Kind,
	name: string,
): string | undefined {
	return catalog(cwd, kind).docs.get(name)?.body;
}

export function index(
	cwd: string | null,
	role: Role,
	offered: readonly Kind[] = kinds,
): string {
	return offered
		.map((kind) => {
			const { docs, errors } = catalog(cwd, kind);
			const lines = [`Use ${kind}({name}) to read a ${kind} by name.`];
			const bound: string[] = [];
			for (const [name, doc] of docs) {
				if (!name.includes("/")) lines.push(`${name}: ${doc.description}`);
				if (doc.roles.includes(role)) bound.push(`### ${name}\n\n${doc.body}`);
			}
			return [lines.join("\n"), ...errors, ...bound].join("\n\n");
		})
		.join("\n\n");
}

export function boundByPath(
	cwd: string,
	changed: readonly string[],
): readonly { name: string; body: string }[] {
	return [...catalog(cwd, "principle").docs].flatMap(([name, doc]) =>
		doc.paths.some((pattern) =>
			changed.some((path) => posix.matchesGlob(path, pattern)),
		)
			? [{ name, body: doc.body }]
			: [],
	);
}

function editDistance(a: string, b: string) {
	let row = Array.from({ length: b.length }, (_, n) => n + 1);
	let distance = b.length;
	for (let i = 0; i < a.length; i++) {
		let diagonal = i;
		distance = i + 1;
		row = row.map((above, j) => {
			const replace = diagonal + Number(a[i] !== b[j]);
			diagonal = above;
			distance = Math.min(distance + 1, above + 1, replace);
			return distance;
		});
	}
	return distance;
}

function tool(kind: Kind) {
	return {
		...defineTool({
			name: kind,
			description: `Read a ${kind} by name.`,
			parameters: obj({ name: str({ minLength: 1 }) }),
			callers: ["model"],
			replay: "safe",
			executionMode: "sequential",
			async execute({ name }, api, ctx) {
				const { docs } = catalog((await api.agent(ctx)).cwd ?? null, kind);
				const text = docs.get(name)?.body;
				if (text !== undefined) return { output: [{ type: "text", text }] };
				const nearest = [...docs.keys()]
					.map((nameToTry) => ({
						nameToTry,
						distance: editDistance(name, nameToTry),
					}))
					.sort((a, b) => a.distance - b.distance)
					.slice(0, 3)
					.map(({ nameToTry }) => nameToTry)
					.join(", ");
				const error = `Unknown ${kind} ${JSON.stringify(name)}. Closest names: ${nearest}.`;
				return { isError: true, output: [{ type: "text", text: error }] };
			},
		}),
		roles,
	};
}

export const principleTool = tool("principle");
export const playbookTool = tool("playbook");

type Section = NonNullable<Extension["sections"]>[number];
export function guidanceSection(
	roleFor: (
		...args: Parameters<Section["render"]>
	) => Role | null | Promise<Role | null>,
): Section {
	return {
		key: "keel-guidance",
		async render(input, ctx) {
			const { agent } = input;
			const offered = kinds.filter((kind) =>
				agent.tools.some(({ name }) => name === kind),
			);
			if (!offered.length) return undefined;
			return index(
				agent.cwd ?? null,
				(await roleFor(input, ctx)) ?? "designer",
				offered,
			);
		},
	};
}
