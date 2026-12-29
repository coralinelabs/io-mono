// io-inside files: the sandbox's files, for your devices (through the box). It runs inside the sandbox, so everything it
// can touch is the sandbox's own: there is no path to check against the host, because the host is not there.
// A write lands only over the version that was read (no silent overwrite of the agent's newer work).
//   deno run --allow-net --allow-read --allow-write files.ts --host <ip> --port <p> [--work <folder>] [--root <folder>] [--most <bytes>]
// Prints `io-files: http://<host>:<port>/?token=<random>` once listening.
// `--root`: the one folder this service is for (the shared folder, for every agent beside the person's own): a path
// that is not in it, by its real name, is none of this service's, whatever else its container holds, nor is one
// more than a few folders down. `--most`: how much that folder may hold, counting every file and folder for
// something; a write that would take it over is refused, and so is one more than a few that wait.
//   GET  /list?path=   -> [{name, dir, size}]          GET /read?path= -> {text, rev}  (files up to 4 MiB, UTF-8)
//   GET  /list?path=&offset=0[&limit=] -> {entries, truncated, nextOffset, total} (default and maximum 5,000)
//   POST /write?path=&rev=   body: the new text       -> {rev}  or 409 when the file changed since `rev`
//   GET  /chunk?path=&offset=&len=[&rev=]             -> {data, size, offset, rev, done, name} (binary download chunks)
//   GET  /zip?path=                                   -> {zip, name, size, count, rev} (temp .zip archive of a folder)
//   POST /put?path=&offset=&rev=                      body: base64 chunk -> {rev} (member-only binary chunked upload)
// What is shown is the file's own text, exactly, so that saving it unchanged changes nothing: a file that is not
// UTF-8 is refused (415), not shown as something else. A new file (no `rev`) in the projects folder gets its folder
// made for it: what a device attaches lands in /work/uploads, which nothing else makes.
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { sameToken } from "./env.ts";
const MAX = 4 << 20;
const CHUNK_DEFAULT = 1 << 20;
const CHUNK_MAX = 2 << 20;
const DOWNLOAD_MAX = 512 << 20;
const ZIP_MAX_FILES = 50_000;
const ZIP_MAX_DEPTH = 48;
const ZIP_TTL_MS = 5 * 60_000;
const ZIP_KEEP = 8;
const ZIP_DEFLATE_MAX = 8 << 20;
const ZIP_PRECOMPRESSED = new Set([
  "zip", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar",
  "png", "jpg", "jpeg", "webp", "avif", "gif", "heic",
  "mp4", "mov", "webm", "mkv", "mp3", "aac", "ogg", "flac", "opus",
  "pdf", "docx", "xlsx", "pptx", "woff", "woff2", "jar", "whl",
]);

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crcUpdate(crc: number, data: Uint8Array): number {
  let c = crc;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  try {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    throw new Refused("invalid base64 chunk", 400);
  }
}

const UPLOAD_MAX = 100 << 20;
const UPLOAD_KEEP = 16;
interface ActiveUpload {
  tmp: string;
  target: string;
  offset: number;
  expires: number;
}
const uploads = new Map<string, ActiveUpload>();

const collision = () => new Refused("upload destination already exists", 409);

/** Publish the completed file without replacing even a racing writer outside this service. */
async function commitUpload(tmp: string, target: string): Promise<void> {
  try {
    await Deno.link(tmp, target);
  } catch (e) {
    if (e instanceof Deno.errors.AlreadyExists) throw collision();
    throw e;
  } finally {
    await Deno.remove(tmp).catch(() => {});
  }
}

async function sweepUploads(): Promise<void> {
  const now = Date.now();
  for (const [id, u] of uploads) {
    if (u.expires <= now) {
      uploads.delete(id);
      await Deno.remove(u.tmp).catch(() => {});
    }
  }
  while (uploads.size > UPLOAD_KEEP) {
    const oldest = uploads.keys().next().value;
    if (!oldest) break;
    const u = uploads.get(oldest);
    uploads.delete(oldest);
    if (u) await Deno.remove(u.tmp).catch(() => {});
  }
}

