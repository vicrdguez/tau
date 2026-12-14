import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Annotation, Decision, DecisionPublication } from "tau";
import { extensionSource } from "./extensions.ts";
import { journey, until } from "./journey.ts";

const pngs = [
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==",
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
] as const;
const image = (data: string) =>
	`${createHash("sha256").update(Buffer.from(data, "base64")).digest("hex")}.png`;
const round = (...calls: ReturnType<typeof fauxToolCall>[]) =>
	fauxAssistantMessage(calls, { stopReason: "toolUse" });
const propose = (args: Parameters<typeof fauxToolCall>[1]) =>
	round(fauxToolCall("propose", args));
const lastUserText = ({ messages }: Parameters<FauxResponseFactory>[0]) => {
	const content = messages.findLast(
		(message) => message.role === "user",
	)?.content;
	return typeof content === "string"
		? content
		: (content
				?.map((part) => (part.type === "text" ? part.text : ""))
				.join("") ?? "");
};

type Review = {
	decision: Decision;
	text: string;
	publication?: DecisionPublication;
};
const ref = ({ decision: { id, basis } }: Review) => ({ decision: id, basis });
function unchanged(open: Review, answered: Review) {
	assert.equal(open.decision.status, "open");
	assert.equal(answered.decision.status, "answered");
	assert.deepEqual(ref(answered), ref(open));
	assert.equal(answered.text, open.text);
	assert.deepEqual(answered.publication, open.publication);
}

