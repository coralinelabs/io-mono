import { t } from "./i18n.ts";
import { ICON, PAIRS } from "./icons.ts";
import { S, html } from "./page.ts";
import { esc } from "./text.ts";
import { type GraphIssue, modelLabel, providerLabel, providerState } from "./studio_graph.ts";
import type { AgentGraph, ModelStudioState, SubAgentSeat } from "./studio_types.ts";

export type Selection = { kind: "lead" } | { kind: "seat" | "pool"; id: string };
export const plus = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>';
const stack = '<svg viewBox="0 0 18 18" aria-hidden="true"><path d="m2 6 7-3.5L16 6 9 9.5zM2 9l7 3.5L16 9M2 12l7 3.5 7-3.5"/></svg>';

export function seatName(s: SubAgentSeat): string {
  return s.label?.trim() || s.agent;
}

function displayModel(id: string): string {
  return modelLabel(id).replace(/-(?=[A-Za-z0-9])/g, " ") || t("Choose a model");
}

function collidingModels(graph: AgentGraph): Set<string> {
  const seen = new Map<string, Set<string>>();
  const record = (providerId: string, model: string) => {
    const key = displayModel(model).toLowerCase();
    let set = seen.get(key);
    if (!set) seen.set(key, set = new Set());
    set.add(providerId);
  };
  record(graph.orchestrator.providerId, graph.orchestrator.model);
  for (const s of graph.subagents) {
    if (s.binding.kind === "provider") record(s.binding.providerId, s.binding.model);
    if (s.subsub) record(s.subsub.providerId, s.subsub.model);
  }
  return new Set([...seen].filter(([, providers]) => providers.size > 1).map(([k]) => k));
}

function modelCaption(state: ModelStudioState, providerId: string, model: string, collisions: Set<string>): string {
  const base = displayModel(model);
  const p = state.providers.find((item) => item.id === providerId);
  const status = providerState(p);
  if (status.issue) return status.badge;
  const full = p?.models?.some((m) => m.id !== model && displayModel(m.id) === base) ? model : base;
  return collisions.has(base.toLowerCase()) ? `${full} · ${providerLabel(state, providerId)}` : full;
}

function branch(state: ModelStudioState, s: SubAgentSeat, i: number, selection: Selection, collisions: Set<string>, issues: GraphIssue[] = []): string {
  const { binding: b, subsub: pool } = s;
  const target = b.kind === "provider" ? `${providerLabel(state, b.providerId)} · ${b.model}` : t("Own login");
  const short = b.kind === "provider" ? modelCaption(state, b.providerId, b.model, collisions) : target;
  const name = seatName(s);
  const poolShown = pool ? modelCaption(state, pool.providerId, pool.model, collisions) : "";
  const role = pool?.label?.trim();
  const workerLabel = pool ? [role, `${pool.count} × ${poolShown}`].filter(Boolean).join(" · ") : t("Add workers");
  const selected = selection.kind !== "lead" && selection.id === s.id;
  const seatInvalid = issues.some(({ target }) => target?.kind === "seat" && target.id === s.id);
  const poolInvalid = issues.some(({ target }) => target?.kind === "pool" && target.id === s.id);
  return `<div class="gs-branch${selected ? " gs-path" : ""}" data-color="${s.color ?? i}">
    <button type="button" data-seat="${esc(s.id)}" class="gs-node gs-agent${seatInvalid ? " gs-invalid" : ""}" aria-pressed="${selected && selection.kind === "seat"}"${seatInvalid ? ' aria-invalid="true"' : ""}
      title="${esc(s.agent)} · ${esc(target)}" aria-label="${esc(t("Subagent"))}, ${esc(name)}, ${esc(s.agent)}, ${esc(target)}${seatInvalid ? ", " + esc(t("Needs attention")) : ""}">
      <span class="gs-ident"><i></i><strong dir="auto">${esc(name)}</strong></span>
      <span class="gs-runtime" dir="auto">${esc(s.label?.trim() ? t("Subagent · {name}", { name: s.agent }) : t("Subagent"))}</span>
      <span class="gs-model" dir="auto">${esc(short)}</span>
    </button>
    <button type="button" data-workers="${esc(s.id)}" class="gs-node gs-pool${pool ? pool.count > 1 ? " gs-stack" : "" : " gs-empty-pool"}${poolInvalid ? " gs-invalid" : ""}"
      aria-pressed="${selected && selection.kind === "pool"}"${poolInvalid ? ' aria-invalid="true"' : ""}
      aria-label="${esc(t("Workers for {name}", { name }))}, ${esc(workerLabel)}${poolInvalid ? ", " + esc(t("Needs attention")) : ""}" title="${esc(pool ? [role, providerLabel(state, pool.providerId), pool.model].filter(Boolean).join(" · ") : t("Add workers to {name}", { name }))}">
      ${pool ? `${role ? `<strong class="gs-pool-name" dir="auto">${esc(role)}</strong>` : ""}<span class="gs-count">${stack}${esc(pool.count === 1 ? t("1 worker") : t("{n} workers", { n: pool.count }))}</span>
      <span class="gs-model" dir="auto">${esc(poolShown)}</span>` : `${plus} ${esc(t("Add workers"))}`}</button></div>`;
}

