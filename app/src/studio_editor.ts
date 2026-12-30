import { composing } from "./ime.ts";
import { locale, t } from "./i18n.ts";
import { reviewDestination, reviewRecipients } from "./destination.ts";
import { ICON } from "./icons.ts";
import { html, S } from "./page.ts";
import { esc } from "./text.ts";
import { onPress, type Press } from "./press.ts";
import {
  activeDestination, availableAgents, firstModel, graphDestination, type GraphIssue, graphIssues, graphRecipients, graphRoute,
  newGraph, providerIssue, providerState, workerCount, workerLimit,
} from "./studio_graph.ts";
import { StudioCanvas } from "./studio_canvas.ts";
import { type Selection, StudioMap, plus, seatName } from "./studio_map.ts";
import type { AgentGraph, ModelStudioState, StudioRPC } from "./studio_types.ts";

const pencil = '<svg viewBox="0 0 18 18"><path d="m3 12-.7 3.6L6 15 15 6a2.1 2.1 0 0 0-3-3zM10 5l3 3"/></svg>';
const bin = '<svg viewBox="0 0 18 18"><path d="M2.5 5h13M7 5V2.8h4V5M4.3 5l.6 10h8.2l.6-10M7.4 8v4M10.6 8v4"/></svg>';
const option = (value: string, label: string, selected = false, disabled = false) =>
  `<option value="${esc(value)}"${selected ? " selected" : ""}${disabled ? " disabled" : ""}>${esc(label)}</option>`;
const button = (attr: string, title: string, icon: string) =>
  `<button type="button" class="gs-icon" ${attr} title="${esc(title)}" aria-label="${esc(title)}">${icon}<span>${esc(title)}</span></button>`;
const select = (id: string, title: string, choices: string) =>
  `<label class="gs-prop">${title}<select class="gs-field" id="gs-${id}">${choices}</select></label>`;

/** A different graph or helper may receive history even when the lead keeps the very same model. */
export function graphAction(
  rpc: Pick<StudioRPC, "saveGraph" | "activateGraph">,
  state: ModelStudioState,
  graph: AgentGraph,
  { dirty, activate }: { dirty: boolean; activate: boolean },
) {
  const before = state.graphs.find((x) => x.id === state.activeGraphId);
  const shown = state.n;
  return {
    review: activate && (!before || graphRoute(before) !== graphRoute(graph)),
    commit: (press: Press, fresh: boolean) => dirty
      ? rpc.saveGraph(press, graph, { activate, shown, ...(fresh ? { fresh } : {}) })
      : rpc.activateGraph(press, graph.id, shown, fresh || undefined),
  };
}

export class GraphEditor {
  #state!: ModelStudioState;
  #graph!: AgentGraph;
  #selection: Selection = { kind: "lead" };
  #map?: StudioMap;
  #canvas?: StudioCanvas;
  #view?: StudioCanvas["view"];
  #epoch = 0;
  #revision = 0;
  #rename = false;
  #notice = "";
  #conflict = false;
  #manual = false;
  #inspecting = !matchMedia("(max-width: 860px)").matches;
  #lastRemoval?: { timeStamp: number; clientX: number; clientY: number };
  busy = false;

  constructor(
    private host: HTMLElement,
    private rpc: StudioRPC,
    private saved: (next: ModelStudioState) => void,
    private providers: () => void,
    private settled: () => void,
  ) {}

  get dirty(): boolean {
    return !!this.#graph && JSON.stringify(this.#graph) !== JSON.stringify(this.#original());
  }

