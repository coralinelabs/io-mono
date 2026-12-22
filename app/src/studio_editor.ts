import { ICON } from "./icons.ts";
import { html } from "./page.ts";
import { esc } from "./text.ts";
import { onPress, type Press } from "./press.ts";
import {
  availableAgents, firstModel, graphIssueDetail, graphRecipients, modelLabel, newGraph, providerIssue, workerCount, workerLimit,
} from "./studio_graph.ts";
import { type Selection, StudioMap, plus, seatName } from "./studio_map.ts";
import type { AgentGraph, ModelStudioState, StudioRPC } from "./studio_types.ts";

const pencil = '<svg viewBox="0 0 18 18"><path d="m3 12-.7 3.6L6 15 15 6a2.1 2.1 0 0 0-3-3zM10 5l3 3"/></svg>';
const bin = '<svg viewBox="0 0 18 18"><path d="M2.5 5h13M7 5V2.8h4V5M4.3 5l.6 10h8.2l.6-10M7.4 8v4M10.6 8v4"/></svg>';
const option = (value: string, label: string, selected = false, disabled = false) =>
  `<option value="${esc(value)}"${selected ? " selected" : ""}${disabled ? " disabled" : ""}>${esc(label)}</option>`;
const button = (attr: string, title: string, icon: string) =>
  `<button type="button" class="gs-icon" ${attr} title="${esc(title)}" aria-label="${esc(title)}">${icon}</button>`;
const select = (id: string, title: string, choices: string) =>
  `<label class="gs-prop">${title}<select class="gs-field" id="gs-${id}">${choices}</select></label>`;

