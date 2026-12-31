import { assert, assertEquals } from "../../test/assert.ts";
import { Chat, Roster } from "../../src/core/log.ts";
import type { Directory } from "../src/files.ts";
import { Conversation, type Turn } from "../src/model.ts";
import { type PaletteItem, pendingDecisions, searchPalette, stepPalette } from "../src/palette_search.ts";

function turn(n: number, text: string, paths: string[] = []): Turn {
  const at = { seq: n, at: n };
  return {
    n, first: at, last: at, you: { ...at, text, by: { kind: "you", device: "this" } }, items: [],
    steps: paths.map((path) => ({ ...at, agent: "lead", text: "internal", path })),
  };
}
const ids = (items: PaletteItem[]) => items.map((item) => item.id);

Deno.test("the palette wraps selection and handles empty or newly filtered groups", () => {
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) assertEquals(stepPalette(0, 0, key), -1);
  assertEquals(stepPalette(-1, 3, "ArrowDown"), 0);
  assertEquals(stepPalette(0, 3, "ArrowUp"), 2);
  assertEquals(stepPalette(2, 3, "ArrowDown"), 0);
  assertEquals(stepPalette(2, 3, "ArrowUp"), 1);
  assertEquals(stepPalette(1, 3, "Home"), 0);
  assertEquals(stepPalette(1, 3, "End"), 2);
  assertEquals(stepPalette(1, 3, "Tab"), 1);
});

Deno.test("empty palette prioritizes decisions and leaves chat and file contents off screen", () => {
  const commands = [
    { group: "Views", id: "find", label: "Find in chat" },
    { group: "Views", id: "chat", label: "Chat" },
  ];
  const decisions = [{ group: "Decisions", id: "decision:a", label: "Review script" }];
  const search = (q: string) => ids(searchPalette(q, commands, [turn(1, "chat", ["/work/chat.txt"])], new Map(), decisions));
  assertEquals(search("  "), ["decision:a", "find", "chat"]);
  assertEquals(search("CHAT"), ["chat", "find", "file:/work/chat.txt", "turn:1"]);
  assertEquals(search("views chat"), ["find", "chat"]);
  assertEquals(search("decisions"), ["decision:a"]);
  assertEquals(search("["), []);
});

Deno.test("the palette groups one result per turn, newest first on ties, including late matches and localized text", () => {
  const turns = [turn(1, "шум Моря"), turn(2, "Шум моря"), turn(3, "介绍")];
  const line = { ...turns[2].last, by: { kind: "agent", name: "lead" } as const };
  turns[2].items.push(
    { kind: "say", line: { ...line, text: "水".repeat(400) + "  清澈 \n 的 湖泊" } },
    { kind: "say", line: { ...line, text: "湖泊" } },
  );
  const search = (q: string) => searchPalette(q, [], turns, new Map(), [], "Cora");
  assertEquals(ids(search(" моРя \t ШУМ ")), ["turn:2", "turn:1"]);
  const [match] = search("  清澈 湖泊");
  assertEquals(match.id, "turn:3");
  assertEquals(match.detail, "Cora");
  assert(match.label.startsWith("…") && match.label.length < 110 && match.label.includes("清澈 的 湖泊"));
  assertEquals(search("湖泊").map((item) => item.label), ["湖泊"]);
});

Deno.test("file hits are local to listed folders and recorded paths, safe, deduplicated and capped by relevance", () => {
  const pages = new Map<string, Directory>();
  const names = ["Brief.md", "Brief.txt", "Brief.dir", "bad/Brief.md", ".Brief.md"];
  const page = { entries: names.map((name) => ({ name, dir: name.endsWith(".dir"), size: 1 })), truncated: false };
  pages.set("/shared/Field guide", page);
  pages.set("/work/../private", page);
  const turns = [turn(4, "notes", [
    "/work/Field guide/Brief.md", "/work/Brief/", "/etc/Brief", "/work/.hidden/Brief", "/shared/Field guide/Brief.md",
  ])];
  const search = (q: string) => ids(searchPalette(q, [], turns, pages, []));
  assertEquals(search("brief guide"), [
    "file:/shared/Field guide/Brief.md", "file:/work/Field guide/Brief.md", "file:/shared/Field guide/Brief.txt",
  ]);
  assertEquals(search("BrIEf.MD shared"), ["file:/shared/Field guide/Brief.md"]);
  assertEquals(search("internal"), []);
  pages.clear();
  assertEquals(searchPalette("brief", [], [], pages, []), []);
  const many = Array.from({ length: 5000 }, (_, i) => ({ name: "some-brief" + i, dir: false, size: 1 }));
  many.push({ name: "brief", dir: false, size: 1 });
  pages.set("/work", { entries: many, truncated: false });
  const hits = ids(searchPalette("brief", [], [], pages, []));
  assertEquals(hits.length, 12);
  assertEquals(hits[0], "file:/work/brief");
});

Deno.test("only live pending cards have jumps, and scripts, secret metadata and handoff codes never become results", () => {
  const conversation = new Conversation(), chat = new Chat("origin"), roster = new Roster("box", "origin");
  const at = { logs: { chat, roster }, now: 10, confirmed: -1 };
  const current = turn(1, "io-connect1.private", ["/work/io-let5.private"]);
  const req = { seq: 2, at: 1, hash: "run", command: "private", by: { kind: "agent", name: "lead" } } as const;
  current.items.push(
    { kind: "card", req }, { kind: "card", req: { ...req, hash: "stopped", stopped: true } },
    { kind: "say", line: { ...current.last, text: "#pair=private", by: req.by } },
  );
  conversation.turns.push(current);
  chat.asks.set("secret", { seq: 1, at: 0, hash: "secret", by: "helper", secret: { name: "PRIVATE", purpose: "private" } });
  chat.asks.set("model", { seq: 3, at: 2, hash: "model", by: "lead", model: { to: "private" } });
  chat.asks.set("old", { seq: 4, at: 3, hash: "old", by: "old", end: { how: "answered", seq: 5, picked: [], device: "this" } });
  assertEquals(pendingDecisions(conversation, undefined), []);
  const pending = pendingDecisions(conversation, at, "Cora");
  assertEquals(ids(pending), ["decision:secret", "decision:run", "decision:model"]);
  assert(!JSON.stringify(pending).toLowerCase().includes("private"));
  assertEquals(searchPalette("private", [], conversation.turns, new Map(), pending), []);
  chat.asks.get("secret")!.end = { how: "stopped", seq: 6 };
  assertEquals(ids(pendingDecisions(conversation, at)), ["decision:run", "decision:model"]);
});
