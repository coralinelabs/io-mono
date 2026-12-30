import { type Directory, locationOf, visibleName } from "./files.ts";
import { t } from "./i18n.ts";
import type { Line, Turn } from "./model.ts";
import type { PaletteItem } from "./palette_search.ts";
import { sensitive } from "./sensitive.ts";
import { extOf } from "./text.ts";

export type LibraryFilter = "all" | "decisions" | "files" | "code" | "tables" | "media";

export interface LibraryEntry {
  /** A navigation target in this view. The pin key uses the stable log position instead of the view's row number. */
  id: string;
  key: string;
  title: string;
  kind: Exclude<LibraryFilter, "all"> | "turn" | "helper";
  at?: number;
  text: string;
  lowerTitle: string;
  lowerText: string;
  code: boolean;
  table: boolean;
}

export interface LibraryHit extends LibraryEntry {
  excerpt: string;
}

function fileKind(path: string): LibraryEntry["kind"] {
  const ext = extOf(path);
  if (/^(csv|tsv|xlsx?|ods|parquet)$/.test(ext)) return "tables";
  if (/^(png|jpe?g|webp|avif|gif|bmp|ico|tiff?|heic|svg|mp[34]|m4a|mov|mkv|webm|wav|flac|ogg|aac)$/.test(ext)) return "media";
  if (/^(html?|xml|css|scss|[cm]?[jt]sx?|py|sh|bash|zsh|jsonc?|sql|go|rs|rb|java|kt|swift|c|cpp|h|hpp|cs|php|lua|ya?ml|toml|vue|svelte)$/.test(ext)) return "code";
  return "files";
}

const compact = (s: string) => s.trim().replace(/\s+/g, " ");

/** A snapshot of the verified conversation and files already seen by this tab.
 * Cards contribute only their category, author and time. In particular
 * never index a script, its output, a secret's purpose or a model configuration. */
