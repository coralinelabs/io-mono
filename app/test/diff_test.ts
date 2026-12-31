import { assert, assertEquals } from "../../test/assert.ts";
import { diffHTML, diffRows } from "../src/diff.ts";
import { lineChanges } from "../src/text.ts";

Deno.test("a reload can show exact replacements and old line numbers without changing the marked preview", () => {
  const old = ["same", "<old>", "removed", "anchor", "tail"], lines = ["same", "<new>", "anchor"];
  const all = new Map<number, number>();
  const { added, removed } = lineChanges(old, lines, all);
  assertEquals([...removed], [[2, 1], [4, 1]]);
  const changes = diffRows(lines, added, all, old);
  assertEquals(changes.map(({ kind, n, text }) => [kind, n, text]), [
    ["del", 2, "<old>"], ["del", 3, "removed"], ["add", 2, "<new>"], ["del", 5, "tail"],
  ]);
  const html = diffHTML(lines, changes, 0, 200);
  assert(html.includes("&lt;new&gt;") && html.includes("&lt;old&gt;") && html.includes("anchor"));
  assert(!html.includes("<old>") && !html.includes("<new>"));
  const stored = diffHTML(lines, diffRows(lines, added, removed), 0, 200);
  assert(!stored.includes("&lt;old&gt;") && stored.includes("Lines removed here: 1"));
});

Deno.test("consecutive deletions and changes beyond the preview remain reachable in bounded pages", () => {
  const lines = [...Array<string>(5100).fill("same"), "new"];
  const was = [...lines.slice(0, -1), ...Array.from({ length: 220 }, (_, i) => "old" + i)];
  const all = new Map<number, number>(), { added } = lineChanges(was, lines, all);
  const rows = diffRows(lines, added, all, was);
  assertEquals(rows.length, 221);
  assertEquals(rows[0].at, 5101);
  const first = diffHTML(lines, rows, 0, 200), last = diffHTML(lines, rows, 200, 200);
  assert(first.includes("old199") && !first.includes("old200") && !first.includes(">new<"));
  assert(last.includes("old200") && last.includes("old219") && last.includes(">new<"));
});
