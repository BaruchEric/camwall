/** MP4 from H.264 access units: fragments for Media Source Extensions, whole files for clips. */
import { withoutReorder } from "@/server/sps";

const TIMESCALE = 1000;
const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_AUD = 9;

function box(type: string, ...parts: Uint8Array[]): Buffer {
	const size = parts.reduce((sum, part) => sum + part.length, 8);
	const head = Buffer.alloc(8);
	head.writeUInt32BE(size, 0);
	head.write(type, 4, "latin1");
	return Buffer.concat([head, ...parts]);
}

function u32(...values: number[]): Buffer {
	const out = Buffer.alloc(values.length * 4);
	values.forEach((value, i) => {
		out.writeUInt32BE(value >>> 0, i * 4);
	});
	return out;
}

const u16 = (...values: number[]) => {
	const out = Buffer.alloc(values.length * 2);
	values.forEach((value, i) => {
		out.writeUInt16BE(value, i * 2);
	});
	return out;
};

const bytes = (...values: number[]) => Buffer.from(values);
const zeros = (length: number) => Buffer.alloc(length);

/** Splits Annex B data on its start codes. */
export function splitNals(data: Uint8Array): Uint8Array[] {
	const starts: { at: number; size: number }[] = [];
	for (let i = 0; i + 3 <= data.length; i++) {
		if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
			const long = i > 0 && data[i - 1] === 0;
			starts.push({ at: long ? i - 1 : i, size: long ? 4 : 3 });
			i += 2;
		}
	}
	return starts.flatMap((start, i) => {
		const from = start.at + start.size;
		const nal = data.subarray(from, starts[i + 1]?.at ?? data.length);
		return nal.length > 0 ? [nal] : [];
	});
}

const nalType = (nal: Uint8Array) => (nal[0] ?? 0) & 0x1f;

export type StreamInfo = {
	sps: Uint8Array;
	pps: Uint8Array;
	width: number;
	height: number;
};

/**
 * The parameter sets of a key frame, or null if this frame does not carry them. A recorder's
 * pictures come in the order they are shown, but its SPS does not say so, and a decoder that is
 * not told holds the newest ones back until more arrive. At the end of a recording none do, so
 * the SPS handed on says it.
 */
export function findParameterSets(data: Uint8Array): { sps: Uint8Array; pps: Uint8Array } | null {
	const nals = splitNals(data);
	const sps = nals.find((nal) => nalType(nal) === NAL_SPS);
	const pps = nals.find((nal) => nalType(nal) === NAL_PPS);
	return sps && pps ? { sps: withoutReorder(sps), pps } : null;
}

