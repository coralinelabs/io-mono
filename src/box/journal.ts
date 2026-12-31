// The one way anything is stored: an append-only file of records, each
//   [length u32][length xor 0xffffffff u32][hash2 of payload][payload]
// written with one write and made durable before append() returns. One writer at a time (an exclusive lock); readers
// may read while it writes. Opening for writing repairs a torn tail (a crash in the middle of an append) and refuses a
// file damaged anywhere else, because silently dropping history is worse than stopping. The header checks itself, so
// a damaged length in the middle cannot pass for a torn last record.
// A reader may be reading a file written by a program it does not trust (the door reads the daemon's logs): it reads
// from the open file a bounded piece at a time, believes no length before the header has checked itself, and takes a
// record's bytes as text only if they are text (UTF-8, as written, nothing skipped or replaced).
//
// Encrypted journals (`io journal 7`, replacing legacy `io journal 6`):
//   header:  "io journal 7\n" || fileSalt[32]
//   fileKey: kdf2(masterKey, fileSalt, "io/7 journal file", 64)  (may be derived by Door so masterKey never leaves Door)
//   record:  recSalt[32] || aead2Seal(recKey, 0n, AD(fileSalt, seq, recSalt), utf8(record))
//            where recKey = kdf2(fileKey, encodeTuple("journal-rec-key", fileSalt, u64be(seq), recSalt), "io/7 journal rec", 64)
// Per-record random salts ensure a key+nonce pair is NEVER reused even after torn-tail truncation or backup restore.
import { concat, equal, hash2, utf8 } from "../core/bytes.ts";
import { aead2Open, aead2Seal, encodeTuple, kdf2, random, SIZE, u64be } from "../core/suite.ts";

/** No record is larger than this; a header that says otherwise is damage. */
export const MAX_RECORD = 64 << 20;
export const RECORD_OVERHEAD = 72;
const HEAD = RECORD_OVERHEAD, PIECE = 1 << 20;
/** Plaintext journal magic (v5). */
const MAGIC = utf8.encode("io journal 5\n");
/** Legacy encrypted journal magic (v6, read-only for seamless migration to v7). */
const MAGIC6 = utf8.encode("io journal 6\n");
/** Current encrypted journal magic (v7, per-record random salt + derived per-record AEAD key). */
const MAGIC7 = utf8.encode("io journal 7\n");
const HEADER_ENC = MAGIC7.length + SIZE.secret;
/** Stored text is read back exactly: bytes that are not UTF-8 are an error, and a byte-order mark is a character like any other. */
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Thrown when an encrypted (`io journal 6` / `io journal 7`) file is opened or followed without its key. */
export class JournalLocked extends Error {
  constructor(message = "journal is encrypted and locked") {
    super(message);
    this.name = "JournalLocked";
  }
}

/**
 * Thrown where a journal must be encrypted and the file in its place is a plain one that has entries: nothing of it is
 * read. Whoever reads treats it as a journal that is locked (it is one: what it holds is not to be had), and not as
 * the journal.
 */
export class JournalPlain extends JournalLocked {
  constructor(message = "a plain journal where an encrypted one is kept") {
    super(message);
    this.name = "JournalPlain";
  }
}

export type JournalVersion = 5 | 6 | 7;

interface CryptoState {
  version: 6 | 7;
  salt: Uint8Array;
  fileKey: Uint8Array;
}

export interface JournalKeyOptions {
  /** 32-byte journal master key (derives per-file key internally). */
  key?: Uint8Array;
  /** Pre-derived 64-byte per-file key (allows Door to keep master K_j out of daemon RAM). */
  fileKey?: Uint8Array;
  /** Explicit 32-byte file salt paired with `fileKey` when creating a new encrypted journal. */
  fileSalt?: Uint8Array;
}

/** Derives the 64-byte per-file encryption key for an encrypted journal (v6 or v7). */
export async function deriveJournalFileKey(
  masterKey: Uint8Array,
  fileSalt: Uint8Array,
  version: 6 | 7 = 7,
): Promise<Uint8Array> {
  if (!(masterKey instanceof Uint8Array) || masterKey.length !== SIZE.secret) {
    throw new Error(`journal: master key must be ${SIZE.secret} bytes`);
  }
  if (!(fileSalt instanceof Uint8Array) || fileSalt.length !== SIZE.secret) {
    throw new Error(`journal: file salt must be ${SIZE.secret} bytes`);
  }
  return await kdf2(masterKey, fileSalt, version === 7 ? "io/7 journal file" : "io/6 journal file", 64);
}

