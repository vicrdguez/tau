import type { JsonValue } from "@earendil-works/chord/json";
import {
	defineTool as defineDurableTool,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ToolPrompt } from "../host/catalogue.js";

export const defineTool: <
	TParameters extends object,
	TDetails extends JsonValue = JsonValue,
	C extends JsonValue = JsonValue,
>(
	tool: ToolRegistration<TParameters, TDetails, C> & ToolPrompt,
) => ToolRegistration<TParameters, TDetails, C> = defineDurableTool;
