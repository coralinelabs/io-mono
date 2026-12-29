// Provider settings are separate from graph edits. A probe can discover models, never move a key.
import { composing } from "./ime.ts";
import { CONTROL, UNSEEN } from "../../src/core/bytes.ts";
import { MODEL_AS, MODEL_URL, normalizeModelUrl, parseUnixModelUrl } from "../../src/core/log.ts";
import type { ModelAnswer } from "../../src/core/wire.ts";
import { locale, t } from "./i18n.ts";
import { reviewDestination, transportWarning, destinationAddress } from "./destination.ts";
import { sensitive } from "./sensitive.ts";
import { ICON } from "./icons.ts";
import { html } from "./page.ts";
import { onPress, type Press } from "./press.ts";
import { activeDestination, graphDestination, providerIssue, providerState } from "./studio_graph.ts";
import type { AgentGraph, ModelMeta, ModelStudioState, ProviderInfo, ProviderInput, StudioRPC } from "./studio_types.ts";
import { esc, hostOf } from "./text.ts";

export function usesProvider(graph: AgentGraph, id: string): boolean {
  return graph.orchestrator.providerId === id || graph.subagents.some((seat) =>
    (seat.binding.kind === "provider" && seat.binding.providerId === id) ||
    (!!seat.subsub?.count && seat.subsub.providerId === id)
  );
}

// Only the host resolves a name to its private models directory. Absolute
// sockets remain editable for older workspaces. Prefix rules stay centralized.
export function socketParts(url: string): { socket: string; path: string } | undefined {
  if (url.length > 2000) return;
  if (url.startsWith("unix:///")) return parseUnixModelUrl(url);
  const named = /^unix:\/\/([a-z0-9][a-z0-9._-]{0,63})(?::(\/.*))?$/.exec(url);
  if (!named) return;
  const parsed = parseUnixModelUrl("unix:///model.sock" + (named[2] ? ":" + named[2] : ""));
  if (parsed) return { socket: named[1], path: parsed.path };
}

export function socketUrl(name: string, prefix: string): string | undefined {
  const socket = name.trim(), path = prefix.trim();
  if (socket.includes(":") || path && !path.startsWith("/")) return;
  const parts = socketParts("unix://" + socket + (path ? ":" + path : ""));
  if (parts) return "unix://" + parts.socket + (parts.path ? ":" + parts.path : "");
}

export function providerUrl(raw: string): string | undefined {
  if (raw.trim().startsWith("unix://")) {
    const parts = socketParts(raw.trim());
    return parts && socketUrl(parts.socket, parts.path);
  }
  const url = normalizeModelUrl(raw);
  if (url.length > 2000 || !MODEL_URL.test(url)) return;
  try {
    const parsed = new URL(url);
    if (parsed.hostname && !parsed.username && !parsed.password) return url;
  } catch { /* e.g. an invalid port */ }
}

export function providerChangesRoute(p: ProviderInfo, input: ProviderInput): boolean {
  return p.id !== input.id || p.url !== input.url || p.as !== input.as || input.key !== undefined ||
    input.secret !== undefined || !!input.clearKey && p.key !== "none";
}

// Treat a different resolved address as a new recipient, even if the name stayed the same.
export function sameDestination(before: ProviderInfo, url: string, pin: string): boolean {
  return before.kind === "own" && before.url === url && !!pin && before.as === pin;
}

const plus = '<svg viewBox="0 0 16 16"><path d="M8 2.5v11M2.5 8h11"/></svg>';
const info = (label: string, value: string) =>
  `<div><dt>${esc(label)}</dt><dd dir="auto">${esc(value)}</dd></div>`;
const number = (n: number) => n.toLocaleString(locale);
const trialEnded = (p: ProviderInfo) => p.trial?.ends !== undefined && p.trial.ends <= Date.now();
const server = (p: ProviderInfo) => p.kind === "trial" ? p.trial?.by ?? t("Built into Io") : hostOf(p.url ?? "");
const errorText = (error: unknown) => error instanceof Error && error.message
  ? error.message.replace(new RegExp(UNSEEN.source, "gu"), " ").trim().slice(0, 320)
  : t("Couldn’t reach the computer running Io. Try again.");

