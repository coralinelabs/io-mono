// The one way anything is stored: an append-only file of records, each
//   [length u32][length xor 0xffffffff u32][hash2 of payload][payload]
// written with one write and made durable before append() returns. One writer at a time (an exclusive lock); readers
// may read while it writes. Opening for writing repairs a torn tail (a crash in the middle of an append) and refuses a
// file damaged anywhere else, because silently dropping history is worse than stopping. The header checks itself, so
// a damaged length in the middle cannot pass for a torn last record.
// A reader may be reading a file written by a program it does not trust (the door reads the daemon's logs): it reads
// from the open file a bounded piece at a time, believes no length before the header has checked itself, and takes a
// record's bytes as text only if they are text (UTF-8, as written, nothing skipped or replaced).
import { concat, equal, hash2, utf8 } from "../core/bytes.ts";
import { aead2Open, aead2Seal, encodeTuple, kdf2, random, SIZE, u64be } from "../core/suite.ts";

/** No record is larger than this; a header that says otherwise is damage. */
export const MAX_RECORD = 64 << 20;
export const RECORD_OVERHEAD = 72;
const HEAD = RECORD_OVERHEAD, PIECE = 1 << 20;
/** The file's first bytes: which Io wrote it. A journal without them is refused, never read as damage or cut. */
const MAGIC = utf8.encode("io journal 5\n");
/** Encrypted journal magic (v6): followed immediately by a 32-byte random per-file salt; each record payload is aead2 ciphertext. */
const MAGIC6 = utf8.encode("io journal 6\n");
const HEADER6 = MAGIC6.length + SIZE.secret;
/** Stored text is read back exactly: bytes that are not UTF-8 are an error, and a byte-order mark is a character like any other. */
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Thrown when an encrypted (`io journal 6`) file is opened or followed without its 32-byte key. */
export class JournalLocked extends Error {
  constructor(message = "journal is encrypted and locked") {
    super(message);
    this.name = "JournalLocked";
  }
}

interface CryptoState {
  salt: Uint8Array;
  fileKey: Uint8Array;
}

async function deriveFileKey(key: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  if (!(key instanceof Uint8Array) || key.length !== SIZE.secret) {
    throw new Error(`journal: encryption key must be ${SIZE.secret} bytes`);
  }
  return await kdf2(key, salt, "io/6 journal file", 64);
}

const recordAd = (salt: Uint8Array, seq: number): Uint8Array => encodeTuple("journal-rec", salt, u64be(seq));

/** Whether `path` currently begins with the encrypted `io journal 6` header. Returns false if missing or shorter. */
export async function isEncryptedJournal(path: string): Promise<boolean> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
  try {
    const head = new Uint8Array(MAGIC6.length);
    let got = 0;
    while (got < head.length) {
      const n = await file.read(head.subarray(got));
      if (n === null) break;
      got += n;
    }
    return got === MAGIC6.length && equal(head, MAGIC6);
  } finally {
    file.close();
  }
}

export interface Scan {
  records: string[];
  end: number; // offset after the last good record
  torn: number; // bytes after it that do not form a record
  damaged: boolean; // true when those bytes are not one interrupted append at the end
  foreign?: boolean; // written by another version of Io (or not a journal at all)
  encrypted?: boolean; // true when the file uses io journal 6
  locked?: boolean; // true when io journal 6 could not be read because no key was supplied
  salt?: Uint8Array; // per-file 32-byte salt for io journal 6
  fileKey?: Uint8Array; // derived 64-byte aead2 key for io journal 6 (caller owns and must zero)
}

