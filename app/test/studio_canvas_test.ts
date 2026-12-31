import { assert, assertEquals } from "../../test/assert.ts";
import { graphFrame, stageWidth } from "../src/studio_canvas.ts";

Deno.test("Studio chooses a readable auto layout and honors forced tree and row widths", () => {
  assertEquals(stageWidth("auto", 346, 2), 346);
  assert(stageWidth("auto", 850, 2) >= 490);
  assert(stageWidth("tree", 900, 4) < 490);
  for (let seats = 1; seats <= 8; seats++) {
    assert(stageWidth("row", 346, seats) >= Math.max(490, seats * 144 - 12));
  }
});

Deno.test("Fit frames the whole graph without magnifying small graphs or stretching either axis", () => {
  const view = { mode: "fit", x: 1, y: 0, zoom: 2 } as const;
  assertEquals(graphFrame(view, 600, 400, 1200, 400), { left: 0, top: 100, zoom: .5, x: .5, y: .5 });
  assertEquals(graphFrame(view, 600, 400, 300, 200), { left: 150, top: 100, zoom: 1, x: .5, y: .5 });
  assertEquals(graphFrame(view, 300, 400, 300, 1600).zoom, .25);
});

Deno.test("Auto layout keeps the lead visible in a tall tree, with detailed controls reachable by panning", () => {
  const tree = graphFrame({ mode: "auto", x: .5, y: .5, zoom: 1 }, 300, 300, 300, 1500);
  assertEquals(tree.top, 0);
  assertEquals(tree.zoom, .85);
  const bottom = graphFrame({ ...tree, mode: "manual", y: 2 }, 300, 300, 300, 1500);
  assertEquals(bottom.top, -975);
  assertEquals(bottom.left, tree.left);
});

Deno.test("Pan stops at each edge, zoom is bounded and refresh preserves the current center", () => {
  const view = { mode: "manual", x: -.2, y: 2, zoom: 3 } as const;
  const frame = graphFrame(view, 500, 250, 600, 400);
  assertEquals(frame.zoom, 2.5);
  assertEquals(frame.left, 0);
  assertEquals(frame.top, -750);
  assertEquals(graphFrame({ ...frame, mode: "manual" }, 500, 250, 600, 400), frame);
  assertEquals(graphFrame({ ...view, zoom: 0 }, 500, 250, 600, 400).zoom, .1);
});
