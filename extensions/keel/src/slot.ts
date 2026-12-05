import { defineDoc, type Tx } from "tau/durable";
import type { Action } from "./machine.ts";
import type { WorkId } from "./work.ts";

type Slot = Extract<Action, { do: "slot" }>;
type Request = Pick<Slot, "run" | "use"> & { work: WorkId };
const landing = defineDoc<{ queue: Request[] }>({
	kind: "keel.landing",
	version: 1,
	scope: "session",
	initial: () => ({ queue: [] }),
	checkpointWhen: () => true,
});
export async function moveSlot(tx: Tx, work: WorkId, { op, use, run }: Slot) {
	const { queue } = await tx.doc(landing);
	const i = queue.findIndex(
		(q) => q.work === work && q.use === use && q.run === run,
	);
	if (op === "join") {
		if (i >= 0) return;
		queue.push({ work, use, run });
		if (queue.length !== 1) return;
	} else {
		if (i < 0) return;
		queue.splice(i, 1);
		if (i !== 0) return;
	}
	return queue[0] && { ...queue[0] };
}
