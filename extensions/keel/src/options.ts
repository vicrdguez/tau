import { modelChoice, options as projectOptions } from "tau";
import type { Tx } from "tau/durable";
import { obj, opt, str } from "tau/schema";
import type { ArenaKind, ChoosingKind } from "./work.ts";

const model = str({ format: "model" }),
	optional = opt(model);
const stored = projectOptions(
	"keel",
	obj({
		designer: model,
		coordinator: model,
		worker: model,
		verifier: model,
		architecture_seat_1: optional,
		architecture_seat_2: optional,
		architecture_seat_3: optional,
		architecture_judge: optional,
		implementation_seat_1: optional,
		implementation_seat_2: optional,
		implementation_seat_3: optional,
		implementation_judge: optional,
		interrogate_seat_1: optional,
		interrogate_seat_2: optional,
		interrogate_seat_3: optional,
		explorer: optional,
		challenger: optional,
		base: str({ minLength: 1, default: "main" }),
		trunk: str({ minLength: 1, default: "trunk" }),
	}),
);
type SeatedKind = Exclude<ArenaKind, "explore">;
type SeatOption = `${SeatedKind}_seat_${1 | 2 | 3}`;
export type SeatModel = SeatOption | "explorer";
export type JudgeOption = `${ChoosingKind}_judge`;
export const seatOptions = (kind: SeatedKind): SeatOption[] =>
	([1, 2, 3] as const).map<SeatOption>((n) => `${kind}_seat_${n}`);
export const configuredSeats = (kind: SeatedKind, o: Partial<KeelOptions>) =>
	seatOptions(kind).filter((key) => o[key]);
export const choosingKind = (kind: ArenaKind): kind is ChoosingKind =>
	kind === "architecture" || kind === "implementation";
export type KeelOptions = Awaited<ReturnType<typeof stored.read>>;
function validate(o: Partial<KeelOptions>) {
	const provider = (s: string) => modelChoice(s).model.provider;
	if (o.worker && o.verifier && provider(o.worker) === provider(o.verifier))
		throw Error("Worker and verifier must use different providers.");
	if (configuredSeats("architecture", o).length < 2)
		throw Error(
			"Configure at least two architecture seats (architecture_seat_1, architecture_seat_2, architecture_seat_3).",
		);
	if (!o.architecture_judge)
		throw Error("Configure architecture_judge for the architecture arena.");
	if (configuredSeats("implementation", o).length && !o.implementation_judge)
		throw Error("Configure implementation_judge for the implementation arena.");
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
