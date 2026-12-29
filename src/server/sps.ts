/**
 * Reads and rewrites an H.264 sequence parameter set (SPS), so a decoder knows that pictures come
 * out in the order they go in. A recorder does not say so, and a browser then holds the newest
 * pictures back in case a later one has to be shown first.
 *
 * The syntax is ITU-T H.264 7.3.2.1.1, with the VUI from Annex E.1.1.
 */

const NAL_SPS = 7;
const EXTENDED_SAR = 255;

/** The profiles whose SPS says more about chroma, bit depth and scaling. */
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** What the parts of an SPS this module cares about say. Null when it can't be read. */
export type SpsInfo = {
	/** profile_idc */
	profile: number;
	/** level_idc */
	level: number;
	/** Luma pixels after cropping. */
	width: number;
	height: number;
	/** max_num_ref_frames */
	maxRefFrames: number;
	/** pic_order_cnt_type */
	pocType: number;
	/** vui_parameters_present_flag */
	vui: boolean;
	/** Null when the VUI has no bitstream_restriction. */
	restriction: { maxReorder: number; maxDecBuffering: number } | null;
};

/** An SPS that was read, with the bit positions where a rewrite starts to differ from it. */
type Parsed = {
	info: SpsInfo;
	rbsp: Uint8Array;
	/** Where vui_parameters_present_flag is. */
	vuiAt: number;
	/** Where bitstream_restriction_flag is, if there is a VUI. */
	restrictionAt: number | null;
	/** Where max_num_reorder_frames is, if there is a restriction. */
	reorderAt: number | null;
};

class BitReader {
	at = 0;
	constructor(private readonly bytes: Uint8Array) {}

	bit(): number {
		const byte = this.bytes[this.at >> 3];
		if (byte === undefined) throw new RangeError("The SPS ends too early");
		const bit = (byte >> (7 - (this.at & 7))) & 1;
		this.at++;
		return bit;
	}

	flag(): boolean {
		return this.bit() === 1;
	}

	/** Multiplies instead of shifting, because a 32 bit field does not fit a signed shift. */
	u(count: number): number {
		let value = 0;
		for (let i = 0; i < count; i++) value = value * 2 + this.bit();
		return value;
	}

	ue(max = Number.POSITIVE_INFINITY): number {
		let zeros = 0;
		while (this.bit() === 0) {
			zeros++;
			if (zeros > 31) throw new RangeError("An Exp-Golomb code is too long");
		}
		const value = 2 ** zeros - 1 + this.u(zeros);
		if (value > max) throw new RangeError("An SPS value is out of range");
		return value;
	}

	se(): number {
		const code = this.ue();
		return code % 2 === 1 ? (code + 1) / 2 : -code / 2;
	}

	/** The stop bit, then nothing but zeros. Anything else means the fields were misread. */
	end(): void {
		if (!this.flag()) throw new RangeError("The SPS has no stop bit");
		while (this.at < this.bytes.length * 8) {
			if (this.flag()) throw new RangeError("The SPS goes on after its stop bit");
		}
	}
}

class BitWriter {
	private readonly bytes: number[] = [];
	private count = 0;

	bit(bit: number): void {
		if (this.count % 8 === 0) this.bytes.push(0);
		const last = this.bytes.length - 1;
		this.bytes[last] = (this.bytes[last] ?? 0) | (bit << (7 - (this.count % 8)));
		this.count++;
	}

	ue(value: number): void {
		const code = (value + 1).toString(2);
		for (let i = 1; i < code.length; i++) this.bit(0);
		for (const digit of code) this.bit(digit === "1" ? 1 : 0);
	}

	/** The bits of `from` up to, not including, the bit at `to`. */
	copy(from: Uint8Array, to: number): void {
		const reader = new BitReader(from);
		while (reader.at < to) this.bit(reader.bit());
	}

	/** The bytes, closed with a stop bit. The rest of the last byte is already zero. */
	finish(): number[] {
		this.bit(1);
		return this.bytes;
	}
}

/** The payload after the header byte, without the emulation prevention bytes. */
function unprotect(nal: Uint8Array): Uint8Array {
	const out: number[] = [];
	let zeros = 0;
	for (const byte of nal.subarray(1)) {
		if (zeros >= 2 && byte === 3) {
			zeros = 0;
			continue;
		}
		out.push(byte);
		zeros = byte === 0 ? zeros + 1 : 0;
	}
	return Uint8Array.from(out);
}

