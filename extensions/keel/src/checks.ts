import { defineSignal } from "tau/durable";
import { arr, compile, int, lit, obj, opt, str } from "tau/schema";
import { checksPath, type Exec, Git, oid } from "./repo/git.ts";
import type { Check, RepoInfo } from "./repo/types.ts";

const check = obj({
	id: str({ pattern: "\\S" }),
	argv: arr(str(), { minItems: 1 }),
	inputs: opt(arr(str(), { minItems: 1 })),
	timeoutMs: int({ minimum: 1, maximum: 2_147_483_647 }),
});
const manifest = compile(arr(check, { minItems: 1 }));
const invalid = (reason: string) => ({ invalid: `${checksPath}: ${reason}` });

export const checksPin = (repo: RepoInfo) => ({
	branch: repo.trunkHead === null ? repo.base : repo.trunk,
	at: repo.trunkHead ?? repo.baseHead,
});
const missingAt = ({ branch, at }: ReturnType<typeof checksPin>) =>
	`${checksPath} is missing from ${branch} at ${at.slice(0, 7)}.`;
export const requestChecks = (repo: RepoInfo) =>
	`${missingAt(checksPin(repo))} Read the checks playbook and submit the project's gate with checks({ file }).`;
export const checksReady = defineSignal({
	name: "keel.checks_ready",
	version: 1,
	schema: lit(true),
});
export const addedChecks = ({ ids }: { ids: readonly string[] }) =>
	`Keel added ${checksPath}: ${ids.join(", ")}.`;

export async function readChecks(
	exec: Exec,
	repo: RepoInfo,
	pin = checksPin(repo),
): Promise<readonly Check[] | { invalid: string; missing?: true }> {
	const g = new Git(exec, repo.commonDir);
	const entry = await g.output("ls-tree", oid(pin.at), "--", checksPath);
	if (!entry)
		return {
			missing: true,
			invalid:
				`${missingAt(pin)} Commit it on ${pin.branch} with your project checks, e.g. ` +
				`[{"id":"test","argv":["npm","test"],"timeoutMs":60000}]. See the Keel README’s “Project setup”.`,
		};
	const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
	if (!blob) return invalid("expected a regular file");
	return parseChecks(await g.output("cat-file", "blob", blob[1]!));
}

export function buildChecks(
	pinned: readonly Check[],
	extra: readonly Check[] = [],
) {
	const commands = new Map(pinned.map((c) => [c.id, c]));
	for (const c of extra) {
		const previous = commands.get(c.id);
		if (previous) {
			if (
				JSON.stringify(previous.argv) !== JSON.stringify(c.argv) ||
				previous.timeoutMs !== c.timeoutMs ||
				JSON.stringify(previous.inputs) !== JSON.stringify(c.inputs)
			)
				throw Error(`Cannot override pinned check ${c.id}.`);
		} else commands.set(c.id, c);
	}
	return Array.from(commands.values(), (c) => ({ ...c, argv: [...c.argv] }));
}

export function parseChecks(file: string) {
	let list: unknown;
	try {
		list = JSON.parse(file);
	} catch (error) {
		return invalid(String(error));
	}
	const result = manifest.validate(list);
	if (!result.ok) {
		const { path, message } = result.errors[0]!;
		return invalid(`${path} ${message}`);
	}
	const ids = new Set<string>();
	for (const { id, argv, inputs } of result.value) {
		for (const input of inputs ?? []) {
			const parts = input.replace(/\/$/, "").split("/");
			if (
				!input.trim() ||
				/^[A-Za-z]:|[\\*?[\]{}\p{Cc}]/u.test(input) ||
				parts.some((p) => !p || p === "." || p === "..")
			)
				return invalid(
					`${id} has invalid inputs path ${JSON.stringify(input)}`,
				);
		}
		if (ids.has(id)) return invalid(`duplicate id ${id}`);
		ids.add(id);
		if (!argv[0]!.trim() || argv.some((arg) => arg.includes("\0")))
			return invalid(
				`${id} needs a nonblank command and arguments without NUL`,
			);
	}
	return result.value;
}
