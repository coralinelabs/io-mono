// Synthetic snapshots shared by the editor, picker, live roster tests and offline preview.
import type { AgentGraph, AgentInfoGraphExt, ModelStudioState, SubAgentSeat } from "../src/studio_types.ts";
import type { AgentInfo } from "../../src/core/wire.ts";

export type Scenario = "local" | "solo" | "mixed" | "dense" | "missing" | "empty" | "unavailable";
const deepSeek = "DeepSeek-V4.1-Flash-1214";
const nano = "Mistral-5-Nano";
export const models = [{ id: deepSeek, window: 1_000_000 }, { id: nano, window: 1_000_000 }];
const ganymede = { providerId: "ganymede", model: deepSeek };
const agents = ["scout", "codex", "claude", "query", "studio", "test", "atlas", "ellie"];
const roles = ["Research", "Code", "Review", "Data", "Design", "Tests", "Writing", "Build"];
const group = (n: number): SubAgentSeat[] =>
  agents.slice(0, n).map((agent, i) => ({
    id: "seat-" + (i + 1),
    agent,
    label: roles[i],
    color: i,
    binding: { kind: "provider", ...ganymede },
    subsub: { count: 4, providerId: "ganymede", model: nano, harness: "dsh" },
  }));

export function initial(scenario: Scenario = "local"): ModelStudioState {
  const local: AgentGraph = { id: "local", name: "Local team", orchestrator: { ...ganymede }, subagents: group(6) };
  const cloud = { providerId: "cloud", model: "sonnet" };
  const mixed: AgentGraph = {
    id: "mixed",
    name: "Code review",
    orchestrator: { ...ganymede },
    subagents: [
      { id: "write", agent: "codex", label: "Code", binding: { kind: "own-login" } },
      {
        id: "read",
        agent: "claude",
        label: "Review",
        binding: { kind: "provider", ...cloud },
        subsub: { count: 2, providerId: "ganymede", model: nano },
      },
    ],
  };
  const state: ModelStudioState = {
    n: 7,
    activeGraphId: scenario === "solo" || scenario === "mixed" ? scenario : "local",
    providers: [
      {
        id: "ganymede",
        label: "Ganymede",
        kind: "own",
        url: "http://127.0.0.1:18000/v1",
        as: "127.0.0.1",
        key: "none",
        models: structuredClone(models),
      },
      {
        id: "cloud",
        label: "Anthropic",
        kind: "own",
        url: "https://anthropic.example/v1",
        as: "public",
        key: "kept",
        models: [{ id: "sonnet" }, { id: "opus" }],
      },
      {
        id: "trial",
        label: "Trial",
        kind: "trial",
        trial: { by: "Example Labs", tokens: 600_000 },
        key: "trial",
        models: [{ id: "trial" }],
      },
    ],
    graphs: [local, { id: "solo", name: "Solo", orchestrator: { ...ganymede }, subagents: [] }, mixed],
    installedAgents: agents.map((name, i) => ({
      name,
      protocol: i % 3 === 0 ? "events" : i % 3 === 1 ? "acp" : "text",
      supportsManagedModel: true,
    })),
    limits: { maxSubagents: 8, maxSubSubPerAgent: 16, maxTotalSubSub: 32 },
    secretNames: ["WORKSPACE_API", "CLOUD_ACCOUNT"],
    lends: true,
  };
  if (scenario === "dense") {
    local.subagents = group(8);
    local.name = "Comparisons across eight independent research groups";
    local.subagents[3].label = "Parallel analysis and recommendations";
    local.subagents[7].label = "映像とウェブの間にあるデザイン";
  }
  if (scenario === "missing") {
    state.providers[1].key = "missing";
    state.installedAgents[0].protocol = "unset";
    state.installedAgents[1].supportsManagedModel = false;
    state.installedAgents.splice(5, 1);
  }
  if (scenario === "empty") {
    state.providers = [];
    state.graphs = [];
    state.activeGraphId = "";
    state.lends = false;
  }
  return state;
}

type Live = AgentInfo & AgentInfoGraphExt;
export function runners(state: ModelStudioState): Live[] {
  const graph = state.graphs.find((g) => g.id === state.activeGraphId);
  const graphId = graph?.id;
  const team: Live[] = [{ name: "lead", state: "working", tier: 0, graphId }];
  graph?.subagents.forEach((seat, i) => {
    const active = i === 0 ? 2 : i === 2 ? 1 : 0;
    const count = Math.min(active, seat.subsub?.count ?? 0);
    const parent = seat.agent, seatId = seat.id;
    team.push({
      name: parent,
      tier: 1,
      state: i === 0 || i === 2 ? "working" : "idle",
      graphId,
      seatId,
      subsubMax: seat.subsub?.count ?? 0,
      subsubActive: count,
    });
    for (let k = 1; k <= count; k++) {
      team.push({ name: parent + "/sub-" + k, tier: 2, state: "working", parent, graphId, seatId });
    }
  });
  return team;
}
