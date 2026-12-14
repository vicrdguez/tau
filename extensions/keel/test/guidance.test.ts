import assert from "node:assert/strict";
import {
	glob,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import { createRegistry, defineExtension, MemoryStorage } from "tau/durable";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import {
	body,
	guidanceSection,
	index,
	playbookTool,
	principleTool,
} from "../src/guidance.ts";
import { SeatDoc, WorkDoc } from "../src/work.ts";

async function checkout(t: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), "keel-guidance-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	return {
		cwd,
		async put(path: string, source: string) {
			const file = join(cwd, path);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, source);
			return file;
		},
	};
}

const prose = (description: string, text: string) =>
	`---\ndescription: ${description}\n---\n\n${text}\n`;

test("project guidance extends a matching name and appends new names after Keel's", async (t) => {
	const { cwd, put } = await checkout(t);
	assert.equal(index(cwd), index(null));
	for (const [kind, name] of [
		["principle", "model-the-domain"],
		["playbook", "verify"],
		["playbook", "design-guide"],
	] as const) {
		const bundled = body(null, kind, name);
		assert.ok(bundled);
		await put(
			`.keel/${kind}s/${name}.md`,
			prose("Project description.", "Project body."),
		);
		assert.equal(
			body(cwd, kind, name),
			`${bundled}\n\n## Project additions\n\nProject body.`,
		);
		assert.equal(body(cwd, kind, `project/${name}`), undefined);
		assert.equal(
			index(cwd)
				.split("\n")
				.filter((line) => line.startsWith(`${name}: `)).length,
			1,
		);
	}
	await put(
		".keel/principles/000-local.md",
		prose("Local policy.", "Hidden policy body."),
	);
	await put(
		".keel/playbooks/000-local.md",
		prose("Local procedure.", "Hidden procedure body."),
	);
	const standing = index(cwd);
	assert.match(
		standing,
		/type-system-discipline:[^\n]*\n000-local: Local policy\./,
	);
	assert.match(standing, /why:[^\n]*\n000-local: Local procedure\./);
	assert.doesNotMatch(standing, /Hidden (?:policy|procedure) body/);
});

test("project playbook slots must match the role parts at load", async (t) => {
	const { cwd, put } = await checkout(t);
	for (const [name, text, part] of [
		["extra-slot", "{{role}} {{unknown}}", true],
		["missing-parts", "{{role}}", false],
		["missing-slot", "No slot.", true],
		["valid", "{{role}}", true],
	] as const) {
		await put(`.keel/playbooks/${name}.md`, prose("Template.", text));
		if (part)
			await put(
				`.keel/playbooks/${name}/designer.md`,
				prose("Designer part.", "For the designer."),
			);
		await t.test(name, () => {
			if (name === "valid") {
				assert.match(body(cwd, "playbook", name) ?? "", /For the designer\./);
			} else {
				assert.equal(body(cwd, "playbook", name), undefined);
				assert.match(
					index(cwd),
					new RegExp(
						`Unavailable project playbook [^\\n]*${name}\\.md: Prose slots differ`,
					),
				);
			}
		});
	}
});