const recordAd6 = (salt: Uint8Array, seq: number): Uint8Array => encodeTuple("journal-rec", salt, u64be(seq));
const recordAd7 = (fileSalt: Uint8Array, seq: number, recSalt: Uint8Array): Uint8Array =>
  encodeTuple("journal-rec-7", fileSalt, u64be(seq), recSalt);

async function deriveRecordKey7(fileKey: Uint8Array, fileSalt: Uint8Array, seq: number, recSalt: Uint8Array): Promise<Uint8Array> {
  return await kdf2(fileKey, encodeTuple("journal-rec-key", fileSalt, u64be(seq), recSalt), "io/7 journal rec", 64);
}

function isEncryptedPrefix(bytes: Uint8Array): boolean {
  if (!bytes.length) return false;
  const n = Math.min(bytes.length, MAGIC7.length);
  const head = bytes.subarray(0, n);
  // Require enough bytes to distinguish "io journal 6" / "io journal 7" from "io journal 5" when >= 12 bytes.
  if (n >= 12) return equal(head, MAGIC7.subarray(0, n)) || equal(head, MAGIC6.subarray(0, n));
  return false;
}

/** Inspects a journal header without decrypting records. Returns undefined if the file does not exist or is empty. */
export async function readJournalHeader(
  path: string,
): Promise<{ version: JournalVersion; salt?: Uint8Array; partial?: boolean } | undefined> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
  try {
    const size = (await file.stat()).size;
    if (size === 0) return undefined;
    const buf = new Uint8Array(Math.min(HEADER_ENC, size));
    let got = 0;
    while (got < buf.length) {
      const n = await file.read(buf.subarray(got));
      if (n === null) break;
      got += n;
    }
    const head = buf.subarray(0, got);
    if (got >= MAGIC.length && equal(head.subarray(0, MAGIC.length), MAGIC)) return { version: 5 };
    if (got >= MAGIC7.length && equal(head.subarray(0, MAGIC7.length), MAGIC7)) {
      if (got < HEADER_ENC) return { version: 7, partial: true };
      return { version: 7, salt: head.subarray(MAGIC7.length, HEADER_ENC).slice() };
    }
    if (got >= MAGIC6.length && equal(head.subarray(0, MAGIC6.length), MAGIC6)) {
      if (got < HEADER_ENC) return { version: 6, partial: true };
      return { version: 6, salt: head.subarray(MAGIC6.length, HEADER_ENC).slice() };
    }
    if (isEncryptedPrefix(head)) return { version: head[11] === 0x36 ? 6 : 7, partial: true };
    return undefined;
  } finally {
    file.close();
  }
}

/** Whether `path` currently begins with an encrypted (`io journal 6` or `io journal 7`) header. Returns false if missing or plaintext. */
export async function isEncryptedJournal(path: string): Promise<boolean> {
  const hdr = await readJournalHeader(path);
  return hdr?.version === 6 || hdr?.version === 7;
}

export interface Scan {
  records: string[];
  end: number; // offset after the last good record
  torn: number; // bytes after it that do not form a record
  damaged: boolean; // true when those bytes are not one interrupted append at the end
  foreign?: boolean; // written by another version of Io (or not a journal at all)
  version?: JournalVersion; // 5 (plaintext), 6 (legacy encrypted), or 7 (per-record salted encrypted)
  encrypted?: boolean; // true when the file uses io journal 6 or 7
  locked?: boolean; // true when an encrypted journal could not be read because no key was supplied
  salt?: Uint8Array; // per-file 32-byte salt for encrypted journals
  fileKey?: Uint8Array; // derived 64-byte file key (caller owns and must zero)
}

/** A file of nothing but zeros is looked through whole up to this size; a larger one is not taken for a beginning. */
const BLANK = 1 << 20;

class Window {
  #buf: Uint8Array = new Uint8Array(0);
  #at = 0; // the offset of #buf[0]
  readonly file?: Deno.FsFile;
  readonly size: number;
  constructor(from: Deno.FsFile | Uint8Array, size: number) {
    if (from instanceof Uint8Array) this.#buf = from;
    else this.file = from;
    this.size = size;
  }

  /** The `n` bytes at `pos` (the caller has checked that the file holds them); fewer if the file was cut meanwhile. */
  async get(pos: number, n: number): Promise<Uint8Array> {
    if (!this.file) return this.#buf.subarray(pos, pos + n);
    if (pos < this.#at || pos + n > this.#at + this.#buf.length) {
      const want = Math.min(Math.max(n, PIECE), this.size - pos);
      const buf = new Uint8Array(want);
      await this.file.seek(pos, Deno.SeekMode.Start);
      let got = 0;
      while (got < want) {
        const r = await this.file.read(buf.subarray(got));
        if (r === null) break;
        got += r;
      }
      this.#buf = buf.subarray(0, got);
      this.#at = pos;
    }
    return this.#buf.subarray(pos - this.#at, Math.min(pos - this.#at + n, this.#buf.length));
  }