/** The value for `codecs=` in a MIME type. */
export function codecOf(sps: Uint8Array): string {
	const hex = (value: number | undefined) => (value ?? 0).toString(16).padStart(2, "0");
	return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

function avcC({ sps, pps }: StreamInfo): Buffer {
	return box(
		"avcC",
		bytes(1, sps[1] ?? 0, sps[2] ?? 0, sps[3] ?? 0, 0xff, 0xe1),
		u16(sps.length),
		sps,
		bytes(1),
		u16(pps.length),
		pps,
	);
}

function sampleEntry(info: StreamInfo): Buffer {
	return box(
		"avc1",
		zeros(6),
		u16(1),
		zeros(16),
		u16(info.width, info.height),
		u32(0x00480000, 0x00480000, 0),
		u16(1),
		zeros(32),
		u16(0x0018, 0xffff),
		avcC(info),
	);
}

const IDENTITY = u32(0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000);

const ftyp = () => box("ftyp", Buffer.from("isom"), u32(0x200), Buffer.from("isomiso5avc1mp41"));

/** `tables` say where the samples are, and `extra` goes after the track. */
function moov(info: StreamInfo, duration: number, tables: Buffer[], extra: Buffer[]): Buffer {
	const mvhd = box(
		"mvhd",
		u32(0, 0, 0, TIMESCALE, duration, 0x00010000),
		u16(0x0100, 0),
		u32(0, 0),
		IDENTITY,
		zeros(24),
		u32(2),
	);
	const tkhd = box(
		"tkhd",
		u32(0x00000003, 0, 0, 1, 0, duration, 0, 0),
		u16(0, 0, 0, 0),
		IDENTITY,
		u32(info.width << 16, info.height << 16),
	);
	const mdhd = box("mdhd", u32(0, 0, 0, TIMESCALE, duration), u16(0x55c4, 0));
	const hdlr = box("hdlr", u32(0, 0), Buffer.from("vide"), zeros(12), Buffer.from("video\0"));
	const dref = box("dref", u32(0, 1), box("url ", u32(1)));
	const stbl = box("stbl", box("stsd", u32(0, 1), sampleEntry(info)), ...tables);
	const minf = box("minf", box("vmhd", u32(1), zeros(8)), box("dinf", dref), stbl);
	const trak = box("trak", tkhd, box("mdia", mdhd, hdlr, minf));
	return box("moov", mvhd, trak, ...extra);
}

export function initSegment(info: StreamInfo): Buffer {
	const tables = [
		box("stts", u32(0, 0)),
		box("stsc", u32(0, 0)),
		box("stsz", u32(0, 0, 0)),
		box("stco", u32(0, 0)),
	];
	const mvex = box("mvex", box("trex", u32(0, 1, 1, 0, 0, 0)));
	return Buffer.concat([ftyp(), moov(info, 0, tables, [mvex])]);
}

/** One picture the way MP4 stores it: lengths in place of start codes, parameter sets left out. */
export function samplePayload(data: Uint8Array): Buffer<ArrayBuffer> {
	const nals = splitNals(data).filter((nal) => {
		const type = nalType(nal);
		return type !== NAL_SPS && type !== NAL_PPS && type !== NAL_AUD;
	});
	const payload = Buffer.alloc(nals.reduce((sum, nal) => sum + nal.length + 4, 0));
	let at = 0;
	for (const nal of nals) {
		payload.writeUInt32BE(nal.length, at);
		payload.set(nal, at + 4);
		at += nal.length + 4;
	}
	return payload;
}

/** `payload` comes from `samplePayload`, and `duration` is in milliseconds. */
export type Sample = { payload: Buffer<ArrayBuffer>; duration: number; key: boolean };

/**
 * A whole MP4 that starts at zero, as pieces to write in order. Its index comes first, so any
 * player can open and seek it. Fragments would carry the time of day, and many players would
 * show hours of nothing before the picture.
 */
export function clipFile(info: StreamInfo, samples: readonly Sample[]): Buffer<ArrayBuffer>[] {
	const duration = samples.reduce((sum, sample) => sum + sample.duration, 0);
	const keys = samples.flatMap((sample, i) => (sample.key ? [i + 1] : []));
	const head = (mdatAt: number) => {
		let at = mdatAt + 8;
		const offsets = samples.map(({ payload }) => {
			const offset = at;
			at += payload.length;
			return offset;
		});
		const tables = [
			box(
				"stts",
				u32(0, samples.length),
				u32(...samples.flatMap((sample) => [1, sample.duration])),
			),
			box("stss", u32(0, keys.length), u32(...keys)),
			box("stsc", u32(0, 1, 1, 1, 1)),
			box("stsz", u32(0, 0, samples.length), u32(...samples.map((s) => s.payload.length))),
			box("stco", u32(0, samples.length), u32(...offsets)),
		];
		return Buffer.concat([ftyp(), moov(info, duration, tables, [])]);
	};
	const mdat = Buffer.alloc(8);
	mdat.writeUInt32BE(
		samples.reduce((sum, { payload }) => sum + payload.length, 8),
		0,
	);
	mdat.write("mdat", 4, "latin1");
	// The offsets do not change the index's size, so a first pass measures it.
	return [head(head(0).length), mdat, ...samples.map(({ payload }) => payload)];
}

const SAMPLE_SYNC = 0x02000000;
const SAMPLE_NOT_SYNC = 0x01010000;
const BASE_IS_MOOF = 0x020000;
/** data-offset, sample duration, size and flags are present. */
const TRUN_FIELDS = 0x000701;

/** One frame as one fragment. `dts` is where it sits on the day's timeline, in milliseconds. */
export function fragment({
	sequence,
	dts,
	duration,
	key,
	data,
}: {
	sequence: number;
	dts: number;
	duration: number;
	key: boolean;
	data: Uint8Array;
}): Buffer {
	const payload = samplePayload(data);
	const build = (offset: number) =>
		box(
			"moof",
			box("mfhd", u32(0, sequence)),
			box(
				"traf",
				box("tfhd", u32(BASE_IS_MOOF, 1)),
				box("tfdt", u32(0x01000000, 0, dts)),
				box(
					"trun",
					u32(
						TRUN_FIELDS,
						1,
						offset,
						duration,
						payload.length,
						key ? SAMPLE_SYNC : SAMPLE_NOT_SYNC,
					),
				),
			),
		);
	const moof = build(build(0).length + 8);
	return Buffer.concat([moof, box("mdat", payload)]);
}
