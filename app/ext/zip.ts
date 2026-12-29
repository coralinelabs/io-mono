// The extension's package: a zip whose bytes depend on nothing but the files in it. The entries are sorted by name
// and stored as they are (no compressor to differ between two builds), every one with the same date and the same
// mode, and there is nothing else in the file: no folders, no comments, no extra fields. So the same files give the
// same bytes on any computer, and the package's hash can be published and checked by building it again.

export interface Entry {
  name: string; // its path in the package, with "/" between folders
  data: Uint8Array;
}

/** Every entry's date, in the format's own form (2026-01-01 00:00:00, as Io's package for a box has it). */
const DATE = ((2026 - 1980) << 9) | (1 << 5) | 1, TIME = 0;
/** A plain file anyone may read (rw-r--r--), as Unix says it. */
const MODE = (0o100644 << 16) >>> 0;

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** The check a zip keeps for each entry. */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const MAX_UNZIP_BYTES = 64 << 20;

function isSafeZipName(name: string): boolean {
  return /^[\x21-\x7e]+$/.test(name) &&
    !name.startsWith("/") &&
    !name.includes("\\") &&
    !name.split("/").some((s) => s === "" || s === "." || s === "..");
}

/** The package for `entries`, whatever order they come in. A name may be there once, and is plain ASCII without a leading "/". */
export function zip(entries: Entry[]): Uint8Array<ArrayBuffer> {
  const sorted = [...entries].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const parts: Uint8Array[] = [], listed: Uint8Array[] = [];
  let at = 0;
  for (const [i, e] of sorted.entries()) {
    if (!isSafeZipName(e.name)) throw new Error(`not a name for the package: ${e.name}`);
    if (i > 0 && sorted[i - 1].name === e.name) throw new Error(`twice in the package: ${e.name}`);
    const name = new TextEncoder().encode(e.name), crc = crc32(e.data), size = e.data.length;
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); // a file
    head.setUint16(4, 10, true); // needs no more than the first zip
    head.setUint16(6, 0, true);
    head.setUint16(8, 0, true); // stored
    head.setUint16(10, TIME, true);
    head.setUint16(12, DATE, true);
    head.setUint32(14, crc, true);
    head.setUint32(18, size, true);
    head.setUint32(22, size, true);
    head.setUint16(26, name.length, true);
    head.setUint16(28, 0, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true); // its line in the list at the end
    entry.setUint16(4, (3 << 8) | 20, true); // made as on Unix, so the mode below is read
    entry.setUint16(6, 10, true);
    entry.setUint16(8, 0, true);
    entry.setUint16(10, 0, true);
    entry.setUint16(12, TIME, true);
    entry.setUint16(14, DATE, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, size, true);
    entry.setUint32(24, size, true);
    entry.setUint16(28, name.length, true);
    entry.setUint16(30, 0, true);
    entry.setUint16(32, 0, true);
    entry.setUint16(34, 0, true);
    entry.setUint16(36, 0, true);
    entry.setUint32(38, MODE, true);
    entry.setUint32(42, at, true);
    parts.push(new Uint8Array(head.buffer), name, e.data);
    listed.push(new Uint8Array(entry.buffer), name);
    at += 30 + name.length + size;
  }
  const list = listed.reduce((n, p) => n + p.length, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, sorted.length, true);
  end.setUint16(10, sorted.length, true);
  end.setUint32(12, list, true);
  end.setUint32(16, at, true);
  const out = new Uint8Array(at + list + 22);
  let to = 0;
  for (const p of [...parts, ...listed, new Uint8Array(end.buffer)]) (out.set(p, to), to += p.length);
  return out;
}

/** What a package holds, read back from its list: validates entry names, bounds, duplicates, and CRCs. */
export function unzip(pkg: Uint8Array): Entry[] {
  const v = new DataView(pkg.buffer, pkg.byteOffset, pkg.byteLength), end = pkg.length - 22;
  if (end < 0 || v.getUint32(end, true) !== 0x06054b50) throw new Error("not a package of this build");
  const out: Entry[] = [];
  const seen = new Set<string>();
  let total = 0;
  const cdStart = v.getUint32(end + 16, true);
  if (cdStart > end) throw new Error("not a package of this build");
  let at = cdStart;
  for (let i = v.getUint16(end + 10, true); i > 0; i--) {
    if (at + 46 > end || v.getUint32(at, true) !== 0x02014b50 || v.getUint16(at + 10, true) !== 0) throw new Error("not a package of this build");
    const size = v.getUint32(at + 24, true), n = v.getUint16(at + 28, true), extra = v.getUint16(at + 30, true), comment = v.getUint16(at + 32, true), from = v.getUint32(at + 42, true);
    if (at + 46 + n + extra + comment > end) throw new Error("not a package of this build");
    const name = new TextDecoder("utf-8", { fatal: true }).decode(pkg.subarray(at + 46, at + 46 + n));
    if (!isSafeZipName(name)) throw new Error(`not a name for the package: ${name}`);
    if (seen.has(name)) throw new Error(`twice in the package: ${name}`);
    seen.add(name);
    if (from + 30 > cdStart || v.getUint32(from, true) !== 0x04034b50) throw new Error("not a package of this build");
    const localNameLen = v.getUint16(from + 26, true), localExtraLen = v.getUint16(from + 28, true);
    const dataStart = from + 30 + localNameLen + localExtraLen;
    if (dataStart + size > cdStart) throw new Error("not a package of this build");
    if ((total += size) > MAX_UNZIP_BYTES) throw new Error("package exceeds maximum extracted size");
    const data = pkg.slice(dataStart, dataStart + size);
    if (crc32(data) !== v.getUint32(at + 16, true)) throw new Error(`${name} is not what the package's list says`);
    out.push({ name, data });
    at += 46 + n + extra + comment;
  }
  return out;
}