  #original(): AgentGraph | undefined {
    return this.#state.graphs.find((g) => g.id === this.#graph.id);
  }

  #get<T extends HTMLElement = HTMLElement>(selector: string): T {
    return this.host.querySelector<T>(selector)!;
  }

  outdated(): void {
    this.#conflict = true;
    this.#notice = "";
    if (!this.#map) return;
    this.host.querySelector<HTMLDialogElement>("dialog[open]")?.close();
    this.#footer();
  }

  show(state: ModelStudioState, providerId?: string): void {
    const draft = this.dirty;
    if (this.#conflict) return this.#render();
    this.#state = state;
    const provider = state.providers.find((p) => p.id === providerId);
    if (provider && !state.graphs.length && !draft) {
      this.#graph = newGraph(state);
      this.#graph.orchestrator = { providerId: provider.id, model: firstModel(provider) };
      this.#rename = true;
      this.#render();
    } else if (!draft) this.#load(this.#graph?.id);
    else this.#render();
  }

  suspend(): void {
    if (this.#canvas) this.#view = this.#canvas.view;
    this.#canvas?.destroy();
    this.#canvas = undefined;
    this.#map?.destroy();
    this.#map = undefined;
    this.#epoch++;
  }

  destroy(): void {
    this.suspend();
    this.#view = undefined;
  }

  #load(id?: string): void {
    const state = this.#state;
    const graph = state.graphs.find((g) => g.id === id) ?? state.graphs.find((g) => g.id === state.activeGraphId) ?? state.graphs[0];
    this.#graph = graph ? structuredClone(graph) : newGraph(state);
    this.#selection = { kind: "lead" };
    this.#manual = false;
    this.#notice = "";
    this.#rename = !graph;
    this.#render();
  }

  #render(): void {
    this.suspend();
    const g = this.#graph, state = this.#state, original = this.#original(), active = g.id === state.activeGraphId;
    const graphs = state.graphs.map((x) => option(x.id, x.id === g.id ? g.name : x.name, x.id === g.id)).join("");
    html(this.host, `<div class="gs-tools">
      <div class="gs-heading">
        ${this.#rename ? `<input class="gs-field" id="graph-name" autocomplete="off" aria-label="${esc(t("Graph name"))}" maxlength="64" value="${esc(g.name)}">
          ${button("data-finish-name", t("Done"), ICON.check)}` :
        `<label class="gs-select"><strong dir="auto" title="${esc(g.name)}">${esc(g.name || t("Untitled"))}</strong>${ICON.next}
          <select id="graph-select" aria-label="${esc(t("Choose a graph"))}">${original ? "" : option(g.id, g.name, true)}${graphs}</select></label>
        ${active ? `<span class="gs-active" data-pending="${!!state.held}">${esc(state.held ? t("Pending") : t("Active"))}</span>` : ""}`}
      </div>
      <button type="button" data-graph-new class="gs-btn quiet">${plus} ${esc(t("New graph"))}</button>
      <div class="gs-operations">
        <button class="gs-icon" data-more type="button" aria-expanded="false" aria-controls="gs-ops" aria-label="${esc(t("Graph actions"))}">•••</button>
        <div id="gs-ops" role="group" aria-label="${esc(t("Graph actions"))}">
          ${this.#rename ? "" : button("data-graph-rename", t("Rename graph"), pencil)}
          ${button("data-graph-duplicate", t("Duplicate graph"), ICON.copy)}
          ${original && !active ? button("data-graph-delete", t("Delete graph"), bin) : ""}
        </div>
      </div>
    </div>
    <div class="gs-work">
      <div class="gs-summary"><span id="gs-total"></span><button type="button" class="gs-btn quiet" data-add-seat>${plus} ${esc(t("Add subagent"))}</button></div>
      <div class="gs-stage" role="group" aria-label="${esc(t("Agent graph"))}"></div>
      <div class="gs-inspector" id="gs-inspector" role="group" aria-label="${esc(t("Selected seat"))}" aria-describedby="gs-seat-name"${this.#inspecting ? "" : " hidden"}></div>
    </div><div class="gs-foot"><div class="gs-context"><span role="status" class="gs-error"></span><div class="gs-recipients"></div></div><div class="gs-actions"></div></div>`);
    const ops = this.#get(".gs-operations"), more = this.#get("[data-more]");
    const collapse = () => more.setAttribute("aria-expanded", "false");
    more.onclick = () => {
      const open = more.getAttribute("aria-expanded") !== "true";
      more.setAttribute("aria-expanded", String(open));
      if (open) this.#get("#gs-ops button").focus();
    };
    ops.addEventListener("focusout", (e) => {
      if (!ops.contains(e.relatedTarget as Node | null)) collapse();
    });
    ops.onkeydown = (e) => {
      if (e.key !== "Escape" || composing(e) || more.getAttribute("aria-expanded") !== "true") return;
      e.preventDefault();
      e.stopPropagation();
      collapse();
      more.focus();
    };
    const graphSelect = this.#get<HTMLSelectElement>("#graph-select");
    if (graphSelect) graphSelect.onchange = () => {
      const next = graphSelect.value;
      graphSelect.value = g.id;
      this.#guard(() => this.#load(next));
    };
    const name = this.#get<HTMLInputElement>("#graph-name");
    if (name) {
      name.oninput = () => { g.name = name.value; this.#footer(); };
      const done = (cancel: boolean) => {
        g.name = cancel ? original?.name ?? g.name : g.name.trim();
        this.#rename = false;
        this.#render();
        this.#get("#graph-select").focus();
      };
      name.onkeydown = (e) => {
        if (composing(e) || !["Enter", "Escape"].includes(e.key)) return;
        e.preventDefault();
        done(e.key === "Escape");
      };
      this.#get("[data-finish-name]").onclick = () => done(false);
      name.focus();
      name.select();
    } else this.#get("[data-graph-rename]").onclick = () => { this.#rename = true; this.#render(); };
    const create = (copy?: AgentGraph) => {
      this.#graph = newGraph(state, copy);
      this.#selection = { kind: "lead" };
      this.#notice = "";
      this.#rename = true;
      this.#manual = false;
      this.#render();
    };
    this.#get("[data-graph-new]").onclick = () => this.#guard(() => create());
    // Duplicating preserves the draft in the new graph and leaves the saved graph untouched.
    this.#get("[data-graph-duplicate]").onclick = () => create(g);
    const del = this.#get("[data-graph-delete]");
    if (del) del.onclick = () => {
      if (more.offsetWidth) more.focus();
      collapse();
      this.#prompt(t("Delete “{name}”?", { name: original!.name }), "delete", (p) =>
        this.#write(() => this.rpc.deleteGraph(p!, g.id, state.n)));
    };
    this.#map = new StudioMap(this.#get(".gs-stage"));
    this.#canvas = new StudioCanvas(this.#get(".gs-stage"), g.id, () => this.#map?.layout(), this.#view);
    this.#lastRemoval = undefined;
    this.#get(".gs-work").onclick = (e) => {
      const btn = (e.target as HTMLElement).closest("button");
      if (!btn || this.busy) return;
      if (btn.matches("[data-add-seat],[data-seat],[data-workers]")) this.#lastRemoval = undefined;
      if (btn.hasAttribute("data-add-seat")) return this.#add();
      const id = btn.dataset.seat, workers = btn.dataset.workers;
      if (id) this.#select(id === "lead" ? { kind: "lead" } : { kind: "seat", id });
      if (workers) {
        const s = g.subagents.find((s) => s.id === workers)!;
        if (!s.subsub) {
          if (!workerLimit(state, g, s)) return;
          s.subsub = { count: 1, ...g.orchestrator };
        }
        this.#select({ kind: "pool", id: workers });
      }
    };
    this.#draw();
    this.#inspector();
  }

  #draw(): void {
    const state = this.#state, g = this.#graph, n = g.subagents.length, workers = workerCount(g);
    this.#map?.draw(state, g, this.#selection, graphIssues(state, g));
    this.#canvas?.refresh();
    this.#syncInspector();
    this.#get("#gs-total").textContent = n ? `${n === 1 ? t("1 subagent") : t("{n} subagents", { n })} · ${workers === 1 ? t("1 worker") : t("{n} workers", { n: workers })}` : t("Solo");
    const add = this.#get<HTMLButtonElement>(".gs-summary [data-add-seat]");
    add.hidden = n === 0;
    add.disabled = n >= Math.min(8, state.limits.maxSubagents) || !availableAgents(state, g).length;
    add.title = add.disabled ? t("No more subagent seats available") : "";
    for (const b of this.host.querySelectorAll<HTMLButtonElement>(".gs-empty-pool")) {
      b.disabled = !state.limits.maxSubSubPerAgent || workers >= state.limits.maxTotalSubSub;
      if (b.disabled) b.title = t("Worker limit reached");
    }
    this.#footer();
  }

  // The diagram replaces its controls during edits. Resolve the selected node
  // again on close so focus returns to the current seat, even after a rename.
  #syncInspector(): void {
    this.#get(".gs-inspector").hidden = !this.#inspecting;
    for (const node of this.host.querySelectorAll(".gs-node[data-seat], .gs-node[data-workers]:not(.gs-empty-pool)")) {
      node.setAttribute("aria-controls", "gs-inspector");
      node.setAttribute("aria-expanded", String(this.#inspecting && node.getAttribute("aria-pressed") === "true"));
    }
  }

  #closeInspector(): void {
    this.#inspecting = false;
    this.#syncInspector();
    const node = this.#get('.gs-node[aria-pressed="true"]');
    node?.focus({ preventScroll: true });
    node?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  #select(next: Selection): void {
    this.#selection = next;
    this.#inspecting = true;
    this.#manual = false;
    this.#notice = "";
    this.#draw();
    this.#inspector();
    const pane = this.#get(".gs-inspector");
    pane.scrollTop = 0;
    pane.scrollIntoView({ block: "nearest" });
    this.#get("#gs-seat-name").focus({ preventScroll: true });
  }

  #add(): void {
    const state = this.#state, g = this.#graph, agent = availableAgents(state, g)[0];
    if (!agent || g.subagents.length >= Math.min(8, state.limits.maxSubagents)) return;
    const id = crypto.randomUUID();
    g.subagents.push({ id, agent: agent.name, binding: agent.supportsManagedModel
      ? { kind: "provider", ...g.orchestrator } : { kind: "own-login" } });
    this.#select({ kind: "seat", id });
    this.#get("#gs-agent").focus();
  }

  #inspector(): void {
    // Controls are drawn independently of the diagram, so updating a label never replaces the field being edited.
    const state = this.#state, g = this.#graph, selection = this.#selection;
    const s = selection.kind !== "lead" ? g.subagents.find((x) => x.id === selection.id)! : undefined;
    const agent = selection.kind === "seat" ? s : undefined, pool = selection.kind === "pool" ? s?.subsub : undefined;
    const target = pool ?? (agent ? agent.binding.kind === "provider" ? agent.binding : undefined : g.orchestrator);
    const provider = state.providers.find((p) => p.id === target?.providerId);
    const installed = state.installedAgents.find((a) => a.name === agent?.agent);
    const options = state.providers.map((p) => option("p:" + p.id, `${p.label} · ${providerState(p).badge}`, p.id === target?.providerId,
      !!providerIssue(p) || !!agent && !installed?.supportsManagedModel)).join("");
    const models = provider?.models ?? [];
    const manual = this.#manual || !models.length && provider?.kind !== "trial";
    const explicit = target && !models.some((m) => m.id === target.model);
    const limit = s && workerLimit(state, g, s);
    const sub = agent ? availableAgents(state, g, agent.id) : [];
    const role = agent ? t("Subagent") : pool ? t("Workers for {name}", { name: seatName(s!) }) : t("Lead");
    const title = () => agent ? seatName(agent) : pool
      ? pool.label || (pool.count === 1 ? t("1 worker") : t("{n} workers", { n: pool.count })) : S.name;
    const host = provider?.url && URL.canParse(provider.url) ? new URL(provider.url).host : "";
    const pane = this.#get(".gs-inspector");
    html(pane, `<div class="gs-inspector-head">
        <div><span class="gs-seat-role" id="gs-seat-role" dir="auto">${esc(role)}</span>
        <h3 id="gs-seat-name" tabindex="-1" dir="auto" aria-describedby="gs-seat-role">${esc(title())}</h3></div>
        <button type="button" class="gs-icon" data-inspector-close aria-label="${esc(t("Close sidebar"))}">${ICON.x}</button>
      </div>
      <div class="gs-props">
      ${agent ? select("agent", t("Agent"), (sub.some((a) => a.name === agent.agent) ? "" : option("", agent.agent + " · " + t("Unavailable"), true, true)) +
        sub.map((a) => option(a.name, a.name, a.name === agent.agent)).join("")) +
        `<label class="gs-prop">${esc(t("Role"))}<input type="text" class="gs-field" id="gs-role" value="${esc(agent.label ?? "")}" placeholder="${esc(t("Optional"))}" maxlength="40"></label>` : ""}
      ${pool ? select("count", t("Workers"), Array.from({ length: Math.max(limit!, pool.count) + 1 }, (_, i) =>
        option(String(i), i ? String(i) : t("None"), pool.count === i, i > limit!)).join("")) +
        `<label class="gs-prop">${esc(t("Worker role"))}<input class="gs-field" id="gs-worker-role" value="${esc(pool.label ?? "")}" placeholder="${esc(t("Optional"))}" maxlength="40"></label>` : ""}
      ${select("provider", t("Provider"), (target && !provider ? option("", t("Choose a provider"), true, true) : "") + options +
        (agent ? option("login", t("Own login"), !target) : ""))}
      ${!target ? "" : manual ? `<label class="gs-prop">${esc(t("Model ID"))}<input class="gs-field" id="gs-model" spellcheck="false" autocomplete="off" maxlength="200" value="${esc(target.model)}"></label>`
        : select("model", t("Model"), (explicit ? option(target.model, target.model || t("Choose a model"), true) : "") +
        models.map((m) => option(m.id, m.id === "trial" && provider?.kind === "trial" ? t("Trial model") : m.id, target.model === m.id)).join("") +
        (provider?.kind === "trial" ? "" : option("", t("Enter model ID…"))))}
      </div>
      <div class="gs-seat-info">
        ${host ? `<bdi>${esc(host)}</bdi>` : ""}
        <div class="gs-capacity" hidden><span>${esc(t("Context window"))}</span><b></b></div>
      </div>
      ${s ? `<button type="button" class="gs-remove" data-remove-seat>${esc(pool ? t("Remove workers") : t("Remove subagent"))}</button>` :
        `<button type="button" class="gs-remove" data-manage>${esc(t("Manage providers"))}</button>`}`);
    const details = () => {
      this.#get("#gs-seat-name").textContent = title();
      // A model's published capacity is separate from actual task token usage.
      const capacity = models.find((m) => m.id === target?.model)?.window;
      const badge = this.#get(".gs-capacity");
      badge.hidden = !capacity;
      this.#get(".gs-capacity b").textContent = capacity ? t("{count} tokens", { count: capacity.toLocaleString(locale) }) : "";
    };
    details();
    this.#get("[data-inspector-close]").onclick = () => this.#closeInspector();
    pane.onkeydown = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || composing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      this.#closeInspector();
    };
    this.#markFields(graphIssues(state, g));
    const change = (key: string, apply: (value: string) => void) => {
      const field = this.#get<HTMLSelectElement>("#gs-" + key);
      if (!field) return;
      field.onchange = () => {
        this.#notice = "";
        this.#manual = false;
        apply(field.value);
        if (!field.isConnected) return;
        this.#draw();
        this.#inspector();
        const next = this.#get<HTMLInputElement>("#gs-" + key);
        next?.focus({ preventScroll: true });
        if (next instanceof HTMLInputElement) next.select();
      };
    };
    const type = (key: string, apply: (value: string) => void) => {
      const field = this.#get<HTMLInputElement>("#gs-" + key);
      field.oninput = () => { this.#notice = ""; apply(field.value); details(); this.#draw(); };
    };
    if (agent) {
      change("agent", (v) => {
        agent.agent = v;
        if (!state.installedAgents.find((a) => a.name === v)?.supportsManagedModel) agent.binding = { kind: "own-login" };
      });
      type("role", (v) => {
        if (v.trim()) agent.label = v.trim();
        else delete agent.label;
      });
    }
    change("provider", (v) => {
      if (agent && v === "login") { agent.binding = { kind: "own-login" }; return; }
      const p = state.providers.find((p) => "p:" + p.id === v);
      if (!p) return;
      const binding = { providerId: p.id, model: firstModel(p) };
      if (agent) agent.binding = { kind: "provider", ...binding };
      else Object.assign(target!, binding);
    });
    if (target) {
      if (manual) type("model", (v) => target.model = v.trim());
      else change("model", (v) => {
        if (!v) this.#manual = true;
        else target.model = v;
      });
    }
    if (s) {
      const remove = () => {
        if (pool) delete s.subsub;
        else g.subagents = g.subagents.filter((seat) => seat !== s);
        this.#select(pool ? { kind: "seat", id: s.id } : { kind: "lead" });
      };
      // Removing workers replaces this control with Remove subagent in the same spot.
      // The second click of a double-click still belongs to the old control.
      this.#get("[data-remove-seat]").onclick = (e) => {
        if (this.#repeatRemoval(e)) return;
        this.#lastRemoval = e.detail ? { timeStamp: e.timeStamp, clientX: e.clientX, clientY: e.clientY } : undefined;
        remove();
      };
      if (pool) {
        change("count", (value) => value === "0" ? remove() : pool.count = Number(value));
        type("worker-role", (v) => {
          if (v.trim()) pool.label = v.trim();
          else delete pool.label;
        });
      }
    } else this.#get("[data-manage]").onclick = (e) => { if (!this.#repeatRemoval(e)) this.providers(); };
  }

  #repeatRemoval(e: MouseEvent): boolean {
    const last = this.#lastRemoval;
    return !!(last && e.detail && e.timeStamp - last.timeStamp < 550 &&
      Math.hypot(e.clientX - last.clientX, e.clientY - last.clientY) < 6);
  }

  #markFields(issues: GraphIssue[]): void {
    const selection = this.#selection;
    for (const field of this.host.querySelectorAll(".gs-field")) {
      const invalid = issues.some(({ target, field: key }) => {
        if (key === "name") return field.id === "graph-name";
        return field.id === "gs-" + key && target?.kind === selection.kind &&
          (selection.kind === "lead" || target.kind !== "lead" && target.id === selection.id);
      });
      if (invalid) field.setAttribute("aria-invalid", "true");
      else field.removeAttribute("aria-invalid");
    }
  }

  #jump(issue: GraphIssue): void {
    if (issue.target) {
      this.#select(issue.target);
      this.#get("#gs-" + issue.field)?.focus();
    } else {
      this.#rename = true;
      this.#render();
    }
  }

  #issueLabel(issue: GraphIssue): string {
    const target = issue.target;
    if (!target) return issue.message;
    const s = target.kind === "lead" ? undefined : this.#graph.subagents.find((seat) => seat.id === target.id);
    const name = !s ? t("Lead") : target.kind === "pool" ? t("Workers for {name}", { name: seatName(s) }) : seatName(s);
    return `${name} · ${issue.message}`;
  }

  #listIssues(issues: GraphIssue[]): void {
    const d = document.createElement("dialog");
    d.className = "gs-prompt gs-issues";
    d.setAttribute("aria-label", t("Graph issues"));
    html(d, `<strong>${esc(t("Graph issues"))}</strong><ol>${issues.map((issue) =>
      `<li><button type="button" class="gs-error-jump">${esc(this.#issueLabel(issue))}</button></li>`
    ).join("")}</ol><button type="button" class="gs-btn">${esc(t("Close"))}</button>`);
    this.host.append(d);
    d.onclose = () => d.remove();
    d.querySelector<HTMLButtonElement>(".gs-btn")!.onclick = () => d.close();
    d.querySelectorAll<HTMLButtonElement>("li button").forEach((btn, i) => btn.onclick = () => {
      d.close();
      this.#jump(issues[i]);
    });
    d.showModal();
  }

  #footer(): void {
    const g = this.#graph, state = this.#state, active = state.activeGraphId === g.id;
    const issues = graphIssues(state, g), issue = issues[0], dirty = this.dirty, revision = ++this.#revision;
    this.#markFields(issues);
    const foot = this.#get(".gs-foot");
    const status = this.#get(".gs-foot .gs-error");
    const recEl = this.#get(".gs-foot .gs-recipients");
    const actionsEl = this.#get(".gs-foot .gs-actions");
    const warning = this.#notice || (this.#conflict ? t("Models changed on another device. Reload to review.") : "");
    const del = this.#get<HTMLButtonElement>("[data-graph-delete]");
    if (del) del.disabled = this.#conflict;
    status.hidden = !warning && !issue;
    if (warning || !issue) status.textContent = warning;
    else {
      const count = issues.length === 1 ? t("1 issue to fix") : t("{n} issues to fix", { n: issues.length });
      html(status, `<button type="button" class="gs-error-jump" data-show-issues>${esc(count)}</button>
        <button type="button" class="gs-error-jump" data-first-issue>${esc(t("Show first"))}</button>
        <span class="gs-first-issue">${esc(this.#issueLabel(issue))}</span>`);
      this.#get("[data-show-issues]").onclick = () => this.#listIssues(issues);
      this.#get("[data-first-issue]").onclick = () => this.#jump(issue);
    }
    recEl.hidden = !!issue || !!warning;
    if (!recEl.hidden) {
      const current = state.effectiveGraph;
      const pending = state.held && active ? t("Applies after this task") +
        (current ? ` · ${t("Current")} · ${current.name} · ${current.orchestrator.model}` : "") : "";
      html(recEl, `<span>${pending ? `<strong>${esc(pending)}</strong><br>` : ""}${esc(t("Configured recipients"))} · <b>${esc(graphRecipients(state, g))}</b></span>
        <button type="button" class="gs-remove" data-recipients>${esc(t("Review all"))}</button>`);
      this.#get("[data-recipients]").onclick = () => reviewRecipients(this.host, graphDestination(state, g));
    }
    html(actionsEl, `${this.#conflict ? `<button type="button" class="gs-btn" data-reload>${esc(t("Reload"))}</button>` : ""}
      ${dirty ? `<button type="button" class="gs-btn quiet" data-reset>${esc(t("Revert"))}</button>` : ""}
      ${dirty || active ? `<button class="gs-btn${active ? " primary" : ""}" data-graph-save type="button"${issue || !dirty || this.#conflict ? " disabled" : ""}>${esc(active ? t("Apply changes") : t("Save"))}</button>` : ""}
      ${active ? "" : `<button class="gs-btn primary" data-graph-activate type="button"${issue || this.#conflict ? " disabled" : ""}>${esc(dirty ? t("Save & use") : t("Use graph"))}</button>`}`);
    const reset = this.#get("[data-reset]");
    if (reset) reset.onclick = () => this.#guard(() => this.#load(g.id));
    const reload = this.#get("[data-reload]");
    if (reload) reload.onclick = () => this.#guard(() => this.#write(() => this.rpc.studio(), g.id));
    for (const btn of foot.querySelectorAll<HTMLButtonElement>("[data-graph-save],[data-graph-activate]")) {
      if (btn.disabled) continue;
      const activate = btn.hasAttribute("data-graph-activate") || active;
      const snapshot = structuredClone(g);
      snapshot.name = snapshot.name.trim();
      const action = graphAction(this.rpc, state, snapshot, { dirty, activate });
      const still = () => revision === this.#revision && !this.busy && btn.isConnected && !graphIssues(state, snapshot).length;
      const commit = (p: Press, fresh: boolean) => this.#write(() => action.commit(p, fresh), snapshot.id);
      onPress(btn, `graph:${state.n}:${g.id}:${revision}:${activate}`, {
        still, stale: () => this.#footer(),
        act: (p) => {
          if (!action.review) return void commit(p, false);
          reviewDestination({
            current: activeDestination(state), next: graphDestination(state, snapshot), fresh: this.rpc.freshContext?.() ?? state.freshContext,
            still, commit, stale: () => this.#footer(), parent: this.host,
          });
        },
      });
    }
  }

  async #write(action: () => Promise<ModelStudioState>, id?: string): Promise<void> {
    if (this.busy) return;
    this.busy = this.host.inert = true;
    this.host.setAttribute("aria-busy", "true");
    const epoch = this.#epoch;
    try {
      const next = await action();
      if (epoch !== this.#epoch) return;
      this.#state = next;
      this.#conflict = false;
      this.saved(next);
      this.#load(id);
    } catch (err) {
      if (epoch !== this.#epoch) return;
      this.#notice = err instanceof Error ? err.message : t("Couldn’t update the graph.");
      this.#conflict ||= (err as { code?: string })?.code === "conflict" || /stale|changed|another device|reload/i.test(this.#notice);
      this.#footer();
    } finally {
      this.busy = this.host.inert = false;
      this.host.removeAttribute("aria-busy");
      if (this.#map) this.settled();
      if (this.#map) this.#get("[data-reload], #graph-select, #graph-name")?.focus({ preventScroll: true });
    }
  }

  #guard(action: () => void): void {
    if (this.dirty) this.#prompt(t("Discard unsaved changes?"), "discard", action);
    else action();
  }

  #prompt(question: string, action: "discard" | "delete", act: (p?: Press) => void): void {
    const prompt = document.createElement("dialog");
    prompt.className = "gs-prompt";
    prompt.setAttribute("aria-label", question);
    html(prompt, `<strong>${esc(question)}</strong><div><button type="button" class="gs-btn" autofocus>${esc(t("Cancel"))}</button>
      <button type="button" class="gs-btn danger" data-confirm ${action === "discard" ? "data-graph-discard" : ""}>${esc(action === "delete" ? t("Delete") : t("Discard"))}</button></div>`);
    this.host.append(prompt);
    prompt.onclose = () => prompt.remove();
    prompt.querySelector("button")!.onclick = () => prompt.close();
    const ok = prompt.querySelector<HTMLButtonElement>("[data-confirm]")!;
    if (action === "delete") {
      onPress(ok, "delete-graph:" + this.#graph.id + ":" + this.#state.n, { still: () => !this.#conflict && prompt.open, act: (p) => { prompt.close(); act(p); } });
    } else ok.onclick = () => { prompt.close(); act(); };
    prompt.showModal();
  }
}
