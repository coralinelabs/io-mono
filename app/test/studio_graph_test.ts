import { assert, assertEquals } from "../../test/assert.ts";
import { initial, runners } from "./studio_fixture.ts";
import { teamRows } from "../src/studio_team.ts";
import { quickPicks } from "../src/studio_picker.ts";
import { graphAction } from "../src/studio_editor.ts";
import { carried } from "../src/press.ts";
import {
  activeDestination, availableAgents, graphDestination, graphIssue, graphIssues, graphRecipients, graphRoute,
  newGraph, providerIssue, providerState, workerCount, workerLimit,
} from "../src/studio_graph.ts";
import type { AgentGraph, ModelStudioState, StudioRPC, SubAgentSeat } from "../src/studio_types.ts";

const local = { providerId: "fleet", model: "org/large" };
function seat(i: number, workers = 4): SubAgentSeat {
  return {
    id: "slot-" + i, agent: "agent-" + i, binding: { kind: "provider", ...local },
    subsub: { count: workers, providerId: "fleet", model: "fast", harness: "dsh" },
  };
}

function sample(): { state: ModelStudioState; graph: AgentGraph } {
  const graph: AgentGraph = {
    id: "local", name: "Local", orchestrator: { ...local },
    subagents: Array.from({ length: 6 }, (_, i) => seat(i)),
  };
  const state: ModelStudioState = {
    n: 7, activeGraphId: graph.id, graphs: [structuredClone(graph)],
    providers: [
      { id: "fleet", label: "Fleet", kind: "own", url: "http://127.0.0.1:18000/v1", key: "none", models: [{ id: "org/large" }] },
      { id: "trial", label: "Trial", kind: "trial", key: "trial", trial: { by: "Io", tokens: 500 } },
    ],
    limits: { maxSubagents: 8, maxSubSubPerAgent: 16, maxTotalSubSub: 32 },
    installedAgents: Array.from({ length: 9 }, (_, i) => ({ name: "agent-" + i, protocol: "acp", supportsManagedModel: true })),
  };
  return { graph, state };
}

Deno.test("Local team leaves eight unassigned worker slots and each seat can reclaim its own", () => {
  const { state, graph } = sample();
  assertEquals(workerCount(graph), 24);
  const [a, b] = graph.subagents;
  assertEquals(workerLimit(state, graph, a), 12);
  a.subsub!.count = 12;
  assertEquals(workerLimit(state, graph, b), 4);
  assertEquals(graphIssue(state, graph), undefined);
  b.subsub!.count++;
  assert(graphIssue(state, graph)?.includes("32"));
  delete b.subsub;
  assertEquals(workerLimit(state, graph, a), 16);
  for (const invalid of [-1, 0, 1.5, 17]) {
    a.subsub!.count = invalid;
    assert(graphIssue(state, graph));
  }
});

Deno.test("Graph editor respects installed users, managed-model support, duplicate seats and the eight-seat cap", () => {
  const { state, graph } = sample();
  graph.subagents.push(seat(6), seat(7));
  assertEquals(graphIssue(state, graph), undefined);
  graph.subagents.push(seat(8));
  assert(graphIssue(state, graph)?.includes("8 subagents"));
  graph.subagents.pop();
  state.installedAgents[8].protocol = "unset";
  assertEquals(availableAgents(state, graph), []);
  const [a, b] = graph.subagents;
  assertEquals(availableAgents(state, graph, a.id).map((x) => x.name), [a.agent]);
  assert(graphIssue(state, { ...graph, subagents: [a, { ...b, id: a.id }] }));
  assert(graphIssue(state, { ...graph, subagents: [a, { ...b, agent: a.agent }] }));
  state.installedAgents[0].supportsManagedModel = false;
  assert(graphIssue(state, graph)?.includes("own login"));
  a.binding = { kind: "own-login" };
  assertEquals(graphIssue(state, graph), undefined);
  state.installedAgents[0].protocol = "unset";
  assert(graphIssue(state, graph)?.includes("installed agent"));
});