  /** Whether everything from `pos` to the end is zero bytes (what a file system may leave of an interrupted append). */
  async zeros(pos: number): Promise<boolean> {
    for (let at = pos; at < this.size;) {
      const piece = await this.get(at, Math.min(PIECE, this.size - at));
      if (!piece.length || !piece.every((b) => b === 0)) return false;
      at += piece.length;
    }
    return true;
  }
}

/**
 * Reads the records of an open journal from `from` (0: the start of the file, with its header) to its end.
 * Nothing is believed before it is checked: a length only once its header has checked itself, a payload only against
 * its checksum, and text only if it is text.
 */
async function read(
  file: Deno.FsFile | Uint8Array,
  from: number,
  size: number,
  header = from === 0,
  o: JournalKeyOptions & { crypto?: CryptoState; seq?: number } = {},
): Promise<Scan> {
  const records: string[] = [], w = new Window(file, size);
  let at = from, seq = o.seq ?? 0;
  let crypto = o.crypto;
  let ownedKey: Uint8Array | undefined;
  let version: JournalVersion | undefined = crypto?.version;
  let encrypted = !!crypto;
  const stop = (damaged: boolean): Scan => {
    if (damaged && ownedKey) {
      ownedKey.fill(0);
      ownedKey = undefined;
    }
    return {
      records,
      end: at,
      torn: size - at,
      damaged,
      ...(version !== undefined ? { version } : {}),
      ...(encrypted ? { encrypted: true } : {}),
      ...(crypto ? { salt: crypto.salt } : {}),
      ...(ownedKey ? { fileKey: ownedKey } : {}),
    };
  };
  if (header) {
    const head = await w.get(0, Math.min(MAGIC.length, size));
    const blank = size <= BLANK && !(await w.get(0, size)).some((b) => b !== 0);
    if (size < MAGIC.length || blank) {
      // If bytes already identify an encrypted magic prefix (e.g. "io journal 6" or "io journal 7" missing "\n")
      // and no key was supplied, stay fail-closed (locked) rather than treating as an empty plaintext start.
      if (!blank && isEncryptedPrefix(head)) {
        const v: 6 | 7 = head[11] === 0x36 ? 6 : 7;
        if (!o.key && !o.fileKey) return { records, end: 0, torn: 0, damaged: false, version: v, encrypted: true, locked: true };
        return { records, end: 0, torn: size, damaged: false, version: v, encrypted: true };
      }
      const partialOk = equal(head, MAGIC.subarray(0, size)) || equal(head, MAGIC6.subarray(0, size)) || equal(head, MAGIC7.subarray(0, size));
      return { records, end: 0, torn: size, damaged: !blank && !partialOk };
    }
    if (equal(head, MAGIC)) {
      version = 5;
      at = MAGIC.length;
    } else if (equal(head, MAGIC6) || equal(head, MAGIC7)) {
      const v: 6 | 7 = equal(head, MAGIC7) ? 7 : 6;
      version = v;
      encrypted = true;
      if (!o.key && !o.fileKey) {
        // Always fail closed (locked) for any encrypted header, even a truncated/partial one (A08).
        return { records, end: 0, torn: 0, damaged: false, version: v, encrypted: true, locked: true };
      }
      if (size < HEADER_ENC) {
        // Interrupted write while creating the 45-byte encrypted header, opened WITH a key: safe to repair as encrypted.
        return { records, end: 0, torn: size, damaged: false, version: v, encrypted: true };
      }
      const salt = (await w.get(MAGIC7.length, SIZE.secret)).slice();
      if (o.fileKey) {
        if (o.fileKey.length !== 64) throw new Error("journal: fileKey must be 64 bytes");
        ownedKey = o.fileKey.slice();
      } else {
        ownedKey = await deriveJournalFileKey(o.key!, salt, v);
      }
      crypto = { version: v, salt, fileKey: ownedKey };
      at = HEADER_ENC;
    } else {
      return { records, end: 0, torn: 0, damaged: false, foreign: true };
    }
  }
  while (at < size) {
    if (at + HEAD > size) return stop(false); // a header cut short: the last append was interrupted
    const head = await w.get(at, HEAD);
    if (head.length < HEAD) return stop(false);
    const view = new DataView(head.buffer, head.byteOffset, HEAD), len = view.getUint32(0);
    if (((len ^ view.getUint32(4)) >>> 0) !== 0xffffffff || len > MAX_RECORD) {
      // zeros at the very end are an interrupted append (no more of them than one record could have been)
      return stop(size - at > MAX_RECORD + HEAD || !await w.zeros(at));
    }
    const sum = head.slice(8, HEAD), end = at + HEAD + len;
    if (end > size) return stop(false); // a sound header, its payload cut short: interrupted
    const payload = await w.get(at + HEAD, len);
    if (payload.length < len) return stop(false);
    if (!equal(await hash2(payload), sum)) {
      // For encrypted journals, a complete final record whose outer checksum fails is treated as corruption/damage
      // rather than silently truncated (A13); for plaintext v5, keep torn-tail recovery only when at EOF.
      return stop(crypto ? true : end < size);
    }
    let plain = payload;
    let opened: Uint8Array | undefined;
    if (crypto) {
      if (crypto.version === 7) {
        if (payload.length < SIZE.secret + SIZE.tags) return stop(true);
        const recSalt = payload.subarray(0, SIZE.secret);
        const ct = payload.subarray(SIZE.secret);
        const recKey = await deriveRecordKey7(crypto.fileKey, crypto.salt, seq, recSalt);
        try {
          opened = await aead2Open(recKey, 0n, recordAd7(crypto.salt, seq, recSalt), ct);
          plain = opened;
        } catch {
          return stop(true);
        } finally {
          recKey.fill(0);
        }
      } else {
        try {
          opened = await aead2Open(crypto.fileKey, seq, recordAd6(crypto.salt, seq), payload);
          plain = opened;
        } catch {
          // The outer checksum held, so every byte was written whole; an AEAD failure means wrong key or tampering.
          return stop(true);
        }
      }
    }
    try {
      records.push(strict.decode(plain));
    } catch {
      return stop(true); // a whole, checksummed record that is not text: nothing Io wrote
    } finally {
      opened?.fill(0);
    }
    seq++;
    at = end;
  }
  return stop(false);
}