async function putChunk(
  work: string,
  target: string,
  offset: number,
  revParam: string,
  bodyBytes: Uint8Array,
): Promise<{ rev: string }> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Refused("invalid offset", 400);
  await sweepUploads();
  const raw = fromBase64(new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes));
  if (raw.length > CHUNK_MAX) throw new Refused("chunk too large", 413);
  if (offset === 0) {
    const isFinal = revParam === "final";
    try {
      await Deno.lstat(target);
      throw collision();
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
    if (inside(work, target)) await Deno.mkdir(dirname(target), { recursive: true });
    const id = crypto.randomUUID().replaceAll("-", "");
    // The destination name can already take all 255 bytes of a directory entry.
    const tmp = join(dirname(target), `.io-up-${crypto.randomUUID()}.tmp`);
    try {
      await Deno.writeFile(tmp, raw, { createNew: true, mode: 0o644 });
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) await Deno.remove(tmp).catch(() => {});
      throw e;
    }
    if (isFinal) {
      await commitUpload(tmp, target);
      return { rev: "done" };
    }
    uploads.set(id, { tmp, target, offset: raw.length, expires: Date.now() + ZIP_TTL_MS });
    await sweepUploads();
    return { rev: id };
  }
  const isFinal = revParam.endsWith(":final");
  const id = isFinal ? revParam.slice(0, -6) : revParam;
  const u = uploads.get(id);
  if (!u) throw new Refused("upload session expired: try again", 404);
  if (u.target !== target) throw new Refused("upload destination mismatch", 409);
  if (u.offset !== offset) throw new Refused("upload offset mismatch", 409);
  if (u.offset + raw.length > UPLOAD_MAX) {
    uploads.delete(id);
    await Deno.remove(u.tmp).catch(() => {});
    throw new Refused("file is too large to upload (100 MB limit)", 413);
  }
  u.expires = Date.now() + ZIP_TTL_MS;
  try {
    const f = await Deno.open(u.tmp, { write: true, append: true });
    try {
      // A partial append must never be repeated or published, even on an empty final chunk.
      if ((await f.stat()).size !== offset) throw new Refused("upload offset mismatch", 409);
      await writeAll(f, raw);
      if ((await f.stat()).size !== offset + raw.length) throw new Refused("upload offset mismatch", 409);
    } finally {
      f.close();
    }
    u.offset += raw.length;
  } catch (e) {
    uploads.delete(id);
    await Deno.remove(u.tmp).catch(() => {});
    throw e;
  }
  if (isFinal) {
    uploads.delete(id);
    await commitUpload(u.tmp, u.target);
    return { rev: "done" };
  }
  return { rev: id };
}

function dosTime(mtime: Date | null): { time: number; date: number } {
  const d = mtime && Number.isFinite(mtime.getTime()) ? mtime : new Date(Date.UTC(2026, 0, 1));
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()));
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

