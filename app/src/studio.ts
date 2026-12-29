import { t } from "./i18n.ts";
import { ICON } from "./icons.ts";
import { html } from "./page.ts";
import { StudioProviders } from "./studio_providers.ts";
import { GraphEditor } from "./studio_editor.ts";
import type { ModelStudioState, StudioRPC } from "./studio_types.ts";
import { esc } from "./text.ts";

export function studioRPC(session: object): StudioRPC | undefined {
  const bridge = session as Partial<StudioRPC> & { client?: { freshContext?: boolean } };
  const methods: (keyof StudioRPC)[] = ["studio", "lookModel", "saveProvider", "removeProvider", "saveGraph", "activateGraph", "deleteGraph"];
  if (!methods.every((k) => typeof bridge[k] === "function")) return undefined;
  return {
    get hasStudio() { return bridge.hasStudio; },
    freshContext: () => bridge.client ? bridge.client.freshContext === true : undefined,
    studio: () => bridge.studio!(),
    lookModel: (q) => bridge.lookModel!(q),
    saveProvider: (press, input, shown, fresh) => bridge.saveProvider!(press, input, shown, fresh),
    removeProvider: (press, providerId, shown) => bridge.removeProvider!(press, providerId, shown),
    saveGraph: (press, graph, opts) => bridge.saveGraph!(press, graph, opts),
    activateGraph: (press, graphId, shown, fresh) => bridge.activateGraph!(press, graphId, shown, fresh),
    deleteGraph: (press, graphId, shown) => bridge.deleteGraph!(press, graphId, shown),
  };
}

type Tab = "graphs" | "providers";

export class ModelStudio {
  #editor?: GraphEditor;
  #providers?: StudioProviders;
  #state?: ModelStudioState;
  #tab?: Tab;
  #origin?: HTMLElement;
  #pending?: ModelStudioState;
  constructor(
    private dialog: HTMLDialogElement,
    private rpc: StudioRPC,
    private changed: (state: ModelStudioState) => void,
  ) {
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      this.#close();
    });
    dialog.addEventListener("click", (e) => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) this.#close();
    });
  }

  open(state: ModelStudioState, tab: Tab = "graphs", origin?: HTMLElement): void {
    const d = this.dialog;
    if (d.open) return;
    this.#state = state;
    this.#origin = origin ?? (document.activeElement instanceof HTMLElement ? document.activeElement : undefined);
    html(d, `<header class="gs-head"><h2 id="gs-title">${esc(t("Model Studio"))}</h2>
      <div class="gs-tabs" role="group" aria-label="${esc(t("Model Studio"))}">
        <button type="button" data-studio-tab="graphs">${esc(t("Graphs"))}</button>
        <button type="button" data-studio-tab="providers">${esc(t("Providers"))}</button>
      </div>
      <button type="button" data-close-studio class="gs-icon" aria-label="${esc(t("Close Model Studio"))}">${ICON.x}</button>
    </header><div class="gs-content" id="gs-content"></div>`);
    d.querySelector("[data-close-studio]")!.addEventListener("click", () => this.#close());
    for (const btn of d.querySelectorAll<HTMLButtonElement>("[data-studio-tab]")) {
      btn.onclick = () => this.#switch(btn.dataset.studioTab as Tab);
    }
    d.showModal();
    this.#navigation();
    this.#switch(state.providers.length ? tab : "providers");
  }

  #navigation(): void {
    const btn = this.dialog.querySelector<HTMLButtonElement>('[data-studio-tab="graphs"]')!;
    btn.disabled = !this.#state!.providers.length && !this.#editor?.dirty && !this.#state!.graphs.length;
    btn.title = btn.disabled ? t("Add a provider first") : "";
  }

  // An external change must not replace a draft, a key field, or a press in progress.
  external(state: ModelStudioState): void {
    if (!this.dialog.open || !this.#state || this.#state.n > state.n) return;
    const same = this.#state.n === state.n;
    if (same && JSON.stringify(this.#state) === JSON.stringify(state)) return;
    if (this.#editor?.busy || this.#providers?.busy) {
      if (!this.#pending || this.#pending.n < state.n) this.#pending = state;
      return;
    }
    this.#state = state;
    this.#navigation();
    if (this.#editor?.dirty) this.#editor.outdated();
    else if (this.#tab === "graphs") this.#editor?.show(state);
    this.#providers?.outdated(state);
  }

  #switch(tab: Tab, providerId?: string): void {
    if (this.#tab === tab || this.#providers?.busy || this.#editor?.busy) return;
    const enter = () => {
      this.#providers?.destroy();
      this.#providers = undefined;
      const host = this.dialog.querySelector<HTMLElement>("#gs-content")!;
      host.replaceChildren();
      host.scrollTop = 0;
      host.dataset.view = this.#tab = tab;
      for (const btn of this.dialog.querySelectorAll<HTMLButtonElement>("[data-studio-tab]")) {
        btn.setAttribute("aria-pressed", String(btn.dataset.studioTab === tab));
      }
      const saved = (next: ModelStudioState, external = false) => {
        if (external) this.external(next);
        else {
          this.#state = next;
          this.#navigation();
        }
        this.changed(next);
      };
      // A broadcast can arrive before either a success or a failure reply.
      const settled = () => {
        const pending = this.#pending;
        this.#pending = undefined;
        if (pending) this.external(pending);
      };
      if (tab === "providers") {
        this.#editor?.suspend();
        this.#providers = new StudioProviders(host, this.rpc, saved, (id) => this.#switch("graphs", id), settled);
        this.#providers.show(this.#state!);
      } else {
        this.#editor ??= new GraphEditor(host, this.rpc, saved, () => this.#switch("providers"), settled);
        this.#editor.show(this.#state!, providerId);
      }
    };
    if (this.#providers?.dirty) this.#ask(t("Discard changes to this provider?"), enter);
    else enter();
  }

  #ask(title: string, action: () => void): void {
    const prompt = document.createElement("dialog");
    prompt.className = "gs-prompt";
    prompt.setAttribute("aria-labelledby", "gs-question");
    html(prompt, `<strong id="gs-question">${esc(title)}</strong>
      <div><button type="button" class="gs-btn" autofocus>${esc(t("Keep editing"))}</button>
      <button type="button" class="gs-btn danger" data-graph-discard>${esc(t("Discard"))}</button></div>`);
    this.dialog.append(prompt);
    prompt.onclose = () => prompt.remove();
    prompt.querySelector("button")!.onclick = () => prompt.close();
    prompt.querySelector<HTMLButtonElement>("[data-graph-discard]")!.onclick = () => { prompt.close(); action(); };
    prompt.showModal();
  }

  #close(): void {
    if (this.#editor?.busy || this.#providers?.busy) return;
    if (this.#providers?.dirty || this.#editor?.dirty) this.#ask(t("Discard unsaved changes?"), () => this.reset(true));
    else this.reset(true);
  }

  reset(restore = false): void {
    this.#providers?.destroy();
    this.#editor?.destroy();
    this.#editor = this.#providers = this.#state = this.#tab = this.#pending = undefined;
    this.dialog.querySelector<HTMLDialogElement>("dialog[open]")?.close();
    this.dialog.close();
    this.dialog.replaceChildren();
    if (restore) {
      const origin = this.#origin;
      const target = origin?.isConnected && origin !== document.body ? origin :
        (origin?.id && document.getElementById(origin.id)) || document.getElementById("choose-model");
      target?.focus({ preventScroll: true });
    }
    this.#origin = undefined;
  }
}
