import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { decision, journey, until } from "./journey.ts";
import { answer, build, call, git, pass, setup, stage } from "./w1-steps.ts";

test("W1 snapshots workspace figures per revision and delivers each screenshot with its passage note", async () => {
	const j = await journey();
	try {
		const { repo, conversation, shown } = await setup(j);
		assert.equal(shown.decision.annotationImages, true);
		const png = [
			"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==",
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		] as const;
		const id = (data: string) =>
			`${createHash("sha256").update(Buffer.from(data, "base64")).digest("hex")}.png`;
		const note = {
			text: "Match the blue column",
			range: { start: 0, end: 6 },
			attachments: [{ id: id(png[0]), name: "capture.png" }],
		};
		const draft = (shown: any, choice: string) =>
			answer(shown, choice, [{ text: "Another note" }, note]);
		const reqs: TranscriptContext[] = [];
		const publish = (
			path: string,
			text = "Review this figure.\n\n{{figure:1}}\n\nAfter the figure.",
		) =>
			call("publish_design", {
				text,
				figures: [{ path, alt: "Layout" }],
				replies: [
					{ annotation: 0, text: "Done" },
					{ annotation: 1, text: "Done" },
				],
			});
		const outside = join(j.root, "outside.png");
		await writeFile(outside, Buffer.from(png[0], "base64"));
		await mkdir(join(repo, "images"));
		const source = join(repo, "images", "layout.png");
		await symlink(outside, join(repo, "escape.png"));
		await symlink(j.root, join(repo, "escape-dir"));
		await writeFile(source, Buffer.from(png[0], "base64"));
		const incompatible = async (view: any, choice: "revise" | "approve") => {
			const role = choice === "revise" ? "designer" : "implementer";
			const setModel = (value: string) =>
				j.ok("setOptions", {
					project: "p",
					extension: "w1",
					patch: { [role]: value },
				});
			await setModel("faux/text-only");
			const before = j.faux.state.callCount;
			const saved = await j.ok("answer", draft(view, choice), j.phone);
			assert.deepEqual(saved.decision.annotations[1], note);
			await until(
				"the owner sees why the workflow did not send the screenshots",
				async () =>
					(await j.ok("faults", { project: "p" })).items.some(
						(f: any) =>
							f.decision === view.decision.id &&
							f.error.includes(role) &&
							f.error.includes("image"),
					),
			);
			assert.equal(j.faux.state.callCount, before);
			await setModel("faux/a");
		};
		const missing = await j.call("answer", draft(shown, "revise"));
		assert.equal(missing.body.refused.code, "bad_annotation");
		await j.ok("putAttachment", {
			project: "p",
			mimeType: "image/png",
			data: png[0],
		});
		const tooMany = await j.call(
			"answer",
			answer(shown, "revise", Array(129).fill(note)),
		);
		assert.equal(tooMany.body.refused.code, "bad_annotation");
		await incompatible(shown, "revise");
		const paths = [
			"missing.png",
			"../outside.png",
			outside,
			"escape.png",
			"escape-dir/outside.png",
			"https://example.invalid/outside.png",
			"images/layout.png",
		];
		j.faux.setResponses([
			(request) => {
				reqs.push(request);
				return publish(paths[0]!);
			},
			publish("images/layout.png", "Missing {{figure:2}}"),
			...paths.slice(1).map((path) => publish(path)),
		]);
		const a = await j.ok("answer", draft(shown, "revise"), j.phone);
		assert.deepEqual(a.decision.annotations[1], note);
		assert.equal((await j.ok("answer", draft(shown, "revise"))).repeated, true);
		const conflict = await j.call(
			"answer",
			answer(shown, "revise", [
				{ text: "Another note" },
				{
					...note,
					attachments: [{ ...note.attachments[0], name: "renamed.png" }],
				},
			]),
		);
		assert.equal(conflict.body.refused.code, "conflict");
		const v1 = await decision(j, `w1:${conversation}:design#2`);
		const expected = (data: string) =>
			`Review this figure.\n\n![Layout](attachment:${id(data)})${data === png[0] ? "\n\nAfter the figure." : ""}`;
		assert.equal(
			v1.text,
			expected(png[0]),
			"no invalid publication opened a decision",
		);
		await writeFile(source, Buffer.from(png[1], "base64"));
		j.faux.setResponses([publish("images/layout.png", "Review this figure.")]);
		await j.ok("answer", answer(v1, "revise"));
		const v2 = await decision(j, `w1:${conversation}:design#3`);
		await rm(source);
		await j.restart();
		for (const [v, data] of [
			[v1, png[0]],
			[v2, png[1]],
		] as const) {
			assert.equal((await decision(j, v.decision.id)).text, expected(data));
			assert.deepEqual(
				await j.ok("getAttachment", { project: "p", id: id(data) }, j.phone),
				{ mimeType: "image/png", data },
			);
		}
		assert.deepEqual(
			(await decision(j, shown.decision.id)).decision.annotations[1],
			note,
		);
		await incompatible(v2, "approve");
		j.faux.setResponses([
			(request) => {
				reqs.push(request);
				return build;
			},
			call("publish_build", {
				text: "Built",
				replies: [
					{ annotation: 0, text: "Done" },
					{ annotation: 1, text: "Done" },
				],
			}),
			pass,
		]);
		await j.ok("answer", draft(v2, "approve"));
		const merge = await decision(j, `w1:${conversation}:merge#1`);
		assert.equal(merge.decision.annotationImages, undefined);
		assert.equal(
			(await j.call("answer", draft(merge, "approve"))).body.refused.code,
			"bad_annotation",
		);
		assert.equal(reqs.length, 2);
		for (const request of reqs) {
			const user = request.messages.findLast((m) => m.role === "user");
			assert.ok(user && Array.isArray(user.content));
			const index = user.content.findIndex((p) => p.type === "image");
			const caption = user.content[index - 1];
			assert.ok(caption?.type === "text");
			assert.match(caption.text, /1[^\n]*Match the blue column/);
			assert.match(caption.text, /capture\.png/);
			assert.deepEqual(user.content[index], {
				type: "image",
				mimeType: "image/png",
				data: png[0],
			});
		}
	} finally {
		await j.close();
	}
});