async function writeAll(f: Deno.FsFile, data: Uint8Array): Promise<void> {
  let off = 0;
  while (off < data.length) {
    const written = await f.write(data.subarray(off));
    if (!written) throw new Error("file write made no progress");
    off += written;
  }
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface KeptZip {
  file: string;
  name: string;
  size: number;
  rev: string;
  expires: number;
}
let zipDir: string | undefined;
const zips = new Map<string, KeptZip>();

async function sweepZips(): Promise<void> {
  const now = Date.now();
  for (const [id, z] of zips) {
    if (z.expires <= now) {
      zips.delete(id);
      await Deno.remove(z.file).catch(() => {});
    }
  }
  while (zips.size > ZIP_KEEP) {
    const oldest = zips.keys().next().value;
    if (!oldest) break;
    const z = zips.get(oldest);
    zips.delete(oldest);
    if (z) await Deno.remove(z.file).catch(() => {});
  }
}

async function buildZip(dir: string): Promise<{ zip: string; name: string; size: number; count: number; rev: string }> {
  let rootInfo: Deno.FileInfo;
  try {
    rootInfo = await Deno.stat(dir);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) throw new Refused("no such folder", 404);
    throw e;
  }
  if (!rootInfo.isDirectory) throw new Refused("not a folder", 400);
  await sweepZips();
  zipDir ??= await Deno.makeTempDir({ prefix: "io-zip-" });
  const id = crypto.randomUUID().replaceAll("-", "");
  const outPath = `${zipDir}/${id}.zip`;
  const rawBase = basename(dir) || "archive";
  const safeZipSegment = (seg: string): string => {
    const clean = [...seg].map((c) => (c === "/" || c === "\\" || c.charCodeAt(0) < 0x20 || c === "\x7f" ? "_" : c)).join("");
    return !clean || clean === "." || clean === ".." ? "_" : clean;
  };
  const folder = safeZipSegment(rawBase);
  const enc = new TextEncoder();
  const central: Uint8Array[] = [];
  let offset = 0, count = 0;
  const f = await Deno.open(outPath, { createNew: true, write: true, read: true, mode: 0o600 });
  const checkBudget = (add: number) => {
    if (offset + add > DOWNLOAD_MAX) throw new Refused("folder is too large to zip (512 MB limit)", 413);
  };
  const addEntry = async (arcName: string, fullPath: string, info: Deno.FileInfo): Promise<void> => {
    if (++count > ZIP_MAX_FILES) throw new Refused(`too many files to zip (${ZIP_MAX_FILES} limit)`, 413);
    const nameBytes = enc.encode(arcName);
    const { time, date } = dosTime(info.mtime);
    const ext = (arcName.match(/\.([^./]+)$/)?.[1] ?? "").toLowerCase();
    const tryDeflate = info.size > 128 && info.size <= ZIP_DEFLATE_MAX && !ZIP_PRECOMPRESSED.has(ext);
    const mode = (((info.mode ?? 0o644) & 0o777) | 0o100000) << 16;
    const localOffset = offset;
    let method = 0, crc = 0, compSize = 0, rawSize = 0;
    const sameFile = (st: Deno.FileInfo) => st.isFile && (info.ino === null || (st.ino === info.ino && st.dev === info.dev));
    if (tryDeflate) {
      // Read through a single opened descriptor, checking fstat identity and capping memory at ZIP_DEFLATE_MAX
      // so a concurrently growing file or symlink swap cannot exhaust memory or escape the directory.
      const src = await Deno.open(fullPath, { read: true });
      let raw: Uint8Array;
      try {
        const st = await src.stat();
        if (!sameFile(st)) throw new Refused("file changed while zipping", 409);
        const chunks: Uint8Array[] = [];
        let total = 0;
        const buf = new Uint8Array(64 << 10);
        for (;;) {
          const n = await src.read(buf);
          if (n === null) break;
          total += n;
          if (total > ZIP_DEFLATE_MAX) throw new Refused("file grew while zipping", 409);
          chunks.push(buf.slice(0, n));
        }
        raw = new Uint8Array(total);
        let at = 0;
        for (const c of chunks) (raw.set(c, at), at += c.length);
      } finally {
        src.close();
      }
      rawSize = raw.length;
      crc = (crcUpdate(0xffffffff, raw) ^ 0xffffffff) >>> 0;
      const deflated = await deflateRaw(raw);
      const payload = deflated.length < raw.length ? (method = 8, deflated) : (method = 0, raw);
      compSize = payload.length;
      checkBudget(30 + nameBytes.length + compSize);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true); // UTF-8 filename
      lh.setUint16(8, method, true);
      lh.setUint16(10, time, true);
      lh.setUint16(12, date, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, compSize, true);
      lh.setUint32(22, rawSize, true);
      lh.setUint16(26, nameBytes.length, true);
      lh.setUint16(28, 0, true);
      await writeAll(f, new Uint8Array(lh.buffer));
      await writeAll(f, nameBytes);
      await writeAll(f, payload);
      offset += 30 + nameBytes.length + compSize;
    } else {
      checkBudget(30 + nameBytes.length + info.size);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true);
      lh.setUint16(8, 0, true);
      lh.setUint16(10, time, true);
      lh.setUint16(12, date, true);
      lh.setUint16(26, nameBytes.length, true);
      lh.setUint16(28, 0, true);
      await writeAll(f, new Uint8Array(lh.buffer));
      await writeAll(f, nameBytes);
      const src = await Deno.open(fullPath, { read: true });
      let running = 0xffffffff;
      const buf = new Uint8Array(256 << 10);
      try {
        const st = await src.stat();
        if (!sameFile(st)) throw new Refused("file changed while zipping", 409);
        for (;;) {
          const n = await src.read(buf);
          if (n === null) break;
          const slice = buf.subarray(0, n);
          checkBudget(30 + nameBytes.length + rawSize + n);
          running = crcUpdate(running, slice);
          await writeAll(f, slice);
          rawSize += n;
        }
      } finally {
        src.close();
      }
      crc = (running ^ 0xffffffff) >>> 0;
      compSize = rawSize;
      // Patch CRC32, compressed size, and uncompressed size into the local header.
      const patch = new DataView(new ArrayBuffer(12));
      patch.setUint32(0, crc, true);
      patch.setUint32(4, compSize, true);
      patch.setUint32(8, rawSize, true);
      await f.seek(localOffset + 14, Deno.SeekMode.Start);
      await writeAll(f, new Uint8Array(patch.buffer));
      offset += 30 + nameBytes.length + compSize;
      await f.seek(offset, Deno.SeekMode.Start);
    }
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, (3 << 8) | 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, method, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, compSize, true);
    cd.setUint32(24, rawSize, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint16(30, 0, true);
    cd.setUint16(32, 0, true);
    cd.setUint16(34, 0, true);
    cd.setUint16(36, 0, true);
    cd.setUint32(38, mode >>> 0, true);
    cd.setUint32(42, localOffset, true);
    central.push(new Uint8Array(cd.buffer), nameBytes);
  };
  const walk = async (cur: string, rel: string, depth: number): Promise<void> => {
    if (depth > ZIP_MAX_DEPTH) return;
    const names: string[] = [];
    for await (const e of Deno.readDir(cur)) names.push(e.name);
    names.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    const used = new Set<string>();
    const uniqueName = (raw: string): string => {
      const base = safeZipSegment(raw);
      if (!used.has(base)) {
        used.add(base);
        return base;
      }
      for (let i = 1;; i++) {
        const cand = `${base}_${i}`;
        if (!used.has(cand)) {
          used.add(cand);
          return cand;
        }
      }
    };
    for (const name of names) {
      const full = join(cur, name);
      if (zipDir && full === zipDir) continue;
      const info = await Deno.lstat(full).catch(() => undefined);
      if (!info || info.isSymlink) continue;
      const safe = uniqueName(name);
      if (info.isDirectory) await walk(full, `${rel}/${safe}`, depth + 1);
      else if (info.isFile) await addEntry(`${rel}/${safe}`, full, info);
    }
  };
  try {
    await walk(dir, folder, 0);
    let cdSize = 0;
    for (const part of central) cdSize += part.length;
    checkBudget(cdSize + 22);
    for (const part of central) await writeAll(f, part);
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, count, true);
    eocd.setUint16(10, count, true);
    eocd.setUint32(12, cdSize, true);
    eocd.setUint32(16, offset, true);
    await writeAll(f, new Uint8Array(eocd.buffer));
    const totalSize = offset + cdSize + 22;
    const fileRev = `z:${id.slice(0, 16)}:${totalSize}`;
    zips.set(id, { file: outPath, name: `${folder}.zip`, size: totalSize, rev: fileRev, expires: Date.now() + ZIP_TTL_MS });
    await sweepZips();
    return { zip: `/zip/${id}`, name: `${folder}.zip`, size: totalSize, count, rev: fileRev };
  } catch (e) {
    await Deno.remove(outPath).catch(() => {});
    throw e;
  } finally {
    f.close();
  }
}

