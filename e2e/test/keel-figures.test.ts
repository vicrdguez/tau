import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { extensionSource } from "./extensions.ts";
import { decision, journey } from "./journey.ts";

const pngs = [
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==",
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
] as const;
const image = (data: string) =>
	`${createHash("sha256").update(Buffer.from(data, "base64")).digest("hex")}.png`;

test("Keel captures only explicit workspace PNGs and keeps each review readable after revision and restart", async (t) => {
	const j = await journey();
	t.after(() => j.close());
	const cwd = join(j.root, "workspace");
	await mkdir(cwd);
	await symlink(extensionSource("keel"), join(j.home, "extensions", "keel"));
	await j.restart();
	const project = "p";
	await j.ok("bind", { project, workdir: cwd, extensions: ["keel"] });
	await j.ok("setOptions", {
		project,
		extension: "keel",
		patch: {
			designer: "faux/a",
			coordinator: "faux/a",
			worker: "faux/a",
			verifier: "faux/b",
		},
	});
	const { conversation } = await j.ok("create", { project, workflow: "keel" });
	const target = { project, conversation };
	await j.ok("rename", { ...target, name: "Review the sidebar" });
	const path = "sidebar.png",
		source = join(cwd, path);
	await writeFile(source, Buffer.from(pngs[0], "base64"));
	await writeFile(join(cwd, "bad.png"), "not an image");
	await symlink(source, join(cwd, "link.png"));
	const propose = (args: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage([fauxToolCall("propose", args)], {
			stopReason: "toolUse",
		});
	const figures = [{ path, alt: "Current sidebar" }];
	const fallback = propose({ document: "Missing figure support." });
	j.faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("ground", {
					name: "Sidebar",
					playbook: "feature",
					route: "precedent",
				}),
			],
			{ stopReason: "toolUse" },
		),
		...[
			"missing.png",
			"bad.png",
			"link.png",
			"../workspace/sidebar.png",
			"https://example.invalid/sidebar.png",
		].map((path) =>
			propose({
				document: "Invalid capture.",
				figures: [...figures, { path, alt: "Invalid" }],
			}),
		),
		propose({ document: "No second image.\n\n{{figure:2}}", figures }),
		propose({
			document:
				"Compare the spacing.\n\n{{figure:1}}\n\nTry the narrower layout.",
			details: "Private sizing notes.",
			figures,
		}),
		fallback,
	]);
	await j.ok("input", {
		...target,
		text: "Compare the sidebar layouts.",
		requestId: "review",
	});
	const first = await decision(j, `keel:${conversation}:design#1`);
	const current = `![Current sidebar](attachment:${image(pngs[0])})`;
	assert.ok(
		first.text.includes(
			`Compare the spacing.\n\n${current}\n\nTry the narrower layout.`,
		),
		first.text,
	);
	assert.doesNotMatch(
		first.text,
		/Private sizing notes|sidebar\.png|\{\{figure:/,
	);
	const documents = async () =>
		(await j.ok("history", { ...target, limit: 100 })).items.filter(
			(e: { kind: string }) => e.kind === "keel.document",
		);
	const drafts = await documents();
	assert.equal(drafts.length, 1);
	await writeFile(source, Buffer.from(pngs[1], "base64"));
	j.faux.setResponses([
		propose({
			base: drafts[0].id,
			edits: [
				{
					before: "Try the narrower layout.",
					after: "Proposed layout.\n\n{{figure:1}}",
				},
			],
			figures: [
				{ path, alt: "Mockup" },
				{ path, alt: "Detail" },
			],
		}),
		fallback,
	]);
	await j.ok("answer", {
		project,
		decision: first.decision.id,
		basis: first.decision.basis,
		choice: "revise",
		annotations: [],
	});
	const next = await decision(j, `keel:${conversation}:design#2`);
	const added = `![Mockup](attachment:${image(pngs[1])})\n\n![Detail](attachment:${image(pngs[1])})`;
	assert.ok(next.text.includes(`Proposed layout.\n\n${added}`), next.text);
	assert.doesNotMatch(
		next.text,
		/Private sizing notes|\{\{figure:|Compare the spacing/,
	);
	const revised = (await documents()).find(
		(e: { id: number }) => e.id !== drafts[0].id,
	);
	assert.equal(
		revised.data.text,
		`Compare the spacing.\n\n${current}\n\nProposed layout.\n\n${added}`,
	);
	j.faux.setResponses([
		propose({
			base: revised.id,
			edits: [{ before: current, after: "{{figure:1}}" }],
			figures: [{ path, alt: "Revised sidebar" }],
		}),
		fallback,
	]);
	await j.ok("answer", {
		project,
		decision: next.decision.id,
		basis: next.decision.basis,
		choice: "revise",
		annotations: [],
	});
	const replacement = await decision(j, `keel:${conversation}:design#3`);
	const paragraphs = replacement.text.split("\n\n");
	assert.ok(paragraphs.includes(current), replacement.text);
	assert.ok(
		paragraphs.includes(`![Revised sidebar](attachment:${image(pngs[1])})`),
		replacement.text,
	);
	await unlink(source);
	await j.restart();
	for (const [review, data] of [
		[first, pngs[0]],
		[next, pngs[1]],
	] as const) {
		assert.equal((await decision(j, review.decision.id)).text, review.text);
		assert.deepEqual(
			await j.ok("getAttachment", { project, id: image(data) }, j.phone),
			{ mimeType: "image/png", data },
		);
	}
});