test("W1: approve an annotated design from the phone, build, review the SHA and hand over that SHA only", {
	timeout: 180_000,
}, async () => {
	const j = await journey();
	try {
		const { repo, conversation, shown } = await setup(j);
		const inbox = await j.watch("inbox", {}, j.phone);
		assert.equal(
			inbox.value.p[`w1:${conversation}:design`].id,
			shown.decision.id,
		);
		const stale = await j.call(
			"answer",
			{ ...answer(shown, "approve"), basis: shown.decision.basis + 1 },
			j.phone,
		);
		assert.equal(stale.status, 409);
		assert.equal(stale.body.refused.code, "stale_basis");
		const annotation = {
			text: "Keep the export name unchanged.",
			range: { start: 0, end: 6 },
		};
		j.faux.setResponses([
			(request) => {
				assert.ok(JSON.stringify(request).includes(annotation.text));
				return build;
			},
			call("publish_build", {
				text: "Format changed, name kept.",
				replies: [{ annotation: 0, text: "The export name stays format." }],
			}),
			call("show_diff"),
			call("show_file", { path: "export.js" }),
			(request) => {
				assert.match(
					JSON.stringify(request.messages.at(-1)),
					/export const format = 42/,
				);
				return pass;
			},
		]);
		const approved = await j.ok(
			"answer",
			answer(shown, "approve", [annotation]),
			j.phone,
		);
		assert.equal(approved.decision.by, "phone");
		const final = await decision(j, `w1:${conversation}:merge#1`);
		await until(
			"final decision reaches the inbox",
			() => inbox.value.p[`w1:${conversation}:merge`],
		);
		const I = (await stage(j, "building")).conversation;
		const R = (await stage(j, "reviewing")).conversation;
		const rows = (await j.ok("conversations", { project: "p" })).items;
		for (const [id, prefix] of [
			[I, "Implement"],
			[R, "Review"],
		])
			assert.equal(
				rows.find((row: { conversation: number }) => row.conversation === id)
					?.name,
				prefix + ": Change the export format",
			);
		const builds = (
			await j.ok(
				"history",
				{ project: "p", conversation: I, limit: 1000 },
				j.phone,
			)
		).items.filter((e: any) => e.kind === "w1.build");
		const reviews = (
			await j.ok(
				"history",
				{ project: "p", conversation: R, limit: 1000 },
				j.phone,
			)
		).items.filter((e: any) => e.kind === "w1.review");
		const merge = (
			await j.ok(
				"history",
				{ project: "p", conversation, limit: 1000 },
				j.phone,
			)
		).items.find((e: any) => e.id === final.decision.basis);
		assert.equal(builds.length, 1);
		assert.equal(reviews.length, 1);
		assert.equal(builds[0].data.design, shown.decision.basis);
		assert.equal(reviews[0].data.build, builds[0].id);
		assert.equal(reviews[0].data.sha, builds[0].data.sha);
		assert.equal(merge.data.design, shown.decision.basis);
		assert.equal(merge.data.build, builds[0].id);
		assert.equal(merge.data.review, reviews[0].id);
		assert.equal(merge.data.sha, reviews[0].data.sha);
		git(repo, "cat-file", "-e", `${merge.data.sha}^{commit}`);
		assert.equal(
			git(repo, "diff", "--name-status", "main", merge.data.sha),
			"M\texport.js",
		);
		assert.equal(git(repo, "rev-parse", `w1/${conversation}`), merge.data.sha);
		const base = git(repo, "rev-parse", "main");
		const accepted = await j.ok("answer", answer(final, "approve"), j.laptop);
		assert.equal(accepted.decision.by, "laptop");
		assert.equal((await decision(j, final.decision.id)).decision.by, "laptop");
		assert.equal((await decision(j, shown.decision.id)).decision.by, "phone");
		const handed = await stage(j, "handed_over");
		assert.equal(handed.sha, merge.data.sha);
		assert.ok(
			handed.text.includes(
				`git --no-replace-objects merge --ff-only ${merge.data.sha}`,
			),
		);
		assert.equal(git(repo, "rev-parse", "main"), base, "Tau never merges");
		await j.restart();
		const after = await j.watch("timeline", { project: "p" }, j.phone);
		assert.equal(
			after.value.entries.filter((e: any) => e.data.stage === "handed_over")
				.length,
			1,
		);
		after.close();
		inbox.close();
	} finally {
		await j.close();
	}
});