// Wire failure cases:
// - A bad second capture (missing, non-PNG, symlink, traversal or URL) or bad
//   marker opens a review, mutates the prior publication or advances history.
// - A middle edit drops unchanged sections or retains before/after fragments;
//   figure replacement changes the paragraph, old bytes or the original alt.
// - A private challenge opens a review, becomes a predecessor or leaks draft,
//   report or builder details into the public basis. Public context must stay
//   quoted and outside the complete body, including an unclosed note fence.
// - Offsets count bytes, normalize CRLF, omit the prefix or point at the wrong
//   block; feedback quotes the wrong text, a stale basis succeeds, or replay
//   creates another answer/publication instead of returning the same receipt.
// - After status changes and restart, a returned link resolves to the wrong
//   row/basis or document, the first link is absent instead of null, or old
//   image bytes are lost after the workspace PNG is overwritten and removed.
test("Keel publishes four complete reviews, with immutable figures and wire links after restart", async (t) => {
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
			challenger: "faux/b",
			coordinator: "faux/a",
			worker: "faux/a",
			verifier: "faux/b",
		},
	});
	const { conversation } = await j.ok("create", { project, workflow: "keel" });
	const target = { project, conversation };
	const title = "Review the sidebar";
	await j.ok("rename", { ...target, name: title });
	const path = "sidebar.png";
	const source = join(cwd, path);
	const detailPath = "detail.png";
	await writeFile(source, Buffer.from(pngs[0], "base64"));
	await writeFile(join(cwd, detailPath), Buffer.from(pngs[1], "base64"));
	await writeFile(join(cwd, "bad.png"), "not an image");
	await symlink(source, join(cwd, "link.png"));

	const subject = `keel:${conversation}:design`;
	const inbox = await j.watch("inbox", {}, j.phone);
	t.after(inbox.close);
	const openID = (view: typeof inbox): string | undefined =>
		view.value[project]?.[subject]?.id;
	const read = (id: string): Promise<Review> =>
		j.ok("decision", { project, decision: id }, j.phone);
	async function nextReview(previous?: Review) {
		let id: string | undefined;
		await until("new Keel review in the phone inbox", () => {
			if (inbox.error) throw inbox.error;
			id = openID(inbox);
			return id !== undefined && id !== previous?.decision.id;
		});
		assert.ok(id);
		return read(id);
	}
	async function snapshotOpenID() {
		const view = await j.watch("inbox", {}, j.phone);
		try {
			return openID(view);
		} finally {
			view.close();
		}
	}
	async function draftID(): Promise<number> {
		const { items } = await j.ok("history", {
			...target,
			order: "descending",
			limit: 100,
		});
		const draft = items.find(
			(entry: { kind: string }) => entry.kind === "keel.document",
		);
		assert.ok(draft, "need a saved draft ID for propose.base");
		return draft.id;
	}
	const answer = (
		review: Review,
		choice = "revise",
		annotations: Annotation[] = [],
	) => ({
		project,
		...ref(review),
		choice,
		annotations,
	});

	const red = "Red layout.";
	const blue = "Blue layout.";
	const green = "Green layout.";
	const details = "PRIVATE_DETAILS Never publish.";
	const privateDraft = "PRIVATE_DRAFT candidate figure.";
	const privateReport = "PRIVATE_REPORT check the crop.";
	const resolution = "Use the tighter crop.";
	const current = `![Current sidebar](attachment:${image(pngs[0])})`;
	const replacement = `![Revised sidebar](attachment:${image(pngs[1])})`;
	const appended = `![Sidebar detail](attachment:${image(pngs[1])})`;
	const proposal = (middle: string, figure: string) =>
		`## Start\n\nCompare the spacing.\n\n${figure}\n\n## Middle\n\n🌳\r\n${middle}\n\n## End\n\nKeep the controls.`;
	const body = (middle: string, figure: string) =>
		`${proposal(middle, figure)}\n\n${appended}`;

	j.faux.setResponses([
		round(
			fauxToolCall("ground", {
				name: title,
				playbook: "feature",
				route: "precedent",
			}),
		),
		propose({
			document: proposal(red, "{{figure:1}}"),
			details,
			figures: [
				{ path, alt: "Current sidebar" },
				{ path: detailPath, alt: "Sidebar detail" },
			],
		}),
	]);
	await j.ok("input", {
		...target,
		text: "Compare the sidebar layouts.",
		requestId: "review",
	});
	const first = await nextReview();
	const firstDraft = await draftID();

	const invalidPaths = [
		"missing.png",
		"bad.png",
		"link.png",
		"../workspace/sidebar.png",
		"https://example.invalid/sidebar.png",
	];
	const failedEdit = {
		base: firstDraft,
		edits: [{ before: red, after: "INVALID_CAPTURE\n\n{{figure:1}}" }],
	};
	const figure = { path, alt: "Unpublished capture" };
	let errors: string[] = [];
	let reviewAfterFailures: Review | undefined;
	let openAfterFailures: string | undefined;
	j.faux.setResponses([
		...invalidPaths.map((path) =>
			propose({ ...failedEdit, figures: [figure, { path, alt: "Invalid" }] }),
		),
		propose({
			base: firstDraft,
			edits: [{ before: red, after: "INVALID_MARKER\n\n{{figure:2}}" }],
			figures: [figure],
		}),
		async ({ messages }) => {
			errors = messages.flatMap((m) =>
				m.role === "toolResult" && m.toolName === "propose" && m.isError
					? [
							m.content
								.map((part) => (part.type === "text" ? part.text : ""))
								.join(""),
						]
					: [],
			);
			openAfterFailures = await snapshotOpenID();
			reviewAfterFailures = await read(first.decision.id);
			return propose({
				base: firstDraft,
				edits: [{ before: red, after: blue }],
			});
		},
	]);
	await j.ok("answer", answer(first), j.phone);
	const second = await nextReview(first);
	assert.equal(errors.length, invalidPaths.length + 1, JSON.stringify(errors));
	for (const [index, path] of invalidPaths.entries()) {
		assert.ok(
			errors[index]?.includes(`Could not capture figure ${path}:`),
			errors[index],
		);
	}
	assert.match(errors.at(-1) ?? "", /No figure 2 was supplied/);
	assert.equal(openAfterFailures, undefined);
	assert.ok(reviewAfterFailures);
	unchanged(first, reviewAfterFailures);
	const secondDraft = await draftID();

	await writeFile(source, Buffer.from(pngs[1], "base64"));
	let challengerInput = "";
	let designerInput = "";
	let openAfterChallenge: string | undefined;
	j.faux.setResponses([
		propose({
			base: secondDraft,
			edits: [{ before: current, after: privateDraft }],
			challenge: true,
		}),
		(context) => {
			challengerInput = lastUserText(context);
			return fauxAssistantMessage(privateReport);
		},
		async (context) => {
			designerInput = lastUserText(context);
			openAfterChallenge = await snapshotOpenID();
			return propose({
				base: await draftID(),
				edits: [{ before: privateDraft, after: "{{figure:1}}" }],
				figures: [{ path, alt: "Revised sidebar" }],
				resolution,
			});
		},
	]);
	await j.ok("answer", answer(second), j.phone);
	const third = await nextReview(second);
	assert.ok(challengerInput.includes(privateDraft), challengerInput);
	assert.ok(designerInput.includes(privateReport), designerInput);
	assert.equal(openAfterChallenge, undefined);
	const thirdDraft = await draftID();

	// Select on the complete basis, not on body-relative or UTF-8 offsets.
	const start = third.text.indexOf(blue);
	assert.equal(
		third.text.slice(start - "🌳\r\n".length, start + blue.length),
		`🌳\r\n${blue}`,
	);
	const note = {
		text: "Keep the focus ring visible.\n```",
		range: { start, end: start + blue.length },
	};
	const annotated = answer(third, "revise", [note]);
	for (const basis of [thirdDraft, second.decision.basis]) {
		const stale = await j.call("answer", { ...annotated, basis }, j.phone);
		assert.equal(stale.status, 409);
		assert.equal(stale.body.refused.code, "stale_basis");
	}
	assert.equal((await read(third.decision.id)).decision.status, "open");
	const quote = `"Blue layout.": Keep the focus ring visible.\n\`\`\``;
	let feedback = "";
	j.faux.setResponses([
		(context) => {
			feedback = lastUserText(context);
			return propose({
				base: thirdDraft,
				edits: [{ before: blue, after: green }],
			});
		},
	]);
	const receipt = await j.ok("answer", annotated, j.phone);
	assert.equal(receipt.repeated, false);
	assert.deepEqual(receipt.decision.annotations, [note]);
	const fourth = await nextReview(third);
	assert.ok(feedback.includes(quote), feedback);
	await j.ok("answer", answer(fourth, "decline"), j.phone);

	await unlink(source);
	await unlink(join(cwd, detailPath));
	inbox.close();
	await j.restart();
	assert.deepEqual(await j.ok("answer", annotated, j.phone), {
		...receipt,
		repeated: true,
	});
	for (const data of pngs) {
		assert.deepEqual(
			await j.ok("getAttachment", { project, id: image(data) }, j.phone),
			{ mimeType: "image/png", data },
		);
	}

	// Starting at the current review ID, walk only the exact references on the
	// wire. The known opened reviews are the oracle, not the source of lookups.
	const guidance =
		"> Guidance: playbook feature, chosen at Ground. The designer read no playbooks. Principles read: none.";
	const middleChanged = "> Changes\n> Changed: Middle";
	const builder =
		"> Builder details (3 words) go to the build with this design.";
	const expected = [
		{
			open: fourth,
			previous: ref(third),
			markdown: body(green, replacement),
			context: [
				middleChanged,
				`> Owner notes\n> ${quote.replace("\n", "\n> ")}`,
			],
		},
		{
			open: third,
			previous: ref(second),
			markdown: body(blue, replacement),
			context: [
				"> Changes\n> Changed: Start",
				`> Challenge resolved\n> ${resolution}`,
			],
		},
		{
			open: second,
			previous: ref(first),
			markdown: body(blue, current),
			context: [middleChanged],
		},
		{ open: first, previous: null, markdown: body(red, current), context: [] },
	];
	let link: DecisionPublication["previous"] = ref(fourth);
	let newer: DecisionPublication | undefined;
	for (const { open, previous, markdown, context } of expected) {
		assert.ok(link);
		const shown = await read(link.decision);
		assert.deepEqual(ref(shown), link);
		unchanged(open, shown);
		const p = shown.publication;
		assert.ok(
			p,
			`Missing publication for ${shown.decision.title}:\n${shown.text}`,
		);
		assert.equal(Object.hasOwn(shown.decision, "publication"), false);
		assert.match(p.document, /\S/);
		assert.ok(Number.isInteger(p.number) && p.number > 0);
		if (newer) {
			assert.equal(p.document, newer.document);
			assert.ok(p.number < newer.number);
		}

		const heading = `# ${title} · review ${p.number}`;
		const blocks = [guidance, ...context, builder];
		const bodyStart = [heading, ...blocks, ""].join("\n\n").length;
		assert.deepEqual(p, {
			document: p.document,
			number: p.number,
			body: { start: bodyStart, end: bodyStart + markdown.length },
			previous,
		});
		assert.equal(shown.text.slice(p.body.start, p.body.end), markdown);
		assert.equal(p.body.end, shown.text.length);
		const [actualHeading, ...actualBlocks] = shown.text
			.slice(0, p.body.start)
			.split("\n\n");
		assert.equal(actualHeading, heading);
		assert.deepEqual(actualBlocks.sort(), [...blocks, ""].sort());
		if (open === third)
			assert.equal(start, p.body.start + markdown.indexOf(blue));
		link = p.previous;
		newer = p;
	}
	assert.equal(link, null);
});
