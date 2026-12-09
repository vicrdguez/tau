import { type Git, oid, success } from "./git.ts";
import type { Sha } from "./types.ts";

export async function manifestCommit(
	g: Git,
	at: Sha,
	key: string,
	file: string,
) {
	// Create a candidate from Git objects, not an index that checks can edit.
	// Preserve every entry except the new manifest, including other .keel files.
	const keel = await g.output("ls-tree", "-z", at, "--", ".keel");
	const subtree = /^040000 tree ([0-9a-f]+)\t\.keel\0$/.exec(keel);
	if (keel && !subtree) throw Error(".keel must be a directory.");
	const entries = subtree
		? await g.output("ls-tree", "-z", oid(subtree[1]!))
		: "";
	if (
		entries
			.split("\0")
			.some((entry) => entry.slice(entry.indexOf("\t") + 1) === "checks.json")
	)
		throw Error(".keel/checks.json already exists at the pinned commit.");
	const blob = oid(
		success(await g.runWithInput(file, "hash-object", "-w", "--stdin")),
	);
	const tree = async (input: string) =>
		oid(success(await g.runWithInput(input, "mktree", "-z")));
	const dir = await tree(`${entries}100644 blob ${blob}\tchecks.json\0`);
	const root = (await g.output("ls-tree", "-z", at))
		.split("\0")
		.filter((entry) => entry && entry !== keel.slice(0, -1))
		.map((entry) => `${entry}\0`)
		.join("");
	return g.commit(
		await tree(`${root}040000 tree ${dir}\t.keel\0`),
		[at],
		key,
		"chore(keel): add project checks",
	);
}