export function libraryIndex(
  turns: readonly Turn[], pages: ReadonlyMap<string, Directory>, decisions: readonly PaletteItem[],
  lead: string, previews: ReadonlyMap<string, string>,
): LibraryEntry[] {
  const entries: LibraryEntry[] = [], paths = new Set<string>(), pending = new Set<string>();
  function add(id: string, key: string, title: string, source: string, kind: LibraryEntry["kind"], at?: number) {
    if (!id.startsWith("file:") && (sensitive(title) || sensitive(source))) return;
    const text = compact(source);
    const code = kind === "code" || /^[ \t]*(?:`{3,}|~{3,})/m.test(source);
    const table = kind === "tables" || /^[ \t]*(?:\|[ \t]*)?:?-+:?[ \t]*\|[ \t]*:?-+/m.test(source);
    if (kind === "turn" || kind === "helper") {
      if (!text) return;
      if (code) kind = "code";
      else if (table) kind = "tables";
    }
    entries.push({ id, key, kind, at, title, text, lowerText: text.toLowerCase(), lowerTitle: title.toLowerCase(), code, table });
  }

  function file(path: string, at?: number) {
    if (paths.has(path) || path.endsWith("/") || sensitive(path)) return;
    const name = locationOf("", path)?.segments.at(-1);
    if (!name) return;
    paths.add(path);
    const preview = previews.get(path);
    const text = preview && !sensitive(preview) ? path + " · " + preview : path;
    add("file:" + path, "file:" + path, name, text, fileKind(path), at);
  }

  for (const item of decisions) {
    if (!item.id.startsWith("decision:")) continue;
    pending.add(item.id);
    add(item.id, item.id, item.label, item.detail ?? "", "decisions");
  }
  const agent = (name: string) => name === "lead" ? lead : t("The agent {agent}", { agent: name });
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i], id = "turn:" + turn.n, key = "turn:" + turn.first.seq;
    const message = ({ by, text, at }: Line) => {
      const title = by.kind === "you" ? t("You") : by.kind === "agent" ? agent(by.name)
        : by.kind === "guest" ? t("{name} (guest)", { name: by.agent }) : t("Your workspace");
      add(id, key, title, text, by.kind === "agent" && by.name !== "lead" ? "helper" : "turn", at);
    };
    for (let j = turn.items.length - 1; j >= 0; j--) {
      const item = turn.items[j];
      if (item.kind === "say") message(item.line);
      if (item.kind === "card" || item.kind === "ask") {
        // A closed decision is read in its original turn. Keep a pin valid as
        // a pending request settles, without leaving a stale action behind.
        const decision = "decision:" + (item.kind === "card" ? item.req.hash : item.ask.hash);
        if (pending.has(decision)) continue;
        if (item.kind === "card") {
          const by = item.req.by;
          add(id, decision, t("Script request"), by.kind === "agent" ? agent(by.name) : t("Your workspace"), "decisions", item.req.at);
        } else {
          const title = item.ask.secret ? t("Secret request") : item.ask.model ? t("Model change") : t("Question");
          add(id, decision, title, agent(item.ask.by), "decisions", item.ask.at);
        }
      }
    }
    if (turn.you) message(turn.you);
    for (let j = turn.steps.length - 1; j >= 0; j--) {
      const step = turn.steps[j];
      add(id, key, agent(step.agent), step.text, step.agent === "lead" ? "turn" : "helper", step.at);
      if (step.path) file(step.path, step.at);
    }
  }
  for (const path of previews.keys()) file(path);
  for (const [folder, page] of pages) {
    if (folder.endsWith("/") || !locationOf("", folder)) continue;
    for (const entry of page.entries) if (!entry.dir && visibleName(entry.name)) file(folder + "/" + entry.name);
  }
  return entries;
}

function excerpt(entry: LibraryEntry, terms: string[]): string {
  const match = terms.find((term) => entry.lowerText.includes(term));
  const start = match ? Math.max(0, entry.lowerText.indexOf(match) - 42) : 0;
  const end = start + Math.max(160, 42 + (match?.length ?? 0));
  let sample = entry.text.slice(start, end).toWellFormed().trim();
  // Keep snippets legible without rendering Markdown or changing searchable text.
  if (entry.kind !== "code" && (!entry.id.startsWith("file:") || /\.md$/i.test(entry.title))) {
    const clean = sample.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/(^| )#{1,6} /g, "$1");
    if (terms.every((term) => !sample.toLowerCase().includes(term) || clean.toLowerCase().includes(term))) sample = clean;
  }
  return (start ? "…" : "") + sample + (end < entry.text.length ? "…" : "");
}

function included(entry: LibraryEntry, filter: LibraryFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "files": return entry.id.startsWith("file:");
    case "code": return entry.code;
    case "tables": return entry.table;
    default: return entry.kind === filter;
  }
}

/** Prefer exact filenames and phrases. A matching step, code block or helper
 * reply leads to the same turn, so retain just its best matching passage. */
export function searchLibrary(index: readonly LibraryEntry[], query: string, filter: LibraryFilter): LibraryHit[] {
  const phrase = compact(query).toLowerCase(), terms = phrase ? phrase.split(" ") : [];
  const matches = new Map<string, { entry: LibraryEntry; rank: number }>();
  for (const entry of index) {
    if (!included(entry, filter)) continue;
    const { lowerTitle: title, lowerText: text } = entry;
    if (!terms.every((term) => title.includes(term) || text.includes(term))) continue;
    const rank = !phrase || title === phrase ? 0 : title.startsWith(phrase) ? 1 :
      title.includes(phrase) || text.includes(phrase) ? 2 : 3;
    if ((matches.get(entry.key)?.rank ?? Infinity) > rank) matches.set(entry.key, { entry, rank });
  }
  return [...matches.values()].sort((a, b) => a.rank - b.rank)
    .map(({ entry }) => ({ ...entry, excerpt: excerpt(entry, terms) }));
}
