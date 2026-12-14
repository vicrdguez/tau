import type { Models } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { lit, obj, union } from "@earendil-works/pi-schema";
import { DESTINATIONS } from "./dispatch-names.js";
import {
	type ObservationHost,
	observationLimit,
	observationName,
	observationOffset,
	observationResult,
	observe,
	observedPage,
	unavailableProject,
} from "./observation-tool.js";

export type DestinationHost = ObservationHost & {
	readonly models: () => Models;
	readonly excludesModel: (ref: string) => boolean;
};

export async function listedModels(
	models: Models,
	excludesModel: DestinationHost["excludesModel"],
) {
	return (await models.getAvailable()).flatMap((info) => {
		const ref = `${info.provider}/${info.id}`;
		return excludesModel(ref) ? [] : [{ ref, info }];
	});
}

const page = { limit: observationLimit, cursor: observationOffset };

/** The same names-only lookup may be registered for any source, including a project. */
export function destinationsTool(host: DestinationHost) {
	return defineTool({
		name: DESTINATIONS,
		description:
			"Look up bound project names, available workflow names in one project, or listed model IDs. This lookup only returns destination names.",
		parameters: obj({
			query: union([
				obj({ kind: lit("projects"), ...page }),
				obj({ kind: lit("workflows"), project: observationName, ...page }),
				obj({ kind: lit("models"), ...page }),
			]),
		}),
		replay: "safe",
		async execute({ query: input }) {
			return observe(host, async () => {
				const { projects } = host;
				let names: readonly string[];
				switch (input.kind) {
					case "projects":
						names = projects.all().map(({ name }) => name);
						break;
					case "workflows": {
						const open = projects.get(input.project);
						if (open === undefined) return unavailableProject();
						names = [...new Set(open.record.extensions)]
							.filter(
								(name) =>
									projects.catalogue.get(name)?.module.entry !== undefined,
							)
							.sort();
						break;
					}
					case "models":
						names = (await listedModels(host.models(), host.excludesModel))
							.map(({ ref }) => ref)
							.sort();
						break;
				}
				return observationResult(
					observedPage(names, input.limit, input.cursor),
				);
			});
		},
	});
}
