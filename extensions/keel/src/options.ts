import { modelChoice, options as projectOptions } from "tau";
import type { Tx } from "tau/durable";
import { int, obj, opt, str } from "tau/schema";

const model = str({ format: "model" }),
	optional = opt(model);
const stored = projectOptions(
	"keel",
	obj({
		designer: model,
		coordinator: model,
		worker: model,
		verifier: model,
		seat_1: optional,
		seat_2: optional,
		seat_3: optional,
		judge: optional,
		challenger: optional,
		base: str({ minLength: 1, default: "main" }),
		trunk: str({ minLength: 1, default: "trunk" }),
		max_workers: int({ minimum: 1, default: 4 }),
	}),
);
export const seatOptions = ["seat_1", "seat_2", "seat_3"] as const;
export type SeatOption = (typeof seatOptions)[number];
export type KeelOptions = Awaited<ReturnType<typeof stored.read>>;
function validate(o: Partial<KeelOptions>) {
	const provider = (s: string) => modelChoice(s).model.provider;
	if (o.worker && o.verifier && provider(o.worker) === provider(o.verifier))
		throw Error("Worker and verifier must use different providers.");
	const seats = seatOptions.flatMap((seat) =>
		o[seat] ? [provider(o[seat])] : [],
	);
	if (new Set(seats).size !== seats.length)
		throw Error("Arena seats must use different providers.");
	if ((o.base ?? "main") === (o.trunk ?? "trunk"))
		throw Error("Base and trunk must differ.");
}
export const options = {
	...stored,
	async set(tx: Tx, value: Partial<KeelOptions>) {
		validate(value);
		await stored.set(tx, value);
	},
	async read(tx: Tx) {
		const o = await stored.read(tx);
		validate(o);
		return o;
	},
};
