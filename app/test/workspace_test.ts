import { assert, assertEquals } from "../../test/assert.ts";
import { projectColors } from "../src/icons.ts";
import { team } from "../src/model.ts";

Deno.test("agent status counts distinct active helpers only while connected", () => {
  const ready = { name: "lead", state: "idle" } as const;
  const helper = { name: "lead/Research", state: "working" } as const;
  assertEquals(team([], true), { available: false, count: 0 });
  assertEquals(team([ready], true), { available: true, count: 0 });
  assertEquals(team([{ ...ready, state: "working", coming: true }], true), { available: false, count: 0 });
  assertEquals(team([{ ...ready, state: "gone" }], true), { available: false, count: 0 });
  assertEquals(team([ready, helper], false), { available: false, count: 0 });
  const agents = Array.from({ length: 6 }, (_, i) => ({ ...helper, name: "lead/" + i }));
  assertEquals(team([{ ...ready, state: "working" }, ...agents], true), { available: true, count: 6 });
  assertEquals(team([
    ready,
    helper,
    { ...helper },
    { ...helper, name: "Guest" },
    { ...helper, name: "Running soon", coming: true },
    { ...helper, name: "Finished", state: "idle" },
    { ...helper, name: "Left", state: "gone" },
  ], true), { available: true, count: 2 });
});

Deno.test("a full project grid has distinct colors even when names collide", () => {
  const names = ["Field guide", "Research", "Studio", "Weekend photos"];
  const four = projectColors(names);
  assertEquals(new Set(four.values()).size, 4);
  const lots = [...names, ...Array.from({ length: 196 }, (_, n) => "Project " + n)];
  const colors = [...projectColors(lots).values()];
  assertEquals(colors.slice(0, 4), [...four.values()]);
  for (let i = 0; i < colors.length; i++) {
    assert(colors[i] !== colors[i - 1] && colors[i] !== colors[i - 2]);
    if (i % 8 === 7) assertEquals(new Set(colors.slice(i - 7, i + 1)).size, 8);
  }
  assertEquals(projectColors([]).size, 0);
});
