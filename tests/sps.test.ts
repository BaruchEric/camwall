import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitNals } from "@/server/fmp4";
import { readSps, type SpsInfo, withoutReorder, withoutRestriction } from "@/server/sps";

// Bits are strings of 0 and 1 here, so the tests share no code or approach with the module.
const u = (count: number, value: number) => value.toString(2).padStart(count, "0");
const ue = (value: number) => {
	const code = (value + 1).toString(2);
	return "0".repeat(code.length - 1) + code;
};
const se = (value: number) => ue(value > 0 ? value * 2 - 1 : value * -2);

/** A NAL unit from the bits after its header: stop bit, padding and emulation prevention. */
function nal(bits: string, header = 0x67): Uint8Array {
	const closed = `${bits}1`;
	const padded = closed.padEnd(Math.ceil(closed.length / 8) * 8, "0");
	const out = [header];
	for (const byte of padded.match(/.{8}/g) ?? []) {
		const value = Number.parseInt(byte, 2);
		if (out.length > 2 && out.at(-1) === 0 && out.at(-2) === 0 && value < 4) out.push(3);
		out.push(value);
	}
	return Uint8Array.from(out);
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** profile_idc, constraint flags, level_idc, seq_parameter_set_id */
const head = (profile: number, level: number) => u(8, profile) + u(8, 0) + u(8, level) + ue(0);
/** log2_max_frame_num, then picture order count type 0 */
const POC_0 = ue(0) + ue(0) + ue(2);
/** 4:2:0, 8 bits, no bypass. What follows is seq_scaling_matrix_present_flag. */
const HIGH = ue(1) + ue(0) + ue(0) + u(1, 0);

/** From max_num_ref_frames up to vui_parameters_present_flag, for progressive pictures. */
function size(refs: number, mbsWide: number, mbsHigh: number, crop?: number[]): string {
	const cropping = crop ? `1${crop.map(ue).join("")}` : "0";
	return `${ue(refs)}0${ue(mbsWide - 1)}${ue(mbsHigh - 1)}11${cropping}`;
}

const NO_VUI = "0";
/** A VUI up to bitstream_restriction_flag that says nothing at all. */
const EMPTY_VUI = `1${"0".repeat(8)}`;
/** A VUI up to bitstream_restriction_flag with only num_units_in_tick 1 and time_scale 30. */
const TIMING_VUI = `1${"0000"}1${u(32, 1)}${u(32, 30)}1${"000"}`;
/** A restriction with fields no default has, so a rewrite that loses them shows. */
const restricted = (reorder: number, buffering: number) =>
	`10${ue(3)}${ue(4)}${ue(9)}${ue(8)}${ue(reorder)}${ue(buffering)}`;
/** The restriction the module adds. */
const added = (buffering: number) => `11${ue(2)}${ue(1)}${ue(16)}${ue(16)}${ue(0)}${ue(buffering)}`;

const VGA = size(1, 40, 22);
const FULL_HD = size(4, 120, 68, [0, 0, 0, 4]);

const BASELINE = head(66, 30) + POC_0 + VGA;
const BASELINE_HD = head(66, 40) + POC_0 + FULL_HD;
const HIGH_HD = `${head(100, 40)}${HIGH}0${POC_0}${FULL_HD}`;

/** One 4x4 list of 16 steps, and one 8x8 list that stops after two. */
const SCALING = `1${"1"}${se(2).repeat(16)}${"00000"}${"1"}${se(3)}${se(-11)}${"0"}`;
const SCALED = head(100, 40) + HIGH + SCALING + POC_0 + FULL_HD;
/** Picture order count type 1 with two offsets. */
const POC_1 = `${ue(0)}${ue(1)}0${se(-2)}${se(1)}${ue(2)}${se(4)}${se(-300)}`;
const CYCLED = head(77, 31) + POC_1 + VGA;
/** Fields allowed, 1920x1080: 34 map units of two macroblock rows, cropped by 2 units of 4. */
const FIELDS = `${head(77, 40)}${POC_0}${ue(2)}0${ue(119)}${ue(33)}0111${[0, 0, 0, 2].map(ue).join("")}`;

/** hrd_parameters with two buffers */
const HRD = `${ue(1)}${u(4, 1)}${u(4, 2)}${`${ue(1000)}${ue(2000)}1`.repeat(2)}${u(5, 23)}${u(5, 23)}${u(5, 23)}${u(5, 24)}`;
/** A VUI up to bitstream_restriction_flag with everything in it. */
const FULL_VUI = [
	"1",
	`1${u(8, 255)}${u(16, 4)}${u(16, 3)}`,
	"11",
	`1${u(3, 5)}11${u(8, 1)}${u(8, 1)}${u(8, 1)}`,
	`1${ue(1)}${ue(0)}`,
	`1${u(32, 1001)}${u(32, 60000)}0`,
	`1${HRD}`,
	`1${HRD}`,
	"0",
	"1",
].join("");

const VGA_INFO: SpsInfo = {
	profile: 66,
	level: 30,
	width: 640,
	height: 352,
	maxRefFrames: 1,
	pocType: 0,
	vui: false,
	restriction: null,
};
const HD_INFO: SpsInfo = {
	profile: 100,
	level: 40,
	width: 1920,
	height: 1080,
	maxRefFrames: 4,
	pocType: 0,
	vui: true,
	restriction: null,
};

type Case = { name: string; input: string; output: string; info: SpsInfo; buffering: number };

/** SPSs with no restriction, and the bits each one has to become. */
const unrestricted: Case[] = [
	{
		name: "Baseline 640x352 with no VUI",
		input: BASELINE + NO_VUI,
		output: BASELINE + EMPTY_VUI + added(1),
		info: VGA_INFO,
		buffering: 1,
	},
	{
		name: "Baseline 1920x1080 with cropping and no VUI",
		input: BASELINE_HD + NO_VUI,
		output: BASELINE_HD + EMPTY_VUI + added(4),
		info: { ...HD_INFO, profile: 66, vui: false },
		buffering: 4,
	},
	{
		name: "High with timing in the VUI",
		input: `${HIGH_HD}${TIMING_VUI}0`,
		output: HIGH_HD + TIMING_VUI + added(4),
		info: HD_INFO,
		buffering: 4,
	},
	{
		name: "High with everything in the VUI",
		input: `${HIGH_HD}${FULL_VUI}0`,
		output: HIGH_HD + FULL_VUI + added(4),
		info: HD_INFO,
		buffering: 4,
	},
	{
		name: "High with scaling lists",
		input: SCALED + NO_VUI,
		output: SCALED + EMPTY_VUI + added(4),
		info: { ...HD_INFO, vui: false },
		buffering: 4,
	},
	{
		name: "Main with picture order count type 1",
		input: CYCLED + NO_VUI,
		output: CYCLED + EMPTY_VUI + added(1),
		info: { ...VGA_INFO, profile: 77, level: 31, pocType: 1 },
		buffering: 1,
	},
	{
		name: "Main with field coding",
		input: FIELDS + NO_VUI,
		output: FIELDS + EMPTY_VUI + added(2),
		info: { ...HD_INFO, profile: 77, maxRefFrames: 2, vui: false },
		buffering: 2,
	},
	{
		name: "no reference pictures at all",
		input: head(66, 30) + POC_0 + size(0, 40, 22) + NO_VUI,
		output: head(66, 30) + POC_0 + size(0, 40, 22) + EMPTY_VUI + added(1),
		info: { ...VGA_INFO, maxRefFrames: 0 },
		buffering: 1,
	},
];

const REORDERED = nal(HIGH_HD + TIMING_VUI + restricted(2, 4));

describe("an SPS with no restriction", () => {
	test.each(unrestricted)("reads: $name", ({ input, info }) => {
		expect(readSps(nal(input))).toEqual(info);
	});

	test.each(unrestricted)("gets one: $name", ({ input, output, info, buffering }) => {
		const rewritten = withoutReorder(nal(input));
		expect(hex(rewritten)).toBe(hex(nal(output)));
		expect(readSps(rewritten)).toEqual({
			...info,
			vui: true,
			restriction: { maxReorder: 0, maxDecBuffering: buffering },
		});
	});

	test("comes back as it is when asked to drop the restriction", () => {
		for (const { input } of unrestricted) {
			const sps = nal(input);
			expect(withoutRestriction(sps)).toBe(sps);
		}
	});

	test("needs emulation prevention for the timing, so the tests cover it", () => {
		expect(hex(nal(`${HIGH_HD}${TIMING_VUI}0`))).toContain("000003");
	});
});

describe("an SPS with a restriction", () => {
	test("reads", () => {
		expect(readSps(REORDERED)).toEqual({
			...HD_INFO,
			restriction: { maxReorder: 2, maxDecBuffering: 4 },
		});
	});

	test("keeps everything but the reordering", () => {
		const rewritten = withoutReorder(REORDERED);
		expect(hex(rewritten)).toBe(hex(nal(HIGH_HD + TIMING_VUI + restricted(0, 4))));
		expect(readSps(rewritten)?.restriction).toEqual({ maxReorder: 0, maxDecBuffering: 4 });
	});

	test("can lose it", () => {
		const rewritten = withoutRestriction(REORDERED);
		expect(hex(rewritten)).toBe(hex(nal(`${HIGH_HD}${TIMING_VUI}0`)));
		expect(readSps(rewritten)).toEqual(HD_INFO);
	});

	test("comes back as it is when it already says nothing is reordered", () => {
		const sps = nal(HIGH_HD + TIMING_VUI + restricted(0, 4));
		expect(withoutReorder(sps)).toBe(sps);
	});
});

describe("every rewrite", () => {
	const inputs = [...unrestricted.map(({ input }) => nal(input)), REORDERED];

	test("is the same done twice as once", () => {
		for (const sps of inputs) {
			const once = withoutReorder(sps);
			expect(hex(withoutReorder(once))).toBe(hex(once));
			expect(withoutReorder(once)).toBe(once);
		}
	});

	test("keeps the header byte and leaves the input alone", () => {
		const sps = nal(BASELINE + NO_VUI, 0x27);
		const before = hex(sps);
		expect(withoutReorder(sps)[0]).toBe(0x27);
		expect(hex(sps)).toBe(before);
	});

	test("has nothing in it that looks like a start code", () => {
		for (const sps of inputs) {
			for (const out of [withoutReorder(sps), withoutRestriction(sps)]) {
				for (let i = 1; i + 2 < out.length; i++) {
					const startCode = out[i] === 0 && out[i + 1] === 0 && (out[i + 2] ?? 0) < 3;
					expect(startCode).toBe(false);
				}
			}
		}
	});
});

describe("what is not a whole SPS", () => {
	const expectLeftAlone = (bytes: Uint8Array) => {
		expect(readSps(bytes)).toBeNull();
		expect(withoutReorder(bytes)).toBe(bytes);
		expect(withoutRestriction(bytes)).toBe(bytes);
	};

	test("is left alone when it is empty or garbage", () => {
		expectLeftAlone(new Uint8Array());
		expectLeftAlone(Uint8Array.of(0x67));
		expectLeftAlone(new Uint8Array(40).fill(0xff).fill(0x67, 0, 1));
		expectLeftAlone(new Uint8Array(40).fill(0x67, 0, 1));
	});

	test("is left alone wherever it is cut", () => {
		for (const sps of [nal(BASELINE + NO_VUI), nal(`${HIGH_HD}${FULL_VUI}0`), REORDERED]) {
			for (let length = 0; length < sps.length; length++) {
				expectLeftAlone(sps.subarray(0, length));
			}
		}
	});

	test("is left alone when it is another type", () => {
		expectLeftAlone(nal(BASELINE + NO_VUI, 0x68));
	});

	test("is left alone when a value is out of range", () => {
		// A picture order count type of 3, then a crop wider than the picture.
		expectLeftAlone(nal(head(66, 30) + ue(0) + ue(3) + VGA + NO_VUI));
		expectLeftAlone(nal(head(66, 30) + POC_0 + size(1, 40, 22, [200, 200, 0, 0]) + NO_VUI));
	});
});

describe("the demo clips", () => {
	const demo = join(import.meta.dir, "../demo");
	let dir = "";

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "camwall-sps-"));
	});
	afterAll(() => rm(dir, { recursive: true, force: true }));

	const isSps = (unit: Uint8Array) => ((unit[0] ?? 0) & 0x1f) === 7;

	async function probe(file: string): Promise<unknown> {
		const entries = "stream=width,height,has_b_frames";
		const run = Bun.spawn(
			// biome-ignore format: one line reads like the command
			["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", entries, "-of", "json", file],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [out, errors] = await Promise.all([
			new Response(run.stdout).text(),
			new Response(run.stderr).text(),
		]);
		expect(errors).toBe("");
		expect(await run.exited).toBe(0);
		return JSON.parse(out);
	}

	test.each([
		{ name: "clip-main.h264", width: 1280, height: 720 },
		{ name: "clip-sub.h264", width: 640, height: 352 },
	])("$name decodes to the same size once rewritten", async ({ name, width, height }) => {
		const file = join(demo, name);
		const nals = splitNals(await readFile(file));
		const sps = nals.find(isSps);
		if (!sps) throw new Error(`${name} has no SPS`);
		const info = readSps(sps);
		console.log(name, JSON.stringify(info));
		expect(info).toMatchObject({ width, height });

		const bare = withoutRestriction(sps);
		expect(readSps(bare)?.restriction).toBeNull();
		expect(readSps(withoutReorder(bare))?.restriction?.maxReorder).toBe(0);

		const startCode = Uint8Array.of(0, 0, 0, 1);
		const rewritten = join(dir, name);
		await writeFile(
			rewritten,
			Buffer.concat(
				nals.flatMap((unit) => [
					startCode,
					isSps(unit) ? withoutReorder(withoutRestriction(unit)) : unit,
				]),
			),
		);
		expect(await probe(file)).toMatchObject({ streams: [{ width, height }] });
		expect(await probe(rewritten)).toMatchObject({
			streams: [{ width, height, has_b_frames: 0 }],
		});
	});
});