test("CRLF descriptions preserve the text for on-demand loading", async (t) => {
	const { cwd, put } = await checkout(t);
	await put(
		".keel/principles/risk.md",
		prose("Review the owner's risk.", "Risk policy.").replaceAll("\n", "\r\n"),
	);
	assert.match(index(cwd), /risk: Review the owner's risk\./);
	assert.doesNotMatch(index(cwd), /Risk policy/);
	assert.equal(body(cwd, "principle", "risk"), "Risk policy.");
});

test("invalid project files are diagnosed individually and a repair takes effect immediately", async (t) => {
	const { cwd, put } = await checkout(t);
	await put(
		".keel/principles/broken.md",
		"---\ndescription: Read it.\npaths: [bad\n---\nMalformed body.",
	);
	await put(
		".keel/principles/wrong.md",
		"---\ndescription: Wrong role.\nroles: [worker, workre]\n---\nWrong body.",
	);
	await put(
		".keel/playbooks/verify.md",
		"---\n# No description\n---\nUnvalidated body.",
	);
	await put(
		".keel/principles/healthy.md",
		prose("Valid statement.", "Good body."),
	);
	const standing = index(cwd);
	assert.match(standing, /unavailable[^\n]*broken[^\n]*description/i);
	assert.match(standing, /unavailable[^\n]*wrong[^\n]*description/i);
	assert.match(standing, /unavailable[^\n]*verify[^\n]*description/i);
	assert.match(standing, /healthy: Valid statement\./);
	assert.equal(body(cwd, "principle", "broken"), undefined);
	assert.equal(body(cwd, "principle", "wrong"), undefined);
	assert.equal(
		body(cwd, "playbook", "verify"),
		body(null, "playbook", "verify"),
	);
	await put(
		".keel/principles/broken.md",
		prose("Recovered.", "Repaired body."),
	);
	const repaired = index(cwd);
	assert.doesNotMatch(repaired, /unavailable[^\n]*broken/i);
	assert.match(repaired, /broken: Recovered\./);
	assert.equal(body(cwd, "principle", "broken"), "Repaired body.");
});

test("names never escape the guidance directories through path syntax or symlinks", async (t) => {
	const { cwd, put } = await checkout(t);
	const outside = await put(
		"outside/hidden.md",
		prose("Outside.", "Do not read."),
	);
	await put(".keel/playbooks/healthy.md", prose("Present.", "Available."));
	await mkdir(join(cwd, "local/project"), { recursive: true });
	await symlink(outside, join(cwd, ".keel/playbooks/file.md"));
	await symlink(dirname(outside), join(cwd, ".keel/playbooks/dir"));
	await symlink(dirname(outside), join(cwd, ".keel/principles"));
	await symlink(dirname(outside), join(cwd, "local/project/.keel"));
	for (const name of [
		"../../outside/hidden",
		"./healthy",
		outside,
		"file",
		"dir/hidden",
	]) {
		assert.equal(body(cwd, "playbook", name), undefined, name);
	}
	assert.equal(body(cwd, "principle", "hidden"), undefined);
	assert.equal(
		body(join(cwd, "local/project"), "playbook", "hidden"),
		undefined,
	);
	assert.equal(body(cwd, "playbook", "healthy"), "Available.");
});

test("every bundled document parses, and playbook references resolve by name", async () => {
	const proseDir = new URL("../src/prose/", import.meta.url);
	const standing = index(null);
	for (const kind of ["principle", "playbook"] as const) {
		const dir = new URL(`${kind}s/`, proseDir);
		for await (const file of glob("**/*.md", { cwd: dir })) {
			const name = file.slice(0, -3);
			const text = body(null, kind, name);
			assert.ok(text, name);
			const indexed = standing
				.split("\n")
				.some(
					(line) =>
						line.startsWith(`${name}: `) && line.slice(name.length + 2).trim(),
				);
			assert.equal(indexed, !name.includes("/"), name);
			if (kind !== "playbook") continue;
			const source = await readFile(new URL(file, dir), "utf8");
			assert.match(source, /^---\ndescription: \S/m, name);
			assert.doesNotMatch(
				text,
				/`(?!\*)[^`\n]*\.md`|\]\([^)]*\.md(?:#[^)]*)?\)/,
				name,
			);
			for (const [, reference] of text.matchAll(/`([\w/-]+)` playbook\b/g)) {
				assert.ok(
					body(null, "playbook", reference ?? ""),
					`${name} refers to ${reference}`,
				);
			}
		}
	}
	assert.match(
		body(null, "playbook", "architect/runner-prompt") ?? "",
		/candidate design/i,
	);
});

test("the prompt index exposes the module principle and both optional playbooks", () => {
	const standing = index(null).split("\n");
	for (const [kind, name] of [
		["principle", "design-deep-modules"],
		["playbook", "deepen"],
		["playbook", "component-decisions"],
	] as const) {
		assert.equal(
			standing.filter((line) => line.startsWith(name + ": ")).length,
			1,
			name,
		);
		assert.ok(body(null, kind, name), name);
	}
	const admission = body(null, "playbook", "component-decisions")!;
	assert.match(admission, /ARCHITECTURE\.md/);
	assert.match(admission, /ADMISSION\.md/);
	for (const name of ["design-guide", "prototype/designer"]) {
		const guide = body(null, "playbook", name)!;
		assert.match(guide, /figures/);
		assert.match(guide, /mockup/i);
	}
});

test("the design guide leaves slices and estimates to the coordinator", () => {
	const guide = body(null, "playbook", "design-guide") ?? "";
	assert.match(
		guide,
		/Do not split the work into slices, order it or estimate its size or time\. The coordinator owns the build plan\./,
	);
	assert.doesNotMatch(guide, /Put delivery plans|State estimates as targets/);
});

test("the design guide is decision-first with seams under How it works and visible principles", () => {
	const guide = body(null, "playbook", "design-guide") ?? "";
	assert.deepEqual(
		[...guide.matchAll(/^##+ (.+)$/gm)].map(([heading]) => heading),
		[
			"## Write it",
			"## The decision",
			"## How it works",
			"### Seams and modules",
			"## Alternatives",
			"## Choices the owner may want to change",
			"## Principles that shaped this",
			"## Builder details",
		],
	);
	for (const rule of [
		/soft/i,
		/100 to 200 words/,
		/150 to 300 words/,
		/about 500 words/,
		/about 1,000 words/,
		/revision[^.]*100 to 300 words/i,
		/one example call/i,
		/accidental access/i,
		/hide[s]? .*from callers/i,
		/change together/i,
		/builder details/i,
	])
		assert.match(guide, rule);
	assert.doesNotMatch(guide, /Minos|CheckedProgram|compiler\.Check/);
});

test("role prompts match the ground, challenge and revision API without a mandatory arena", async () => {
	const agent = (name: string) =>
		readFile(
			new URL(`../src/prose/agents/${name}.md`, import.meta.url),
			"utf8",
		);
	const designer = await agent("designer");
	const feature = body(null, "playbook", "feature/designer") ?? "";
	for (const text of [
		designer,
		feature,
		body(null, "playbook", "design-guide") ?? "",
	])
		assert.doesNotMatch(
			text,
			/arena[^.]*(?:is required|needs an architecture arena)|needs an architecture arena/,
		);
	for (const rule of [
		/route `reference`/,
		/route `decide`/,
		/route `question`/,
		/route `precedent`/,
		/approve, revise or decline/,
		/`challenge: true`/,
		/resolution/,
		/`base`[^.]*`edits`/,
		/two viable alternatives/,
		/scratch directory[^.]*never in the checkout/,
		/explicit review/i,
	])
		assert.match(designer, rule);
	const coordinator = await agent("coordinator");
	for (const rule of [
		/primary product assumption/,
		/companions/,
		/integration queue/,
		/`status`[^.]*evidence/,
		/action `build`/,
		/action `apply`[^.]*reason/,
		/action `design`/,
		/relevant evidence/i,
	])
		assert.match(coordinator, rule);
	assert.doesNotMatch(coordinator, /pasted in full|action `take`/);
	assert.doesNotMatch(designer, /action `build`|action `design`/);
});

for (const [name, title] of [
	["unslop", "Unslop"],
	["technical-writing", "Technical writing"],
] as const) {
	test(`${name} loads and appears in the playbook index`, () => {
		assert.match(
			body(null, "playbook", name) ?? "",
			new RegExp(`^# ${title}\\n`),
		);
		assert.ok(
			index(null, ["playbook"])
				.split("\n")
				.some((line) => line.startsWith(`${name}: `)),
		);
	});
}

async function guidanceStore(t: TestContext) {
	const extension = defineExtension({
		name: "keel",
		tools: [principleTool, playbookTool],
		sections: [guidanceSection],
	});
	const registry = createRegistry();
	registry.install(extension);
	const provider = fauxProvider();
	const models = createModels();
	models.setProvider(provider.provider);
	const { harness } = await openStore(
		new MemoryStorage(),
		{ registry, models },
		ctx,
	);
	t.after(() => harness.close(ctx));
	return { extension, provider, harness };
}

test("the guidance tools and section serve the offered tools in a real request", async (t) => {
	const { cwd, put } = await checkout(t);
	await put(
		".keel/principles/designer-policy.md",
		prose("Design policy.", "Designer body."),
	);
	const { extension, provider, harness } = await guidanceStore(t);
	for (const [tools, call] of [
		[[], null],
		[[principleTool], ["principle", "model-the-domian"]],
		[[playbookTool], ["playbook", "architect/runner-prompt"]],
	] as const) {
		const conversation = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					extensions: [extension],
					model: { provider: "faux", modelId: "faux-1" },
					tools,
					cwd,
				},
			},
			ctx,
		);
		let standing: string | null | undefined;
		provider.setResponses([
			(request) => {
				for (const message of request.messages) {
					if (
						message.role === "system" &&
						message.sections &&
						"keel-guidance" in message.sections
					)
						standing = message.sections["keel-guidance"];
				}
				return call
					? fauxAssistantMessage([fauxToolCall(call[0], { name: call[1] })], {
							stopReason: "toolUse",
						})
					: fauxAssistantMessage("Done.");
			},
			fauxAssistantMessage("Done."),
		]);
		const submission = await conversation.submit(
			{ type: "input", content: "Check guidance." },
			ctx,
		);
		assert.equal((await submission.wait(ctx)).status, "done");
		assert.deepEqual(
			(await harness.snapshot(WorkDoc, conversation.id, ctx))?.guidance ?? [],
			[],
			"unseated calls do not record guidance",
		);
		if (!call) {
			assert.equal(standing, undefined);
			continue;
		}
		assert.ok(standing);
		const result = (await conversation.entries({}, 30, undefined, ctx)).items
			.flatMap(({ model }) => model ?? [])
			.find((message) => message.role === "toolResult");
		assert.ok(result);
		if (call[0] === "principle") {
			assert.match(
				standing,
				/principle[\s\S]+designer-policy: Design policy\./,
			);
			assert.doesNotMatch(standing, /architect:/);
			assert.equal(result.isError, true);
			assert.match(JSON.stringify(result.content), /model-the-domain/);
		} else {
			assert.match(standing, /playbook[\s\S]+architect:/);
			assert.doesNotMatch(
				standing,
				/model-the-domain:|Designer body\.|architect\/runner-prompt:/,
			);
			assert.equal(result.isError, false);
			assert.match(JSON.stringify(result.content), /candidate design/i);
		}
	}
});