/** The same over bytes in memory. `fromStart`: they begin with the file's header; otherwise at a record. */
export async function scan(bytes: Uint8Array, fromStart = true, o: JournalKeyOptions = {}): Promise<Scan> {
  const s = await read(bytes, 0, bytes.length, fromStart, o);
  s.fileKey?.fill(0);
  delete s.fileKey;
  return s;
}

/** Makes a folder's own record of its files durable: a file made or put in place there is there after a power cut. */
export async function syncDir(dir: string): Promise<void> {
  try {
    const d = await Deno.open(dir, { read: true });
    try {
      await d.sync();
    } catch (e) {
      if (!(e instanceof Deno.errors.NotSupported || ["EINVAL", "ENOTSUP", "EROFS"].includes((e as { code?: string }).code ?? ""))) throw e;
    } finally {
      d.close();
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotSupported || e instanceof Deno.errors.PermissionDenied || ["EINVAL", "ENOTSUP", "EROFS", "EISDIR"].includes((e as { code?: string }).code ?? "")) return;
    throw e;
  }
}

const parent = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || (path.startsWith("/") ? "/" : ".");

/**
 * Reads a journal without taking the writer's lock. With `mustEncrypt`, a plain journal that has entries is refused
 * (JournalPlain), as `Journal.open` refuses it for the writer.
 */
export async function readJournal(path: string, o: JournalKeyOptions & { mustEncrypt?: boolean } = {}): Promise<string[]> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return [];
    throw e;
  }
  try {
    const s = await read(file, 0, (await file.stat()).size, true, o);
    s.fileKey?.fill(0);
    if (s.locked) throw new JournalLocked(`${path}: journal is encrypted and locked`);
    if (s.foreign) throw new Error(`${path}: not a journal of this version of Io`);
    if (s.damaged) throw new Error(`${path}: damaged at byte ${s.end}`);
    if (o.mustEncrypt && !s.encrypted && s.records.length > 0) throw new JournalPlain(`${path}: a plain journal where an encrypted one is kept; refusing it`);
    return s.records;
  } finally {
    file.close();
  }
}

/**
 * Opens a file for a reader with more rights than its writer (root reads the person's): it must be that user's own
 * plain file, and what is opened is what was looked at: never a link put there to have something of root's read.
 */
export async function openOwned(path: string, owner: number): Promise<Deno.FsFile> {
  const named = await Deno.lstat(path);
  if (!named.isFile || named.uid !== owner) throw new Error(`${path}: not a plain file of its owner's; refusing to open it`);
  const file = await Deno.open(path, { read: true });
  try {
    const opened = await file.stat();
    if (opened.ino !== named.ino || opened.dev !== named.dev || !opened.isFile || opened.uid !== owner) throw new Error(`${path}: changed while it was being opened`);
    return file;
  } catch (e) {
    file.close();
    throw e;
  }
}