test("W1: two devices answer at once, faults show the dead continuation, and an equal resend recovers it", {
	timeout: 180_000,
}, async () => {
	const j = await journey();
	try {
		const { repo, conversation, shown } = await setup(j, "missing-base");
		const [a, b] = await Promise.all([
			j.call(
				"answer",
				answer(shown, "approve", [{ text: "Laptop annotation" }]),
				j.laptop,
			),
			j.call(
				"answer",
				answer(shown, "approve", [{ text: "Phone annotation" }]),
				j.phone,
			),
		]);
		assert.deepEqual([a.status, b.status].sort(), [200, 409]);
		const winner = a.status === 200 ? a.body.result : b.body.result;
		const loser = a.status === 409 ? a.body.refused : b.body.refused;
		assert.equal(loser.code, "conflict");
		assert.deepEqual(loser.decision, winner.decision);
		assert.equal(winner.decision.by, a.status === 200 ? "laptop" : "phone");
		const draft = answer(shown, "approve", winner.decision.annotations);
		let fault: any;
		await until("faults lists the failed W1 task", async () => {
			const page = await j.ok("faults", { project: "p" }, j.phone);
			fault = page.items.find(
				(f: any) => f.task === winner.decision.continuation,
			);
			return !!fault;
		});
		assert.equal(fault.kind, "w1.design_answer");
		assert.equal(fault.conversation, conversation);
		assert.equal(fault.decision, shown.decision.id);
		assert.ok(
			fault.error.includes("revision") || fault.error.includes("commit"),
		);
		const conflict = await j.call("answer", answer(shown, "abort"), j.phone);
		assert.equal(conflict.body.refused.code, "conflict");
		assert.equal(conflict.body.refused.decision.by, winner.decision.by);
		git(repo, "branch", "missing-base");
		j.faux.setResponses([
			build,
			call("publish_build", {
				text: "Built.",
				replies: [{ annotation: 0, text: "Addressed the winning annotation." }],
			}),
			pass,
		]);
		const resent = await j.ok("answer", draft, j.phone);
		assert.equal(resent.repeated, true);
		assert.notEqual(resent.decision.continuation, winner.decision.continuation);
		assert.equal(resent.decision.by, winner.decision.by);
		await decision(j, `w1:${conversation}:merge#1`);
		const after = await j.watch("timeline", { project: "p" }, j.phone);
		assert.equal(
			after.value.entries.filter((e: any) => e.data.stage === "preparing")
				.length,
			1,
		);
		after.close();
	} finally {
		await j.close();
	}
});

test("W1 row 19: a moved head opens stuck and hands over nothing", {
	timeout: 180_000,
}, async () => {
	const j = await journey();
	try {
		const { repo, conversation, shown } = await setup(j);
		j.faux.setResponses([
			build,
			call("publish_build", { text: "Built." }),
			pass,
		]);
		await j.ok("answer", answer(shown, "approve"));
		const final = await decision(j, `w1:${conversation}:merge#1`);
		const published = git(repo, "rev-parse", `w1/${conversation}`);
		const path = `${repo}.w1-${conversation}`;
		git(path, "commit", "--allow-empty", "-qm", "Head moved after review");
		const moved = git(path, "rev-parse", "HEAD");
		assert.notEqual(moved, published);
		await j.ok("answer", answer(final, "approve"), j.phone);
		const inbox = await j.watch("inbox", {}, j.phone);
		await until(
			"stuck arrives at phone",
			() => inbox.value.p[`w1:${conversation}:stuck`],
		);
		const stuck = await decision(
			j,
			inbox.value.p[`w1:${conversation}:stuck`].id,
		);
		assert.deepEqual(stuck.decision.choices, ["retry", "abort"]);
		assert.ok(stuck.text.includes(published));
		assert.ok(stuck.text.includes(moved));
		const timeline = await j.watch("timeline", { project: "p" }, j.phone);
		assert.ok(
			timeline.value.entries.some((e: any) => e.data.stage === "fixing"),
		);
		assert.equal(
			timeline.value.entries.filter((e: any) => e.data.stage === "handed_over")
				.length,
			0,
		);
		await j.ok("answer", answer(stuck, "abort"), j.phone);
		await until("owner can end the stuck work", () =>
			timeline.value.entries.some((e: any) => e.data.stage === "stopped"),
		);
		inbox.close();
		timeline.close();
	} finally {
		await j.close();
	}
});