/** Bytes by position: of an open file, read a piece at a time (never more in memory than one record, or one piece); or of memory. */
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
  o: { key?: Uint8Array; crypto?: CryptoState; seq?: number } = {},
): Promise<Scan> {
  const records: string[] = [], w = new Window(file, size);
  let at = from, seq = o.seq ?? 0;
  let crypto = o.crypto;
  let ownedKey: Uint8Array | undefined;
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
      ...(encrypted ? { encrypted: true } : {}),
      ...(crypto ? { salt: crypto.salt } : {}),
      ...(ownedKey ? { fileKey: ownedKey } : {}),
    };
  };
  if (header) {
    const head = await w.get(0, Math.min(MAGIC.length, size));
    // A file that holds nothing but zeros (a crash while it was being made can leave one, of some length) never held
    // a record: it is an interrupted beginning, like a header cut short, and is begun again.
    const blank = size <= BLANK && !(await w.get(0, size)).some((b) => b !== 0);
    if (size < MAGIC.length || blank) {
      const partialOk = equal(head, MAGIC.subarray(0, size)) || equal(head, MAGIC6.subarray(0, size));
      return { records, end: 0, torn: size, damaged: !blank && !partialOk }; // empty, or the header itself was interrupted
    }
    if (equal(head, MAGIC)) {
      at = MAGIC.length;
    } else if (equal(head, MAGIC6)) {
      encrypted = true;
      if (size < HEADER6) {
        // Interrupted write while creating the 45-byte v6 header: treat as torn initial header.
        return { records, end: 0, torn: size, damaged: false, encrypted: true };
      }
      if (!o.key) {
        return { records, end: 0, torn: 0, damaged: false, encrypted: true, locked: true };
      }
      const salt = (await w.get(MAGIC6.length, SIZE.secret)).slice();
      ownedKey = await deriveFileKey(o.key, salt);
      crypto = { salt, fileKey: ownedKey };
      at = HEADER6;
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
    if (!equal(await hash2(payload), sum)) return stop(end < size); // a bad last record was interrupted; a bad record before others is damage
    let plain = payload;
    let opened: Uint8Array | undefined;
    if (crypto) {
      try {
        opened = await aead2Open(crypto.fileKey, seq, recordAd(crypto.salt, seq), payload);
        plain = opened;
      } catch {
        // The outer checksum held, so every byte was written whole; an AEAD failure means wrong key or tampering.
        return stop(true);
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
export async function scan(bytes: Uint8Array, fromStart = true, o: { key?: Uint8Array } = {}): Promise<Scan> {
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
    } finally {
      d.close();
    }
  } catch { /* a file system that cannot: what it can do is done */ }
}

const parent = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || (path.startsWith("/") ? "/" : ".");

/** Reads a journal without taking the writer's lock. */
export async function readJournal(path: string, o: { key?: Uint8Array } = {}): Promise<string[]> {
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
 */
export class Follower {
  #path: string;
  #offset = 0;
  #seq = 0;
  #key?: Uint8Array;
  #crypto?: CryptoState;
  #prefixHash?: Uint8Array;
  #broken?: Error;
  readonly durable: boolean;
  readonly owner?: number;
  constructor(path: string, o: { durable?: boolean; owner?: number; key?: Uint8Array } = {}) {
    this.#path = path;
    this.durable = !!o.durable;
    this.owner = o.owner;
    if (o.key) this.#key = o.key.slice();
  }

  /** Supplies or clears the 32-byte key used to read an encrypted (`io journal 6`) journal. */
  setKey(key: Uint8Array | undefined): void {
    this.#key?.fill(0);
    this.#key = key ? key.slice() : undefined;
    if (!key && this.#crypto) {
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
      // Handle live atomic v5 -> v6 encryption upgrade: if we previously followed a plaintext v5 file and
      // the file on disk is now an encrypted v6 journal, re-read from 0 and cryptographically verify that
      // every previously-seen record matches our rolling digest before advancing into v6 mode.
      if (!this.#crypto && this.#offset > 0 && size >= MAGIC6.length) {
        const head = new Uint8Array(MAGIC6.length);
        let got = 0;
        while (got < head.length) {
          const n = await file.read(head.subarray(got));
          if (n === null) break;
          got += n;
        }
        if (got === MAGIC6.length && equal(head, MAGIC6)) {
          if (!this.#key) throw new JournalLocked(`${this.#path}: journal is encrypted and locked`);
          if (this.durable) await file.syncData();
          const s = await read(file, 0, size, true, { key: this.#key });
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
          if (s.fileKey && s.salt) this.#crypto = { salt: s.salt, fileKey: s.fileKey };
          else s.fileKey?.fill(0);
          const added = s.records.slice(this.#seq);
          this.#offset = s.end;
          this.#seq = s.records.length;
          this.#prefixHash = undefined;
          return added;
        }
      }
      if (size < this.#offset) throw this.#broken = new Error(`${this.#path}: shorter than what was already read; refusing it`);
      if (size === this.#offset) return [];
      if (this.durable) await file.syncData();
      const s = await read(file, this.#offset, size, this.#offset === 0, {
        key: this.#key,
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
      if (s.fileKey && s.salt && !this.#crypto) {
        this.#crypto = { salt: s.salt, fileKey: s.fileKey };
        this.#prefixHash = undefined;
      } else {
        s.fileKey?.fill(0);
      }
      if (!this.#crypto) {
        for (const r of s.records) {
          const rec = utf8.encode(r);
          this.#prefixHash = await hash2(this.#prefixHash ? concat(this.#prefixHash, rec) : rec);
        }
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

  /** Whether this journal encrypts records on disk (`io journal 6`). */
  get encrypted(): boolean {
    return !!this.#crypto;
  }

  /**
   * Opens for writing. One writer at a time: a journal another process has open is an error after a moment (two
   * daemons, two doors), not something to wait on for ever; with `wait`, the caller queues behind it instead (the
   * sudo helper, which is started once per script).
   * When `key` (32 bytes) is supplied, new files are created as `io journal 6` (AEAD-encrypted per record), and
   * existing `io journal 6` files are authenticated and decrypted; existing `io journal 5` files remain readable.
   */
  static async open(path: string, o: { wait?: boolean; key?: Uint8Array } = {}): Promise<Journal> {
    if (o.key !== undefined && (!(o.key instanceof Uint8Array) || o.key.length !== SIZE.secret)) {
      throw new Error(`journal: encryption key must be ${SIZE.secret} bytes`);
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
      const s = await read(file, 0, (await file.stat()).size, true, { key: o.key });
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
      if (s.torn > 0) await file.truncate(s.end); // what one interrupted append left behind
      // What was read here is built on from here: it is made durable first. (A whole last record whose own writer
      // never heard that it was durable is kept: someone who follows this file may have read it, and made it so.)
      if (s.end > 0) await file.syncData();
      if (s.end === 0) { // a new journal: its header first, and the folder's record of the file
        await file.seek(0, Deno.SeekMode.Start);
        if (o.key) {
          const salt = random(SIZE.secret);
          const fileKey = await deriveFileKey(o.key, salt);
          const header = concat(MAGIC6, salt);
          try {
            for (let at = 0; at < header.length;) at += await file.write(header.subarray(at));
            await file.syncData();
            await syncDir(parent(path));
            return new Journal(file, header.length, s.records, { salt, fileKey });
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
      const crypto = s.fileKey && s.salt ? { salt: s.salt, fileKey: s.fileKey } : undefined;
      return new Journal(file, s.end, s.records, crypto);
    } catch (e) {
      file.close();
      throw e;
    }
  }

  #writing: Promise<unknown> = Promise.resolve();

  /**
   * Appends are serialized: two callers can never write at the same offset. A write that fails leaves the journal
   * closed to further writes (what reached the disk is not known; opening it again finds out). The record of a
   * failed append may be in the file all the same, whole: whoever appended treats its fate as unknown until then.
   */
  append(record: string): Promise<void> {
    const job = this.#writing.then(async () => {
      if (this.#broken) throw this.#broken;
      // (text that has bytes of its own: half of a surrogate pair would be written as another character)
      if (!record.isWellFormed()) throw new Error("journal: not text");
      const plain = utf8.encode(record);
      let payload: Uint8Array = plain;
      if (this.#crypto) {
        if (plain.length + SIZE.tags > MAX_RECORD) {
          plain.fill(0);
          throw new Error("journal: record too large");
        }
        const seq = this.records.length;
        try {
          payload = await aead2Seal(this.#crypto.fileKey, seq, recordAd(this.#crypto.salt, seq), plain);
        } finally {
          plain.fill(0);
        }
      } else if (payload.length > MAX_RECORD) {
        throw new Error("journal: record too large");
      }
      const head = new Uint8Array(8);
      new DataView(head.buffer).setUint32(0, payload.length);
      new DataView(head.buffer).setUint32(4, ~payload.length >>> 0);
      const bytes = concat(head, await hash2(payload), payload);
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

  close(): void {
    if (this.#crypto) {
      this.#crypto.fileKey.fill(0);
      this.#crypto.salt.fill(0);
      this.#crypto = undefined;
    }
    this.#file.close();
  }
}
