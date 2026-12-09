import { arr, compile, int, obj, str } from "tau/schema";
import { type Exec, Git, oid } from "./repo/git.ts";
import type { BranchName, Check, RepoInfo, Sha } from "./repo/types.ts";

const check = obj({
	id: str({ pattern: "\\S" }),
	argv: arr(str(), { minItems: 1 }),
	timeoutMs: int({ minimum: 1, maximum: 2_147_483_647 }),
});
const manifest = compile(arr(check, { minItems: 1 }));
const path = ".keel/checks.json";
const invalid = (reason: string) => ({ invalid: `${path}: ${reason}` });

export async function readChecks(
	exec: Exec,
	repo: RepoInfo,
	{ branch, at }: { branch: BranchName; at: Sha },
): Promise<readonly Check[] | { invalid: string }> {
	const g = new Git(exec, repo.commonDir);
	const entry = await g.output("ls-tree", oid(at), "--", path);
	if (!entry)
		return {
			invalid:
				`${path} is missing from ${branch} at ${at.slice(0, 7)}. Commit it on ${branch} with your project checks, e.g. ` +
				`[{"id":"test","argv":["npm","test"],"timeoutMs":60000}]. See the Keel README’s “Project setup”.`,
		};
	const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
	if (!blob) return invalid("expected a regular file");
	let list: unknown;
	try {
		list = JSON.parse(await g.output("cat-file", "blob", blob[1]!));
	} catch (error) {
		return invalid(String(error));
	}
	const result = manifest.validate(list);
	if (!result.ok) {
		const { path, message } = result.errors[0]!;
		return invalid(`${path} ${message}`);
	}
	const ids = new Set<string>();
	for (const { id, argv } of result.value) {
		if (ids.has(id)) return invalid(`duplicate id ${id}`);
		ids.add(id);
		if (!argv[0]!.trim() || argv.some((arg) => arg.includes("\0")))
			return invalid(
				`${id} needs a nonblank command and arguments without NUL`,
			);
	}
	return result.value;
}
