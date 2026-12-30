import { assertEquals } from "../../test/assert.ts";
import { contextWindow } from "../src/studio_team.ts";
import { initial } from "./studio_fixture.ts";

Deno.test("only a live seat in the current graph can show a model context size", () => {
  const state = initial("mixed");
  const agent = { name: "claude/sub-1", state: "working", graphId: "mixed", tier: 2, seatId: "read" } as const;
  assertEquals(contextWindow(state, agent), 1_000_000);
  assertEquals(contextWindow(state, { ...agent, graphId: "stale" }), undefined);
  assertEquals(contextWindow(state, { ...agent, state: "gone" }), undefined);
  assertEquals(contextWindow(state, { ...agent, seatId: "write", tier: 1 }), undefined);
  assertEquals(contextWindow(state, { name: "lead", state: "working" }), 1_000_000);
  assertEquals(contextWindow(state, undefined), undefined);
});
