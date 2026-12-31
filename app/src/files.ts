import { t } from "./i18n.ts";

// A location retains the workspace as well as the root. A Shared file never borrows its parent
// or upload destination from the project that happened to be open before it.
export interface FileLocation {
  workspaceId: string;
  root: "work" | "shared";
  segments: string[];
}

export function visibleName(name: string): boolean {
  return !!name && name.length <= 255 && !name.startsWith(".") && !/[\\/\0\r\n]/.test(name);
}

export function locationOf(workspaceId: string, path: string): FileLocation | undefined {
  const [base, root, ...segments] = path.replace(/\/+$/, "").split("/");
  if (base || (root !== "work" && root !== "shared") || !segments.every(visibleName)) return;
  return { workspaceId, root, segments };
}

export function filePath({ root, segments }: FileLocation): string {
  return ["", root, ...segments].join("/");
}

export function parentFolder(location: FileLocation): FileLocation {
  return location.segments.length
    ? { ...location, segments: location.segments.slice(0, -1) }
    : { workspaceId: location.workspaceId, root: "work", segments: [] };
}

export function containsPath(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder + "/");
}

export type FileEntry = { name: string; dir: boolean; size: number };
export interface Directory {
  entries: FileEntry[];
  nextOffset?: number;
  truncated: boolean;
}
export const PAGE_SIZE = 5000;

/** The old protocol gives an array and may omit entries after the first 5,000. Only
 * a paged reply can say whether the list is complete and what to ask for next. */
export function directoryPage(raw: unknown, previous?: Directory): Directory | undefined {
  const start = previous?.nextOffset ?? 0;
  const legacy = Array.isArray(raw);
  if (!raw || typeof raw !== "object" || (legacy && start)) return;
  const page = raw as Partial<Directory> & { next?: number };
  const rows: unknown = legacy ? raw : page.entries;
  if (!Array.isArray(rows) || rows.length > PAGE_SIZE) return;
  const next = page.nextOffset ?? page.next ?? (page.truncated ? start + rows.length : undefined);
  if (next !== undefined && (!Number.isSafeInteger(next) || next <= start || next !== start + rows.length)) return;
  const entries = new Map(previous?.entries.map((e) => [e.name, e]));
  for (const e of rows) {
    if (!e || typeof e.name !== "string" || typeof e.dir !== "boolean") return;
    const size = e.dir && e.size === undefined ? 0 : e.size;
    if (!Number.isSafeInteger(size) || size < 0) return;
    if (visibleName(e.name)) entries.set(e.name, { name: e.name, dir: e.dir, size });
  }
  return {
    entries: [...entries.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    nextOffset: next,
    truncated: legacy && rows.length === PAGE_SIZE,
  };
}

/** Reserve bytes for a collision suffix, retain the extension and never split a surrogate pair. */
export function uploadName(filename: string, suffix = ""): string {
  const name = filename.replace(/[\\/\0\r\n]/g, "_").replace(/^\.+/, "") || "file";
  const ext = name.match(/\.[^.]{1,16}$/u)?.[0] ?? "";
  const encoder = new TextEncoder();
  let left = 255 - encoder.encode(suffix + ext).length, stem = "";
  for (const c of name.slice(0, name.length - ext.length)) {
    left -= encoder.encode(c).length;
    if (left < 0) break;
    stem += c;
  }
  return stem + suffix + ext;
}

/** Keep control commands intact. Only a goal or plan with a task can take attached paths. */
export function acceptsAttachments(command: string, rest: string): boolean {
  if (command === "plan") return !!rest && rest.toLowerCase() !== "off";
  return command === "goal" && !!rest && !/^(pause|resume|clear|status)$/i.test(rest);
}

export const CHUNK_SIZE = 1 << 20;
export const UPLOAD_MAX_BYTES = 100 << 20;
export const formatSize = (n: number): string =>
  n < 1024 ? `${Math.round(n)} B` : n < 1 << 20 ? `${Math.round(n / 1024)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`;

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Both callers scan names and contents before starting. The composer keeps the bytes it read,
 * while a direct drop reads one slice at a time. A race at publication needs a complete restart. */
export async function uploadFile(
  dir: string,
  file: File | { name: string; size: number; bytes: Uint8Array },
  options: {
    files(op: "put", path: string, data: string, rev: string, as: undefined, offset: number): Promise<unknown>;
    active(): boolean;
    progress(path: string, sent: number, total: number): void;
  },
): Promise<string> {
  const check = () => {
    if (!options.active()) throw new DOMException(t("Workspace changed."), "AbortError");
  };
  for (let attempt = 0;; attempt++) {
    const path = dir + "/" + uploadName(file.name, attempt ? "-" + crypto.randomUUID().slice(0, 6) : "");
    let offset = 0, rev = "";
    for (;;) {
      check();
      const end = Math.min(file.size, offset + CHUNK_SIZE), final = end === file.size;
      const chunk = file instanceof Blob
        ? new Uint8Array(await file.slice(offset, end).arrayBuffer())
        : file.bytes.subarray(offset, end);
      check();
      options.progress(path, offset, file.size);
      const version = final ? (rev ? rev + ":final" : "final") : rev;
      let response: unknown;
      try {
        response = await options.files("put", path, bytesToBase64(chunk), version, undefined, offset);
      } catch (e) {
        if (attempt >= 3 || !(e instanceof Error) || !/^(upload destination already exists|changed since you read it)$/.test(e.message)) throw e;
        break;
      }
      check();
      const next = (response as { rev?: unknown } | null)?.rev;
      if (typeof next !== "string" || !next || (next === "done") !== final) throw new Error(t("Upload was not confirmed."));
      if (final) return path;
      rev = next;
      offset = end;
    }
  }
}

/** A cancelled or replaced operation cannot advance, even after returning to the same workspace. */
export class Transfers {
  #active = new Map<string, symbol>();
  start(key: string, workspace: string, current: () => string) {
    const token = Symbol();
    this.#active.set(key, token);
    return {
      active: () => this.#active.get(key) === token && workspace === current(),
      finish: () => {
        if (this.#active.get(key) === token) this.#active.delete(key);
      },
    };
  }
  has(key: string): boolean {
    return this.#active.has(key);
  }
  cancel(): void {
    this.#active.clear();
  }
}

// Navigate the folder already read, or the verified recent files for links from chat.
export function artifactPaths(path: string, entries: FileEntry[] | undefined, recent: string[]) {
  const base = path.slice(0, path.lastIndexOf("/") + 1);
  const files = entries?.filter((e) => !e.dir && visibleName(e.name)).map((e) => base + e.name);
  return files?.includes(path) ? files : [...new Set(recent.filter((p) => locationOf("", p)?.segments.length && !p.endsWith("/")))];
}

export function artifactNeighbors(path: string, entries: FileEntry[] | undefined, recent: string[]) {
  const list = artifactPaths(path, entries, recent);
  const index = list.indexOf(path), total = list.length;
  if (index < 0 || total < 2) return;
  return { prev: list[(index + total - 1) % total], next: list[(index + 1) % total], at: index + 1, total };
}
