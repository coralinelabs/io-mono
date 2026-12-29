// The box's side of the files window: a member's request, passed to the files service inside the sandbox.
import { type Attachment, whole } from "./sandbox.ts";

export type FilesOp = "list" | "read" | "write" | "chunk" | "zip" | "put";
const MAX_ANSWER = 8 << 20; // an answer the box will carry to a device (one message holds 8 MiB)
/** A folder's entries in one listing (the service gives no more), the length of a file's name, and of a version (what a device may send back). */
const ENTRIES = 5000, NAME = 255, REV = 64, CHUNK_B64 = 3 << 20;
const ZIP_REF = /^\/zip\/[0-9a-f]{32}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const CUT = "the file was cut short or changed while downloading: download it again";

/** How many bytes a piece in base64 is. */
const bytesIn = (data: string) => data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

/**
 * What the service answered, as what was asked for and nothing beside it, made anew from the fields that has: a
 * folder's entries, a file's text and its version, a written file's version, a binary chunk, or a prepared zip archive.
 * Nothing for an answer of another shape. A chunk is also held to what was asked (`from`, `rev`) and to its own word:
 * it is the last one when, and only when, it ends where the file does, so a file cut short is never passed on as whole.
 */
function answered(op: FilesOp, body: string, from = 0, rev?: string): unknown {
  let a;
  try {
    a = JSON.parse(body);
  } catch {
    return undefined; // (not JSON: no answer either)
  }
  const version = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= REV;
  const nameOk = (v: unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= NAME;
  if (op === "read") return typeof a?.text === "string" && version(a.rev) ? { text: a.text, rev: a.rev } : undefined;
  if (op === "write" || op === "put") return version(a?.rev) ? { rev: a.rev } : undefined;
  if (op === "chunk") {
    const ok = typeof a?.data === "string" && a.data.length <= CHUNK_B64 && a.data.length % 4 === 0 && B64.test(a.data) &&
      Number.isSafeInteger(a.size) && a.size >= 0 &&
      Number.isSafeInteger(a.offset) && a.offset >= 0 &&
      version(a.rev) && typeof a.done === "boolean" && nameOk(a.name);
    if (!ok) return undefined;
    const got = bytesIn(a.data), end = a.offset + got;
    if (a.offset !== from || (rev && a.rev !== rev) || end > a.size || a.done !== (end === a.size) || (!a.done && !got)) throw new Error(CUT);
    return { data: a.data, size: a.size, offset: a.offset, rev: a.rev, done: a.done, name: a.name };
  }
  if (op === "zip") {
    return typeof a?.zip === "string" && ZIP_REF.test(a.zip) && nameOk(a.name) &&
      Number.isSafeInteger(a.size) && a.size >= 0 &&
      Number.isSafeInteger(a.count) && a.count >= 0 && version(a.rev)
      ? { zip: a.zip, name: a.name, size: a.size, count: a.count, rev: a.rev }
      : undefined;
  }
  const parseEntries = (rows: unknown): { name: string; dir: boolean; size: number }[] | undefined => {
    if (!Array.isArray(rows) || rows.length > ENTRIES) return undefined;
    const entries: { name: string; dir: boolean; size: number }[] = [];
    for (const e of rows) {
      const ok = nameOk(e?.name) && typeof e.dir === "boolean" && Number.isSafeInteger(e.size) && e.size >= 0;
      if (!ok) return undefined;
      entries.push({ name: e.name, dir: e.dir, size: e.size });
    }
    return entries;
  };
  if (Array.isArray(a)) return parseEntries(a);
  if (a && typeof a === "object" && Array.isArray(a.entries)) {
    const entries = parseEntries(a.entries);
    const ok = entries !== undefined && typeof a.truncated === "boolean" &&
      (a.nextOffset === null || a.nextOffset === undefined || (Number.isSafeInteger(a.nextOffset) && a.nextOffset >= 0)) &&
      Number.isSafeInteger(a.total) && a.total >= 0;
    if (!ok) return undefined;
    return { entries, truncated: a.truncated, nextOffset: a.nextOffset ?? null, total: a.total };
  }
  return undefined;
}

/**
 * One call to the files service: what it answered, or its refusal as an error (cut short). The service is the
 * sandbox's, and its answer goes on to a device: an answer that is not what was asked for is an error like any
 * other, never passed on as a file or a folder.
 */
export async function filesOverHttp(
  at: Attachment,
  op: FilesOp,
  path: string,
  text?: string,
  rev?: string,
  offset?: number,
  len?: number,
): Promise<unknown> {
  const q = new URLSearchParams({ path });
  if (rev !== undefined) q.set("rev", rev);
  if (offset !== undefined) q.set("offset", String(offset));
  if (len !== undefined) q.set("len", String(len));
  const r = await at.call(`/${op}?${q}`, {
    method: op === "write" || op === "put" ? "POST" : "GET",
    headers: { authorization: `Bearer ${at.token}` },
    body: op === "write" || op === "put" ? text : undefined,
    ms: op === "zip" ? 120_000 : 30_000,
    max: MAX_ANSWER,
  }).catch((e) => {
    throw new Error(/^more than \d+ bytes$/.test(e.message) ? "too large to show here" : e.message);
  });
  const body = new TextDecoder().decode(r.body);
  if (r.status !== 200) throw new Error(body.slice(0, whole(body, 300)) || `the files service answered ${r.status}`);
  const answer = answered(op, body, offset, rev);
  if (answer === undefined) throw new Error("the files service answered something else");
  return answer;
}
