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
    if (left < 0 || stem.length + c.length + ext.length + suffix.length > 120) break;
    stem += c;
  }
  return stem + suffix + ext;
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
