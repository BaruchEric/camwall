import type { DayRange } from "@/shared/schema";

/** Pictures in one set of stills. A day cut in 24 is one an hour, and an hour one per 2.5 minutes. */
export const STILLS = 24;

/** The stretch still number `slot` stands for: from its own picture up to the next one's. */
export function stillSlot({ from, to }: DayRange, slot: number): DayRange {
	const at = (i: number) => Math.round(from + ((to - from) * i) / STILLS);
	return { from: at(slot), to: at(slot + 1) };
}
