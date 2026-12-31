/**
 * Minimal store-only ZIP archive builder. MP4 video is already compressed H.264, so storing
 * entries directly avoids wasting CPU and keeps zero extra dependencies.
 */

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
	let c = i;
	for (let bit = 0; bit < 8; bit++) {
		c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	}
	CRC_TABLE[i] = c >>> 0;
}

/** IEEE 802.3 CRC-32 across a list of chunks, without concatenating them first. */
export function crc32(parts: readonly Uint8Array[]): number {
	let crc = 0xffffffff;
	for (const part of parts) {
		for (let i = 0; i < part.length; i++) {
			crc = (CRC_TABLE[(crc ^ (part[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** Packs a YYYY-MM-DD day and ms-after-midnight into DOS time and date fields. */
function dosStamp(day: string, ms: number): { time: number; date: number } {
	const [rawYear = 1980, rawMonth = 1, rawDay = 1] = day.split("-").map(Number);
	const year = Math.min(2107, Math.max(1980, rawYear));
	const month = Math.min(12, Math.max(1, rawMonth));
	const date = Math.min(31, Math.max(1, rawDay));
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600) % 24;
	const minutes = Math.floor(totalSeconds / 60) % 60;
	const seconds = totalSeconds % 60;
	return {
		time: (hours << 11) | (minutes << 5) | (seconds >> 1),
		date: ((year - 1980) << 9) | (month << 5) | date,
	};
}

export type ZipEntry = {
	name: string;
	parts: readonly Buffer<ArrayBuffer>[];
};

/**
 * Ensures every entry has a unique file name inside the archive by appending `-2`, `-3`, etc.
 * before the extension when two names collide after sanitization.
 */
function uniqueNames(entries: readonly ZipEntry[]): string[] {
	const seen = new Set<string>();
	return entries.map(({ name }) => {
		const lower = name.toLowerCase();
		if (!seen.has(lower)) {
			seen.add(lower);
			return name;
		}
		const dot = name.lastIndexOf(".");
		const base = dot > 0 ? name.slice(0, dot) : name;
		const ext = dot > 0 ? name.slice(dot) : "";
		for (let n = 2; ; n++) {
			const candidate = `${base}-${n}${ext}`;
			if (!seen.has(candidate.toLowerCase())) {
				seen.add(candidate.toLowerCase());
				return candidate;
			}
		}
	});
}

const UTF8_FLAG = 0x0800;

/** Builds a standard store-only ZIP archive as a list of buffers ready for `new Blob(parts)`. */
export function buildZip(
	entries: readonly ZipEntry[],
	stamp: { day: string; ms: number },
): Buffer<ArrayBuffer>[] {
	const { time, date } = dosStamp(stamp.day, stamp.ms);
	const names = uniqueNames(entries);
	const body: Buffer<ArrayBuffer>[] = [];
	const central: Buffer<ArrayBuffer>[] = [];
	let offset = 0;

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		const name = names[i];
		if (!entry || !name) continue;
		const nameBytes = Buffer.from(name, "utf8");
		const size = entry.parts.reduce((sum, part) => sum + part.length, 0);
		const crc = crc32(entry.parts);

		const local = Buffer.alloc(30 + nameBytes.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(UTF8_FLAG, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt16LE(time, 10);
		local.writeUInt16LE(date, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(size, 18);
		local.writeUInt32LE(size, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		local.writeUInt16LE(0, 28);
		nameBytes.copy(local, 30);

		const cd = Buffer.alloc(46 + nameBytes.length);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(UTF8_FLAG, 8);
		cd.writeUInt16LE(0, 10);
		cd.writeUInt16LE(time, 12);
		cd.writeUInt16LE(date, 14);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(size, 20);
		cd.writeUInt32LE(size, 24);
		cd.writeUInt16LE(nameBytes.length, 28);
		cd.writeUInt16LE(0, 30);
		cd.writeUInt16LE(0, 32);
		cd.writeUInt16LE(0, 34);
		cd.writeUInt16LE(0, 36);
		cd.writeUInt32LE(0, 38);
		cd.writeUInt32LE(offset, 42);
		nameBytes.copy(cd, 46);

		body.push(local, ...entry.parts);
		central.push(cd);
		offset += local.length + size;
	}

	const cdSize = central.reduce((sum, part) => sum + part.length, 0);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdSize, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);

	return [...body, ...central, eocd];
}
