// Quick choices share the composer's existing picker. Only an explicit, rested press
// may change the graph. Filtering never probes a provider or submits the draft.
import type { ModelPickerActions } from "./commands.ts";
import { locale, t } from "./i18n.ts";
import { reviewDestination } from "./destination.ts";
import { ICON } from "./icons.ts";
import { html, S } from "./page.ts";
import { onPress, type Press } from "./press.ts";
import { activeDestination, graphDestination, graphIssue, graphRecipients, modelLabel, providerState, workerCount } from "./studio_graph.ts";
import type { AgentGraph, ModelStudioState } from "./studio_types.ts";
import { esc } from "./text.ts";

interface Pick {
  kind: "graph" | "model";
  graph: AgentGraph;
  label: string;
  recipients: string;
  detail: string;
  current: boolean;
  issue?: string;
}

export function quickPicks(state: ModelStudioState): Pick[] {
  const graph = state.graphs.find((g) => g.id === state.activeGraphId);
  const picks = state.graphs.map((g): Pick => {
    const n = g.subagents.length, count = workerCount(g);
    const detail = n ? (n === 1 ? t("1 subagent") : t("{n} subagents", { n })) : "";
    return {
      kind: "graph", graph: g, current: g === graph, label: g.name, recipients: graphRecipients(state, g),
      detail: count ? `${detail} · ${count === 1 ? t("1 worker") : t("{n} workers", { n: count })}` : detail,
      issue: graphIssue(state, g),
    };
  });
  if (!graph) return picks;
  const now = graph.orchestrator;
  for (const provider of state.providers) {
    const status = providerState(provider);
    const models = new Map(provider.models?.map((model) => [model.id, model.window]));
    if (!models.size && provider.kind === "trial") models.set("trial", undefined);
    // A manually entered model may be absent from the last probe.
    if (provider.id === now.providerId && !models.has(now.model)) models.set(now.model, undefined);
    // Two accounts can publish the same basename through one gateway.
    const labels = new Map<string, number>();
    for (const id of models.keys()) {
      const name = modelLabel(id);
      labels.set(name, (labels.get(name) ?? 0) + 1);
    }
    for (const [id, context] of models) {
      const next = { ...graph, orchestrator: { providerId: provider.id, model: id } };
      const current = provider.id === now.providerId && id === now.model;
      const name = modelLabel(id);
      picks.push({
        kind: "model", graph: next, label: labels.get(name) === 1 ? name : id, current, issue: status.issue ?? graphIssue(state, next),
        // A model pick changes only the lead. Show its exact destination, even if
        // two different providers publish the very same model ID.
        recipients: graphRecipients(state, { ...next, subagents: [] }),
        detail: status.issue ? status.badge : context ? t("{count} tokens", { count: context.toLocaleString(locale) }) : "",
      });
    }
  }
  return picks;
}

function renderPick(p: Pick): string {
  const { graph, label, detail, current, kind, issue, recipients } = p;
  const model = kind === "graph" ? modelLabel(graph.orchestrator.model) : "";
  const description = [model, recipients].filter(Boolean).join(" · ");
  const check = current ? '<svg class="mp-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3.1 3.1L13 4.5"/></svg>' : "";
  const hint = kind === "graph" ? t("Use {label}", { label }) : t("Set {name}’s model in {graph} to {label}", { name: S.name, graph: graph.name, label });
  return `<button type="button" class="mp-i${current ? " cur" : ""}" data-pick="${kind}" title="${esc(graph.orchestrator.model)}"
    aria-label="${esc([hint, description, detail, issue].filter(Boolean).join(". "))}"${current ? ' aria-current="true"' : ""}${current || issue ? " disabled" : ""}>
    <span class="mp-info"><span class="mp-name">${esc(label)}</span>
      <span class="mp-via">${esc(description)}</span>${issue ? `<span class="mp-fix">${esc(issue)}</span>` : ""}</span>
    ${detail ? `<small>${esc(detail)}</small>` : ""}${check}</button>`;
}

export class StudioPicker {
  #state?: ModelStudioState;
  #closed = false;
  #pending = false;
  #mounted = false;
  #filter = "";
  #rows: { button: HTMLButtonElement; pick: Pick; match: string }[] = [];