test("every work playbook has a designer part and a coordinator part", () => {
	for (const name of [
		"bug-fix",
		"refactoring",
		"perf-issue",
		"prototype",
		"investigation",
	]) {
		const text = body(null, "playbook", name) ?? "";
		assert.match(
			text,
			/#### For the designer\n\n[\s\S]*#### For the coordinator\n\n/,
			name,
		);
		assert.doesNotMatch(text, /\{\{role\}\}/, name);
	}
});

test("the feature playbook tool renders the caller's part before project additions", async (t) => {
	const { cwd, put } = await checkout(t);
	await put(
		".keel/playbooks/feature.md",
		prose("Project feature.", "Project feature body."),
	);
	await put(
		".keel/playbooks/feature/designer.md",
		prose("Project designer.", "Project designer body."),
	);
	const { extension, provider, harness } = await guidanceStore(t);
	for (const role of [
		null,
		"designer",
		"coordinator",
		"worker",
		"verifier",
		"seat",
		"judge",
		"challenger",
	] as const) {
		await t.test(role ?? "designer before Ground", async () => {
			const conversation = await harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						extensions: { add: [extension] },
						model: { provider: "faux", modelId: "faux-1" },
						tools: { remove: [] },
						cwd,
					},
				},
				ctx,
			);
			if (role)
				await harness.commit(async (tx) => {
					(await tx.doc(SeatDoc, conversation.id)).role = role;
				}, ctx);
			provider.setResponses([
				fauxAssistantMessage([fauxToolCall("playbook", { name: "feature" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Done."),
			]);
			const submission = await conversation.submit(
				{ type: "input", content: "Read feature." },
				ctx,
			);
			assert.equal((await submission.wait(ctx)).status, "done");
			const result = (await conversation.entries({}, 30, undefined, ctx)).items
				.flatMap(({ model }) => model ?? [])
				.find((message) => message.role === "toolResult");
			assert.equal(result?.isError, false);
			const text = result.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
			assert.match(text, /^### Feature\n\n/);
			assert.match(text, /## Project additions\n\nProject feature body\.$/);
			assert.doesNotMatch(text, /\{\{role\}\}/);
			if (!role || role === "designer") {
				assert.match(text, /^### Feature\n\n\*\*You own the design\./);
				assert.match(
					text,
					/Do not split the work into slices, order it or estimate its size or time\./,
				);
				assert.match(
					text,
					/## Project additions\n\nProject designer body\.\n\n## Project additions\n\nProject feature body\.$/,
				);
				assert.doesNotMatch(text, /You own the build plan|^#### For the/m);
			} else if (role === "coordinator") {
				assert.match(text, /^### Feature\n\n\*\*You own the build plan\./);
				assert.doesNotMatch(
					text,
					/You own the design|Project designer body|`(?:how|architect)` playbook|^#### For the/m,
				);
			} else {
				assert.match(
					text,
					/#### For the designer\n\n\*\*You own the design\.[\s\S]*Project designer body\.\n\n#### For the coordinator\n\n\*\*You own the build plan\./,
				);
			}
		});
	}
});
