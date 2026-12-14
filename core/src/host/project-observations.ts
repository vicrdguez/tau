import type { Context } from "@earendil-works/chord/context";
import {
	type Cursor,
	defineTool,
	type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { readOpenDecisions } from "../store/decisions.js";
import { readConversationPage } from "./conversation-summary.js";
import { decodeCursor, encodeCursor } from "./cursors.js";
import { deliveryFailure } from "./delivery.js";
import type { DestinationHost } from "./destinations.js";
import { DELIVERY_KIND, PROJECT_OBSERVATIONS } from "./dispatch-names.js";
import {
	OBSERVATION_DEFAULT,
	observationError,
	observationLimit,
	observationName,
	observationOffset,
	observationResult,
	observe,
	observedPage,
	unavailableProject,
} from "./observation-tool.js";
import type { Options } from "./options.js";
import { PROJECT } from "./project-binding.js";
import type { OpenProject } from "./projects.js";

const project = observationName;
const page = { limit: observationLimit, cursor: observationOffset };
const projectName = new RegExp(PROJECT);

async function configuration(
	open: OpenProject,
	options: Options,
	extension: string,
	context: Context,
) {
	// Legacy option getters take a Tx and can create a missing document. Always roll back this read.
	const rollback = new Error();
	let result: ToolExecutionResult | undefined;
	try {
		return await open.store.harness.commit(async (tx) => {
			const { value, errors } = await options.view(tx);
			const schema = options.schema;
			const properties =
				typeof schema === "object" && schema !== null
					? (schema as { properties?: object }).properties
					: undefined;
			const visible = Object.fromEntries(
				Object.entries(value).filter(
					([key]) => properties !== undefined && Object.hasOwn(properties, key),
				),
			);
			result = observationResult({
				extension,
				value: visible,
				valid: errors.length === 0,
			});
			throw rollback;
		}, context);
	} catch (error) {
		if (error === rollback && result !== undefined) return result;
		throw error;
	}
}

/** Only @tau gets this server-wide tool. Destination names and records have narrower independent registrations. */
export function projectObservationsTool(
	host: Pick<DestinationHost, "projects" | "structural" | "models">,
) {
	return defineTool({
		name: PROJECT_OBSERVATIONS,
		description:
			"Read bound project directories, extension selections and workflow availability, masked configuration, conversation summaries, open decisions, or task faults. Request one page at a time; different reads may reflect different instants.",
		parameters: obj({
			query: union([
				obj({ kind: lit("projects"), ...page }),
				obj({ kind: lit("catalogue"), project, ...page }),
				obj({ kind: lit("config"), project, extension: observationName }),
				obj({
					kind: lit("conversations"),
					project,
					limit: observationLimit,
					cursor: opt(str({ maxLength: 1024 })),
				}),
				obj({ kind: lit("decisions"), project, ...page }),
				obj({ kind: lit("faults"), project, ...page }),
			]),
		}),
		replay: "safe",
		async execute({ query: input }, _api, context) {
			return observe(host, async () => {
				const { projects } = host;
				if (input.kind === "projects") {
					const open = projects.all().map(({ name, record }) => ({
						project: name,
						cwd: record.workdir,
						status: "open",
					}));
					const skipped = projects.skipped.flatMap(({ project }) =>
						projectName.test(project) && projects.get(project) === undefined
							? [{ project, status: "unavailable" }]
							: [],
					);
					const items = [...open, ...skipped].sort((a, b) =>
						a.project.localeCompare(b.project),
					);
					return observationResult(
						observedPage(items, input.limit, input.cursor),
					);
				}
				const open = projects.get(input.project);
				if (open === undefined) return unavailableProject();
				const catalogue = projects.catalogue;
				switch (input.kind) {
					case "catalogue": {
						const selected = new Set(open.record.extensions);
						const names = new Set([
							...selected,
							...catalogue.entries().map(([name]) => name),
						]);
						const items = [...names].sort().map((extension) => {
							const loaded = catalogue.get(extension);
							return {
								extension,
								selected: selected.has(extension),
								status: loaded === undefined ? "missing" : "loaded",
								workflow: loaded?.module.entry !== undefined,
							};
						});
						return observationResult(
							observedPage(items, input.limit, input.cursor),
						);
					}
					case "config": {
						const options = open.record.extensions.includes(input.extension)
							? catalogue.get(input.extension)?.options
							: undefined;
						if (options === undefined)
							return observationError(
								"No client-visible configuration is available for this extension in this project.",
							);
						return configuration(open, options, input.extension, context);
					}
					case "conversations": {
						const position =
							input.cursor === undefined
								? undefined
								: (decodeCursor(input.cursor, "conversations", open.name)
										?.position as Cursor | undefined);
						if (input.cursor !== undefined && position === undefined)
							return observationError(
								"Use the next cursor from this project's conversation page.",
							);
						const { items, next } = await readConversationPage(
							open,
							host.models(),
							input.limit ?? OBSERVATION_DEFAULT,
							position,
							context,
						);
						return observationResult({
							items,
							...(next === undefined
								? {}
								: { next: encodeCursor("conversations", open.name, {}, next) }),
						});
					}
					case "decisions": {
						const decisions = (
							await readOpenDecisions(open.store, context)
						).sort(
							(a, b) =>
								b.requestedAt - a.requestedAt || a.id.localeCompare(b.id),
						);
						const items = decisions.map(
							({ id, conversation, title, requestedAt }) => ({
								id,
								conversation,
								title,
								requestedAt,
							}),
						);
						return observationResult(
							observedPage(items, input.limit, input.cursor),
						);
					}
					case "faults": {
						// A bounded scan of terminal tasks, including kinds no longer loaded in the registry.
						const { items, next } = await open.store.harness.commit(
							(tx) =>
								tx.scanTasks(
									{ status: "terminal", order: "descending" },
									input.limit ?? OBSERVATION_DEFAULT,
									input.cursor === undefined
										? undefined
										: { after: input.cursor, order: "descending" },
								),
							context,
						);
						return observationResult({
							items: items
								.filter((task) => task.state.outcome?.status === "faulted")
								.map((task) => ({
									task: task.id,
									kind: task.kind,
									conversation: task.conversationId,
									endedAt: task.endedAt,
									status: "faulted",
									...(task.kind === DELIVERY_KIND
										? {
												error: deliveryFailure(
													task.state.outcome?.error?.message,
												),
											}
										: {}),
								})),
							next: next === undefined ? undefined : items.at(-1)?.id,
						});
					}
				}
			});
		},
	});
}