/** A NAL unit from its header and payload, with nothing in it that looks like a start code. */
function protect(header: number, rbsp: number[]): Uint8Array {
	const out = [header];
	let zeros = 0;
	for (const byte of rbsp) {
		if (zeros >= 2 && byte <= 3) {
			out.push(3);
			zeros = 0;
		}
		out.push(byte);
		zeros = byte === 0 ? zeros + 1 : 0;
	}
	return Uint8Array.from(out);
}

function skipScalingList(reader: BitReader, size: number): void {
	let last = 8;
	let next = 8;
	// A next scale of 0 means the rest repeats the last one, and nothing more is written.
	for (let i = 0; i < size && next !== 0; i++) {
		const delta = reader.se();
		if (delta < -128 || delta > 127) throw new RangeError("A scaling list is out of range");
		next = (last + delta + 256) % 256;
		if (next !== 0) last = next;
	}
}

function skipHrd(reader: BitReader): void {
	const count = reader.ue(31) + 1;
	reader.u(4 + 4); // bit_rate_scale, cpb_size_scale
	for (let i = 0; i < count; i++) {
		reader.ue(); // bit_rate_value_minus1
		reader.ue(); // cpb_size_value_minus1
		reader.flag(); // cbr_flag
	}
	reader.u(5 + 5 + 5 + 5); // the lengths of the delay and time offset fields
}

/** Everything in the VUI before bitstream_restriction_flag. */
function skipVuiStart(reader: BitReader): void {
	if (reader.flag() && reader.u(8) === EXTENDED_SAR) reader.u(16 + 16);
	if (reader.flag()) reader.flag(); // overscan
	if (reader.flag()) {
		reader.u(3 + 1); // video_format, video_full_range_flag
		if (reader.flag()) reader.u(8 + 8 + 8); // colour description
	}
	if (reader.flag()) {
		reader.ue(5); // chroma_sample_loc_type_top_field
		reader.ue(5); // chroma_sample_loc_type_bottom_field
	}
	if (reader.flag()) {
		reader.u(32); // num_units_in_tick
		reader.u(32); // time_scale
		reader.flag(); // fixed_frame_rate_flag
	}
	const nalHrd = reader.flag();
	if (nalHrd) skipHrd(reader);
	const vclHrd = reader.flag();
	if (vclHrd) skipHrd(reader);
	if (nalHrd || vclHrd) reader.flag(); // low_delay_hrd_flag
	reader.flag(); // pic_struct_present_flag
}

/** Reads the whole SPS. Throws when it is cut short or says something the standard rules out. */
function parse(rbsp: Uint8Array): Parsed {
	const reader = new BitReader(rbsp);
	const profile = reader.u(8);
	reader.u(8); // constraint flags
	const level = reader.u(8);
	reader.ue(31); // seq_parameter_set_id

	let chroma = 1;
	let separatePlanes = false;
	if (HIGH_PROFILES.has(profile)) {
		chroma = reader.ue(3);
		if (chroma === 3) separatePlanes = reader.flag();
		reader.ue(6); // bit_depth_luma_minus8
		reader.ue(6); // bit_depth_chroma_minus8
		reader.flag(); // qpprime_y_zero_transform_bypass_flag
		if (reader.flag()) {
			const lists = chroma === 3 ? 12 : 8;
			for (let i = 0; i < lists; i++) {
				if (reader.flag()) skipScalingList(reader, i < 6 ? 16 : 64);
			}
		}
	}

	reader.ue(12); // log2_max_frame_num_minus4
	const pocType = reader.ue(2);
	if (pocType === 0) {
		reader.ue(12); // log2_max_pic_order_cnt_lsb_minus4
	} else if (pocType === 1) {
		reader.flag(); // delta_pic_order_always_zero_flag
		reader.se(); // offset_for_non_ref_pic
		reader.se(); // offset_for_top_to_bottom_field
		const offsets = reader.ue(255);
		for (let i = 0; i < offsets; i++) reader.se();
	}
	const maxRefFrames = reader.ue(16);
	reader.flag(); // gaps_in_frame_num_value_allowed_flag

	const widthInMbs = reader.ue() + 1;
	const heightInMapUnits = reader.ue() + 1;
	const frameMbsOnly = reader.flag();
	if (!frameMbsOnly) reader.flag(); // mb_adaptive_frame_field_flag
	reader.flag(); // direct_8x8_inference_flag
	// A map unit covers two rows of macroblocks when pictures may be coded as fields.
	const rows = frameMbsOnly ? 1 : 2;
	let width = widthInMbs * 16;
	let height = rows * heightInMapUnits * 16;
	if (reader.flag()) {
		const subsampledX = !separatePlanes && (chroma === 1 || chroma === 2);
		const subsampledY = !separatePlanes && chroma === 1;
		width -= (subsampledX ? 2 : 1) * (reader.ue() + reader.ue());
		height -= (subsampledY ? 2 : 1) * rows * (reader.ue() + reader.ue());
	}
	if (width <= 0 || height <= 0) throw new RangeError("The SPS crops the whole picture away");

	const vuiAt = reader.at;
	const vui = reader.flag();
	let restrictionAt: number | null = null;
	let reorderAt: number | null = null;
	let restriction: SpsInfo["restriction"] = null;
	if (vui) {
		skipVuiStart(reader);
		restrictionAt = reader.at;
		if (reader.flag()) {
			reader.flag(); // motion_vectors_over_pic_boundaries_flag
			reader.ue(16); // max_bytes_per_pic_denom
			reader.ue(16); // max_bits_per_mb_denom
			reader.ue(16); // log2_max_mv_length_horizontal
			reader.ue(16); // log2_max_mv_length_vertical
			reorderAt = reader.at;
			restriction = { maxReorder: reader.ue(16), maxDecBuffering: reader.ue(16) };
		}
	}
	reader.end();

	const info = { profile, level, width, height, maxRefFrames, pocType, vui, restriction };
	return { info, rbsp, vuiAt, restrictionAt, reorderAt };
}