  constructor(
    private el: HTMLElement,
    private input: HTMLTextAreaElement,
    private act: ModelPickerActions,
    private toolbar: boolean,
    private close: () => void,
    private switched: (next: ModelStudioState) => void,
  ) {}

  async load(filter: string): Promise<boolean> {
    this.#filter = filter;
    const cached = this.act.currentGraph?.();
    if (cached) this.#show(cached);
    // An older host returns undefined. Leave its picker untouched on that path.
    const timer = setTimeout(() => {
      if (!this.#closed && !this.#mounted) this.#status(t("Loading graphs…"));
    }, 150);
    try {
      const state = await this.act.studio?.();
      if (this.#closed || this.#pending) return true;
      if (!state) return false;
      if (!cached || state.n !== cached.n || state.held !== cached.held) this.#show(state);
    } catch (e) {
      if (!this.#closed && !this.#pending) this.#failed(this.act.explain(e, false));
    } finally {
      clearTimeout(timer);
    }
    return true;
  }

  dispose(): void {
    this.#closed = true;
    this.el.querySelector<HTMLDialogElement>("dialog.destination")?.close();
    this.el.classList.remove("mp-graphs");
    this.el.setAttribute("aria-label", t("Switch model"));
    this.el.replaceChildren();
  }

  #mount(): void {
    if (this.#mounted) return;
    this.#mounted = true;
    this.el.classList.add("mp-graphs");
    this.el.setAttribute("aria-label", t("Switch graph or model"));
    const field = this.toolbar
      ? `<label class="mp-find">${ICON.search}<input aria-label="${esc(t("Filter graphs and models"))}" placeholder="${esc(t("Filter choices"))}" autocomplete="off" spellcheck="false"></label>`
      : "";
    html(this.el, `<div class="mp-h"><b>${esc(t("Switch graph"))}</b><button class="mp-x" type="button" aria-label="${esc(t("Close"))}">${ICON.x}</button></div>
      <div class="mp-picks"></div><p class="mp-note" hidden role="status"></p>
      <div class="mp-f">${field}<button class="mp-act" type="button" data-mp-prefs>${esc(t("Model Studio…"))}</button></div>`);
    this.el.querySelector(".mp-x")!.addEventListener("click", () => { this.close(); this.input.focus(); });
    this.el.querySelector("[data-mp-prefs]")!.addEventListener("click", () => { this.close(); this.act.openPreferences(); });
    const input = this.el.querySelector<HTMLInputElement>(".mp-find input");
    if (input) {
      input.value = this.#filter;
      input.addEventListener("input", () => this.filter(input.value));
      input.focus({ preventScroll: true });
    }
  }

  #status(message: string): void {
    this.#mount();
    const status = this.el.querySelector<HTMLElement>(".mp-note")!;
    status.hidden = !message;
    status.textContent = message;
  }

  #failed(reason: string): void {
    if (this.#closed) return;
    this.#status(reason);
    this.el.querySelector(".mp-note")!.classList.add("err");
    this.el.querySelector(".mp-picks")!.replaceChildren();
    const field = this.el.querySelector<HTMLElement>(".mp-find");
    if (field) field.hidden = true;
    this.#rows = [];
    this.#state = undefined;
    this.el.querySelector<HTMLElement>("[data-mp-prefs]")?.focus({ preventScroll: true });
  }

  filter(value: string): void {
    this.#filter = value;
    if (!this.#state || this.#pending) return;
    const query = value.trim().normalize().toLowerCase();
    for (const row of this.#rows) row.button.hidden = !row.match.includes(query);
    const title = this.el.querySelector<HTMLElement>(".mp-change");
    if (title) title.hidden = !this.#rows.some((r) => !r.button.hidden && r.pick.kind === "model");
    this.el.querySelector(".mp-picks")!.scrollTop = 0;
    const empty = this.#state.providers.length ? t("Create a graph in Model Studio.") : t("Connect a provider in Model Studio.");
    const pending = this.#state.held ? t("Applies after this task") : "";
    this.#status(this.#rows.some((r) => !r.button.hidden) ? pending : query ? t("No matching graphs or models") : empty);
  }

  #show(state: ModelStudioState): void {
    this.#mount();
    this.#state = state;
    const focused = this.#rows.find((r) => r.button === document.activeElement)?.pick;
    const list = this.el.querySelector<HTMLElement>(".mp-picks")!;
    // Keep unavailable saved graphs visible with the reason. Don't repeat the
    // same configuration error under every model when a seat is missing.
    const seen = new Set<string>();
    const picks = quickPicks(state).filter((p) => {
      if (p.kind === "graph" || !p.issue || p.current) return true;
      const key = p.graph.orchestrator.providerId;
      if (seen.has(key) || !providerState(state.providers.find((x) => x.id === key)).issue) return false;
      seen.add(key);
      return true;
    });
    const field = this.el.querySelector<HTMLElement>(".mp-find");
    if (field) {
      field.hidden = !picks.length;
      if (field.hidden) this.el.querySelector<HTMLElement>("[data-mp-prefs]")?.focus({ preventScroll: true });
    }
    const models = picks.findIndex((p) => p.kind === "model");
    html(list, picks.map((p, i) => {
      const heading = i === models
        ? `<div class="mp-change">${esc(t("Change {name}’s model in {graph}", { name: S.name, graph: p.graph.name }))}</div>`
        : "";
      return heading + renderPick(p);
    }).join(""));
    this.#rows = [...list.querySelectorAll<HTMLButtonElement>(".mp-i")].map((button, i) => {
      const pick = picks[i], { graph, kind } = pick;
      const key = JSON.stringify([state.n, kind, graph.id, graph.orchestrator.providerId, graph.orchestrator.model]);
      const still = () => !this.#closed && !this.#pending && button.isConnected && !button.hidden && this.#state === state &&
        this.act.connected() && (this.act.currentGraph?.()?.n ?? state.n) === state.n && !graphIssue(state, graph);
      const stale = () => this.#failed(t("The graph changed. Reopen the picker to refresh it."));
      if (!button.disabled) onPress(button, `graph-pick:${key}`, {
        still, stale,
        act: () => reviewDestination({
          parent: this.el, current: activeDestination(state), next: graphDestination(state, graph),
          fresh: this.act.freshContext?.() ?? state.freshContext, still, stale, commit: (press, fresh) => void this.#switch(press, pick, state.n, fresh),
        }),
      });
      const match = [pick.label, pick.recipients, graph.orchestrator.model].join(" ").normalize().toLowerCase();
      return { button, pick, match };
    });
    this.filter(this.#filter);
    if (focused) {
      // A fresh snapshot can arrive while the keyboard is already on a cached
      // result. Never transfer that focus to an unrelated row in the same slot.
      const match = this.#rows.find(({ pick, button }) =>
        !button.disabled && !button.hidden && pick.kind === focused.kind && pick.graph.id === focused.graph.id &&
        pick.graph.orchestrator.providerId === focused.graph.orchestrator.providerId &&
        pick.graph.orchestrator.model === focused.graph.orchestrator.model
      );
      (match?.button ?? this.el.querySelector<HTMLElement>(".mp-find:not([hidden]) input, [data-mp-prefs]"))?.focus();
    }
  }

  async #switch(press: Press, pick: Pick, shown: number, fresh: boolean): Promise<void> {
    const draft = this.input.value, graph = pick.graph;
    this.#pending = true;
    // Disabling the active row moves DOM focus to the document. Keep Escape,
    // tab navigation and dismissal inside this picker throughout the write.
    this.el.querySelector<HTMLElement>(".mp-x")!.focus({ preventScroll: true });
    for (const row of this.#rows) row.button.disabled = true;
    this.#status(pick.kind === "graph" ? t("Switching graph…") : t("Updating model…"));
    try {
      const next = pick.kind === "graph"
        ? await this.act.activateGraph!(press, graph.id, shown, fresh || undefined)
        : await this.act.saveGraph!(press, graph, { activate: true, shown, ...(fresh ? { fresh } : {}) });
      this.switched(next);
      if (this.#closed) return;
      this.close();
      if (!this.toolbar && draft === this.input.value && /^\/model(?:\s|$)/.test(draft.trim())) {
        this.input.value = "";
        this.input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      this.input.focus();
    } catch (e) {
      if (!this.#closed) this.#failed(this.act.explain(e, true));
    } finally {
      this.#pending = false;
    }
  }
}
