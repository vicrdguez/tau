import { defineExtension } from "@earendil-works/pi-durable";

// Defaults resolve this name against the store's registry. Only bound stores install the tools.
export const Dispatch = defineExtension({ name: "tau-dispatch" });
export const DELIVERY_KIND = "tau.deliver";
export const SEND = "send";
export const DESTINATIONS = "destinations";
export const WORKFLOW_RECORDS = "workflow_records";
export const PROJECT_OBSERVATIONS = "project_observations";
export const dispatchToolNames: ReadonlySet<string> = new Set([
	SEND,
	DESTINATIONS,
	WORKFLOW_RECORDS,
	PROJECT_OBSERVATIONS,
]);
