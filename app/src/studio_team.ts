// Keep the exact live names and steps. A graph edit can change the configured team
// while a previous run is still working, so nesting comes from the live roster.
import { t } from "./i18n.ts";
import type { AgentInfo } from "../../src/core/wire.ts";
import type { AgentInfoGraphExt, ModelStudioState } from "./studio_types.ts";

type Live = AgentInfo & AgentInfoGraphExt;
type Row<T> = T & { child: boolean; count: string };

export function teamRows<T extends { agent: string }>(active: readonly T[], agents: readonly Live[]): Row<T>[] {
  const byName = new Map(agents.filter((a) => !a.coming && a.state === "working").map((a) => [a.name, a]));
  const listed = new Set(active.map((a) => a.agent));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const row of active) {
    const info = byName.get(row.agent);
    const parent = info?.tier === 2 && info.parent ? byName.get(info.parent) : undefined;
    if (!parent || !listed.has(parent.name) || parent.tier === 2 || parent.name === "lead" ||
      (parent.graphId && info?.graphId && parent.graphId !== info.graphId) ||
      (parent.seatId && info?.seatId && parent.seatId !== info.seatId)) {
      roots.push(row);
      continue;
    }
    const group = children.get(parent.name) ?? [];
    group.push(row);
    children.set(parent.name, group);
  }

  const rows: Row<T>[] = [];
  for (const row of roots) {
    const parent = byName.get(row.agent), group = children.get(row.agent) ?? [];
    const running = Math.max(parent?.subsubActive ?? 0, group.length);
    const limit = parent?.subsubMax ?? 0;
    const count = limit > 0 && limit >= running ? (limit === 1 ? t("{running} of 1 worker", { running }) : t("{running} of {limit} workers", { running, limit }))
      : running ? (running === 1 ? t("1 worker") : t("{n} workers", { n: running })) : "";
    rows.push({ ...row, child: false, count });
    for (const child of group) rows.push({ ...child, child: true, count: "" });
  }
  return rows;
}

/** The current seat's published model capacity. Neither token usage nor context
 * from an unrelated graph can be inferred from a helper's name. */
export function contextWindow(state: ModelStudioState | undefined, agent: AgentInfo | undefined): number | undefined {
  if (!state || !agent || agent.state !== "working") return;
  const graph = state.effectiveGraph ?? state.graphs.find((g) => g.id === state.activeGraphId);
  if (!graph || agent.graphId && graph.id !== agent.graphId) return;
  const seat = agent.seatId && agent.graphId ? graph.subagents.find((s) => s.id === agent.seatId) : undefined;
  const binding = agent.name === "lead" ? graph.orchestrator :
    agent.tier === 2 ? seat?.subsub : seat?.binding.kind === "provider" ? seat.binding : undefined;
  if (!binding) return;
  const provider = state.providers.find((p) => p.id === binding.providerId);
  return provider?.models?.find((m) => m.id === binding.model)?.window;
}