async function readChunk(
  rawPath: string,
  resolvedPath: string,
  offset: number,
  len: number,
  wantRev?: string,
): Promise<{ data: string; size: number; offset: number; rev: string; done: boolean; name: string }> {
  const clampedLen = Math.max(1, Math.min(CHUNK_MAX, len));
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Refused("invalid offset", 400);
  const zipMatch = /^\/zip\/([0-9a-f]{32})$/.exec(rawPath);
  let filePath = resolvedPath, fileName = basename(rawPath) || "file", size = 0, fileRev = "";
  if (zipMatch) {
    await sweepZips();
    const z = zips.get(zipMatch[1]);
    if (!z) throw new Refused("that archive expired: download again", 404);
    z.expires = Date.now() + ZIP_TTL_MS;
    filePath = z.file;
    fileName = z.name;
    size = z.size;
    fileRev = z.rev;
  } else {
    let info: Deno.FileInfo;
    try {
      info = await Deno.stat(resolvedPath);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) throw new Refused("no such file", 404);
      throw e;
    }
    if (!info.isFile) throw new Refused("not a regular file", 400);
    if (info.size > DOWNLOAD_MAX) throw new Refused("file is too large to download (512 MB limit)", 413);
    size = info.size;
    fileRev = `${info.size}:${info.mtime?.getTime() ?? 0}`;
  }
  const changed = () => new Refused("file changed while downloading: download it again", 409);
  if (wantRev && wantRev !== fileRev) throw changed();
  if (offset > size) throw new Refused("offset past end of file", 400);
  const toRead = Math.min(clampedLen, size - offset);
  const buf = new Uint8Array(toRead);
  if (toRead > 0) {
    const f = await Deno.open(filePath, { read: true });
    try {
      if (offset > 0) await f.seek(offset, Deno.SeekMode.Start);
      let got = 0;
      while (got < toRead) {
        const n = await f.read(buf.subarray(got));
        if (n === null) break;
        got += n;
      }
      // (cut short as it was read, or another size or version by now: a part of a file is never said to be all of it)
      if (got < toRead) throw changed();
      const now = await f.stat();
      if (now.size !== size || (!zipMatch && `${now.size}:${now.mtime?.getTime() ?? 0}` !== fileRev)) throw changed();
    } finally {
      f.close();
    }
  }
  return { data: toBase64(buf), size, offset, rev: fileRev, done: offset + toRead >= size, name: fileName };
}

