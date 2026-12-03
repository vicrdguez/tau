import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { role } from "tau";
import { BACKGROUND_CONTEXT as ctx } from "tau/chord";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineTool,
	openNodeSqliteStorage,
	type Storage,
} from "tau/durable";
import { obj } from "tau/schema";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	openStore,
} from "tau/testing";
import { dispatchTool } from "../../src/dispatch/index.ts";
import { dispatchPlanV1 } from "../state/dispatch.plan.ts";

export const model = { provider: "faux", modelId: "faux-1" };
export const started = 1_800_000_000_000;
export const probeJobs = [
	{ seat: "reader", question: "first question" },
	{ seat: "reader", question: "second question" },
];
const round = defineTool({
	name: "round_probe",
	description: "Complete one tool round",
	parameters: obj({}),
	async execute() {
		return {};
	},
});
const childExtension = defineExtension({ name: "probe-child", tools: [round] });
const seat = {
	extensions: [childExtension],
	tools: [round],
	model,
	instructions: "Reply with a short answer.",
};
const dispatch = dispatchTool({
	resolve: (_, _caller, job) => (job.seat === "reader" ? seat : undefined),
});
const extension = defineExtension({ name: "probe", tools: [dispatch] });
const legacyPlan = defineDoc<ReturnType<typeof dispatchPlanV1>>({
	kind: "dispatch.plan",
	scope: "task",
	version: 1,
	initial: () => ({ deadline: 0, jobs: [] }),
	checkpointWhen: () => false,
});
const legacyExtension = defineExtension({
	name: extension.name,
	tools: [
		{
			...dispatch,
			async execute({ jobs }, api, context) {
				const children = await api.commit(async (tx) => {
					const ids = [];
					for (const _ of jobs) {
						ids.push(
							await role(
								tx,
								{ ...seat, maxTurns: 1 },
								{
									kind: "task",
									taskId: api.taskId,
								},
							),
						);
					}
					Object.assign(
						await tx.doc(legacyPlan, api.taskId),
						dispatchPlanV1(started + 20 * 60_000, ids),
					);
					return ids;
				}, context);
				const [firstChild] = children;
				const [firstJob] = jobs;
				assert.ok(firstChild && firstJob);
				const first = await api.conversation(firstChild, context);
				assert.ok(first);
				await first.submit(
					{
						type: "input",
						content: firstJob.question,
						requestId: `dispatch:${api.taskId}:0`,
						whenBusy: "reject",
					},
					context,
				);
				throw new Error("Legacy dispatch did not reach the kill point");
			},
		},
	],
});
export async function probeStore(
	storage: Storage,
	now = Date.now,
	dispatchExtension = extension,
) {
	const registry = createRegistry();
	registry.install(dispatchExtension);
	registry.install(childExtension);
	const provider = fauxProvider();
	const models = createModels();
	models.setProvider(provider.provider);
	return {
		...(await openStore(storage, { registry, models, now }, ctx)),
		provider,
	};
}

if (import.meta.main) {
	const [file, format] = process.argv.slice(2);
	assert.ok(file);
	const sqlite = await openNodeSqliteStorage(file);
	const storage = new Proxy(sqlite, {
		get(target, key) {
			if (key !== "commit") {
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			}
			return async (
				...[batches, receive, context]: Parameters<Storage["commit"]>
			) => {
				const index = batches.findIndex((batch) =>
					batch.some(
						(w) =>
							w.type === "submission" &&
							w.value.requestId?.startsWith("dispatch:"),
					),
				);
				// Storage may coalesce transactions. Write only the prefix through the first admission.
				const result = await target.commit(
					index < 0 ? batches : batches.slice(0, index + 1),
					receive,
					context,
				);
				if (index >= 0 && result.stored > index) {
					writeSync(1, "committed:submission\n");
					process.kill(process.pid, "SIGKILL");
				}
				return result;
			};
		},
	});
	const writer = format === "legacy" ? legacyExtension : extension;
	const { harness, provider } = await probeStore(
		storage,
		() => started,
		writer,
	);
	const root = await harness.root(ctx, {
		agent: { model, extensions: [writer] },
	});
	provider.setResponses([
		fauxAssistantMessage([fauxToolCall("dispatch", { jobs: probeJobs })], {
			stopReason: "toolUse",
		}),
	]);
	harness.resume();
	await root.submit({ type: "input", content: "go" }, ctx);
	await root.waitForIdle(ctx);
	throw new Error("Tool did not reach the kill point");
}
