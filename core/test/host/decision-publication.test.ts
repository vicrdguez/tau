import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { createModels } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineDocFamily,
	defineEntry,
	type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type DecisionPublication, request, withdraw } from "tau";
import { openStore } from "tau/testing";
import { Approved, modules } from "./extensions.js";
import { type Reply, send, start, until } from "./helpers.js";

const Basis = defineEntry<{ text: string }>("publication.basis");
const prefix = "# Review · 📝\r\n\r\n";
const body =
	"## Start\r\n\r\n" +
	"Readable 🌳 section.\r\n".repeat(8_192) +
	"\r\n## End\r\n\r\nDone.\r\n";
const text = prefix + body;
const root = {
	document: "release:manual",
	number: 1,
	body: { start: prefix.length, end: text.length },
	previous: null,
} satisfies DecisionPublication;

function result(reply: Reply) {
	assert.equal(reply.status, 200, JSON.stringify(reply.body.refused));
	return reply.body.result;
}

async function bound(t: TestContext, projects: string[]) {
	let s = await start({ source: () => ({ modules, failures: [] }) });
	t.after(async () => {
		await s.close();
		await rm(s.home, { recursive: true, force: true });
	});
	for (const project of projects) {
		result(
			await s.call("bind", {
				project,
				workdir: `/${project}`,
				extensions: ["flow"],
			}),
		);
	}
	await s.close();
	return {
		home: s.home,
		restart: async () => (s = await s.restart()),
	};
}

async function seed<T>(
	home: string,
	project: string,
	run: (tx: Tx) => Promise<T>,
) {
	const storage = await openNodeSqliteStorage(
		path.join(home, "projects", project, "store.sqlite"),
	);
	const { harness } = await openStore(
		storage,
		{ registry: createRegistry(), models: createModels() },
		context,
	);
	try {
		return await harness.commit(run, context);
	} finally {
		await harness.close(context);
	}
}

test("a generic paired client reads full immutable proof and exact text for each same-basis issue after restart", async (t) => {
	const fixture = await bound(t, ["p", "q"]);
	const p = await seed(fixture.home, "p", async (tx) => {
		const conversation = (
			await tx.createConversation({ ownership: { kind: "ownerless" } })
		).id;
		const basis = await tx.appendEntry(Basis, conversation, { data: { text } });
		const draft = {
			conversation,
			basis,
			subject: "review",
			title: "Review",
			choices: ["approve", "revise"] as const,
			then: Approved,
			requestedAt: 1_000,
		};
		const supplied = {
			...root,
			body: { ...root.body, private: "omit" },
			secret: "omit",
		};
		const first = await request(tx, { ...draft, publication: supplied });
		supplied.body.start = 0;
		supplied.document = "mutated";
		const again = await request(tx, {
			...draft,
			requestedAt: 2_000,
			publication: root,
		});
		assert.deepEqual(again, first);
		const next = {
			...root,
			number: 3,
			previous: { decision: first.id, basis: basis.id },
		};
		const second = await request(tx, {
			...draft,
			publication: next,
			requestedAt: 3_000,
		});
		const retired = await request(tx, {
			...draft,
			subject: "retired",
			publication: root,
		});
		await withdraw(tx, retired.subject);
		const ordinary = await request(tx, { ...draft, subject: "ordinary" });
		return { first, second, retired, ordinary, next };
	});
	const qText = "Another project 🌳\r\n";
	const qProof = {
		...root,
		document: "another project",
		body: { start: 0, end: qText.length },
	};
	const q = await seed(fixture.home, "q", async (tx) => {
		const conversation = (
			await tx.createConversation({ ownership: { kind: "ownerless" } })
		).id;
		const basis = await tx.appendEntry(Basis, conversation, {
			data: { text: qText },
		});
		const draft = {
			conversation,
			basis,
			subject: "review",
			title: "Review",
			choices: ["approve", "revise"] as const,
			then: Approved,
			requestedAt: 1_000,
		};
		const first = await request(tx, { ...draft, publication: qProof });
		// A pair from p resolves locally to q's first issue, whose document differs.
		await assert.rejects(
			request(tx, { ...draft, publication: { ...p.next, body: qProof.body } }),
			TypeError,
		);
		return first;
	});
	const s = await fixture.restart();
	const show = async (decision: string, project = "p") =>
		result(await s.call("decision", { project, decision }));
	const unauthenticated = await send(
		s.url,
		"/v1/decision",
		JSON.stringify({ project: "p", decision: p.first.id }),
	);
	assert.equal(unauthenticated.status, 401);
	assert.equal(unauthenticated.body.result, undefined);
	assert.equal(p.first.id, "review#1");
	assert.equal(p.second.id, "review#2");
	assert.equal(p.first.basis, p.second.basis);
	assert.equal(q.id, p.first.id);
	assert.equal(q.basis, p.first.basis);
	const check = (
		shown: ReturnType<typeof result>,
		publication: DecisionPublication,
		status: string,
	) => {
		assert.ok(
			shown.text === text,
			`expected all ${text.length} UTF-16 code units`,
		);
		assert.deepEqual(shown.publication, publication);
		assert.ok(
			shown.text.slice(
				shown.publication.body.start,
				shown.publication.body.end,
			) === body,
		);
		assert.equal(shown.decision.status, status);
		assert.equal(Object.hasOwn(shown.decision, "publication"), false);
	};
	const latest = await show(p.second.id);
	check(latest, p.next, "open");
	const previous = await show(latest.publication.previous.decision);
	assert.equal(previous.decision.basis, latest.publication.previous.basis);
	check(previous, root, "superseded");
	check(await show(p.retired.id), root, "withdrawn");
	const ordinary = await show(p.ordinary.id);
	assert.deepEqual(Object.keys(ordinary).sort(), ["decision", "text"]);
	assert.deepEqual(ordinary.decision, p.ordinary);
	assert.deepEqual(await show(q.id, "q"), {
		decision: q,
		text: qText,
		publication: qProof,
	});

	const inbox = s.watch("inbox", {});
	await inbox.until((w) => w.value?.p?.review?.id === p.second.id);
	assert.deepEqual(Object.keys(inbox.value.p.review).sort(), [
		"conversation",
		"id",
		"requestedAt",
		"title",
	]);
	inbox.close();
	const answer = {
		project: "p",
		decision: p.second.id,
		basis: p.second.basis,
		choice: "approve",
		annotations: [
			{ text: "Title note, outside the body", range: { start: 11, end: 13 } },
		],
	};
	assert.equal(text.slice(11, 13), "📝");
	const stale = await s.call("answer", { ...answer, basis: answer.basis + 1 });
	assert.equal(stale.body.refused?.code, "stale_basis");
	const superseded = await s.call("answer", {
		...answer,
		decision: p.first.id,
	});
	assert.equal(superseded.body.refused?.code, "not_open");
	assert.deepEqual(superseded.body.refused?.open, p.second);
	const answered = result(await s.call("answer", answer));
	assert.equal(answered.repeated, false);
	assert.equal(Object.hasOwn(answered.decision, "publication"), false);
	assert.deepEqual(answered.decision.annotations, answer.annotations);
	assert.deepEqual(result(await s.call("answer", answer)), {
		...answered,
		repeated: true,
	});
	await until(
		"the continuation completes",
		async () => (await show(p.second.id)).then?.status === "terminal",
	);
	check(await show(p.second.id), p.next, "answered");
	check(await show(p.first.id), root, "superseded");
	await s.close();
	const stored = await seed(fixture.home, "p", async (tx) =>
		JSON.stringify((await tx.doc(DecisionRows, p.first.id, null)).publication),
	);
	assert.deepEqual(
		JSON.parse(stored),
		root,
		"only canonical proof fields were persisted",
	);
});

