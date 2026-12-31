import { assert, assertEquals } from "../../test/assert.ts";
import { columnStats, csvFilter, spreadsheetCSV } from "../src/tables.ts";
import { csvRows } from "../src/text.ts";

Deno.test("CSV column statistics describe just the supplied rows, ignoring blanks and missing fields", () => {
  const rows = [["A", " -2.5 "], ["B", "1e1"], ["A", "1e1"], ["B", "\t"], ["B"], ["C", "+.5"]];
  assertEquals(columnStats(rows, 0), { distinct: 3, empty: 0, range: undefined });
  assertEquals(columnStats(rows, 1), {
    distinct: 3, empty: 2, range: { minimum: -2.5, average: 4.5, maximum: 10 },
  });
  assertEquals(columnStats(rows.slice(0, 2), 1).range?.average, 3.75);
  assertEquals(columnStats(rows, 2), { distinct: 0, empty: 6, range: undefined });
  assertEquals(columnStats([], 0), { distinct: 0, empty: 0, range: undefined });
});

Deno.test("CSV numeric statistics avoid mixed text, ambiguous punctuation, nondecimal and imprecise IDs", () => {
  for (const value of ["note", "1,200", "0xff", "0b11", "NaN", "Infinity", "1e999", "9007199254740993"]) {
    assertEquals(columnStats([["1"], [value]], 0).range, undefined);
  }
  assertEquals(columnStats([["0"], ["0"]], 0).range, { minimum: 0, average: 0, maximum: 0 });
});

Deno.test("CSV export preserves visible order, empty headers, quoted CRLF, separators, Unicode and leading zeros", () => {
  const head = ["", "Color", "Notes"];
  const rows = [["007", "蓝色,海", 'one "two"\r\nthree'], ["001", "синий", "  spaces  "], ["", "", ""]];
  const csv = spreadsheetCSV(head, rows);
  assert(csv.endsWith("\r\n"));
  assertEquals(csvRows(csv)?.map((r) => r.cells), [head, ...rows]);
  assertEquals(rows[0][2], 'one "two"\r\nthree');
});

Deno.test("CSV exports protect formula-like headers and fields, preserving signed decimal numbers", () => {
  const cells = ["=2+2", " +2+2", "@A1", "-5+1", "\t=1", "\r\n+SUM(A1)", "\ufeff@foo", "\u200b＝1", "－A1"];
  const numbers = ["-42.25", "+3e-2", "-.5", "0"];
  const result = csvRows(spreadsheetCSV(["=A", "B"], [cells, numbers]))!;
  assertEquals(result[0].cells, ["'=A", "B"]);
  assertEquals(result[1].cells, cells.map((s) => "'" + s));
  assertEquals(result[2].cells, numbers);
  assertEquals(cells[0], "=2+2");
});

Deno.test("CSV narrowing leaves matching rows in place and detaches only unmatched records and their deletion marks", () => {
  const removed: string[] = [], replaced: string[][] = [];
  const node = (id: string) => ({ id, remove: () => removed.push(id) });
  const a = { search: "sea blue", nodes: [node("before a"), node("a")] };
  const b = { search: "sea", nodes: [node("before b"), node("b")] };
  const rows = [a, b];
  const filter = csvFilter(rows, [node("end")], {
    replaceChildren: (...nodes) => replaced.push(nodes.map((n) => n.id)),
  });
  assert(filter(rows, "") === rows);
  assertEquals(removed, []);
  assertEquals(filter(rows, "sea").map((r) => r.search), ["sea blue", "sea"]);
  assertEquals(removed, ["end"]);
  const narrowed = filter(rows, "sea b");
  assert(narrowed.length === 1 && narrowed[0] === a);
  assert(filter(rows, "sea b") === narrowed);
  assertEquals(removed, ["end", "before b", "b"]);
  assertEquals(replaced, []);

  // Sorting and widening must each restore the correct DOM and export order.
  const reversed = [b, a];
  assertEquals(filter(reversed, "sea b").map((r) => r.search), ["sea blue"]);
  assertEquals(filter(reversed, "sea").map((r) => r.search), ["sea", "sea blue"]);
  assert(filter(reversed, "") === reversed);
  assert(filter(rows, "") === rows);
  assertEquals(replaced, [
    ["before a", "a"],
    ["before b", "b", "before a", "a"],
    ["before b", "b", "before a", "a", "end"],
    ["before a", "a", "before b", "b", "end"],
  ]);
});