/** What this service will not do, in words for the person, with the status that says which kind of no it is. */
class Refused extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function rev(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)).subarray(0, 12))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Bytes read only up to the limit: whoever sends them, or makes a file grow meanwhile, does not decide how much is held. */
async function upTo(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream ?? []) {
    if ((size += chunk.length) > MAX) throw new Refused("too large", 413);
    parts.push(chunk);
  }
  return new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
}

/** A file's bytes, or null if there is none. Looked at before it is read: a file too large to show is not read at all. */
async function current(path: string): Promise<Uint8Array | null> {
  let info: Deno.FileInfo;
  try {
    info = await Deno.stat(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
  if (!info.isFile) throw new Refused("not a file that can be shown here", 413);
  if (info.size > MAX) throw new Refused("too large to show", 413);
  return await upTo((await Deno.open(path)).readable);
}

/** The text a file's bytes are, and nothing else: no byte made into another, no mark at its start dropped. */
function text(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Refused("not text (UTF-8): it cannot be shown here", 415);
  }
}

/**
 * The one name of the file a path means: links followed (the file a link points to is the one written, and the link
 * stays a link), so that two spellings of one file are one file to the rule below. For a file that is not there yet,
 * the folders that are, by their real names, and the rest as written.
 */
async function real(path: string): Promise<string> {
  const rest: string[] = [];
  for (let at = path;; at = dirname(at)) {
    try {
      return join(await Deno.realPath(at), ...rest);
    } catch (e) {
      const name = basename(at);
      if (!(e instanceof Deno.errors.NotFound) || dirname(at) === at || !name || name === "." || name === "..") throw e;
      // (not there, but a link by that name is: it points at nothing, and is somebody's all the same. A file that
      // was made this very moment is no such thing: it goes on by its name, and is found there when its turn comes)
      if ((await Deno.lstat(at).catch(() => null))?.isSymlink) throw new Error("a link that leads nowhere is in the way");
      rest.unshift(name);
    }
  }
}

/** Whether a file by that real name is in the folder this service is for (every file is, for a service that is for all of them). */
function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}