// Simulate durable rows written by an incompatible or faulty publisher, without exposing a write API.
const DecisionRows = defineDocFamily<{ publication?: JsonValue }, null>({
	kind: "tau.decision",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({}),
	checkpointWhen: () => true,
});

test("decision detail omits malformed stored evidence while leaving the text, answer, and later link usable", async (t) => {
	const fixture = await bound(t, ["p"]);
	const shortText = "Title\r\n🌳body";
	const proof = { ...root, body: { start: 7, end: 13 } };
	const { prior, later, next, bad } = await seed(
		fixture.home,
		"p",
		async (tx) => {
			const conversation = (
				await tx.createConversation({ ownership: { kind: "ownerless" } })
			).id;
			const basis = await tx.appendEntry(Basis, conversation, {
				data: { text: shortText },
			});
			const noText = await tx.appendEntry(conversation, {
				kind: "no.text",
				data: { title: "not a basis text" },
			});
			const draft = {
				conversation,
				basis,
				subject: "earlier",
				title: "Review",
				choices: ["approve", "revise"] as const,
				then: Approved,
				requestedAt: 1_000,
			};
			const prior = await request(tx, { ...draft, publication: proof });
			const next = {
				...proof,
				number: 2,
				previous: { decision: prior.id, basis: prior.basis },
			};
			const later = await request(tx, {
				...draft,
				subject: "later",
				publication: next,
			});
			const storedLater = await tx.doc(DecisionRows, later.id, null);
			storedLater.publication = {
				...next,
				extra: "omit",
				body: { ...next.body, extra: "omit" },
				previous: { ...next.previous, extra: "omit" },
			};
			const { previous: _previous, ...noPrevious } = proof;
			(await tx.doc(DecisionRows, prior.id, null)).publication = noPrevious;
			const bad = [];
			for (const [name, publication] of Object.entries({
				null: null,
				blank: { ...proof, document: " \t" },
				unsafe: { ...proof, number: 2 ** 53 },
				badSpan: { ...proof, body: { start: 8, end: 13 } },
				badPointer: {
					...proof,
					previous: { decision: "earlier#01", basis: prior.basis },
				},
				missingText: proof,
			})) {
				const ordinary = await request(tx, {
					...draft,
					subject: name,
					basis: name === "missingText" ? (noText as typeof basis) : basis,
				});
				(await tx.doc(DecisionRows, ordinary.id, null)).publication =
					publication;
				bad.push({ ordinary, text: name === "missingText" ? "" : shortText });
			}
			return { prior, later, next, bad };
		},
	);
	const s = await fixture.restart();
	const show = async (decision: string) =>
		result(await s.call("decision", { project: "p", decision }));
	for (const row of [...bad, { ordinary: prior, text: shortText }]) {
		assert.deepEqual(await show(row.ordinary.id), {
			decision: row.ordinary,
			text: row.text,
		});
	}
	assert.deepEqual(await show(later.id), {
		decision: later,
		text: shortText,
		publication: next,
	});
	const answer = {
		project: "p",
		decision: prior.id,
		basis: prior.basis,
		choice: "approve",
		annotations: [],
	};
	assert.equal(
		result(await s.call("answer", answer)).decision.status,
		"answered",
	);
	assert.equal(Object.hasOwn(await show(prior.id), "publication"), false);
});
