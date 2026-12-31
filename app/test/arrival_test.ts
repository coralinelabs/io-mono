import { assertEquals } from "../../test/assert.ts";
import { arrived, bookmark } from "../src/arrival.ts";
import { Conversation } from "../src/model.ts";
import type { Shown } from "../src/session.ts";

Deno.test("arrival counts only new recorded work, across queued turns and within one history", () => {
  const source = { boxId: "one", me: { id: "this" }, entries: { chat: [{ hash: "start" }], box: [] } } as unknown as Shown;
  const mark = bookmark(source, 0);
  const conv = new Conversation();
  const line = { seq: 1, at: 0, text: "Hi", by: { kind: "agent", name: "lead" } } as const;
  const turn = { n: 0, first: line, last: line, steps: [{ ...line, seq: 5, agent: "lead", path: "/work/one" }] };
  conv.turns.push({ ...turn, items: [
    { kind: "say", line }, { kind: "say", line: { ...line, seq: 0 } },
    { kind: "say", line: { ...line, seq: 2, cut: "stopped" } },
    { kind: "say", line: { ...line, seq: 3, by: { kind: "you", device: "this" } } },
  ] }, { ...turn, n: 1, items: [], steps: [
    { ...line, seq: 4, agent: "helper", path: "/work/two" },
    { ...line, seq: 6, agent: "helper", path: "/work/../private" },
  ] });
  assertEquals(arrived(source, conv, mark), { replies: 1, steps: 3, path: "/work/one" });
  for (const changed of [{ box: "other" }, { hash: "mismatch" }, { device: "other" }, { epoch: "reset" }]) {
    assertEquals(arrived(source, conv, { ...mark, ...changed }), undefined);
  }
});

Deno.test("returning to an empty or reset conversation leaves the composer clear", () => {
  const source = { boxId: "one", me: { id: "this" }, entries: { chat: [], box: [] } } as unknown as Shown;
  const mark = bookmark(source, -1), conv = new Conversation();
  assertEquals(arrived(source, conv, mark), undefined);
  const at = { seq: 0, at: 0 };
  conv.turns.push({
    n: 0, first: at, last: at, items: [],
    steps: [{ ...at, text: "Inspect", agent: "lead", path: "/private/log" }],
  });
  assertEquals(arrived(source, conv, mark), { replies: 0, steps: 1, path: undefined });
  source.entries.box.push({ hash: "new", body: { type: "history.reset" } } as typeof source.entries.box[number]);
  assertEquals(arrived(source, conv, mark), undefined);
});
