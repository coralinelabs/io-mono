// Search only what was already shown this session. The history never reads
// files, persists their contents or holds on to a previous workspace's text.
import { containsPath, type Directory, locationOf } from "./files.ts";
import { sensitive } from "./sensitive.ts";

const FILE_LIMIT = 64 * 1024, TOTAL_LIMIT = 512 * 1024, COUNT_LIMIT = 24;
const privatePath = /(?:^|[./_-])(?:secrets?|credentials?|passwords?|tokens?|id_(?:rsa|ed25519)|pem|p12|pfx|key|env)(?:$|[./_-])/i;
const privateText = /-----BEGIN [ A-Z0-9-]{0,40}PRIVATE KEY-----|\bBearer\s+\S+|(?:password|secret|token|api[_-]?key|authorization)["']?\s*[:=]\s*\S/i;

export class PreviewHistory {
  #entries = new Map<string, string>();
  #sizes = new Map<string, number>();

  get entries(): ReadonlyMap<string, string> {
    return this.#entries;
  }

  clear(): void {
    this.#entries.clear();
    this.#sizes.clear();
  }

  invalidate(path: string): void {
    const base = path.replace(/\/+$/, "");
    for (const key of this.#entries.keys()) {
      if (containsPath(base, key)) {
        this.#entries.delete(key);
        this.#sizes.delete(key);
      }
    }
  }

  remember(path: string, text: string): void {
    this.invalidate(path);
    if (!text || text.length > FILE_LIMIT || path.length > 4096 || path.endsWith("/") || !locationOf("", path)?.segments.length ||
      privatePath.test(path) || /\.(?:svg|pdf|zip|png|jpg|jpeg|gif|webp|avif|ico|mp[34]|wav|bin)$/i.test(path) ||
      /(?![\t\n\r])[\p{Cc}\ufffd]/u.test(text) || privateText.test(text) || sensitive(path) || sensitive(text)) return;
    const size = new TextEncoder().encode(text).byteLength;
    if (size > FILE_LIMIT) return;
    let total = size;
    for (const bytes of this.#sizes.values()) total += bytes;
    for (const [key, bytes] of this.#sizes) {
      if (this.#entries.size < COUNT_LIMIT && total <= TOTAL_LIMIT) break;
      this.#entries.delete(key);
      this.#sizes.delete(key);
      total -= bytes;
    }
    this.#entries.set(path, text);
    this.#sizes.set(path, size);
  }

  reconcile(folder: string, page: Directory): void {
    // A partial listing cannot tell us whether a file is missing.
    for (const [path, size] of this.#sizes) {
      if (!containsPath(folder, path)) continue;
      const suffix = path.slice(folder.length + 1), [name] = suffix.split("/", 1);
      const listed = page.entries.find((entry) => entry.name === name);
      if (!listed) {
        if (!page.nextOffset && !page.truncated) this.invalidate(path);
      } else if (suffix.includes("/") ? !listed.dir : listed.dir || listed.size !== size) this.invalidate(path);
    }
  }
}
