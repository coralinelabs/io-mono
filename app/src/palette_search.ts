import { type Directory, locationOf, visibleName } from "./files.ts";
import { t } from "./i18n.ts";
import { asking, type Conversation, type Line, type Logs, type Turn, windows } from "./model.ts";
import { sensitive } from "./sensitive.ts";
import { hhmm } from "./text.ts";

export interface PaletteItem {
  id: string;
  group: string;
  label: string;
  detail?: string;
  shortcut?: string;
}

export function stepPalette(index: number, count: number, key: string): number {
  if (!count) return -1;
  switch (key) {
    case "Home": return 0;
    case "End": return count - 1;
    case "ArrowDown": return (index + 1) % count;
    case "ArrowUp": return index <= 0 ? count - 1 : index - 1;
    default: return index;
  }
}

function sender(by: Line["by"], lead: string): string {
  if (by.kind === "you") return t("You");
  if (by.kind === "agent") return by.name === "lead" ? lead : t("The agent {agent}", { agent: by.name });
  if (by.kind === "guest") return t("{name} (guest)", { name: by.agent });
  return t("Your workspace");
}

// Use exactly the same eligibility as the Island. A result navigates to a card.
// Neither script contents nor questions, secret names or model configuration enter the palette.
export function pendingDecisions(
  conversation: Conversation, at: { logs: Logs; now: number; confirmed: number } | undefined, lead = t("Your workspace"),
): PaletteItem[] {
  if (!at) return [];
  const { logs, now, confirmed } = at;
  const scripts = conversation.pending(logs, now, windows(logs, now, confirmed));
  const pending = [
    ...scripts.map(({ hash, seq, at, by, sudo }) => ({ hash, seq, at, by, label: sudo ? t("Review script (sudo)") : t("Review script") })),
    ...asking(logs.chat).map((a) => ({
      hash: a.hash, seq: a.seq, at: a.at, by: { kind: "agent", name: a.by } as const,
      label: a.secret ? t("Review secret request") : a.model ? t("Review model change") : t("Review question"),
    })),
  ];
  return pending.sort((a, b) => a.seq - b.seq).map(({ hash, label, by, at }) => ({
    id: "decision:" + hash, group: t("Decisions"), label, detail: sender(by, lead) + " · " + hhmm(at),
  }));
}

// Exact names come before prefixes, fragments and matches that need the folder or author.
// Keep only the best few in each group, breaking ties by insertion order (newest turn first).
const limit = 12;
type Hit = { item: PaletteItem; rank: number };
function add(group: Hit[], item: PaletteItem, rank: number): void {
  if (group.length === limit && group[limit - 1].rank <= rank) return;
  let at = group.length;
  while (at && group[at - 1].rank > rank) at--;
  group.splice(at, 0, { item, rank });
  if (group.length > limit) group.pop();
}

function excerpt(text: string, match: number): string {
  const start = Math.max(0, match - 26), end = start + 100;
  return (start ? "…" : "") + text.slice(start, end).toWellFormed().trim() + (end < text.length ? "…" : "");
}

/** Search just this conversation and already listed folders, without requesting file contents
 * or keeping an index across workspace switches, sign-outs or history resets. */
export function searchPalette(
  query: string, commands: readonly PaletteItem[], turns: readonly Turn[], pages: ReadonlyMap<string, Directory>,
  decisions: readonly PaletteItem[], lead = t("Your workspace"),
): PaletteItem[] {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!phrase) return [...decisions.slice(0, limit), ...commands];
  const terms = phrase.split(" ");
  const rank = (label: string, detail: string) => {
    if (label === phrase) return 0;
    if (label.startsWith(phrase)) return 1;
    if (label.includes(phrase)) return 2;
    if (terms.every((term) => label.includes(term))) return 3;
    return terms.every((term) => label.includes(term) || detail.includes(term)) ? 4 : -1;
  };
  function actions(items: readonly PaletteItem[]) {
    const hits: Hit[] = [];
    for (const item of items) {
      const score = rank(item.label.toLowerCase(), (item.group + " " + (item.detail ?? "")).toLowerCase());
      if (score >= 0) add(hits, item, score);
    }
    return hits;
  }

  const files: Hit[] = [], messages: Hit[] = [];
  const fileGroup = t("Files"), chatGroup = t("Your conversation");
  function file(path: string, label: string) {
    const score = rank(label.toLowerCase(), path.toLowerCase());
    if (score < 0 || files.some(({ item }) => item.id === "file:" + path) || sensitive(path)) return;
    add(files, { id: "file:" + path, group: fileGroup, label, detail: path.slice(0, path.lastIndexOf("/")) }, score);
  }

  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    // A turn is one destination even if several replies match it.
    let best: Hit | undefined;
    const consider = (line: Line) => {
      const body = line.text.trim().replace(/\s+/g, " "), lower = body.toLowerCase();
      const detail = sender(line.by, lead);
      const score = rank(lower, detail.toLowerCase());
      if (score < 0 || (best && best.rank <= score) || !body || sensitive(line.text)) return;
      const match = terms.find((term) => lower.includes(term));
      const label = excerpt(body, match ? lower.indexOf(match) : 0);
      best = { rank: score, item: { id: "turn:" + turn.n, group: chatGroup, label, detail } };
    };
    if (turn.you) consider(turn.you);
    for (const item of turn.items) if (item.kind === "say") consider(item.line);
    if (best) add(messages, best.item, best.rank);
    for (let j = turn.steps.length - 1; j >= 0; j--) {
      const path = turn.steps[j].path;
      if (!path || path.endsWith("/")) continue;
      const label = locationOf("", path)?.segments.at(-1);
      if (label) file(path, label);
    }
  }
  for (const [folder, page] of pages) {
    if (!locationOf("", folder) || folder.endsWith("/")) continue;
    for (const entry of page.entries) {
      if (!entry.dir && visibleName(entry.name)) file(folder + "/" + entry.name, entry.name);
    }
  }
  return [...actions(decisions), ...actions(commands), ...files, ...messages].map((hit) => hit.item);
}
