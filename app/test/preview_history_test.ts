import { assert, assertEquals } from "../../test/assert.ts";
import { PreviewHistory } from "../src/preview_history.ts";

Deno.test("preview search retains only safe small text, including literal code and multilingual CSV", () => {
  const history = new PreviewHistory();
  history.remember("/shared/shore.ts", "const sand = 3;");
  history.remember("/work/色.csv", "海,море");
  for (const [name, content] of [
    ["secrets.txt", "shh"], ["id_rsa", "shh"], ["image.svg", "<svg/>"], ["settings.json", '{"apiKey": "example"}'],
    ["raw.txt", "A\0B"], ["key.md", "io-connect1.demo"], ["backup.txt", "-----BEGIN PRIVATE KEY-----"],
    ["huge.txt", "界".repeat(22000)], [".env", "test"], ["../file", "bad"], ["empty.md", ""],
  ]) history.remember("/work/" + name, content);
  assertEquals([...history.entries], [["/shared/shore.ts", "const sand = 3;"], ["/work/色.csv", "海,море"]]);
  history.remember("/shared/shore.ts", "io-let5.demo");
  assert(!history.entries.has("/shared/shore.ts"));
  const view = history.entries;
  history.clear();
  assertEquals(view.size, 0);
});

Deno.test("preview cache evicts the oldest unrefreshed file at the count and byte limits", () => {
  const history = new PreviewHistory();
  for (let i = 0; i < 24; i++) history.remember("/work/" + i, "a");
  history.remember("/work/0", "new");
  history.remember("/work/24", "b");
  assertEquals(history.entries.size, 24);
  assert(!history.entries.has("/work/1"));
  assertEquals(history.entries.get("/work/0"), "new");
  for (let i = 0; i < 9; i++) history.remember("/work/" + i, "x".repeat(65536));
  assertEquals(history.entries.size, 8);
  assert(!history.entries.has("/work/0"));
});

Deno.test("preview invalidation respects root, folder boundaries, paged listings and changed sizes", () => {
  const history = new PreviewHistory();
  for (const name of ["a", "a2", "b"]) history.remember("/work/" + name + "/file", "海");
  history.remember("/shared/file", "ok");
  history.invalidate("/work/a/");
  history.reconcile("/work/b", { entries: [], nextOffset: 5000, truncated: false });
  history.reconcile("/work/a2", { entries: [{ name: "file", dir: false, size: 3 }], truncated: false });
  assertEquals([...history.entries.keys()], ["/work/a2/file", "/work/b/file", "/shared/file"]);
  history.reconcile("/work/a2", { entries: [{ name: "file", dir: false, size: 5 }], truncated: false });
  history.reconcile("/work/b", { entries: [], truncated: false });
  assertEquals([...history.entries.keys()], ["/shared/file"]);
});
