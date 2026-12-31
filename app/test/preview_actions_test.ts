import { assertEquals } from "../../test/assert.ts";
import { changeSummary } from "../src/preview.ts";
import { diffRows } from "../src/diff.ts";

Deno.test("change export preserves whitespace and long lines across preview pages", () => {
  const lines = Array.from({ length: 220 }, (_, i) => i === 219 ? "  " + "界".repeat(2400) : "" + i);
  const changes = diffRows(lines, new Set(lines.map((_, i) => i + 1)), new Map([[1, 1]]), ["old"]);
  const exported = changeSummary(changes).split("\n");
  assertEquals(exported.length, 221);
  assertEquals(exported[0], "- 1  old");
  assertEquals(exported.at(-1), "+ 220  " + lines.at(-1));
});

Deno.test("unavailable deleted text stays a summary in exports", () => {
  const changes = diffRows(["ok"], new Set(), new Map([[2, 3]]));
  assertEquals(changeSummary(changes), "@ 2  Lines removed here: 3");
});