/**
 * Follows a journal that someone else writes: each call gives the records appended since the last one, reading only
 * what is new. What was read is never read again, so the writer cannot take it back; a file that became shorter than
 * what was read, or whose new bytes are damage, is refused (and stays refused: `more` keeps throwing).
 * With `durable`, what is new is made durable before it is given out (the reader asks the disk itself, whatever the
 * writer has done so far): whoever acts on a record then acts on one that a power cut does not take back.
 * With `owner` (a user's number), the file must be that user's own plain file, not a link to something else: for a
 * reader with more rights than the writer (root's helper reads the person's logs), which opens nothing but that.
 * With `mustEncrypt` (asked at each reading: what it answers may become true, as when the conversation is first seen
 * encrypted), a plain journal that has entries is refused whole while it answers yes, where the reading starts and
 * after it (JournalPlain): its writer is not the one who says whether it is encrypted.
 */
export class Follower {
  #path: string;
  #offset = 0;
  #seq = 0;
  #key?: Uint8Array;
  #fileKey?: Uint8Array;
  #crypto?: CryptoState;
  #prefixHash?: Uint8Array;
  #broken?: Error;
  #mustEncrypt?: () => boolean;
  readonly durable: boolean;
  readonly owner?: number;
  constructor(path: string, o: { durable?: boolean; owner?: number; mustEncrypt?: () => boolean } & JournalKeyOptions = {}) {
    this.#path = path;
    this.durable = !!o.durable;
    this.owner = o.owner;
    this.#mustEncrypt = o.mustEncrypt;
    if (o.key) this.#key = o.key.slice();
    if (o.fileKey) this.#fileKey = o.fileKey.slice();
  }

  /** Supplies or clears the 32-byte master key used to read an encrypted journal. Always clears stale derived file keys. */
  setKey(key: Uint8Array | undefined): void {
    this.#key?.fill(0);
    this.#key = key ? key.slice() : undefined;
    this.#fileKey?.fill(0);
    this.#fileKey = undefined;
    if (this.#crypto) {
      this.#crypto.fileKey.fill(0);
      this.#crypto.salt.fill(0);
      this.#crypto = undefined;
    }
  }

  /** Supplies or clears a pre-derived 64-byte per-file key. Always clears stale derived crypto state. */
  setFileKey(fileKey: Uint8Array | undefined): void {
    this.#fileKey?.fill(0);
    this.#fileKey = fileKey ? fileKey.slice() : undefined;
    if (this.#crypto) {
      this.#crypto.fileKey.fill(0);
      this.#crypto.salt.fill(0);
      this.#crypto = undefined;
    }
  }

  /** Zeroes any derived or supplied key material held in memory. */
  close(): void {
    this.setKey(undefined);
  }

  /** Whether the last failure was the file itself (damage, a shorter file): then it stays refused. Anything else may pass. */
  get broken(): boolean {
    return !!this.#broken;
  }

