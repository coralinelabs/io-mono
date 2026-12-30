import { assertEquals } from "../../test/assert.ts";
import { artifactNeighbors, artifactPaths } from "../src/files.ts";
import type { Turn } from "../src/model.ts";
import { recentSteps } from "../src/preview.ts";

Deno.test("artifact navigation wraps in a listed folder, excluding directories and invalid names", () => {
  const files = ["a", "b", "../outside", "dir"].map((name) => ({ name, dir: name === "dir", size: 24 }));
  assertEquals(artifactNeighbors("/work/a", files, []), { prev: "/work/b", next: "/work/b", at: 1, total: 2 });
  assertEquals(artifactNeighbors("/work/a", undefined, ["/work/a", "/etc/x"]), undefined);
});

Deno.test("activity orders queued work by entry sequence without mutating the fold", () => {
  const turn = (ids: number[]): Turn => ({
    n: 0, steps: ids.map((seq) => ({ seq, at: 0, text: "", agent: "lead" })),
    items: [], first: { seq: 0, at: 0 }, last: { seq: 9, at: 0 },
  });
  const turns = [turn([0, 4, 7]), turn([2, 5])];
  assertEquals(recentSteps(turns, 3).map((s) => s.seq), [7, 5, 4]);
  assertEquals(turns[0].steps.map((s) => s.seq), [0, 4, 7]);
});

Deno.test("a preview launched from chat keeps recent file order until its folder is read", () => {
  const recent = ["/shared/review/a.md", "/work/folder/", "/work/b.md", "/work/../hidden", "/work/c.md"];
  assertEquals(artifactNeighbors("/work/b.md", undefined, recent), {
    prev: "/shared/review/a.md", next: "/work/c.md", at: 2, total: 3,
  });
  assertEquals(artifactNeighbors("/shared/review/a.md", [], recent)?.prev, "/work/c.md");
  assertEquals(artifactNeighbors("/work/missing.md", undefined, recent), undefined);
});

Deno.test("carousel jumps skip repeated recent paths, directories and invisible names", () => {
  const path = "/work/demo/a.csv";
  assertEquals(artifactPaths(path, [], [path, path, "/work/other/", "/work/b.ts"]), [path, "/work/b.ts"]);
  const entries = ["a.csv", "b.ts", "../outside"].map((name) => ({ name, dir: false, size: 0 }));
  assertEquals(artifactPaths(path, entries, []), [path, "/work/demo/b.ts"]);
});
