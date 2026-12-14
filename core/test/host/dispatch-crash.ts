import { basename, dirname } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { relay } from "./dispatch-fixture.js";
import { start } from "./helpers.js";

const [home, boundary] = process.argv.slice(2);
if (!home || !boundary) throw new Error("home and boundary required");
const server = await start(
	{
		home,
		source: () => ({ modules: { relay }, failures: [] }),
		storage: async (file) => {
			const storage = await openNodeSqliteStorage(file);
			if (basename(dirname(file)) === "target") {
				const commit = storage.commit.bind(storage);
				storage.commit = (batches, receive, c) =>
					commit(
						batches,
						(index, seq) => {
							const writes = batches[index] ?? [];
							const cut =
								boundary === "admission"
									? writes.some(
											(write) =>
												write.type === "submission" &&
												write.value.requestId?.startsWith("tau:"),
										)
									: writes.some(
											(write) =>
												write.type === "task" &&
												write.value.kind === "tau.deliver",
										);
							if (cut) process.kill(process.pid, "SIGKILL");
							receive(index, seq);
						},
						c,
					);
			}
			return storage;
		},
	},
	"crash-device",
);
server.faux.setResponses([
	fauxAssistantMessage(
		[
			fauxToolCall("send", {
				from: { project: "target", workflow: "relay", key: "2:19" },
				prompt: "Restart evidence",
			}),
		],
		{ stopReason: "toolUse" },
	),
]);
process.send?.({ token: server.token, url: server.url });
