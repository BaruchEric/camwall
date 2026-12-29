import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AddressInfo, Server } from "node:net";
import { join } from "node:path";
import { startFakeRecorder } from "@/server/dvr/fake";
import { readStills, type Still } from "@/server/stills";
import { STILLS, stillSlot } from "@/shared/stills";
import { readLines } from "@/web/lib/api";
import { canNarrow, everyText, rangeText } from "@/web/lib/stills";

const HOUR = 3_600_000;
const DAY = { from: 0, to: 24 * HOUR };

describe("slots", () => {
	test("cover the stretch end to end", () => {
		const range = { from: 1000, to: 100_000 };
		const slots = Array.from({ length: STILLS }, (_, i) => stillSlot(range, i));
		expect(slots[0]?.from).toBe(range.from);
		expect(slots.at(-1)?.to).toBe(range.to);
		for (const [i, slot] of slots.slice(1).entries()) expect(slot.from).toBe(slots[i]?.to ?? -1);
	});

	test("go from a day to a few seconds in three looks", () => {
		const hour = stillSlot(DAY, 14);
		expect(hour).toEqual({ from: 14 * HOUR, to: 15 * HOUR });
		expect(canNarrow(DAY)).toBe(true);
		expect(canNarrow(hour)).toBe(true);
		expect(canNarrow(stillSlot(hour, 3))).toBe(false);
	});

	test("say what they cover", () => {
		const hour = stillSlot(DAY, 14);
		expect(`${rangeText(DAY)}, ${everyText(DAY)}`).toBe("00:00 to 24:00, one an hour");
		expect(`${rangeText(hour)}, ${everyText(hour)}`).toBe("14:00 to 15:00, one every 2 min 30 s");
		expect(rangeText(stillSlot(hour, 1))).toBe("14:02:30 to 14:05:00");
	});
});

test("lines come out whole however the stream is cut", async () => {
	const bytes = new TextEncoder().encode('{"a":"é"}\n{"b":2}\n{"c":3}');
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let i = 0; i < bytes.length; i += 4) controller.enqueue(bytes.slice(i, i + 4));
			controller.close();
		},
	});
	expect(await Array.fromAsync(readLines(body))).toEqual(['{"a":"é"}', '{"b":2}', '{"c":3}']);
});

describe("reading stills", () => {
	let server: Server;

	beforeAll(async () => {
		server = await startFakeRecorder(join(import.meta.dir, "../demo"));
	});

	afterAll(() => {
		server.close();
	});

	const read = (
		channel: number,
		range: { from: number; to: number },
		signal = new AbortController().signal,
	) =>
		readStills({
			address: {
				host: "127.0.0.1",
				port: (server.address() as AddressInfo).port,
				user: "admin",
				password: "",
			},
			channel,
			day: "2026-11-06",
			...range,
			signal,
		});
	const inSlot = (range: { from: number; to: number }) => (still: Still) => {
		const { from, to } = stillSlot(range, still.slot);
		return still.picture !== null && still.picture.ms >= from && still.picture.ms < to;
	};

	test("finds one in every hour of a day", async () => {
		const stills = await Array.fromAsync(read(1, DAY));
		expect(stills).toHaveLength(STILLS);
		expect(stills.every(inSlot(DAY))).toBe(true);
	});

	test("keeps looking when a recorded minute starts empty", async () => {
		// Channel 32 has video only in the last 15 seconds of each minute.
		const range = { from: 8 * HOUR, to: 9 * HOUR };
		const stills = await Array.fromAsync(read(32, range));
		expect(stills.every(inSlot(range))).toBe(true);
	});

	test("stops when the viewer leaves", async () => {
		const leaving = new AbortController();
		const seen: Still[] = [];
		const reading = (async () => {
			for await (const still of read(1, DAY, leaving.signal)) {
				seen.push(still);
				leaving.abort();
			}
		})();
		await expect(reading).rejects.toThrow();
		expect(seen).toHaveLength(1);
	});
});