// What whoever asks a service for one folder cannot make it cost (nobody who asks there is the person's own):
const ENTRY = 4096; // what a file or a folder counts for beside its bytes: a thousand empty folders take room too
const DEEP = 32; // how many steps below the folder a path may have: a path is not a way to make a thousand folders
const WAITING = 4; // writes taken and not yet done; one more is told so at once, and not kept
const RECOUNT = 30_000; // the folder is counted by walking it at most this often (ms)
const COUNTED = 300_000; // ...and up to so many entries: a folder made larger than that is taken for full

/** One write to a file at a time: the check of its version and the write belong together. */
const writing = new Map<string, Promise<unknown>>();
function oneAtATime<T>(path: string, job: () => Promise<T>): Promise<T> {
  if (Deno.build.os === "windows") path = path.toLowerCase();
  const p = (writing.get(path) ?? Promise.resolve()).then(job, job);
  const tail = p.catch(() => {});
  writing.set(path, tail);
  tail.then(() => writing.get(path) === tail && writing.delete(path));
  return p;
}

/** Sort the entire directory before slicing. The old array response remains the default. */
async function list(dir: string, params: URLSearchParams): Promise<Response> {
  const offset = Number(params.get("offset") ?? 0), limit = Number(params.get("limit") ?? params.get("len") ?? 5000);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) {
    throw new Refused("invalid listing offset or limit", 400);
  }
  const all = await Array.fromAsync(Deno.readDir(dir));
  all.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const entries = [];
  for (const e of all.slice(offset, offset + limit)) {
    const info = await Deno.lstat(join(dir, e.name)).catch(() => undefined);
    entries.push({ name: e.name, dir: e.isDirectory, size: info?.size ?? 0 });
  }
  const end = offset + entries.length, truncated = end < all.length, nextOffset = truncated ? end : null;
  const page = params.has("offset") || params.has("limit") || params.has("len");
  const headers = new Headers({ "x-io-truncated": String(truncated) });
  if (truncated) headers.set("x-io-next-offset", String(end));
  return Response.json(page ? { entries, truncated, nextOffset, total: all.length } : entries, { headers });
}

