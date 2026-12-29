import { assert, assertEquals } from "../../test/assert.ts";
import { quickPicks } from "../src/studio_picker.ts";
import { teamRows } from "../src/studio_team.ts";
import type { AgentGraph, ModelStudioState } from "../src/studio_types.ts";

function sample(): ModelStudioState {
  const graph: AgentGraph = {
    id: "a", name: "Local", orchestrator: { providerId: "one", model: "manual" },
    subagents: [
      { id: "s", agent: "scout", binding: { kind: "own-login" }, subsub: { providerId: "one", model: "fast", count: 2 } },
    ],
  };
  return {
    n: 20, activeGraphId: graph.id,
    graphs: [graph, { id: "b", name: "Solo", orchestrator: { providerId: "trial", model: "trial" }, subagents: [] }],
    providers: [
      { id: "one", label: "Local", kind: "own", key: "none", url: "http://127.0.0.1:18000/v1", models: [{ id: "fast" }] },
      { id: "two", label: "Cloud", kind: "own", key: "kept", url: "https://models.example/v1", models: [{ id: "fast" }] },
      { id: "trial", label: "Trial", kind: "trial", key: "trial", trial: { by: "Company" }, models: [{ id: "trial" }] },
    ],
    installedAgents: [{ name: "scout", supportsManagedModel: false, protocol: "acp" }],
    limits: { maxSubagents: 8, maxSubSubPerAgent: 16, maxTotalSubSub: 32 },
  };
}

Deno.test("quick picks distinguish same-name models, keep manual IDs and only replace the orchestrator", () => {
  const state = sample(), before = structuredClone(state), picks = quickPicks(state);
  assertEquals(picks.map((p) => p.label), ["Local", "Solo", "fast", "manual", "fast", "Trial model"]);
  assertEquals(picks.filter((p) => p.current).map((p) => p.label), ["Local", "manual"]);
  assertEquals(picks[0].detail, "1 subagent · 2 workers");
  const cloud = picks[4];
  assertEquals(cloud.graph, { ...before.graphs[0], orchestrator: { providerId: "two", model: "fast" } });
  assert(cloud.recipients.includes("models.example") && !cloud.recipients.includes("127.0.0.1:18000"));
  assert(picks[0].recipients.includes("scout") && picks[0].recipients.includes("127.0.0.1:18000"));
  assert(picks[1].recipients.includes("Company"));
  assertEquals(state, before);
});

Deno.test("an unavailable seat, expired trial or missing key blocks only the affected quick picks", () => {
  const state = sample();
  state.providers[1].key = "missing";
  state.providers[2].trial!.ends = 1;
  const picks = quickPicks(state);
  assert(picks[1].issue && picks[4].issue && picks[5].issue);
  assert(!picks[0].issue && !picks[2].issue);
  state.installedAgents = [];
  assert(quickPicks(state)[0].issue);
  state.graphs = [];
  state.activeGraphId = "";
  assertEquals(quickPicks(state), []);
});

Deno.test("models with identical short labels on one gateway keep distinct visible names", () => {
  const state = sample();
  state.providers[0].models = [{ id: "review/Model_1" }, { id: "code/Model_1" }, { id: "cloud/Model_2" }];
  assertEquals(quickPicks(state).slice(2, 5).map((p) => p.label), ["review/Model_1", "code/Model_1", "Model 2"]);
});

Deno.test("team rows keep exact step references and group live workers even when received before their parents", () => {
  const work = ["lead", "scout/sub-1", "writer", "scout", "scout/sub-2"].map((agent, seq) => ({ agent, step: { seq } }));
  const rows = teamRows(work, [
    { name: "lead", tier: 0, state: "working" },
    { name: "scout", tier: 1, state: "working", graphId: "a", subsubActive: 2, subsubMax: 4 },
    { name: "scout/sub-1", tier: 2, parent: "scout", graphId: "a", state: "working" },
    { name: "scout/sub-2", tier: 2, parent: "scout", graphId: "a", state: "working" },
    { name: "writer", state: "working" },
  ]);
  assertEquals(rows.map((row) => row.agent), ["lead", "writer", "scout", "scout/sub-1", "scout/sub-2"]);
  assertEquals(rows.map((row) => row.child), [false, false, false, true, true]);
  assertEquals(rows[2].count, "2 of 4 workers");
  assert(rows[3].step === work[1].step);
});

Deno.test("missing live parents and previous graph workers stay visible without attaching to an unrelated run", () => {
  const active = ["a/sub", "b/sub", "b"].map((agent) => ({ agent }));
  const rows = teamRows(active, [
    { name: "a/sub", tier: 2, parent: "a", state: "working" },
    { name: "b/sub", tier: 2, parent: "b", graphId: "old", state: "working" },
    { name: "b", tier: 1, graphId: "current", state: "working" },
  ]);
  assertEquals(rows.map((row) => row.agent), active.map((row) => row.agent));
  assert(rows.every((row) => !row.child));
  assertEquals(teamRows([], []), []);
});

Deno.test("a stale worker from the same graph never attaches to a replacement seat", () => {
  const rows = teamRows([{ agent: "smith" }, { agent: "smith/sub-1" }], [
    { name: "smith", state: "working", tier: 1, graphId: "one", seatId: "new" },
    { name: "smith/sub-1", state: "working", tier: 2, parent: "smith", graphId: "one", seatId: "old" },
  ]);
  assert(rows.every((r) => !r.child));
});

Deno.test("an exhausted trial remains visible and disabled even when its model catalog disappeared", () => {
  const state = sample();
  const trial = state.providers[2];
  trial.models = [];
  trial.trial!.tokens = 0;
  const picks = quickPicks(state);
  const item = picks.find((p) => p.kind === "model" && p.graph.orchestrator.providerId === trial.id);
  assert(item?.issue);
  assertEquals(item.detail, "Trial limit reached");
});
