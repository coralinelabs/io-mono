import { assert, assertEquals } from "../../test/assert.ts";
import type { Directory } from "../src/files.ts";
import { libraryIndex, searchLibrary } from "../src/library_search.ts";
import type { Turn } from "../src/model.ts";

function turn(n: number, text: string): Turn {
  const first = { seq: n * 10, at: n * 100 };
  return { n, first, last: first, you: { ...first, by: { kind: "you", device: "here" }, text }, items: [], steps: [] };
}

const ids = (list: { id: string }[]) => list.map((item) => item.id);

Deno.test("library matches replies, code, helper output and steps with a single stable bookmark per turn", () => {
  const entry = turn(3, "Посмотри на озеро");
  entry.items.push({ kind: "say", line: {
    by: { kind: "agent", name: "read" }, at: 405, seq: 31, text: "湖".repeat(320) + " 海星  [sample] <b>🪸</b>",
  } }, { kind: "say", line: {
    by: { kind: "agent", name: "lead" }, at: 410, seq: 32, text: "Tide\n```ts\nconst span = 9\n```",
  } });
  entry.steps.push({ seq: 33, at: 420, text: "Measuring tide", agent: "atlas" });
  const index = libraryIndex([entry], new Map(), [], "Cora", new Map());
  const [helper] = searchLibrary(index, "READ 海星 [sample]", "all");
  assertEquals(helper.kind, "helper");
  assertEquals(helper.at, 405);
  assert(helper.excerpt.startsWith("…") && helper.excerpt.includes("海星 [sample] <b>🪸</b>"));
  const [step] = searchLibrary(index, "atlas measuring", "all");
  assertEquals(step.kind, "helper");
  assertEquals(step.key, "turn:30");
  assertEquals(searchLibrary(index, "озЕРО", "all")[0].key, step.key);
  assertEquals(searchLibrary(index, "span\t= 9", "code")[0].key, step.key);
  assertEquals(ids(searchLibrary(index, "tide", "all")), ["turn:3"]);
  assertEquals(searchLibrary(index, "atlas", "code"), []);
  entry.n = 5;
  const reloaded = libraryIndex([entry], new Map(), [], "Cora", new Map());
  assertEquals(searchLibrary(reloaded, "", "all")[0].key, helper.key);
  assertEquals(ids(searchLibrary(reloaded, "", "all")), ["turn:5"]);
});

Deno.test("library combines snapshots, activity and directory entries, deduplicating paths across source types", () => {
  const entry = turn(1, "Tides\n| day | height |\n| --- | --- |\n| Mon | 2.4 |");
  entry.steps.push({ at: 102, seq: 11, agent: "lead", text: "Plotted", path: "/work/Sea.SVG" });
  const names = ["Sea.SVG", "tide.ts", "two.csv", "nested", "bad/path", ".hidden.txt"];
  const pages = new Map<string, Directory>([["/work", {
    entries: names.map((name) => ({ name, dir: name === "nested", size: 8 })), truncated: false,
  }]]);
  const previews = new Map([["/work/tide.ts", "let plot = 'Bass Rock';"], ["/shared/Plot.md", "Seals at Bass Rock"]]);
  const index = libraryIndex([entry], pages, [], "Cora", previews);
  assertEquals(ids(searchLibrary(index, "", "media")), ["file:/work/Sea.SVG"]);
  assertEquals(ids(searchLibrary(index, "BASS   ROCK", "files")), ["file:/work/tide.ts", "file:/shared/Plot.md"]);
  assertEquals(ids(searchLibrary(index, "tide.ts plot", "code")), ["file:/work/tide.ts"]);
  assertEquals(ids(searchLibrary(index, "", "tables")), ["turn:1", "file:/work/two.csv"]);
  assertEquals(searchLibrary(index, "", "files").length, 4);
  assertEquals(searchLibrary(index, "shared", "all")[0].title, "Plot.md");
  assertEquals(searchLibrary(libraryIndex([], new Map(), [], "", new Map()), "tide", "all"), []);
});

Deno.test("library indexes only safe decision metadata and excludes private paths and handoffs", () => {
  const entry = turn(1, "io-connect1.opaque");
  entry.items.push(
    { kind: "card", req: { hash: "request", at: 5, seq: 1, command: "opaque", by: { kind: "agent", name: "lead" } } },
    { kind: "ask", ask: { hash: "secret", at: 2, seq: 2, by: "lead", secret: { name: "opaque", purpose: "opaque" } } },
  );
  entry.steps.push({ seq: 3, at: 3, agent: "helper", text: "#pair=opaque", path: "/work/../opaque" });
  const decisions = [{ id: "decision:request", group: "Decisions", label: "Review script", detail: "Cora" }];
  const previews = new Map([
    ["/work/report.txt", "io-let5.opaque"], ["/etc/opaque", "opaque"], ["/shared/.opaque", "opaque"],
  ]);
  const index = libraryIndex([entry], new Map(), decisions, "Cora", previews);
  assert(!JSON.stringify(index).includes("opaque"));
  const pending = searchLibrary(index, "script", "decisions");
  assertEquals(ids(pending), ["decision:request"]);
  assertEquals(ids(searchLibrary(index, "Secret request", "decisions")), ["turn:1"]);
  const settled = libraryIndex([entry], new Map(), [], "Cora", new Map());
  const past = searchLibrary(settled, "script Cora", "decisions");
  assertEquals(ids(past), ["turn:1"]);
  assertEquals(past[0].at, 5);
  assertEquals(past[0].key, pending[0].key);
  assert(!JSON.stringify(settled).includes("opaque"));
  assertEquals(ids(searchLibrary(index, "", "files")), ["file:/work/report.txt"]);
});

Deno.test("library never truncates long result lists and ranks exact names before substring hits", () => {
  const entries = Array.from({ length: 512 }, (_, i) => ({ name: "draft" + i, size: 0, dir: false }));
  entries.push({ name: "draft", size: 0, dir: false });
  const index = libraryIndex([], new Map([["/work", { entries, truncated: false }]]), [], "Cora", new Map());
  const hits = searchLibrary(index, "draft", "files");
  assertEquals(hits.length, entries.length);
  assertEquals(hits[0].title, "draft");
});

Deno.test("the library locates late matches in a long Markdown preview with an indented fence", () => {
  const text = " ".repeat(64_000) + "Intro\n\n  ```ts\n" + "x".repeat(40_000) + " final_value()\n  ```";
  const index = libraryIndex([], new Map(), [], "Cora", new Map([["/work/book.md", text]]));
  const hits = searchLibrary(index, "final_value()", "code");
  assertEquals(ids(hits), ["file:/work/book.md"]);
  assert(hits[0].excerpt.includes("final_value()") && hits[0].excerpt.length < 165);
  assertEquals(searchLibrary(index, "", "tables"), []);
});