/** One authenticated files service with its own shared-folder quota. */
export function filesHandler(token: string, options: { work: string; shared?: string; root?: string; map?: boolean; most?: number }) {
  const { work: WORK, shared: SHARED = "", root: ROOT = "", map: MAP = false, most: MOST = 0 } = options;

  /**
   * How much the folder this service is for holds: its files' bytes, and something for every file and folder. It is
   * counted by walking it (a link is not followed), which costs what the folder is large, so not for every write:
   * between two walks, what this service itself wrote is added to the last count, and what the folder's other writers
   * did meanwhile is found at the next. A folder too large to count is taken for full, until the next walk.
   */
  let counted: { at: number; holds: number } | undefined;
  async function held(): Promise<number> {
    if (counted && performance.now() - counted.at < RECOUNT) return counted.holds;
    let holds = 0, seen = 0;
    const walk = async (dir: string): Promise<void> => {
      for await (const e of Deno.readDir(dir)) {
        if (++seen > COUNTED) return void (holds = Infinity);
        const info = await Deno.lstat(`${dir}/${e.name}`).catch(() => undefined);
        if (!info) continue;
        holds += ENTRY + (info.isDirectory ? 0 : info.size);
        // (a folder this service may not read is counted as the one entry it is: it is somebody's, and what is in it
        // is no less there for that, but it is not the measure's to see)
        if (info.isDirectory) await walk(`${dir}/${e.name}`).catch((e) => { if (!(e instanceof Deno.errors.PermissionDenied)) throw e; });
        if (holds === Infinity) return;
      }
    };
    await walk(ROOT);
    counted = { at: performance.now(), holds };
    return holds;
  }

  /** The folders on the way to a file that are not there yet: how many a write to it would make. */
  async function missing(file: string): Promise<number> {
    let n = 0;
    for (let dir = dirname(file); dir !== ROOT && dirname(dir) !== dir; dir = dirname(dir)) {
      if (await Deno.lstat(dir).then(() => true, () => false)) break;
      n++;
    }
    return n;
  }

  let waiting = 0; // writes to the one folder that are taken and not yet done

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (!sameToken(req.headers.get("authorization"), `Bearer ${token}`)) return new Response("no", { status: 401 });
    const requested = url.searchParams.get("path") ?? (MAP ? ROOT ? "/shared" : "/work" : WORK);
    const raw = MAP || sep === "\\" ? requested.replaceAll("\\", "/") : requested;
    if (!isAbsolute(raw)) return new Response("an absolute path, please", { status: 400 });
    const shared = MAP && (raw === "/shared" || raw.startsWith("/shared/"));
    const work = MAP && !ROOT && (raw === "/work" || raw.startsWith("/work/"));
    const mapped = shared ? ROOT || SHARED : work ? WORK : "";
    // In bare mode unrecognized paths are host paths. Only a download ticket may bypass the mounts.
    if (MAP && !mapped && (ROOT || url.pathname !== "/chunk" || !/^\/zip\/[0-9a-f]{32}$/.test(raw))) {
      return new Response("outside workspace folder", { status: 403 });
    }
    const path = mapped ? `${mapped}${raw.slice(shared ? 7 : 5)}` : raw;
    const bound = ROOT || mapped;
    const check = (target: string) => {
      if (bound && !inside(bound, target)) throw new Refused(ROOT ? "that is not in the shared folder" : "outside workspace folder", 403);
    };
    let took = false;
    try {
      // (a path far down is none of the one folder's, said before any of its steps is looked at)
      if (ROOT && path.split(/[\\/]/).length > ROOT.split(/[\\/]/).length + DEEP) throw new Refused(`that is too far down in the shared folder: ${DEEP} steps at most`, 400);
      if (url.pathname === "/put" && req.method === "POST") {
        if (ROOT) throw new Refused("not available for the shared folder", 403);
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const revParam = url.searchParams.get("rev") ?? "";
        const bytes = await upTo(req.body);
        // Resolve the parent, keeping the last entry itself (even a link) as a collision.
        const name = basename(path);
        if (!name || name === "." || name === "..") throw new Refused("invalid upload destination", 400);
        const target = join(await real(dirname(path)), name);
        check(target);
        return Response.json(await oneAtATime(target, () => putChunk(WORK, target, offset, revParam, bytes)));
      }
      // For one folder only: what is asked about is in it, by the name its links lead to, or it is not this
      // service's; and it is that name which is then read, so that a link changed in between leads nowhere else.
      // A path far down is none either.
      const at = bound ? await real(path) : path;
      check(at);
      if (ROOT && relative(ROOT, at).split(sep).length > DEEP) throw new Refused(`that is too far down in the shared folder: ${DEEP} steps at most`, 400);
      if (url.pathname === "/list") return await list(at, url.searchParams);
      if (url.pathname === "/read") {
        const bytes = await current(at);
        if (!bytes) return new Response("no such file", { status: 404 });
        return Response.json({ text: text(bytes), rev: await rev(bytes) });
      }
      if (url.pathname === "/zip") {
        if (ROOT) throw new Refused("not available for the shared folder", 403);
        return Response.json(await buildZip(at));
      }
      if (url.pathname === "/chunk") {
        if (ROOT) throw new Refused("not available for the shared folder", 403);
        const offset = Number(url.searchParams.get("offset") ?? "0");
        const len = Number(url.searchParams.get("len") ?? String(CHUNK_DEFAULT));
        const wantRev = url.searchParams.get("rev") || undefined;
        return Response.json(await readChunk(raw, at, offset, len, wantRev));
      }
      if (url.pathname === "/write" && req.method === "POST") {
        // (for the one folder, a few writes wait and no more: one more is told so before its text is even taken.
        // Whoever asked may have given up long since, and this service is not told: what it has taken, it does)
        if (ROOT && waiting >= WAITING) throw new Refused("the shared folder is busy with other writes: ask again", 503);
        if (ROOT) took = (waiting++, true);
        const bytes = await upTo(req.body), expected = url.searchParams.get("rev") ?? "";
        const target = await real(path);
        check(target);
        // (where the folder has a measure, its writes go one after another, all of them: two under way together
        // would each find room that only one of them has)
        return await oneAtATime(MOST ? ROOT : target, async () => {
          const before = await current(target);
          // a new file is written only if none exists; an existing one only over the version that was read
          if ((before ? await rev(before) : "") !== expected) return new Response("changed since you read it", { status: 409 });
          // what this write adds to what the folder holds: its bytes, less the bytes it replaces; a new file, and
          // every folder made on its way, counts for an entry
          const adds = MOST ? bytes.length - (before?.length ?? 0) + (before ? 0 : ENTRY * (1 + await missing(target))) : 0;
          if (MOST && await held() + adds > MOST) throw new Refused("the shared folder is full", 507);
          // (a new file's folder is made for it, in the projects folder and nowhere else)
          if (!before && inside(WORK, target)) await Deno.mkdir(dirname(target), { recursive: true });
          // (made meanwhile, a folder on the way may be a link out of this service's one folder: looked at once more)
          if (bound) check(await real(target));
          // beside it under a name of its own (never over a file that is there), with the old file's permissions,
          // then moved into place whole
          const mode = before ? (await Deno.stat(target)).mode : undefined;
          const tmp = join(dirname(target), `.io-${crypto.randomUUID()}.tmp`);
          try {
            await Deno.writeFile(tmp, bytes, { createNew: true, mode: mode === null || mode === undefined ? 0o644 : mode & 0o777 });
            if (mode !== null && mode !== undefined) await Deno.chmod(tmp, mode & 0o777);
            await Deno.rename(tmp, target);
          } catch (e) {
            await Deno.remove(tmp).catch(() => {});
            throw e;
          }
          if (counted) counted.holds += adds;
          return Response.json({ rev: await rev(bytes) });
        });
      }
      return new Response("not found", { status: 404 });
    } catch (e) {
      return new Response(String((e as Error).message), { status: e instanceof Refused ? e.status : 400 });
    } finally {
      if (took) waiting--;
    }
  };
}

if (import.meta.main) {
  const arg = (
    n: string,
    d: string,
  ) => (Deno.args.indexOf(`--${n}`) >= 0 ? Deno.args[Deno.args.indexOf(`--${n}`) + 1] : d);
  const host = arg("host", "127.0.0.1"), port = +arg("port", "3082");
  const WORK = await Deno.realPath(arg("work", "/work")).catch(() => arg("work", "/work")); // the projects folder
  const SHARED = arg("shared", "") ? await Deno.realPath(arg("shared", "")).catch(() => arg("shared", "")) : "";
  const ROOT = arg("root", "") ? await Deno.realPath(arg("root", "")) : ""; // the one folder this service is for, if it is for one
  const MAP = Deno.args.includes("--map-virtual");
  const MOST = +arg("most", "0"); // how much that folder may hold (0: no measure)
  const token = crypto.randomUUID().replaceAll("-", "");
  Deno.serve(
    { hostname: host, port, onListen: (a) => console.log(`io-files: http://${host}:${a.port}/?token=${token}`) },
    filesHandler(token, { work: WORK, shared: SHARED, root: ROOT, map: MAP, most: MOST }),
  );
}