function modelList(models?: ModelMeta[], count = models?.length): string {
  if (!models?.length) return `<p class="sp-note">${esc(t("No models listed. You can enter a model ID in the graph."))}</p>`;
  const more = count && count > models.length ? `<p class="sp-note">${esc(t("Showing {shown} of {total} models.", { shown: models.length, total: number(count) }))}</p>` : "";
  return `<ul class="sp-models">${models.map((m) =>
    `<li><bdi>${esc(m.id)}</bdi>${m.window ? `<span>${esc(t("{count} tokens", { count: number(m.window) }))}</span>` : ""}</li>`
  ).join("")}</ul>${more}`;
}

function keyLabel(p: ProviderInfo): string {
  switch (p.key) {
    case "kept": return p.secret ? t("From Secrets · {name}", { name: p.secret }) : t("Saved in the vault");
    case "given": return t("Set on the computer running Io");
    case "missing": return t("Missing · edit to add a key");
    default: return t("None");
  }
}

export class StudioProviders {
  #host: HTMLElement;
  #rpc: StudioRPC;
  #saved: (state: ModelStudioState, external?: boolean) => void;
  #state!: ModelStudioState;
  #busy = false;
  #dirty?: () => boolean;
  #revision = 0;
  #selected?: ProviderInfo;
  // Keep live probe feedback with its exact snapshot. A new snapshot from the
  // host supersedes it, and checking another provider cannot clear a pin change.
  #checks = new WeakMap<ProviderInfo, "changed" | "unreachable" | "missing" | "connected">();
  #createGraph?: (providerId: string) => void;

  constructor(
    host: HTMLElement,
    rpc: StudioRPC,
    saved: (state: ModelStudioState, external?: boolean) => void,
    createGraph?: (providerId: string) => void,
    private settled?: () => void,
  ) {
    this.#host = host;
    this.#rpc = rpc;
    this.#saved = saved;
    this.#createGraph = createGraph;
  }

  get dirty(): boolean {
    return this.#dirty?.() ?? false;
  }

  get busy(): boolean {
    return this.#busy;
  }

  show(state: ModelStudioState): void {
    this.#state = state;
    const active = state.graphs.find((g) => g.id === state.activeGraphId)?.orchestrator.providerId;
    this.#selected = state.providers.find((p) => p.id === active) ?? state.providers[0];
    this.#draw("list");
  }