function tryParse(nal: Uint8Array): Parsed | null {
	if (((nal[0] ?? 0) & 0x1f) !== NAL_SPS) return null;
	try {
		return parse(unprotect(nal));
	} catch {
		// A camera can send anything. An SPS that can't be read is left as it is.
		return null;
	}
}

export function readSps(nal: Uint8Array): SpsInfo | null {
	return tryParse(nal)?.info ?? null;
}

/**
 * The same SPS saying that no picture is reordered: max_num_reorder_frames 0.
 * Returns the input itself (same reference) when it already says so or can't be read.
 */
export function withoutReorder(nal: Uint8Array): Uint8Array {
	const parsed = tryParse(nal);
	if (!parsed) return nal;
	const { info, rbsp, vuiAt, restrictionAt, reorderAt } = parsed;
	if (info.restriction?.maxReorder === 0) return nal;

	const out = new BitWriter();
	if (info.restriction && reorderAt !== null) {
		out.copy(rbsp, reorderAt);
		out.ue(0);
		out.ue(info.restriction.maxDecBuffering);
		return protect(nal[0] ?? 0, out.finish());
	}

	if (restrictionAt !== null) {
		out.copy(rbsp, restrictionAt);
	} else {
		out.copy(rbsp, vuiAt);
		out.bit(1); // vui_parameters_present_flag
		// The eight flags before the restriction, all saying that nothing is there.
		for (let i = 0; i < 8; i++) out.bit(0);
	}
	out.bit(1); // bitstream_restriction_flag
	// The next five are what a decoder assumes when they are absent, so they change nothing.
	out.bit(1); // motion_vectors_over_pic_boundaries_flag
	out.ue(2); // max_bytes_per_pic_denom
	out.ue(1); // max_bits_per_mb_denom
	out.ue(16); // log2_max_mv_length_horizontal
	out.ue(16); // log2_max_mv_length_vertical
	out.ue(0); // max_num_reorder_frames
	// The decoder still has to keep every picture that later ones refer to.
	out.ue(Math.max(1, info.maxRefFrames)); // max_dec_frame_buffering
	return protect(nal[0] ?? 0, out.finish());
}

/**
 * The same SPS with bitstream_restriction_flag 0, the way recorders write it. For the fake
 * recorder in tests. Returns the input itself when there is no restriction or it can't be read.
 */
export function withoutRestriction(nal: Uint8Array): Uint8Array {
	const parsed = tryParse(nal);
	if (!parsed?.info.restriction || parsed.restrictionAt === null) return nal;
	const out = new BitWriter();
	out.copy(parsed.rbsp, parsed.restrictionAt);
	out.bit(0);
	return protect(nal[0] ?? 0, out.finish());
}