Deno.test("Duplicate starts with unique names and IDs, preserves configuration, and shares no mutable seats", () => {
  const { state, graph } = sample();
  graph.updatedBy = "other";
  graph.updatedAt = 10;
  graph.subagents[0].color = 5;
  graph.subagents[0].label = "Research";
  const copy = newGraph(state, graph);
  assertEquals(copy.name, "Local copy");
  assert(copy.id !== graph.id);
  assert(copy.subagents.every((s, i) => s.id !== graph.subagents[i].id));
  assertEquals(copy.updatedAt, undefined);
  assertEquals(copy.updatedBy, undefined);
  assertEquals(copy.subagents[0].color, 5);
  assertEquals(copy.subagents[0].subsub?.harness, "dsh");
  copy.subagents[0].subsub!.count++;
  assertEquals(graph.subagents[0].subsub!.count, 4);
  state.graphs.push(copy);
  assertEquals(newGraph(state, graph).name, "Local copy 2");
  assertEquals(graphIssue(state, copy), undefined);
});

Deno.test("Graph and role labels reject blank, duplicate, oversized or control text and accept multilingual names", () => {
  const { state, graph } = sample();
  const next = newGraph(state, graph);
  for (const name of ["  ", " LoCal ", "abc\u0000", "x".repeat(65)]) assert(graphIssue(state, { ...next, name }));
  graph.name = "構築 · فريق";
  assertEquals(graphIssue(state, graph), undefined);
  graph.subagents[0].subsub!.label = "x".repeat(41);
  assert(graphIssue(state, graph));
  delete graph.subagents[0].subsub!.label;
  graph.subagents[0].label = "abc\n";
  assert(graphIssue(state, graph));
});

Deno.test("Trial is fixed, unavailable providers are skipped, and manually entered models need no successful discovery", () => {
  const { state, graph } = sample();
  graph.orchestrator.model = "org/unlisted:latest";
  assertEquals(graphIssue(state, graph), undefined);
  for (const model of ["", "bad id", "x".repeat(201)]) {
    graph.orchestrator.model = model;
    assert(graphIssue(state, graph));
  }
  state.providers[0].key = "missing";
  assert(providerIssue(state.providers[0]));
  const trial = newGraph(state);
  assertEquals(trial.orchestrator, { providerId: "trial", model: "trial" });
  assertEquals(graphIssue(state, trial), undefined);
  trial.orchestrator.model = "wrong";
  assert(graphIssue(state, trial));
  state.providers[1].trial!.tokens = 0;
  assert(providerIssue(state.providers[1]));
  state.providers[1].trial = { by: "Io", ends: Date.now() - 1 };
  assert(providerIssue(state.providers[1]));
  assert(graphIssue(state, newGraph(state)));
});

Deno.test("Destinations include each runtime once, workers and own login, without URL credentials, path or query", () => {
  const { state, graph } = sample();
  state.providers[0].url = "https://unused:example@host.example/api/path?example=never";
  graph.subagents[0].binding = { kind: "own-login" };
  graph.subagents[1].subsub = { count: 1, providerId: "trial", model: "trial" };
  assertEquals(graphRecipients(state, graph), "Fleet (host.example), agent-0 (own login), Trial (Io)");
  graph.subagents[1].subsub.providerId = "missing";
  assert(graphIssue(state, graph)?.includes("provider"));
});

Deno.test("The same graph snapshot drives editor limits, picker totals and actual live worker counts", () => {
  const state = initial("local"), roster = runners(state);
  const local = state.graphs.find((g) => g.id === state.activeGraphId)!;
  assertEquals(graphIssue(state, local), undefined);
  assertEquals(workerCount(local), 24);
  const picks = quickPicks(state);
  assertEquals(picks.find((p) => p.kind === "graph" && p.current)?.detail, "6 subagents · 24 workers");
  const working = roster.filter((a) => a.state === "working").map((a) => ({ agent: a.name }));
  const rows = teamRows(working, roster);
  assertEquals(rows.filter((r) => r.child).length, 3);
  assertEquals(rows.find((r) => r.agent === "scout")?.count, "2 of 4 workers");
  assertEquals(rows.find((r) => r.agent === "claude")?.count, "1 of 4 workers");
  const dense = initial("dense");
  assertEquals(workerCount(dense.graphs[0]), 32);
  assertEquals(graphIssue(dense, dense.graphs[0]), undefined);
  const missing = initial("missing");
  assert(quickPicks(missing).some((p) => p.kind === "graph" && p.issue));
  assertEquals(quickPicks(initial("empty")), []);
});

