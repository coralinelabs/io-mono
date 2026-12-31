import { assert, assertEquals } from "../../test/assert.ts";
import { diffHTML, diffRows } from "../src/diff.ts";
import { diffView } from "../src/diff_view.ts";
import { lineChanges } from "../src/text.ts";

function compare(before: string[], after: string[], savedMarksOnly = false) {
  const removed = new Map<number, number>(), { added } = lineChanges(before, after, removed);
  return diffRows(after, added, removed, savedMarksOnly ? undefined : before);
}

Deno.test("split comparison pairs replacements, separates distant edits, and keeps actual line numbers", () => {
  const before = ["head", "<A>", "<B>", "anchor", "untouched", "tail"];
  const after = ["head", "<C>", "anchor", "untouched", "tail", "finally"];
  const page = diffHTML(after, compare(before, after), 0, 200, true);
  const pairs = page.split('<div class="diff-pair chg"');
  assertEquals(pairs.length, 4);
  assert(pairs[1].includes("&lt;A&gt;") && pairs[1].includes("&lt;C&gt;"));
  assert(pairs[2].includes("&lt;B&gt;") && pairs[2].includes("diff-blank"));
  assert(pairs[2].includes(">4</i>") && pairs[2].includes(">3</i>"));
  assert(pairs[3].includes("Added line 6") && !pairs[3].includes("Removed line"));
  assert(!page.includes("<A>") && !page.includes("<C>"));
  assertEquals(page.match(/role="columnheader"/g)?.length, 2);
  assertEquals(page.match(/>anchor</g)?.length, 2);
});

Deno.test("split context stops at other edits, including deletions crossing the page boundary", () => {
  const before = ["head", ...Array.from({ length: 225 }, (_, i) => "old-" + i), "end", "tail"];
  const after = ["head", "new", "end", "tail"];
  const changes = compare(before, after);
  const first = diffHTML(after, changes, 0, 200, true);
  const last = diffHTML(after, changes, 200, 200, true);
  assertEquals(first.match(/Removed line /g)?.length, 200);
  assert(!first.includes(">new<") && !first.includes("old-200") && !first.includes(">end<"));
  assertEquals(last.match(/Removed line /g)?.length, 25);
  assert(last.includes("old-200") && last.includes(">new<") && last.includes(">227</i>"));
  assertEquals(last.match(/>end</g)?.length, 2);
  assertEquals(diffHTML(after, changes, 400, 200, true), "");
});

Deno.test("split marks keep counts private to their hunk and never reconstruct an absent prior version", () => {
  const before = ["secret old line", "also absent", "anchor", "final"];
  const after = ["current", "anchor", "final"];
  const changes = compare(before, after, true);
  const page = diffHTML(after, changes, 0, 200, true);
  assert(!page.includes("secret") && !page.includes("also absent"));
  assert(page.includes("Lines removed here: 2") && page.includes("Added line 1"));
  assert(page.includes(">3</i>") && page.includes(">4</i>"));
  assert(!page.includes("Removed line 1"));
});

Deno.test("switching layout retains page boundaries while seeking a late edit and limits huge source lines", () => {
  const lines = Array.from({ length: 205 }, (_, i) => i === 204 ? "z".repeat(9700) : "line-" + i);
  const split: { dataset: { diff: string }; onclick?: () => void } = { dataset: { diff: "split" } };
  const view = {
    innerHTML: "",
    scrollTo() {},
    querySelector() { return null; },
    querySelectorAll(selector: string) {
      return selector === "[data-diff]" ? [split] : [];
    },
  };
  const shown = diffView(view as unknown as HTMLElement, lines, compare([], lines));
  shown.seek(204);
  shown.show();
  assert(view.innerHTML.includes("201–205 / 205") && !view.innerHTML.includes("diff-split"));
  split.onclick!();
  assert(view.innerHTML.includes("201–205 / 205") && view.innerHTML.includes("diff-split"));
  assert(!view.innerHTML.includes("line-199") && view.innerHTML.includes("line-200"));
  assert(view.innerHTML.includes("7700 more characters") && !view.innerHTML.includes("z".repeat(2001)));
});
