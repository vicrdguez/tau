import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";

export const PROJECT = "^[a-z0-9][a-z0-9-]{0,62}$";
// A routing address outside the project-name language. It never has a binding.
export const SERVER_CHAT = "@tau";

export const ProjectDoc = defineDoc<JsonObject>({
	kind: "tau.project",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => false,
});
