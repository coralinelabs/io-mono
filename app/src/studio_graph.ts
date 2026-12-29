// A graph is an editable copy. The only operations that change the computer are the RPCs.
import type { Destination } from "./destination.ts";
import { t } from "./i18n.ts";
import { hostOf } from "./text.ts";
import type { AgentGraph, ModelStudioState, ProviderInfo, ProviderInput, SubAgentSeat } from "./studio_types.ts";

export function providerLabel(state: ModelStudioState, id: string): string {
  return state.providers.find((p) => p.id === id)?.label || id || t("Choose provider");
}

export function modelLabel(id: string): string {
  if (id === "trial") return t("Trial model");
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

export function providerState(p?: ProviderInfo) {
  if (!p) return { badge: t("Missing provider"), issue: t("Choose an available provider.") };
  if (p.kind === "trial") {
    if (p.status === "exhausted" || p.trial?.tokens === 0) {
      return { badge: t("Trial limit reached"), issue: t("Trial limit reached. Choose another provider.") };
    }
    if (!p.trial || p.status === "unavailable" || (p.trial.ends !== undefined && p.trial.ends <= Date.now())) {
      return { badge: t("Trial unavailable"), issue: t("Trial unavailable. Choose another provider.") };
    }
    return { badge: t("Io Trial") };
  }
  if (p.key === "missing") return { badge: t("API key required"), issue: t("Add an API key for {provider}.", { provider: p.label }) };
  if (p.status === "changed") return { badge: t("Review required"), issue: t("Review the server address for {provider}.", { provider: p.label }) };
  if (p.status === "unavailable" || p.status === "unreachable") {
    return { badge: t("Connection failed"), issue: t("Check the connection to {provider}.", { provider: p.label }) };
  }
  return { badge: t("Connected") };
}

export function providerIssue(provider: ProviderInfo | undefined): string | undefined {
  return providerState(provider).issue;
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
  field: "name" | "agent" | "role" | "provider" | "model" | "count" | "worker-role";
}

// Validate the draft in reading order. Keep distinct targets even when the same
// unavailable provider is used in multiple parts of the graph.
export function graphIssues(state: ModelStudioState, graph: AgentGraph): GraphIssue[] {
  const issues: GraphIssue[] = [];
  const add = (field: GraphIssue["field"], message: string, target?: IssueTarget) => issues.push({ field, message, target });
  const name = graph.name.trim().toLowerCase();
  if (!validLabel(graph.name, 64)) add("name", t("Give this graph a name of up to 64 characters."));
  else if (state.graphs.some((g) => g.id !== graph.id && g.name.trim().toLowerCase() === name)) {
    add("name", t("A graph already has that name."));
  }
  const check = (binding: AgentGraph["orchestrator"], target: IssueTarget) => {
    const provider = state.providers.find((p) => p.id === binding.providerId);
    const issue = providerIssue(provider);
    if (issue) add("provider", issue, target);
    else if (provider?.kind === "trial" && binding.model !== "trial") add("model", t("Choose the trial model."), target);
    else if (!/^[!-~]{1,200}$/.test(binding.model)) add("model", t("Choose a model or enter its ID."), target);
  };
  check(graph.orchestrator, { kind: "lead" });
  const max = Math.min(8, state.limits.maxSubagents);
  if (graph.subagents.length > max) {
    add("agent", t("Keep up to {max} subagents.", { max }), { kind: "seat", id: graph.subagents[max].id });
  }
  const agents = new Set<string>(), seats = new Set<string>();
  let count = 0;
  for (const seat of graph.subagents) {
    const target: IssueTarget = { kind: "seat", id: seat.id };
    if (!seat.id || seat.id === "lead" || seats.has(seat.id)) add("agent", t("Each seat needs a unique ID."), target);
    seats.add(seat.id);
    if (agents.has(seat.agent)) add("agent", t("{agent} already has a seat.", { agent: seat.agent }), target);
    agents.add(seat.agent);
    const agent = state.installedAgents.find((a) => a.name === seat.agent && a.protocol !== "unset");
    if (!agent) add("agent", t("Choose an installed agent for {seat}.", { seat: seat.label || seat.agent || t("this seat") }), target);
    if (seat.label !== undefined && !validLabel(seat.label, 40)) add("role", t("Use up to 40 characters for the role."), target);
    if (seat.binding.kind === "provider") {
      if (agent && !agent.supportsManagedModel) add("provider", t("Use {agent}’s own login.", { agent: agent.name }), target);
      else check(seat.binding, target);
    }
    if (seat.subsub) {
      const pool: IssueTarget = { kind: "pool", id: seat.id };
      if (seat.subsub.label !== undefined && !validLabel(seat.subsub.label, 40)) {
        add("worker-role", t("Use up to 40 characters for the worker role."), pool);
      }
      const n = seat.subsub.count, { maxSubSubPerAgent: limit, maxTotalSubSub: total } = state.limits;
      if (!Number.isInteger(n) || n < 1 || n > limit) {
        add("count", t("Choose 1–{limit} workers for {agent}.", { limit, agent: seat.agent }), pool);
      } else if (count <= total && count + n > total) {
        add("count", t("Use up to {total} workers in total.", { total }), pool);
      }
      count += n;
      check(seat.subsub, pool);
    }
  }
  return issues;
}

export function graphIssueDetail(state: ModelStudioState, graph: AgentGraph): GraphIssue | undefined {
  return graphIssues(state, graph)[0];
}

export function graphIssue(state: ModelStudioState, graph: AgentGraph): string | undefined {
  return graphIssueDetail(state, graph)?.message;
}

// Display the destination, even for friendly provider names. Never echo paths or query strings.
export function graphRecipients(state: ModelStudioState, graph: AgentGraph): string {
  const names = new Map<string, string>();
  function add(id: string) {
    const p = state.providers.find((item) => item.id === id);
    if (!p) return names.set(id, t("Missing provider"));
    if (p.kind === "trial") return names.set(id, p.trial?.by ? t("Trial ({provider})", { provider: p.trial.by }) : t("Io Trial"));
    let host = "";
    if (p.url) host = hostOf(p.url);
    const text = host && p.label !== host ? `${p.label} (${host})` : p.label;
    const duplicate = state.providers.some((other) => other.id !== id && other.label === p.label);
    return names.set(id, duplicate ? `${text} · ${id}` : text);
  }
  add(graph.orchestrator.providerId);
  for (const s of graph.subagents) {
    if (s.binding.kind === "provider") add(s.binding.providerId);
    else names.set(`login:${s.agent}`, t("{agent} (own login)", { agent: s.agent }));
    if (s.subsub?.count) add(s.subsub.providerId);
  }
  return [...names.values()].join(", ");
}

export function newGraph(state: ModelStudioState, source?: AgentGraph): AgentGraph {
  const provider = state.providers.find((p) => !providerIssue(p));
  const graph = source ? structuredClone(source) : {
    id: "", name: "", orchestrator: { providerId: provider?.id ?? "", model: firstModel(provider) }, subagents: [],
  };
  graph.id = crypto.randomUUID();
  const name = source ? t("{name} copy", { name: source.name.slice(0, 53) }) : t("New graph");
  graph.name = name;
  for (let n = 2; state.graphs.some((g) => g.name.toLowerCase() === graph.name.toLowerCase()); n++) graph.name = name + " " + n;
  for (const seat of graph.subagents) seat.id = crypto.randomUUID();
  delete graph.updatedAt;
  delete graph.updatedBy;
  return graph;
}

// Use stable IDs rather than names to distinguish two accounts with the same host.
// Cosmetic edits (name, role, color) never move conversation history.
export function graphRoute(graph: AgentGraph): string {
  const binding = (b: AgentGraph["orchestrator"]) => [b.providerId, b.model];
  return JSON.stringify([graph.id, binding(graph.orchestrator), graph.subagents.map((s) => [
    s.id, s.agent, s.binding.kind === "own-login" ? "login" : binding(s.binding),
    s.subsub && [binding(s.subsub), s.subsub.harness, s.subsub.count],
  ])]);
}

export function activeDestination(state: ModelStudioState): Destination | undefined {
  const current = state.effectiveGraph ?? state.graphs.find((g) => g.id === state.activeGraphId);
  return current && graphDestination(state, current);
}

export function graphDestination(state: ModelStudioState, graph: AgentGraph, replacement?: ProviderInput): Destination {
  const describe = ({ providerId, model }: AgentGraph["orchestrator"]): Destination => {
    const p = state.providers.find((x) => x.id === providerId);
    if (!p) return { provider: t("Missing provider"), model };
    if (p.kind === "trial") return { provider: p.trial?.by ?? p.label, account: t("Io Trial"), model };
    const update = replacement?.id === p.id ? replacement : undefined;
    const secret = update?.secret ?? p.secret;
    const account = update?.key ? t("New API key") : update?.clearKey ? t("No API key") :
      secret ? t("From Secrets · {name}", { name: secret }) :
      p.key === "given" ? t("Set on the computer running Io") : p.key === "kept" ? t("Saved in the vault") :
      p.key === "missing" ? t("API key required") : t("No API key");
    return { provider: update?.label ?? p.label, url: update?.url ?? p.url, as: update?.as ?? p.as, account: `${account} · ${p.id}`, model };
  };
  const lead = describe(graph.orchestrator);
  const routes = [{ role: t("Lead"), destination: lead }];
  for (const s of graph.subagents) {
    routes.push({
      role: t("Subagent · {name}", { name: s.agent }),
      destination: s.binding.kind === "provider" ? describe(s.binding) : { provider: s.agent, model: t("Own login") },
    });
    if (s.subsub) routes.push({
      role: t("Workers for {name}", { name: s.agent }), destination: describe(s.subsub),
    });
  }
  const providers = replacement ? state.providers.map((p) =>
    p.id === replacement.id ? { ...p, url: replacement.url, label: replacement.label } : p) : state.providers;
  return { ...lead, graph: graph.name, recipients: graphRecipients({ ...state, providers }, graph), routes };
}