export class StudioMap {
  #root: HTMLElement;
  #observer: ResizeObserver;
  #columns = 0;
  #frame = 0;
  constructor(root: HTMLElement) {
    this.#root = root;
    // Switching between tree and row can change our own height. Apply it on
    // the next frame, outside the observer delivery cycle.
    this.#observer = new ResizeObserver(() => {
      cancelAnimationFrame(this.#frame);
      this.#frame = requestAnimationFrame(() => this.layout());
    });
    this.#observer.observe(root);
  }

  destroy(): void {
    this.#observer.disconnect();
    cancelAnimationFrame(this.#frame);
  }

  draw(state: ModelStudioState, graph: AgentGraph, selection: Selection, issues: GraphIssue[] = []): void {
    const { model, providerId } = graph.orchestrator, subs = graph.subagents;
    this.#columns = subs.length;
    const available = state.installedAgents.some((a) => a.protocol !== "unset");
    const label = providerLabel(state, providerId);
    const collisions = collidingModels(graph);
    const leadInvalid = issues.some(({ target }) => target?.kind === "lead");
    html(this.#root, `<svg class="gs-lines" aria-hidden="true"></svg>
      <button type="button" data-seat="lead" class="gs-node gs-lead${leadInvalid ? " gs-invalid" : ""}" aria-pressed="${selection.kind === "lead"}"${leadInvalid ? ' aria-invalid="true"' : ""}
        title="${esc(label)} · ${esc(model)}" aria-label="${esc(S.name)}, ${esc(t("Lead"))}, ${esc(label)}, ${esc(model)}${leadInvalid ? ", " + esc(t("Needs attention")) : ""}">
        <span class="gs-mark">${ICON.mark}</span>
        <span><span class="gs-lead-name"><strong dir="auto">${esc(S.name)}</strong><small>${esc(t("Lead"))}</small></span><span class="gs-model" dir="auto">${esc(modelCaption(state, providerId, model, collisions))}</span></span>
      </button>
      <div class="gs-branches">${subs.length ? subs.map((s, i) => branch(state, s, i, selection, collisions, issues)).join("") :
        available ? `<button type="button" class="gs-node gs-start" data-add-seat>${plus} ${esc(t("Add subagent"))}</button>`
        : `<span class="gs-solo">${esc(t("No subagents installed"))}</span>`}</div>`);
    for (const el of this.#root.querySelectorAll<HTMLElement>(".gs-branch")) {
      const pair = PAIRS[Number(el.dataset.color)] ?? PAIRS[0];
      el.style.setProperty("--tone-day", pair[0]);
      el.style.setProperty("--tone-night", pair[1]);
    }
    this.layout();
  }

  layout(): void {
    const root = this.#root;
    const lead = root.querySelector<HTMLElement>(".gs-lead");
    if (!lead || !root.clientWidth) return;
    // Only change orientation when a full row would squeeze a seat below its legible width.
    const narrow = this.#columns > 0 && root.clientWidth < Math.max(490, this.#columns * 144 - 12);
    root.classList.toggle("gs-tree", narrow);
    const svg = root.querySelector<SVGSVGElement>(".gs-lines")!;
    const origin = root.getBoundingClientRect(), rect = lead.getBoundingClientRect();
    svg.setAttribute("viewBox", `0 0 ${origin.width} ${origin.height}`);
    const x = rect.left - origin.left + rect.width / 2, y = rect.bottom - origin.top;
    const links: SVGPathElement[] = [];
    const line = (d: string, selected = false) => {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      if (selected) path.classList.add("chosen");
      links.push(path);
    };
    for (const node of root.querySelectorAll<HTMLElement>(".gs-agent,.gs-start,.gs-solo")) {
      const box = node.getBoundingClientRect(), ax = box.left - origin.left, ay = box.top - origin.top;
      const cx = ax + box.width / 2, cy = ay + box.height / 2;
      const active = node.parentElement!.classList.contains("gs-path");
      if (narrow) {
        const tx = rect.left - origin.left + 17;
        line(`M${tx} ${y}V${cy - 9}q0 9 9 9H${ax}`, active);
      } else {
        const bend = (ay + y) / 2;
        line(`M${x} ${y} C${x} ${bend + 8},${cx} ${bend - 8},${cx} ${ay}`, active);
      }
      const pool = node.nextElementSibling?.getBoundingClientRect();
      if (!pool) continue;
      const px = pool.left - origin.left, py = pool.top - origin.top;
      const chosen = node.nextElementSibling?.getAttribute("aria-pressed") === "true";
      if (narrow && py < ay + box.height) line(`M${ax + box.width} ${cy}H${px}`, chosen);
      else if (narrow) line(`M${ax + 16} ${ay + box.height}V${py + pool.height / 2 - 8}q0 8 8 8H${px}`, chosen);
      else line(`M${cx} ${ay + box.height}V${py}`, chosen);
    }
    svg.replaceChildren(...links);
  }
}
