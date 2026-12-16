import type { Context } from "@earendil-works/chord/context";
import { defineTool, type Harness } from "@earendil-works/pi-durable";
import { lit, obj, opt, union } from "@earendil-works/pi-schema";
import { WORKFLOW_RECORDS } from "./dispatch-names.js";
import {
	OBSERVATION_DEFAULT,
	type ObservationHost,
	observationError,
	observationLimit,
	observationName,
	observationOffset,
	observationResult,
	observe,
	observedPage,
	unavailableProject,
} from "./observation-tool.js";
import {
	checkRecordDetail,
	checkRecordPage,
	recordCursor,
	recordKey,
	type WorkflowReader,
	type WorkflowReference,
} from "./workflow-contract.js";

export type ObservationScope =
	| { readonly server: true }
	| { readonly project: string };

function workflowReader(harness: Harness): WorkflowReader {
	return Object.freeze<WorkflowReader>({
		// Keep Pi's snapshot overloads, but don't lend the extension Pi's store-owned values.
		snapshot: async (...args: unknown[]) =>
			structuredClone(await Reflect.apply(harness.snapshot, harness, args)),
		entry: async (...args: unknown[]) => {
			const context = args.pop() as Context;
			return structuredClone(
				await harness.commit(
					(tx) => Reflect.apply(tx.entry, tx, args),
					context,
				),
			);
		},
	});
}

function splitsPair(text: string, offset: number): boolean {
	const before = text.charCodeAt(offset - 1);
	const after = text.charCodeAt(offset);
	return (
		before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
	);
}

const project = observationName;
const workflow = observationName;

/** Use the server scope only for @tau. Bind project scope to the source store, not a model argument. */
export function workflowRecordsTool(
	host: ObservationHost,
	scope: ObservationScope,
) {
	return defineTool({
		name: WORKFLOW_RECORDS,
		description:
			"Read records from selected workflows. Discover views, page through summaries, then read a record by its opaque key. A ref identifies a record eligible for a start attempt, not a permission or reservation.",
		parameters: obj({
			query: union([
				obj({
					kind: lit("views"),
					project,
					limit: observationLimit,
					cursor: observationOffset,
				}),
				obj({
					kind: lit("list"),
					project,
					workflow,
					limit: observationLimit,
					cursor: opt(recordCursor),
				}),
				obj({
					kind: lit("detail"),
					project,
					workflow,
					key: recordKey,
					offset: observationOffset,
				}),
			]),
		}),
		replay: "safe",
		async execute({ query: input }, _api, context) {
			if ("project" in scope && scope.project !== input.project)
				return unavailableProject();
			return observe(host, async () => {
				const open = host.projects.get(input.project);
				if (open === undefined) return unavailableProject();
				const catalogue = host.projects.catalogue;
				if (input.kind === "views") {
					const views = catalogue
						.selected(open.record.extensions)
						.flatMap(({ module }) =>
							module.workflowView === undefined
								? []
								: [
										{
											workflow: module.extension.name,
											description: module.workflowView.description,
										},
									],
						);
					return observationResult(
						observedPage(views, input.limit, input.cursor),
					);
				}
				const module = open.record.extensions.includes(input.workflow)
					? catalogue.get(input.workflow)?.module
					: undefined;
				const view = module?.workflowView;
				if (view === undefined)
					return observationError(
						"No record view is available for this workflow in this project.",
					);
				const reader = workflowReader(open.store.harness);
				const startRef = (
					key: string | undefined,
				): { ref: WorkflowReference } | undefined =>
					key !== undefined && module?.startFromReference !== undefined
						? { ref: { project: open.name, workflow: input.workflow, key } }
						: undefined;
				if (input.kind === "detail") {
					const result = await view.detail(reader, input.key, context);
					if (result === undefined)
						return observationError("No record has that key in this workflow.");
					if (!checkRecordDetail.check(result))
						return observationError(
							"The workflow returned invalid record detail.",
						);
					const offset = input.offset ?? 0;
					const { text } = result;
					if (offset > text.length || splitsPair(text, offset))
						return observationError(
							"Invalid detail offset. Use the next offset from this record.",
						);
					let end = Math.min(offset + 4096, text.length);
					if (splitsPair(text, end)) end--;
					return observationResult({
						key: input.key,
						text: text.slice(offset, end),
						...(end < text.length ? { next: end } : {}),
						...startRef(result.startKey),
					});
				}
				const limit = input.limit ?? OBSERVATION_DEFAULT;
				const result = await view.page(
					reader,
					{
						limit,
						...(input.cursor === undefined ? {} : { cursor: input.cursor }),
					},
					context,
				);
				if (
					!checkRecordPage.check(result) ||
					result.items.length > limit ||
					(result.next !== undefined && result.next === input.cursor)
				)
					return observationError(
						"The workflow returned an invalid record page.",
					);
				return observationResult({
					items: result.items.map(({ key, summary, startKey }) => ({
						key,
						summary,
						...startRef(startKey),
					})),
					next: result.next,
				});
			});
		},
	});
}