export class GraphEditor {
  #state!: ModelStudioState;
  #graph!: AgentGraph;
  #selection: Selection = { kind: "lead" };
  #map?: StudioMap;
  #epoch = 0;
  #revision = 0;
  #rename = false;
  #notice = "";
  #conflict = false;
  #manual = false;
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
    this.host.querySelector<HTMLDialogElement>(".gs-prompt[open]")?.close();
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
    this.#map?.destroy();
    this.#map = undefined;
    this.#epoch++;
  }

  destroy(): void {
    this.suspend();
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
        ${this.#rename ? `<input class="gs-field" id="graph-name" autocomplete="off" aria-label="Graph name" maxlength="64" value="${esc(g.name)}">
          ${button("data-finish-name", "Done", ICON.check)}` :
        `<label class="gs-select"><strong dir="auto">${esc(g.name) || "Untitled"}</strong>${ICON.next}
          <select id="graph-select" aria-label="Choose a graph">${original ? "" : option(g.id, g.name, true)}${graphs}</select></label>
        ${active ? '<span class="gs-active">Active</span>' : ""}
        ${button("data-graph-rename", "Rename graph", pencil)}`}
        ${button("data-graph-duplicate", "Duplicate graph", ICON.copy)}
        ${original && !active ? button("data-graph-delete", "Delete graph", bin) : ""}
      </div>
      <button type="button" data-graph-new class="gs-btn quiet">${plus} New graph</button>
    </div>
    <div class="gs-work">
      <div class="gs-summary"><span id="gs-total"></span><button type="button" class="gs-btn quiet" data-add-seat>${plus} Add subagent</button></div>
      <div class="gs-stage" role="group" aria-label="Agent graph"></div>
      <div class="gs-inspector" role="group" aria-label="Selected seat"></div>
    </div><div class="gs-foot"><div class="gs-context"><span role="status" class="gs-error"></span><span class="gs-recipients"></span></div><div class="gs-actions"></div></div>`);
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
        if (e.isComposing || e.keyCode === 229 || !["Enter", "Escape"].includes(e.key)) return;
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
    if (del) del.onclick = () => this.#prompt(`Delete “${original!.name}”?`, "Delete", (p) =>
      this.#write(() => this.rpc.deleteGraph(p!, g.id, state.n)));
    this.#map = new StudioMap(this.#get(".gs-stage"));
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
    this.#map?.draw(state, g, this.#selection, graphIssueDetail(state, g)?.target);
    this.#get("#gs-total").textContent = n ? `${n} subagent${n === 1 ? "" : "s"} · ${workers} worker${workers === 1 ? "" : "s"}` : "Solo";
    const add = this.#get<HTMLButtonElement>(".gs-summary [data-add-seat]");
    add.hidden = n === 0;
    add.disabled = n >= Math.min(8, state.limits.maxSubagents) || !availableAgents(state, g).length;
    add.title = add.disabled ? "No more subagent seats available" : "";
    for (const b of this.host.querySelectorAll<HTMLButtonElement>(".gs-empty-pool")) {
      b.disabled = !state.limits.maxSubSubPerAgent || workers >= state.limits.maxTotalSubSub;
      if (b.disabled) b.title = "Worker limit reached";
    }
    this.#footer();
  }

  #select(next: Selection): void {
    this.#selection = next;
    this.#manual = false;
    this.#notice = "";
    this.#draw();
    this.#inspector();
    const key = next.kind === "pool" ? "workers" : "seat", id = next.kind === "lead" ? "lead" : next.id;
    this.#get(`[data-${key}="${CSS.escape(id)}"]`).focus({ preventScroll: true });
    if (this.#get(".gs-stage").classList.contains("gs-tree")) {
      this.#get(".gs-inspector").scrollIntoView({ block: "nearest" });
    }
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
    const options = state.providers.map((p) => option("p:" + p.id, p.label, p.id === target?.providerId,
      !!providerIssue(p) || !!agent && !installed?.supportsManagedModel)).join("");
    const models = provider?.models ?? [];
    const manual = this.#manual || !models.length && provider?.kind !== "trial";
    const explicit = target && !models.some((m) => m.id === target.model);
    const limit = s && workerLimit(state, g, s);
    const sub = agent ? availableAgents(state, g, agent.id) : [];
    const title = agent ? "Subagent" : pool ? `Workers for ${seatName(s!)}` : "Orchestrator";
    const pane = this.#get(".gs-inspector");
    html(pane, `<div class="gs-inspector-head"><strong dir="auto">${esc(title)}</strong>
        ${s ? `<button type="button" class="gs-remove" data-remove-seat>Remove ${pool ? "workers" : "subagent"}</button>` :
          '<button type="button" class="gs-remove" data-manage>Manage providers</button>'}</div>
      <div class="gs-props">
      ${agent ? select("agent", "Agent", (sub.some((a) => a.name === agent.agent) ? "" : option("", agent.agent + " · Unavailable", true, true)) +
        sub.map((a) => option(a.name, a.name, a.name === agent.agent)).join("")) +
        `<label class="gs-prop">Role<input type="text" class="gs-field" id="gs-role" value="${esc(agent.label ?? "")}" placeholder="Optional" maxlength="40"></label>` : ""}
      ${pool ? select("count", "Workers", Array.from({ length: Math.max(limit!, pool.count) + 1 }, (_, i) =>
        option(String(i), i ? String(i) : "None", pool.count === i, i > limit!)).join("")) : ""}
      ${select("provider", "Provider", (target && !provider ? option("", "Choose a provider", true, true) : "") + options +
        (agent ? option("login", "Own login", !target) : ""))}
      ${!target ? "" : manual ? `<label class="gs-prop">Model ID<input class="gs-field" id="gs-model" spellcheck="false" autocomplete="off" maxlength="200" value="${esc(target.model)}"></label>`
        : select("model", "Model", (explicit ? option(target.model, modelLabel(target.model) || "Choose a model", true) : "") +
        models.map((m) => option(m.id, m.id === "trial" ? "Trial model" : m.id, target.model === m.id)).join("") +
        (provider?.kind === "trial" ? "" : option("", "Enter model ID…")))}
      </div>`);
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
      field.oninput = () => { this.#notice = ""; apply(field.value); this.#draw(); };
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
      if (pool) change("count", (value) => value === "0" ? remove() : pool.count = Number(value));
    } else this.#get("[data-manage]").onclick = (e) => { if (!this.#repeatRemoval(e)) this.providers(); };
  }

  #repeatRemoval(e: MouseEvent): boolean {
    const last = this.#lastRemoval;
    return !!(last && e.detail && e.timeStamp - last.timeStamp < 550 &&
      Math.hypot(e.clientX - last.clientX, e.clientY - last.clientY) < 6);
  }

  #footer(): void {
    const g = this.#graph, state = this.#state, active = state.activeGraphId === g.id;
    const detail = graphIssueDetail(state, g), issue = detail?.message, dirty = this.dirty, revision = ++this.#revision;
    const foot = this.#get(".gs-foot");
    const status = this.#get(".gs-foot .gs-error");
    const recEl = this.#get(".gs-foot .gs-recipients");
    const actionsEl = this.#get(".gs-foot .gs-actions");
    const recipients = graphRecipients(state, g);
    const warning = this.#notice || (this.#conflict ? "Models changed on another device. Reload to review." : issue);
    const del = this.#get<HTMLButtonElement>("[data-graph-delete]");
    if (del) del.disabled = this.#conflict;
    const jumpable = !this.#notice && !this.#conflict && detail?.target;
    if (warning) {
      status.hidden = false;
      if (jumpable) {
        html(status, `<button type="button" class="gs-error-jump">${esc(warning)}</button>`);
        status.querySelector<HTMLButtonElement>(".gs-error-jump")!.onclick = () => this.#select(detail.target!);
      } else {
        status.textContent = warning;
      }
    } else {
      status.hidden = true;
      status.textContent = "";
    }
    if (issue) {
      recEl.hidden = true;
      recEl.textContent = "";
    } else {
      recEl.hidden = false;
      html(recEl, `Shares work with <b>${esc(recipients)}</b>`);
    }
    html(actionsEl, `${this.#conflict ? '<button type="button" class="gs-btn" data-reload>Reload</button>' : ""}
      ${dirty ? '<button type="button" class="gs-btn quiet" data-reset>Revert</button>' : ""}
      ${dirty || active ? `<button class="gs-btn${active ? " primary" : ""}" data-graph-save type="button"${issue || !dirty || this.#conflict ? " disabled" : ""}>${active ? "Apply changes" : "Save"}</button>` : ""}
      ${active ? "" : `<button class="gs-btn primary" data-graph-activate type="button"${issue || this.#conflict ? " disabled" : ""}>${dirty ? "Save &amp; use" : "Use graph"}</button>`}`);
    const reset = this.#get("[data-reset]");
    if (reset) reset.onclick = () => this.#guard(() => this.#load(g.id));
    const reload = this.#get("[data-reload]");
    if (reload) reload.onclick = () => this.#guard(() => this.#write(() => this.rpc.studio(), g.id));
    for (const btn of foot.querySelectorAll<HTMLButtonElement>("[data-graph-save],[data-graph-activate]")) {
      if (btn.disabled) continue;
      const activate = btn.hasAttribute("data-graph-activate");
      const snapshot = structuredClone(g);
      snapshot.name = snapshot.name.trim();
      onPress(btn, `graph:${state.n}:${g.id}:${revision}:${activate}`, {
        still: () => revision === this.#revision && !this.busy && btn.isConnected,
        act: (p) => this.#write(() => dirty ? this.rpc.saveGraph(p, snapshot, { activate: activate || active, shown: state.n })
          : this.rpc.activateGraph(p, g.id, state.n), g.id),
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
      this.#notice = err instanceof Error ? err.message : "Couldn’t update the graph.";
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
    if (this.dirty) this.#prompt("Discard unsaved changes?", "Discard", action);
    else action();
  }

  #prompt(question: string, text: string, act: (p?: Press) => void): void {
    const prompt = document.createElement("dialog");
    prompt.className = "gs-prompt";
    prompt.setAttribute("aria-label", question);
    html(prompt, `<strong>${esc(question)}</strong><div><button type="button" class="gs-btn" autofocus>Cancel</button>
      <button type="button" class="gs-btn danger" data-confirm ${text === "Discard" ? "data-graph-discard" : ""}>${esc(text)}</button></div>`);
    this.host.append(prompt);
    prompt.onclose = () => prompt.remove();
    prompt.querySelector("button")!.onclick = () => prompt.close();
    const ok = prompt.querySelector<HTMLButtonElement>("[data-confirm]")!;
    if (text === "Delete") {
      onPress(ok, "delete-graph:" + this.#graph.id + ":" + this.#state.n, { act: (p) => { prompt.close(); act(p); } });
    } else ok.onclick = () => { prompt.close(); act(); };
    prompt.showModal();
  }
}