  async more(): Promise<string[]> {
    if (this.#broken) throw this.#broken;
    let file: Deno.FsFile;
    try {
      file = this.owner === undefined ? await Deno.open(this.#path, { read: true }) : await openOwned(this.#path, this.owner);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound && this.#offset === 0) return [];
      throw e;
    }
    try {
      const size = (await file.stat()).size;
      // Where the journal must be encrypted, a plain one in its place is refused before anything of it is read: at
      // its start, and after it (a file put there once the reader's key was taken away is read from where the reader
      // stood, as plain entries, by nothing below). One with a heading and no entry says nothing yet.
      if (size > MAGIC.length && this.#mustEncrypt?.()) {
        const head = new Uint8Array(MAGIC.length);
        let got = 0;
        while (got < head.length) {
          const n = await file.read(head.subarray(got));
          if (n === null) break;
          got += n;
        }
        await file.seek(0, Deno.SeekMode.Start);
        if (got === head.length && equal(head, MAGIC)) throw new JournalPlain(`${this.#path}: a plain journal where an encrypted one is kept; refusing it`);
      }
      // Handle live atomic encryption upgrade (v5 -> v7 or legacy v6 -> v7) or file replacement after key update:
      // detect when header version/salt changed and verify every previously-seen record against our rolling digest.
      if (this.#offset > 0 && size >= MAGIC7.length) {
        const head = new Uint8Array(Math.min(HEADER_ENC, size));
        let got = 0;
        while (got < head.length) {
          const n = await file.read(head.subarray(got));
          if (n === null) break;
          got += n;
        }
        const magic = head.subarray(0, MAGIC7.length);
        const onDiskEnc = got >= MAGIC7.length && (equal(magic, MAGIC7) || equal(magic, MAGIC6));
        const onDiskVersion: 6 | 7 | undefined = onDiskEnc ? (equal(magic, MAGIC7) ? 7 : 6) : undefined;
        const onDiskSalt = got >= HEADER_ENC ? head.subarray(MAGIC7.length, HEADER_ENC) : undefined;
        const upgraded = onDiskEnc && (
          !this.#crypto ||
          this.#crypto.version !== onDiskVersion ||
          (onDiskSalt !== undefined && !equal(onDiskSalt, this.#crypto.salt))
        );
        if (upgraded) {
          if (!this.#key && !this.#fileKey) throw new JournalLocked(`${this.#path}: journal is encrypted and locked`);
          if (this.durable) await file.syncData();
          const s = await read(file, 0, size, true, { key: this.#key, fileKey: this.#fileKey });
          if (s.locked) throw new JournalLocked(`${this.#path}: journal is encrypted and locked`);
          if (s.foreign) {
            s.fileKey?.fill(0);
            throw this.#broken = new Error(`${this.#path}: not a journal of this version of Io`);
          }
          if (s.damaged || s.records.length < this.#seq) {
            s.fileKey?.fill(0);
            throw this.#broken = new Error(`${this.#path}: shorter or damaged after encryption upgrade; refusing it`);
          }
          let h: Uint8Array | undefined;
          for (let i = 0; i < this.#seq; i++) {
            const rec = utf8.encode(s.records[i]);
            h = await hash2(h ? concat(h, rec) : rec);
          }
          if ((this.#prefixHash && (!h || !equal(h, this.#prefixHash))) || (!this.#prefixHash && this.#seq > 0)) {
            s.fileKey?.fill(0);
            throw this.#broken = new Error(`${this.#path}: history changed during encryption upgrade; refusing it`);
          }
          if (this.#crypto) {
            this.#crypto.fileKey.fill(0);
            this.#crypto.salt.fill(0);
          }
          if (s.fileKey && s.salt && (s.version === 6 || s.version === 7)) {
            this.#crypto = { version: s.version, salt: s.salt, fileKey: s.fileKey };
          } else {
            s.fileKey?.fill(0);
          }
          const added = s.records.slice(this.#seq);
          for (const r of added) {
            const rec = utf8.encode(r);
            this.#prefixHash = await hash2(this.#prefixHash ? concat(this.#prefixHash, rec) : rec);
          }
          this.#offset = s.end;
          this.#seq = s.records.length;
          return added;
        }
      }
      if (size < this.#offset) throw this.#broken = new Error(`${this.#path}: shorter than what was already read; refusing it`);
      if (size === this.#offset) return [];
      if (this.durable) await file.syncData();
      const s = await read(file, this.#offset, size, this.#offset === 0, {
        key: this.#key,
        fileKey: this.#fileKey,
        crypto: this.#crypto,
        seq: this.#seq,
      });
      if (s.locked) throw new JournalLocked(`${this.#path}: journal is encrypted and locked`);
      if (s.foreign) {
        s.fileKey?.fill(0);
        throw this.#broken = new Error(`${this.#path}: not a journal of this version of Io`);
      }
      if (s.damaged) {
        s.fileKey?.fill(0);
        throw this.#broken = new Error(`${this.#path}: damaged at byte ${s.end}`);
      }
      if (s.fileKey && s.salt && (s.version === 6 || s.version === 7) && !this.#crypto) {
        this.#crypto = { version: s.version, salt: s.salt, fileKey: s.fileKey };
      } else {
        s.fileKey?.fill(0);
      }
      // Keep rolling prefix digest updated across all versions so v5->v7 and v6->v7 upgrades are always cryptographically verified.
      for (const r of s.records) {
        const rec = utf8.encode(r);
        this.#prefixHash = await hash2(this.#prefixHash ? concat(this.#prefixHash, rec) : rec);
      }
      this.#offset = s.end; // an append still being written stays unread until it is whole
      this.#seq += s.records.length;
      return s.records;
    } finally {
      file.close();
    }
  }
}

export class Journal {
  #file: Deno.FsFile;
  #size: number;
  #crypto?: CryptoState;
  #broken?: Error;
  readonly records: string[];

  private constructor(file: Deno.FsFile, size: number, records: string[], crypto?: CryptoState) {
    this.#file = file;
    this.#size = size;
    this.records = records;
    this.#crypto = crypto;
  }

  /** Whether this journal encrypts records on disk (`io journal 6` or `io journal 7`). */
  get encrypted(): boolean {
    return !!this.#crypto;
  }

  /** Format version of this open journal: 5 (plaintext), 6 (legacy encrypted), or 7 (per-record salted encrypted). */
  get version(): JournalVersion {
    return this.#crypto?.version ?? 5;
  }

  /** Per-file 32-byte salt when encrypted; undefined for plaintext v5. */
  get salt(): Uint8Array | undefined {
    return this.#crypto?.salt.slice();
  }

  /**
   * Opens for writing. One writer at a time: a journal another process has open is an error after a moment (two
   * daemons, two doors), not something to wait on for ever; with `wait`, the caller queues behind it instead (the
   * sudo helper, which is started once per script).
   * When `key` (32-byte master key) or `fileKey` (64-byte per-file key) is supplied, new files are created as
   * `io journal 7` (per-record salted AEAD), and existing v6/v7 files are authenticated and decrypted.
   * When `mustEncrypt` is true, an existing plaintext v5 file is refused instead of silently staying plaintext (L3).
   */
  static async open(
    path: string,
    o: { wait?: boolean; mustEncrypt?: boolean } & JournalKeyOptions = {},
  ): Promise<Journal> {
    if (o.key !== undefined && (!(o.key instanceof Uint8Array) || o.key.length !== SIZE.secret)) {
      throw new Error(`journal: encryption key must be ${SIZE.secret} bytes`);
    }
    if (o.fileKey !== undefined && (!(o.fileKey instanceof Uint8Array) || o.fileKey.length !== 64)) {
      throw new Error("journal: fileKey must be 64 bytes");
    }
    if (o.fileSalt !== undefined && (!(o.fileSalt instanceof Uint8Array) || o.fileSalt.length !== SIZE.secret)) {
      throw new Error(`journal: fileSalt must be ${SIZE.secret} bytes`);
    }
    if (o.mustEncrypt && !o.key && !o.fileKey) {
      throw new JournalLocked(`${path}: journal encryption is required but no key was supplied`);
    }
    // a journal is the person's alone, whatever the umask was when it was made (an older one is put right here)
    const file = await Deno.open(path, { read: true, write: true, create: true, mode: 0o600 });
    try {
      await Deno.chmod(path, 0o600).catch(() => {});
      if (o.wait) await file.lock(true);
      else {
        for (let tries = 0; !await file.tryLock(true); tries++) {
          if (tries >= 30) throw new Error(`${path}: in use by another Io process (is it already running?)`);
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      // read from the very file that is locked and will be written (never by its name again)
      const s = await read(file, 0, (await file.stat()).size, true, o);
      if (s.locked) {
        s.fileKey?.fill(0);
        throw new JournalLocked(`${path}: journal is encrypted and locked`);
      }
      if (s.foreign) {
        s.fileKey?.fill(0);
        throw new Error(`${path}: not a journal of this version of Io; refusing to open`);
      }
      if (s.damaged) {
        s.fileKey?.fill(0);
        throw new Error(`${path}: damaged at byte ${s.end}; refusing to open (repair needs a person)`);
      }
      if (o.mustEncrypt && s.records.length > 0 && !s.encrypted) {
        s.fileKey?.fill(0);
        throw new Error(`${path}: plaintext journal refused because encryption is required`);
      }
      if (s.encrypted && !o.key && !o.fileKey) {
        s.fileKey?.fill(0);
        throw new JournalLocked(`${path}: journal is encrypted and locked`);
      }
      if (s.torn > 0) await file.truncate(s.end); // what one interrupted append left behind
      // What was read here is built on from here: it is made durable first. (A whole last record whose own writer
      // never heard that it was durable is kept: someone who follows this file may have read it, and made it so.)
      if (s.end > 0) await file.syncData();
      if (s.end === 0 || (o.mustEncrypt && s.records.length === 0 && !s.encrypted)) { // a new or empty-header journal
        if (s.end > 0) await file.truncate(0);
        await file.seek(0, Deno.SeekMode.Start);
        if (o.key || o.fileKey) {
          const salt = o.fileSalt ? o.fileSalt.slice() : random(SIZE.secret);
          const fileKey = o.fileKey ? o.fileKey.slice() : await deriveJournalFileKey(o.key!, salt, 7);
          const header = concat(MAGIC7, salt);
          try {
            for (let at = 0; at < header.length;) at += await file.write(header.subarray(at));
            await file.syncData();
            await syncDir(parent(path));
            return new Journal(file, header.length, s.records, { version: 7, salt, fileKey });
          } catch (e) {
            fileKey.fill(0);
            salt.fill(0);
            throw e;
          }
        }
        for (let at = 0; at < MAGIC.length;) at += await file.write(MAGIC.subarray(at));
        await file.syncData();
        await syncDir(parent(path));
        return new Journal(file, MAGIC.length, s.records);
      }
      const crypto = s.fileKey && s.salt && (s.version === 6 || s.version === 7)
        ? { version: s.version, salt: s.salt, fileKey: s.fileKey }
        : undefined;
      return new Journal(file, s.end, s.records, crypto);
    } catch (e) {
      file.close();
      throw e;
    }
  }

  #writing: Promise<unknown> = Promise.resolve();

  async #encodeFrame(record: string, seq: number): Promise<Uint8Array> {
    // (text that has bytes of its own: half of a surrogate pair would be written as another character)
    if (!record.isWellFormed()) throw new Error("journal: not text");
    const plain = utf8.encode(record);
    let payload: Uint8Array = plain;
    if (this.#crypto) {
      if (this.#crypto.version !== 7) {
        plain.fill(0);
        throw new Error("journal: legacy io journal 6 is read-only; migrate to io journal 7 before appending");
      }
      if (plain.length + SIZE.secret + SIZE.tags > MAX_RECORD) {
        plain.fill(0);
        throw new Error("journal: record too large");
      }
      const recSalt = random(SIZE.secret);
      const recKey = await deriveRecordKey7(this.#crypto.fileKey, this.#crypto.salt, seq, recSalt);
      try {
        const ct = await aead2Seal(recKey, 0n, recordAd7(this.#crypto.salt, seq, recSalt), plain);
        payload = concat(recSalt, ct);
      } finally {
        plain.fill(0);
        recKey.fill(0);
      }
    } else if (payload.length > MAX_RECORD) {
      throw new Error("journal: record too large");
    }
    const head = new Uint8Array(8);
    new DataView(head.buffer).setUint32(0, payload.length);
    new DataView(head.buffer).setUint32(4, ~payload.length >>> 0);
    return concat(head, await hash2(payload), payload);
  }

  /**
   * Appends are serialized: two callers can never write at the same offset. A write that fails leaves the journal
   * closed to further writes (what reached the disk is not known; opening it again finds out). The record of a
   * failed append may be in the file all the same, whole: whoever appended treats its fate as unknown until then.
   */
  append(record: string): Promise<void> {
    const job = this.#writing.then(async () => {
      if (this.#broken) throw this.#broken;
      const bytes = await this.#encodeFrame(record, this.records.length);
      let whole = false;
      try {
        await this.#file.seek(this.#size, Deno.SeekMode.Start);
        for (let at = 0; at < bytes.length;) at += await this.#file.write(bytes.subarray(at));
        whole = true;
        await this.#file.syncData();
      } catch (e) {
        this.#broken = new Error(`journal: a write failed (${(e as Error).message}); it takes no more until it is opened again`);
        // Half a record is cut off again, if that much can be done: nobody could have read it as one. A whole record
        // stays, though this writer does not know it durable: whoever follows this file (the door) may have read it
        // and made it durable itself, and what was read is not taken back (invariant 6). Opening the journal again
        // finds it, and counts it.
        if (!whole) await this.#file.truncate(this.#size).catch(() => {});
        throw this.#broken;
      }
      this.#size += bytes.length;
      this.records.push(record);
    });
    this.#writing = job.catch(() => {});
    return job;
  }

  /**
   * Appends a batch of records to a staging journal (such as a v5/v6 -> v7 migration temp file) and issues a single
   * `syncData()` at the end, avoiding O(N) per-record fsync latency during large history migrations.
   */
  appendBatch(records: readonly string[]): Promise<void> {
    const job = this.#writing.then(async () => {
      if (this.#broken) throw this.#broken;
      if (!records.length) return;
      await this.#file.seek(this.#size, Deno.SeekMode.Start);
      let written = 0;
      const baseSeq = this.records.length;
      try {
        for (let i = 0; i < records.length; i++) {
          const bytes = await this.#encodeFrame(records[i], baseSeq + i);
          for (let at = 0; at < bytes.length;) at += await this.#file.write(bytes.subarray(at));
          written += bytes.length;
        }
        await this.#file.syncData();
      } catch (e) {
        this.#broken = new Error(`journal: a batch write failed (${(e as Error).message}); it takes no more until it is opened again`);
        await this.#file.truncate(this.#size).catch(() => {});
        throw this.#broken;
      }
      this.#size += written;
      for (const r of records) this.records.push(r);
    });
    this.#writing = job.catch(() => {});
    return job;
  }

  close(): void {
    if (this.#crypto) {
      this.#crypto.fileKey.fill(0);
      this.#crypto.salt.fill(0);
      this.#crypto = undefined;
    }
    this.#file.close();
  }
}
