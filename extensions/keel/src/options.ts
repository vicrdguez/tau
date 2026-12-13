import { options as projectOptions } from "tau";
import { int, obj, opt, str } from "tau/schema";
import type { ArenaKind, ChoosingKind } from "./work.ts";

const model = str({ format: "model" }),
	optional = opt(model);
export const options = projectOptions(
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
		max_workers: int({ minimum: 1, default: 10 }),
	}),
	(o) => {
		const errors: { path: string; message: string }[] = [];
		const architecture = configuredSeats("architecture", o).length;
		if ((architecture || o.architecture_judge) && architecture < 2)
			errors.push({
				path: "/architecture_seat_2",
				message: "Configure at least two architecture seats.",
			});
		if (architecture && !o.architecture_judge)
			errors.push({
				path: "/architecture_judge",
				message: "Configure architecture_judge for the architecture arena.",
			});
		if (configuredSeats("implementation", o).length && !o.implementation_judge)
			errors.push({
				path: "/implementation_judge",
				message: "Configure implementation_judge for the implementation arena.",
			});
		if (
			typeof o.base === "string" &&
			typeof o.trunk === "string" &&
			o.base.toLowerCase() === o.trunk.toLowerCase()
		)
			errors.push({ path: "/trunk", message: "Base and trunk must differ." });
		return errors;
	},
);
type SeatedKind = Exclude<ArenaKind, "explore">;
type SeatOption = `${SeatedKind}_seat_${1 | 2 | 3}`;
export type SeatModel = SeatOption | "explorer";
export type JudgeOption = `${ChoosingKind}_judge`;
export const seatOptions = (kind: SeatedKind): SeatOption[] =>
	([1, 2, 3] as const).map<SeatOption>((n) => `${kind}_seat_${n}`);
export const configuredSeats = (
	kind: SeatedKind,
	o: Readonly<Partial<Record<SeatOption, unknown>>>,
) => seatOptions(kind).filter((key) => typeof o[key] === "string" && o[key]);
export const choosingKind = (kind: ArenaKind): kind is ChoosingKind =>
	kind === "architecture" || kind === "implementation";
export type KeelOptions = Awaited<ReturnType<typeof options.read>>;
