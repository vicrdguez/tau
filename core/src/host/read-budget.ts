import { scheduler } from "node:timers/promises";

const SLICE_MS = 1;

/** Share one checkpoint across a read's pages. Call it outside the commit line. */
export function readBudget(signal?: AbortSignal) {
	let started = performance.now();
	return async function betweenPages() {
		signal?.throwIfAborted();
		if (performance.now() - started < SLICE_MS) return;
		await scheduler.yield();
		signal?.throwIfAborted();
		started = performance.now();
	};
}
