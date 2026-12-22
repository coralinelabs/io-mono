// A graph is an editable copy. The only operations that change the computer are the RPCs.
import type { AgentGraph, ModelStudioState, ProviderInfo, SubAgentSeat } from "./studio_types.ts";

export function providerLabel(state: ModelStudioState, id: string): string {
  return state.providers.find((p) => p.id === id)?.label || id || "Choose provider";
}

export function modelLabel(id: string): string {
  if (id === "trial") return "Trial model";
  return (id.split("/").at(-1) || id).replaceAll("_", " ");
}

export function availableAgents(state: ModelStudioState, graph: AgentGraph, except?: string) {
  return state.installedAgents.filter((a) => a.protocol !== "unset" &&
    !graph.subagents.some((s) => s.id !== except && s.agent === a.name));
}

export function workerCount(graph: AgentGraph): number {
  return graph.subagents.reduce((total, seat) => total + (seat.subsub?.count ?? 0), 0);
}

export function workerLimit(state: ModelStudioState, graph: AgentGraph, seat: SubAgentSeat): number {
  return Math.max(0, Math.min(state.limits.maxSubSubPerAgent,
    state.limits.maxTotalSubSub - workerCount(graph) + (seat.subsub?.count ?? 0)));
}

export function providerIssue(provider: ProviderInfo | undefined): string | undefined {
  if (!provider) return "Choose an available provider.";
  if (provider.key === "missing") return `Add an API key for ${provider.label}.`;
  if (provider.kind === "trial" && (provider.trial?.tokens === 0 ||
    (provider.trial?.ends !== undefined && provider.trial.ends <= Date.now()))) return "Choose a provider with an available model.";
}

export function firstModel(provider?: ProviderInfo): string {
  return provider?.models?.[0]?.id ?? (provider?.kind === "trial" ? "trial" : "");
}

function validLabel(value: string, max: number): boolean {
  return value.trim().length > 0 && value.length <= max && !/\p{Cc}/u.test(value);
}

export type IssueTarget = { kind: "lead" } | { kind: "seat" | "pool"; id: string };
export interface GraphIssue {
  message: string;
  target?: IssueTarget;
}

export function graphIssueDetail(state: ModelStudioState, graph: AgentGraph): GraphIssue | undefined {
  const name = graph.name.trim().toLowerCase();
  if (!validLabel(graph.name, 64)) return { message: "Give this graph a name of up to 64 characters." };
  if (state.graphs.some((g) => g.id !== graph.id && g.name.trim().toLowerCase() === name)) return { message: "A graph already has that name." };
  const check = (target: AgentGraph["orchestrator"]) => {
    const provider = state.providers.find((p) => p.id === target.providerId);
    const problem = providerIssue(provider);
    if (problem) return problem;
    if (provider?.kind === "trial" && target.model !== "trial") return "Choose the trial model.";
    if (!/^[!-~]{1,200}$/.test(target.model)) return "Choose a model or enter its ID.";
  };
  const lead = check(graph.orchestrator);
  if (lead) return { message: lead, target: { kind: "lead" } };
  const max = Math.min(8, state.limits.maxSubagents);
  if (graph.subagents.length > max) return { message: `Keep up to ${max} subagents.` };
  const agents = new Set<string>(), seats = new Set<string>();
  for (const seat of graph.subagents) {
    if (!seat.id || seat.id === "lead" || seats.has(seat.id)) return { message: "Each seat needs a unique ID.", target: { kind: "seat", id: seat.id } };
    seats.add(seat.id);
    if (agents.has(seat.agent)) return { message: `${seat.agent} already has a seat.`, target: { kind: "seat", id: seat.id } };
    agents.add(seat.agent);
    const agent = state.installedAgents.find((a) => a.name === seat.agent && a.protocol !== "unset");
    if (!agent) return { message: `Choose an installed agent for ${seat.label || seat.agent || "this seat"}.`, target: { kind: "seat", id: seat.id } };
    if (seat.label !== undefined && !validLabel(seat.label, 40)) return { message: "Use up to 40 characters for the role.", target: { kind: "seat", id: seat.id } };
    if (seat.binding.kind === "provider") {
      if (!agent.supportsManagedModel) return { message: `Use ${agent.name}’s own login.`, target: { kind: "seat", id: seat.id } };
      const issue = check(seat.binding);
      if (issue) return { message: issue, target: { kind: "seat", id: seat.id } };
    }
    if (seat.subsub) {
      if (seat.subsub.label !== undefined && !validLabel(seat.subsub.label, 40)) return { message: "Use up to 40 characters for the worker role.", target: { kind: "pool", id: seat.id } };
      const { count } = seat.subsub;
      if (!Number.isInteger(count) || count < 1 || count > state.limits.maxSubSubPerAgent) {
        return { message: `Choose 1–${state.limits.maxSubSubPerAgent} workers for ${agent.name}.`, target: { kind: "pool", id: seat.id } };
      }
      const issue = check(seat.subsub);
      if (issue) return { message: issue, target: { kind: "pool", id: seat.id } };
    }
  }
  if (workerCount(graph) > state.limits.maxTotalSubSub) return { message: `Use up to ${state.limits.maxTotalSubSub} workers in total.` };
}

export function graphIssue(state: ModelStudioState, graph: AgentGraph): string | undefined {
  return graphIssueDetail(state, graph)?.message;
}

// Display the destination, even for friendly provider names. Never echo paths or query strings.
export function graphRecipients(state: ModelStudioState, graph: AgentGraph): string {
  const names = new Set<string>();
  function add(id: string) {
    const p = state.providers.find((item) => item.id === id);
    if (!p) return names.add("Missing provider");
    if (p.kind === "trial") return names.add(p.trial?.by ? `Trial (${p.trial.by})` : "Io Trial");
    let host = "";
    try { host = new URL(p.url ?? "").host; } catch { /* An incomplete draft. */ }
    return names.add(host && p.label !== host ? `${p.label} (${host})` : p.label);
  }
  add(graph.orchestrator.providerId);
  for (const s of graph.subagents) {
    if (s.binding.kind === "provider") add(s.binding.providerId);
    else names.add(`${s.agent} (own login)`);
    if (s.subsub?.count) add(s.subsub.providerId);
  }
  return [...names].join(", ");
}

export function newGraph(state: ModelStudioState, source?: AgentGraph): AgentGraph {
  const provider = state.providers.find((p) => !providerIssue(p));
  const graph = source ? structuredClone(source) : {
    id: "", name: "", orchestrator: { providerId: provider?.id ?? "", model: firstModel(provider) }, subagents: [],
  };
  graph.id = crypto.randomUUID();
  const name = source ? source.name.slice(0, 53) + " copy" : "New graph";
  graph.name = name;
  for (let n = 2; state.graphs.some((g) => g.name.toLowerCase() === graph.name.toLowerCase()); n++) graph.name = name + " " + n;
  for (const seat of graph.subagents) seat.id = crypto.randomUUID();
  delete graph.updatedAt;
  delete graph.updatedBy;
  return graph;
}
