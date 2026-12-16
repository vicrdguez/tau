import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	type AgentChange,
	configure,
	type Tx,
} from "@earendil-works/pi-durable";
import { type Catalogue, withRequiredBuiltIns } from "./catalogue.js";
import type { ExtensionModule } from "./index.js";
import { modelRef } from "./model-choice.js";
import { hasModel, type Options } from "./options.js";
import type { OpenProject } from "./projects.js";
import { type Outcome, refuse } from "./refusals.js";

export type CreationTarget =
	| { readonly model: string; readonly thinkingLevel?: ModelThinkingLevel }
	| { readonly workflow: string };

type Creation = {
	readonly cwd: string;
	readonly entry: NonNullable<ExtensionModule["entry"]>;
	readonly workflow?: {
		readonly name: string;
		readonly options: Options | undefined;
		readonly startFromReference: ExtensionModule["startFromReference"];
	};
};

export function selectedWorkflow(
	catalogue: Catalogue,
	open: OpenProject,
	name: string,
) {
	if (!open.record.extensions.includes(name))
		return refuse("not_a_workflow", `${open.name} has no workflow ${name}.`);
	const loaded = catalogue.get(name);
	if (
		loaded === undefined ||
		open.registry.snapshot().extension(name) === undefined
	)
		return refuse(
			"extension_not_loaded",
			`This server has no code for ${name}.`,
		);
	const entry = loaded.module.entry;
	if (entry === undefined)
		return refuse("not_a_workflow", `${name} is not a workflow.`);
	return {
		result: {
			entry,
			name,
			options: loaded.options,
			startFromReference: loaded.module.startFromReference,
		},
	} as const;
}

/** The client's and dispatch's shared policy. Call under the host's structural queue. */
export function creationPolicy(
	models: () => Models,
	catalogue: Catalogue,
	open: OpenProject,
	target: CreationTarget,
): Outcome<Creation> {
	const cwd = open.record.workdir;
	if ("model" in target) {
		const model = modelRef(target.model);
		if (model === undefined || !hasModel(models, model))
			return refuse(
				"unknown_model",
				`This server has no model ${target.model}.`,
			);
		const entry: AgentChange = {
			model,
			...(target.thinkingLevel === undefined
				? {}
				: { thinkingLevel: target.thinkingLevel }),
		};
		return { result: { cwd, entry } };
	}
	const workflow = selectedWorkflow(catalogue, open, target.workflow);
	if ("refused" in workflow) return { refused: workflow.refused };
	return {
		result: { cwd, entry: workflow.result.entry, workflow: workflow.result },
	};
}

export async function checkCreationOptions(tx: Tx, { workflow }: Creation) {
	if (workflow?.options === undefined) return undefined;
	const { errors } = await workflow.options.view(tx);
	return errors.length === 0
		? undefined
		: refuse(
				"options_invalid",
				`The options of ${workflow.name} are not all set.`,
				{ errors },
			);
}

export async function createConversation(tx: Tx, { cwd, entry }: Creation) {
	const created = await tx.createConversation({
		ownership: { kind: "ownerless" },
	});
	const change = typeof entry === "function" ? await entry(tx) : entry;
	await configure(tx, created.id, withRequiredBuiltIns({ cwd, ...change }));
	return created.id;
}