  outdated(state: ModelStudioState): void {
    if (this.#busy || state.n < this.#state.n || JSON.stringify(this.#state) === JSON.stringify(state)) return;
    this.#host.querySelector<HTMLDialogElement>("dialog.destination")?.close();
    this.#state = state;
    if (this.#host.querySelector(".sp-form")) this.#conflict(() => this.#refresh());
    else this.#refresh();
  }

  #refresh(): void {
    const root = this.#host;
    const view = root.querySelector<HTMLElement>(".sp-layout")?.dataset.view;
    const selected = this.#state.providers.find((p) => p.id === this.#selected?.id);
    this.#selected = selected ?? this.#state.providers[0];
    const details = selected && (view === "details" || view === "edit");
    this.#draw(details ? "details" : "list", root.contains(document.activeElement) ? ".sp-current" : undefined);
  }

  #conflict(refresh?: () => void): void {
    // Keep an unsaved draft in place. Invalidate even a press or a probe already in flight.
    const revision = ++this.#revision, root = this.#host;
    const form = root.querySelector<HTMLFieldSetElement>(".sp-form")!;
    form.querySelectorAll("input").forEach((field) => field.readOnly = true);
    form.querySelectorAll("select").forEach((field) => field.disabled = true);
    form.querySelector<HTMLInputElement>(".sp-password")!.value = "";
    form.querySelector<HTMLElement>(".sp-actions")!.hidden = true;
    form.querySelector<HTMLElement>(".sp-status")!.hidden = true;
    form.disabled = false;
    root.querySelector<HTMLElement>(".sp-confirm")!.hidden = true;
    const conflict = root.querySelector<HTMLElement>(".sp-conflict")!;
    const reload = conflict.querySelector("button")!;
    reload.textContent = this.dirty ? t("Discard and reload") : t("Reload");
    reload.onclick = refresh ?? (async () => {
      // A rejected write can tell us about a conflict before a new snapshot arrives.
      this.#busy = reload.disabled = true;
      try {
        const next = await this.#rpc.studio();
        if (revision !== this.#revision) return;
        this.#state = next;
        this.#refresh();
        this.#saved(next, true);
      } catch (e) {
        if (revision !== this.#revision) return;
        this.#busy = reload.disabled = false;
        conflict.querySelector("p")!.textContent = errorText(e);
      } finally {
        this.settled?.();
      }
    });
    if (conflict.hidden) {
      conflict.hidden = false;
      conflict.scrollIntoView({ block: "nearest" });
    }
  }

  destroy(): void {
    this.#revision++;
    this.#dirty = undefined;
    this.#busy = false;
    const key = this.#host.querySelector<HTMLInputElement>(".sp-password");
    if (key) key.value = "";
    this.#host.replaceChildren();
  }

  #lifecycle(p: ProviderInfo) {
    const check = this.#checks.get(p);
    if (!check || p.status === "changed" || p.key === "missing") return providerState(p);
    if (check === "missing") return providerState({ ...p, key: "missing" });
    return providerState({ ...p, status: check === "connected" ? undefined : check });
  }

  #draw(view: "list" | "details" | "new" | "edit", focus?: string, message?: string): void {
    this.destroy();
    const root = this.#host, providers = this.#state.providers, selected = this.#selected;
    const editing = view === "new" || view === "edit";
    const choices = providers.map((p) => {
      const icon = p.kind === "trial" ? ICON.spark : p.as === "unix" || /^127\.|^::1$/.test(p.as ?? "") ? ICON.host : ICON.globe;
      const status = this.#lifecycle(p);
      return `<button type="button" class="sp-item" aria-current="${p === selected && view !== "new"}"${editing ? " disabled" : ""}>
        <span aria-hidden="true">${icon}</span>
        <span><bdi title="${esc(p.label)}">${esc(p.label)}</bdi><small${status.issue ? ' class="sp-warning"' : ""}>${esc(status.badge)} · ${esc(server(p))}</small></span>
        <span class="sp-more" aria-hidden="true">${ICON.back}</span></button>`;
    }).join("");
    if (!providers.length && !editing) {
      html(root, `<div class="sp-start">
        <h3>${esc(t("Add your first provider"))}</h3>
        <p class="sp-note">${esc(t("Connect a local model server or a cloud API."))}</p>
        <button type="button" class="gs-btn primary sp-add">${plus} ${esc(t("Add provider"))}</button></div>`);
      const add = root.querySelector<HTMLButtonElement>(".sp-add")!;
      add.onclick = () => this.#draw("new", ".sp-url");
      if (focus) add.focus();
      return;
    }
    html(root, `<div class="sp-root"><div class="sp-layout${providers.length ? "" : " sp-first"}" data-view="${view}">
      <div class="sp-rail"><div class="sp-list" role="group" aria-label="${esc(t("Providers"))}">${choices}</div>
        <button type="button" class="gs-btn quiet sp-add"${editing ? " disabled" : ""}>${plus} ${esc(t("Add provider"))}</button>
      </div>
      <div class="sp-panel"></div>
    </div></div>`);
    root.querySelectorAll<HTMLButtonElement>(".sp-item").forEach((btn, i) => {
      btn.onclick = () => {
        this.#selected = providers[i];
        this.#draw("details", ".sp-current");
      };
    });
    root.querySelector<HTMLButtonElement>(".sp-add")!.onclick = () => this.#draw("new", ".sp-url");
    const panel = root.querySelector<HTMLElement>(".sp-panel")!;
    if (editing) this.#edit(panel, view === "edit" ? selected : undefined);
    else if (selected) this.#details(panel, selected, message);
    root.scrollTop = 0;
    if (focus) {
      const target = root.querySelector<HTMLElement>(focus);
      const visible = target?.getClientRects().length ? target : root.querySelector<HTMLElement>('[aria-current="true"],.sp-add');
      visible?.focus({ preventScroll: true });
      visible?.scrollIntoView({ block: "nearest" });
    }
  }