Deno.test("all graph errors retain their own inspector and field, including multiple invalid workers", () => {
  const state = initial("mixed"), graph = state.graphs[2];
  graph.name = "Solo";
  graph.orchestrator.model = "";
  graph.subagents[0].label = "x".repeat(41);
  graph.subagents[1].subsub!.count = 17;
  graph.subagents[1].subsub!.model = "not an ID";
  const issues = graphIssues(state, graph);
  assertEquals(issues.map((issue) => [issue.target?.kind, issue.field]), [
    [undefined, "name"], ["lead", "model"], ["seat", "role"], ["pool", "count"], ["pool", "model"],
  ]);
  assertEquals(issues[2].target, { kind: "seat", id: "write" });
  assertEquals(issues[4].target, { kind: "pool", id: "read" });
  assertEquals(graphIssue(state, graph), issues[0].message);
});

Deno.test("renames and color are cosmetic, but model ID, provider identity and helper changes are reviewable", () => {
  const state = initial("mixed"), graph = state.graphs[2];
  const before = graphRoute(graph);
  graph.name = "图".repeat(64);
  graph.subagents[0].color = 7;
  graph.subagents[0].label = "Идеи";
  assertEquals(graphIssues(state, graph), []);
  assertEquals(graphRoute(graph), before);
  for (const change of [
    (g: AgentGraph) => g.orchestrator.model = "manual/a",
    (g: AgentGraph) => g.orchestrator.providerId = "same-host",
    (g: AgentGraph) => g.subagents[1].subsub!.model = "manual/b",
    (g: AgentGraph) => g.subagents[0].agent = "another",
  ]) {
    const next = structuredClone(graph);
    change(next);
    assert(graphRoute(next) !== before);
  }
});

Deno.test("Start fresh and switch reaches both graph RPCs when the lead stays the same", async () => {
  const state = initial("local"), [active, other] = state.graphs;
  assertEquals(active.orchestrator, other.orchestrator);
  const calls: unknown[] = [];
  const rpc: Pick<StudioRPC, "saveGraph" | "activateGraph"> = {
    saveGraph(_p, graph, opts) {
      calls.push(["save", graph.id, opts]);
      return Promise.resolve(state);
    },
    activateGraph(_p, id, shown, fresh) {
      calls.push(["activate", id, shown, fresh]);
      return Promise.resolve(state);
    },
  };
  const edited = structuredClone(active);
  edited.subagents[0].binding = { kind: "own-login" };
  const save = graphAction(rpc, state, edited, { dirty: true, activate: true });
  const use = graphAction(rpc, state, other, { dirty: false, activate: true });
  assert(save.review && use.review);
  await save.commit(carried(), true);
  await use.commit(carried(), true);
  await save.commit(carried(), false);
  assertEquals(calls, [
    ["save", active.id, { activate: true, shown: state.n, fresh: true }],
    ["activate", other.id, state.n, true],
    ["save", active.id, { activate: true, shown: state.n }],
  ]);
});

Deno.test("destination comparison distinguishes accounts, retains complete model IDs and never displays key material", () => {
  const state = initial("mixed"), graph = state.graphs[2];
  const p = state.providers[0];
  state.providers.push({ ...p, id: "second" });
  graph.orchestrator.model = "vendor/Model-2025";
  const next = graphDestination(state, graph, { id: p.id, label: "Lake", url: "http://example.test/v1", key: "hidden" });
  assertEquals(next.model, "vendor/Model-2025");
  assertEquals(next.provider, "Lake");
  assertEquals(next.routes?.length, 4);
  assert(next.recipients?.includes("codex (own login)"));
  assert(!JSON.stringify(next).includes("hidden"));
  const other = graphDestination(state, { ...graph, orchestrator: { ...graph.orchestrator, providerId: "second" } });
  assert(other.account !== activeDestination(state)?.account);
  state.held = true;
  state.effectiveGraph = state.graphs[1];
  assertEquals(activeDestination(state)?.graph, "Solo");
});

Deno.test("trial and custom provider statuses stay separate from selected graph", () => {
  const [own, , trial] = initial("mixed").providers;
  assertEquals(providerState(own).badge, "Connected");
  assertEquals(providerState({ ...own, key: "missing" }).badge, "API key required");
  assertEquals(providerState({ ...own, status: "changed" }).badge, "Review required");
  assertEquals(providerState({ ...own, status: "unreachable" }).badge, "Connection failed");
  assertEquals(providerState(trial).badge, "Io Trial");
  assertEquals(providerState({ ...trial, trial: { by: "Test", tokens: 0 } }).badge, "Trial limit reached");
  assertEquals(providerState({ ...trial, trial: { by: "Test", ends: 1 } }).badge, "Trial unavailable");
  assert(providerState({ ...trial, trial: undefined }).issue);
});