  #used(p: ProviderInfo): string[] {
    return this.#state.graphs.filter((g) => usesProvider(g, p.id)).map((g) => g.name);
  }

  #details(panel: HTMLElement, p: ProviderInfo, message?: string): void {
    const trial = p.kind === "trial", by = p.trial, used = this.#used(p), lifecycle = this.#lifecycle(p);
    const first = !this.#state.graphs.length && this.#createGraph && !providerIssue(p);
    const date = by?.ends === undefined ? "" : new Date(by.ends).toLocaleDateString(locale, { dateStyle: "medium" });
    const rows = trial
      ? info(t("Provided by"), server(p)) + (by?.tokens !== undefined ? info(t("Daily limit"), t("{count} tokens", { count: number(by.tokens) })) : "") +
        (date ? info(trialEnded(p) ? t("Ended") : t("Ends"), date) : "")
      : info(t("Server URL"), p.url ?? "") + info(t("Destination"), destinationAddress(p.url, p.as)) + info(t("API key"), keyLabel(p));
    html(panel, `<button type="button" class="gs-btn quiet sp-back">${ICON.back} ${esc(t("Providers"))}</button>
      <div class="sp-heading"><h3 class="sp-current" tabindex="-1" dir="auto">${esc(p.label)}</h3>
        ${trial ? "" : `<button type="button" class="gs-btn sp-edit">${esc(p.key === "missing" ? t("Add key") : p.status === "changed" ? t("Review server") : t("Edit"))}</button>`}</div>
      <dl class="sp-facts">${info(t("Status"), lifecycle.badge)}${rows}${first ? "" : info(t("Used by"), used.length ? used.join(", ") : t("No graphs yet"))}</dl>
      ${transportWarning(p.url) ? `<p class="sp-note sp-warning">${esc(transportWarning(p.url))}</p>` : ""}
      <div${first ? ' class="sp-next"' : ""}>
        <p role="status" class="sp-note sp-status">${esc(message ?? "")}</p>
        ${first ? `<button type="button" class="gs-btn primary sp-create">${esc(t("Create a graph"))}</button>` : ""}
      </div>
      ${trial
        ? `<p class="sp-note">${esc(t("{provider} can read the messages and files sent to this model.", { provider: server(p) }))}</p>
          ${lifecycle.issue ? `<button type="button" class="gs-btn sp-retry">${esc(t("Check again"))}</button>
          <button type="button" class="gs-btn primary sp-alternative">${esc(t("Add provider"))}</button>` : ""}`
        : `<div class="sp-heading"><h4>${esc(t("Models"))}</h4><button type="button" class="gs-btn quiet sp-check">${esc(t("Check connection"))}</button></div>
          <div class="sp-catalog">${modelList(p.models)}</div>`}`);
    panel.querySelector<HTMLButtonElement>(".sp-back")!.onclick = () => this.#draw("list", '[aria-current="true"]');
    if (first) panel.querySelector<HTMLButtonElement>(".sp-create")!.onclick = () => this.#createGraph?.(p.id);
    if (trial) {
      if (lifecycle.issue) {
        const retry = panel.querySelector<HTMLButtonElement>(".sp-retry")!;
        panel.querySelector<HTMLButtonElement>(".sp-alternative")!.onclick = () => this.#draw("new", ".sp-url");
        retry.onclick = async () => {
          const revision = this.#revision;
          retry.disabled = true;
          try {
            const state = await this.#rpc.studio();
            if (revision !== this.#revision) return;
            this.#saved(state, true);
            if (revision === this.#revision) panel.querySelector(".sp-status")!.textContent = lifecycle.issue;
          } catch (err) {
            if (revision === this.#revision) panel.querySelector(".sp-status")!.textContent = errorText(err);
          } finally {
            retry.disabled = false;
          }
        };
      }
      return;
    }
    panel.querySelector<HTMLButtonElement>(".sp-edit")!.onclick = () => this.#draw("edit", ".sp-label");
    const check = panel.querySelector<HTMLButtonElement>(".sp-check")!;
    const status = panel.querySelector<HTMLElement>(".sp-status")!;
    const record = (outcome: "changed" | "unreachable" | "missing" | "connected") => {
      this.#checks.set(p, outcome);
      const state = this.#lifecycle(p);
      const badge = this.#host.querySelector<HTMLElement>('.sp-item[aria-current="true"] small')!;
      badge.classList.toggle("sp-warning", !!state.issue);
      badge.textContent = `${state.badge} · ${server(p)}`;
      panel.querySelector(".sp-facts dd")!.textContent = state.badge;
      return state;
    };
    check.onclick = async () => {
      const revision = this.#revision;
      check.disabled = true;
      status.classList.remove("sp-warning");
      status.textContent = t("Checking connection…");
      let failure: "changed" | "unreachable" | "missing" = this.#checks.get(p) === "changed" ? "changed" : "unreachable";
      try {
        const reply = await this.#rpc.lookModel({ providerId: p.id });
        if (revision !== this.#revision) return;
        if (reply.n !== undefined && reply.n !== this.#state.n) throw new Error(t("Models changed on another device. Reload to review."));
        if (reply.refused) throw new Error(reply.refused);
        if (reply.wants && reply.as === p.as) {
          failure = "missing";
          throw new Error(t("The server needs an API key. Choose Edit to add one."));
        }
        if (!reply.as || (p.as && reply.as !== p.as)) {
          failure = "changed";
          throw new Error(t("The server address changed. Edit the provider to check it."));
        }
        const state = record("connected");
        html(panel.querySelector(".sp-catalog")!, modelList(reply.models, reply.count));
        status.textContent = state.issue ?? t("Connected.");
        check.textContent = t("Check connection");
      } catch (e) {
        if (revision !== this.#revision) return;
        record(failure);
        status.textContent = errorText(e);
        check.textContent = t("Try again");
        status.classList.add("sp-warning");
      } finally {
        check.disabled = false;
      }
    };
  }

  #edit(panel: HTMLElement, p?: ProviderInfo): void {
    const used = p ? this.#used(p) : [], names = this.#state.secretNames ?? [];
    const original = p?.url ?? "", revision = this.#revision, socket = socketParts(original);
    const action = p ? t("Save changes") : t("Add provider");
    html(panel, `<div class="sp-heading"><h3>${esc(p ? t("Edit provider") : t("Add provider"))}</h3></div>
      <div class="sp-next sp-conflict" hidden>
        <p class="sp-note sp-warning" role="alert">${esc(t("Models changed on another device."))}</p>
        <button type="button" class="gs-btn">${esc(t("Reload"))}</button>
      </div>
      <fieldset class="sp-form">
        <label>${esc(t("Connection"))}<select class="gs-field sp-type">
          <option value="web">HTTPS / HTTP</option><option value="socket"${socket ? " selected" : ""}>${esc(t("Local socket"))}</option>
        </select></label>
        <div class="sp-socket"${socket ? "" : " hidden"}>
          <label>${esc(p && socket?.socket.startsWith("/") ? t("Socket name or path") : t("Socket name"))}<input class="gs-field sp-socket-name" maxlength="107" autocomplete="off" spellcheck="false"
            autocapitalize="off" placeholder="my-model" value="${esc(socket?.socket ?? "")}"></label>
          <label>${esc(t("API prefix"))}<input class="gs-field sp-prefix" maxlength="1900" autocomplete="off" spellcheck="false"
            autocapitalize="off" placeholder="/v1" value="${esc(socket?.path ?? "")}"></label>
          <p class="sp-note">${esc(t("Use a lowercase name such as my-model under Io’s models folder. Local sockets are unavailable on Windows."))}</p>
          <output class="sp-example" dir="ltr"></output>
        </div>
        <label class="sp-web"${socket ? " hidden" : ""}>${esc(t("Server URL"))}<input type="text" inputmode="url" autocomplete="off" autocapitalize="off" maxlength="2000" spellcheck="false" class="gs-field sp-url"
          placeholder="https://api.example.com/v1" value="${esc(socket ? "" : original)}" aria-describedby="sp-form-status"></label>
        <label>${esc(t("Provider name"))}<input type="text" autocomplete="off" spellcheck="false" maxlength="64" class="gs-field sp-label"
          placeholder="${esc(t("Local server"))}" value="${esc(p?.label ?? "")}" aria-describedby="sp-form-status"></label>
        <p class="sp-note sp-transport sp-warning" role="status"></p>
        <div class="sp-auth" hidden>
          <label>${esc(t("API key"))}<select class="gs-field sp-mode">
            <option value="keep">${esc(t("Keep saved key"))}</option>
            <option value="none">${esc(t("No API key"))}</option>
            <option value="enter">${esc(t("Enter a new key"))}</option>
            ${names.length ? `<optgroup label="${esc(t("From Secrets"))}">${names.map((name, i) => `<option value="${i}">${esc(name)}</option>`).join("")}</optgroup>` : ""}
          </select></label>
          <input class="gs-field sp-password" type="password" aria-label="${esc(t("New API key"))}" autocomplete="new-password" spellcheck="false" autocapitalize="off" placeholder="${esc(t("Paste the key"))}" aria-describedby="sp-form-status" hidden>
        </div>
        <p class="sp-note sp-secret" dir="auto"></p>
        <p class="sp-note sp-place"></p>
        <p class="sp-note sp-status" id="sp-form-status" role="status"></p>
        <div class="sp-actions">
          ${p ? `<button type="button" class="gs-btn quiet sp-remove">${esc(t("Remove provider"))}</button>` : ""}
          <button type="button" class="gs-btn quiet sp-cancel">${esc(t("Cancel"))}</button>
          <button type="button" class="gs-btn primary sp-probe">${esc(t("Check server"))}</button>
          <button type="button" class="gs-btn primary sp-save" hidden>${esc(action)}</button>
        </div>
      </fieldset>
      <div class="sp-confirm" hidden>
        <p>${esc(t("Remove {label} from this workspace?", { label: p?.label ?? "" }))}</p>
        <div class="sp-actions"><button type="button" class="gs-btn quiet sp-keep">${esc(t("Cancel"))}</button>
          <button type="button" class="gs-btn danger sp-delete">${esc(t("Remove provider"))}</button></div>
      </div>`);
    const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) => panel.querySelector<T>(".sp-" + selector)!;
    const fieldset = get<HTMLFieldSetElement>("form"), url = get<HTMLInputElement>("url"), name = get<HTMLInputElement>("label");
    const type = get<HTMLSelectElement>("type"), socketName = get<HTMLInputElement>("socket-name"), prefix = get<HTMLInputElement>("prefix");
    const local = () => type.value === "socket";
    const addressField = () => local() ? socketName : url;
    const targetUrl = () => local() ? socketUrl(socketName.value, prefix.value) : providerUrl(url.value);
    const preview = () => {
      get<HTMLElement>("web").hidden = local();
      get<HTMLElement>("socket").hidden = !local();
      get<HTMLElement>("example").textContent = targetUrl() ?? "unix://my-model:/v1";
      get<HTMLElement>("transport").textContent = transportWarning(targetUrl());
    };
    preview();
    const auth = get<HTMLElement>("auth"), mode = get<HTMLSelectElement>("mode"), key = get<HTMLInputElement>("password");
    const status = get<HTMLElement>("status"), place = get<HTMLElement>("place"), probe = get("probe"), save = get("save");
    const remove = get("remove"), confirm = get<HTMLElement>("confirm"), del = get("delete");
    const secret = get<HTMLElement>("secret"), actions = get<HTMLElement>("actions");
    const notice = (text: string, invalidField?: HTMLElement) => {
      status.textContent = text;
      status.classList.toggle("sp-warning", !!text);
      for (const el of [url, socketName, prefix, name, key]) {
        if (text && invalidField === el) el.setAttribute("aria-invalid", "true");
        else el.removeAttribute("aria-invalid");
      }
    };
    let address = original, checked: ModelAnswer | undefined, attempt = 0, edits = 0;
    let initial = "none";
    this.#dirty = () => local() !== !!socket || socketName.value !== (socket?.socket ?? "") || prefix.value !== (socket?.path ?? "") ||
      url.value !== (socket ? "" : original) || name.value !== (p?.label ?? "") || !!key.value || mode.value !== initial;
    const selectedSecret = () => /^\d+$/.test(mode.value) ? names[Number(mode.value)] : undefined;
    const selectKey = () => {
      key.value = "";
      key.hidden = mode.value !== "enter";
      const source = mode.value === "keep" ? p?.secret : selectedSecret();
      secret.textContent = source ? t("From Secrets · {name}", { name: source }) : "";
    };
    const prepare = (answer?: ModelAnswer) => {
      checked = answer;
      auth.hidden = save.hidden = !answer;
      probe.hidden = !!answer;
      const same = !!p && !!answer?.as && sameDestination(p, address, answer.as);
      const keep = same && (p.key === "given" || p.key === "kept");
      mode.hidden = !!answer?.wants && !keep && !names.length;
      mode.options[0].hidden = mode.options[0].disabled = !keep;
      mode.options[0].textContent = p?.key === "given" ? t("Keep key set on computer") : t("Keep saved key");
      mode.options[1].hidden = mode.options[1].disabled = !!answer?.wants;
      initial = mode.value = keep ? "keep" : answer?.wants || (same && p.key === "missing") ? "enter" : "none";
      selectKey();
      const notes: string[] = [];
      if (answer?.as) {
        notes.push(destinationAddress(address, answer.as));
        if (answer.models?.length) {
          const n = answer.count ?? answer.models.length;
          notes.push(n === 1 ? t("1 model found.") : t("{n} models found.", { n: number(n) }));
        }
        if (!same && p && (p.key === "kept" || p.key === "given")) notes.push(t("The saved key stays with its original address."));
        if (!same && used.length) notes.push(t("Requests from {graphs} will go to {host}.", { graphs: used.join(", "), host: hostOf(address) }));
        else if (answer.as === "public") notes.push(t("{host} can read requests sent to its models.", { host: hostOf(address) }));
      }
      place.textContent = notes.join(" ");
    };
    const lastCheck = p && this.#checks.get(p);
    const known: ModelAnswer | undefined = p?.as && p.status !== "changed" && lastCheck !== "changed" ? { as: p.as, wants: lastCheck === "missing" ? true : undefined } : undefined;
    prepare(known);
    mode.onchange = () => {
      edits++;
      selectKey();
      notice("");
      if (!key.hidden) key.focus();
    };
    name.oninput = key.oninput = () => { edits++; notice(""); };
    key.onpaste = (e) => {
      const message = sensitive(e.clipboardData?.getData("text/plain") ?? "");
      if (!message) return;
      e.preventDefault();
      key.value = "";
      edits++;
      notice(message, key);
    };
    // Enter runs "Check server" while probing; it never auto-triggers a signing Save.
    const onEnterProbe = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !composing(e) && !probe.hidden && !probe.disabled) {
        e.preventDefault();
        probe.click();
      }
    };
    for (const field of [url, name, socketName, prefix]) field.addEventListener("keydown", onEnterProbe);
    const changed = () => {
      edits++;
      preview();
      const next = targetUrl() ?? "";
      attempt++;
      address = next;
      probe.disabled = false;
      probe.textContent = t("Check server");
      const cleared = !!key.value || selectedSecret() !== undefined;
      prepare(address === original ? known : undefined);
      notice(cleared ? t("Server changed. Choose a key again if needed.") : "");
    };
    type.onchange = () => {
      changed();
      addressField().focus();
    };
    url.oninput = socketName.oninput = prefix.oninput = changed;
    probe.onclick = async () => {
      const target = targetUrl();
      if (!target || (local() && target.startsWith("unix:///") && target !== original)) {
        notice(local() ? t("Enter a lowercase socket name such as my-model and an optional prefix such as /v1.") :
          t("Enter a server URL without a password, query or fragment."), addressField());
        return addressField().focus();
      }
      const request = ++attempt;
      probe.disabled = true;
      probe.textContent = t("Checking…");
      notice("");
      try {
        const reply = await this.#rpc.lookModel({ url: target });
        if (request !== attempt || revision !== this.#revision) return;
        if (reply.refused) throw new Error(reply.refused);
        if (!reply.as || !MODEL_AS.test(reply.as)) throw new Error(t("Couldn’t verify the server address. Try again."));
        address = target;
        if (!local()) url.value = target;
        if (!name.value.trim()) name.value = hostOf(target).slice(0, 64);
        prepare(reply);
        (key.hidden ? save : key).focus();
      } catch (e) {
        if (request === attempt && revision === this.#revision) {
          notice(local() ? t("Check that the socket is running and approved on the computer hosting Io.") + " " + errorText(e) : errorText(e));
        }
      } finally {
        if (request === attempt) {
          probe.disabled = false;
          probe.textContent = t("Check server");
        }
      }
    };

    get("cancel").onclick = () => this.#draw(p ? "details" : "list", p ? ".sp-edit" : ".sp-add");
    const current = () => this.#revision === revision && !this.#busy && panel.isConnected;
    const write = async (press: Press, input?: ProviderInput, fresh = false) => {
      this.#busy = fieldset.disabled = true;
      confirm.hidden = true;
      const shown = this.#state.n;
      save.textContent = input ? t("Saving…") : action;
      notice("");
      try {
        const next = input
          ? await this.#rpc.saveProvider(press, input, shown, fresh || undefined)
          : await this.#rpc.removeProvider(press, p!.id, shown);
        if (revision !== this.#revision) return;
        this.#selected = input
          ? next.providers.find((x) => input.id ? x.id === input.id : !this.#state.providers.some((old) => old.id === x.id))
          : next.providers[0];
        this.#state = next;
        this.#draw(input ? "details" : "list", input ? ".sp-current" : ".sp-add", input ? t("Provider saved.") : t("Provider removed."));
        this.#saved(next);
      } catch (e) {
        if (revision !== this.#revision) return;
        this.#busy = fieldset.disabled = actions.hidden = false;
        save.textContent = action;
        const containsKey = input?.key && e instanceof Error && e.message.includes(input.key);
        if ((e as { code?: string })?.code === "conflict" || (!containsKey && /changed on another device/i.test(errorText(e)))) {
          return this.#conflict();
        }
        notice(containsKey ? t("Couldn’t save the provider. Check the key and try again.") : errorText(e));
        if (input?.key) key.focus();
      } finally {
        this.settled?.();
      }
    };
    onPress(save, `sp-save:${this.#state.n}:${p?.id ?? ""}`, {
      still: () => current() && !save.hidden && !fieldset.disabled,
      act: (press) => {
        const label = name.value.trim(), pin = checked?.as;
        if (!label || label.length > 64 || CONTROL.test(label)) {
          notice(t("Enter a provider name of up to 64 characters."));
          return name.focus();
        }
        if (!pin || targetUrl() !== address) {
          notice(t("Check the server address again."));
          return addressField().focus();
        }
        const input: ProviderInput = { ...(p ? { id: p.id } : {}), label, url: address, as: pin };
        if (mode.value === "enter") {
          if (!key.value.trim()) {
            notice(t("Enter an API key."));
            return key.focus();
          }
          const message = sensitive(key.value);
          if (message) {
            key.value = "";
            notice(message, key);
            return key.focus();
          }
          input.key = key.value;
        } else if (mode.value === "none" && !checked?.wants) {
          if (p && p.key !== "none") input.clearKey = true;
        } else if (mode.value === "keep" && p && sameDestination(p, address, pin)) {
          // Omission keeps a key at the same endpoint only.
        } else if (selectedSecret()) input.secret = selectedSecret();
        else return notice(t("Select an API key."));
        const state = this.#state;
        const active = state.graphs.find((g) => g.id === state.activeGraphId);
        const seen = edits;
        const commit = (final: Press, fresh = false) => {
          key.value = "";
          void write(final, input, fresh);
        };
        if (active && p && usesProvider(active, p.id) && providerChangesRoute(p, input)) {
          reviewDestination({
            current: activeDestination(state), next: graphDestination(state, active, input), fresh: this.#rpc.freshContext?.() ?? state.freshContext,
            parent: panel, still: () => current() && seen === edits && state === this.#state && address === targetUrl(),
            stale: () => notice(t("Check the server address again.")), commit,
          });
        } else commit(press);
      },
    });
    if (p) {
      remove.onclick = () => {
        if (used.length) return notice(t("Switch {graphs} to another provider before removing {label}.", { graphs: used.join(", "), label: p.label }));
        fieldset.disabled = actions.hidden = true;
        confirm.hidden = false;
        get("keep").focus();
      };
      get("keep").onclick = () => {
        confirm.hidden = true;
        fieldset.disabled = actions.hidden = false;
        remove.focus();
      };
      onPress(del, `sp-remove:${this.#state.n}:${p.id}`, {
        still: () => current() && !confirm.hidden && !used.length,
        act: (press) => void write(press),
      });
    }
  }
}
