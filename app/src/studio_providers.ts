// Provider settings are separate from graph edits. A probe can discover models, never move a key.
import { CONTROL, UNSEEN } from "../../src/core/bytes.ts";
import { MODEL_AS, MODEL_URL, normalizeModelUrl, parseUnixModelUrl } from "../../src/core/log.ts";
import type { ModelAnswer } from "../../src/core/wire.ts";
import { ICON } from "./icons.ts";
import { html } from "./page.ts";
import { onPress, type Press } from "./press.ts";
import { providerIssue } from "./studio_graph.ts";
import type { AgentGraph, ModelMeta, ModelStudioState, ProviderInfo, ProviderInput, StudioRPC } from "./studio_types.ts";
import { esc, hostOf, modelLocation } from "./text.ts";

export function usesProvider(graph: AgentGraph, id: string): boolean {
  return graph.orchestrator.providerId === id || graph.subagents.some((seat) =>
    (seat.binding.kind === "provider" && seat.binding.providerId === id) ||
    (!!seat.subsub?.count && seat.subsub.providerId === id)
  );
}

export function providerUrl(raw: string): string | undefined {
  const url = normalizeModelUrl(raw);
  if (url.length > 2000 || !MODEL_URL.test(url)) return;
  if (url.startsWith("unix:///")) return parseUnixModelUrl(url) ? url : undefined;
  try {
    const parsed = new URL(url);
    if (parsed.hostname && !parsed.username && !parsed.password) return url;
  } catch { /* e.g. an invalid port */ }
}

// Treat a different resolved address as a new recipient, even if the name stayed the same.
export function sameDestination(before: ProviderInfo, url: string, pin: string): boolean {
  return before.kind === "own" && before.url === url && !!pin && before.as === pin;
}

const plus = '<svg viewBox="0 0 16 16"><path d="M8 2.5v11M2.5 8h11"/></svg>';
const info = (label: string, value: string) =>
  `<div><dt>${label}</dt><dd dir="auto">${esc(value)}</dd></div>`;
const number = (n: number) => n.toLocaleString();
const trialEnded = (p: ProviderInfo) => p.trial?.ends !== undefined && p.trial.ends <= Date.now();
const server = (p: ProviderInfo) => p.kind === "trial" ? p.trial?.by ?? "Built into Io" : hostOf(p.url ?? "");
const errorText = (error: unknown) => error instanceof Error && error.message
  ? error.message.replace(new RegExp(UNSEEN.source, "gu"), " ").trim().slice(0, 320)
  : "Couldn’t reach the computer running Io. Try again.";

function modelList(models?: ModelMeta[], count = models?.length): string {
  if (!models?.length) return '<p class="sp-note">No models listed. You can enter a model ID in the graph.</p>';
  const more = count && count > models.length ? `<p class="sp-note">Showing ${models.length} of ${number(count)} models.</p>` : "";
  return `<ul class="sp-models">${models.map((m) =>
    `<li><bdi>${esc(m.id)}</bdi>${m.window ? `<span>${number(m.window)} tokens</span>` : ""}</li>`
  ).join("")}</ul>${more}`;
}

function keyLabel(p: ProviderInfo): string {
  switch (p.key) {
    case "kept": return p.secret ? `From Secrets · ${p.secret}` : "Saved in the vault";
    case "given": return "Set on the computer running Io";
    case "missing": return "Missing · edit to add a key";
    default: return "None";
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
  #recheck?: string;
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
    if (this.#busy || state.n <= this.#state.n) return;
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
    form.querySelector("select")!.disabled = true;
    form.querySelector<HTMLElement>(".sp-actions")!.hidden = true;
    form.querySelector<HTMLElement>(".sp-status")!.hidden = true;
    form.disabled = false;
    root.querySelector<HTMLElement>(".sp-confirm")!.hidden = true;
    const conflict = root.querySelector<HTMLElement>(".sp-conflict")!;
    const reload = conflict.querySelector("button")!;
    reload.textContent = this.dirty ? "Discard and reload" : "Reload";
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

  #draw(view: "list" | "details" | "new" | "edit", focus?: string, message?: string): void {
    this.destroy();
    const root = this.#host, providers = this.#state.providers, selected = this.#selected;
    const editing = view === "new" || view === "edit";
    const choices = providers.map((p) => {
      const icon = p.kind === "trial" ? ICON.spark : !p.as || p.as === "public" ? ICON.globe : ICON.host;
      const warning = p.key === "missing" ? "API key missing" : trialEnded(p) ? "Trial ended"
        : p.trial?.tokens === 0 ? "Trial unavailable" : "";
      return `<button type="button" class="sp-item" aria-current="${p === selected && view !== "new"}"${editing ? " disabled" : ""}>
        <span aria-hidden="true">${icon}</span>
        <span><bdi title="${esc(p.label)}">${esc(p.label)}</bdi><small${warning ? ' class="sp-warning"' : ""}>${esc(warning || server(p))}</small></span>
        <span class="sp-more" aria-hidden="true">${ICON.back}</span></button>`;
    }).join("");
    if (!providers.length && !editing) {
      html(root, `<div class="sp-start">
        <h3>Add your first provider</h3>
        <p class="sp-note">Connect a local model server or a cloud API.</p>
        <button type="button" class="gs-btn primary sp-add">${plus} Add provider</button></div>`);
      const add = root.querySelector<HTMLButtonElement>(".sp-add")!;
      add.onclick = () => this.#draw("new", ".sp-url");
      if (focus) add.focus();
      return;
    }
    html(root, `<div class="sp-root"><div class="sp-layout${providers.length ? "" : " sp-first"}" data-view="${view}">
      <div class="sp-rail"><div class="sp-list" role="group" aria-label="Providers">${choices}</div>
        <button type="button" class="gs-btn quiet sp-add"${editing ? " disabled" : ""}>${plus} Add provider</button>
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
    const trial = p.kind === "trial", by = p.trial, used = this.#used(p);
    const first = !this.#state.graphs.length && this.#createGraph && !providerIssue(p);
    const date = by?.ends === undefined ? "" : new Date(by.ends).toLocaleDateString([], { dateStyle: "medium" });
    const rows = trial
      ? info("Provided by", server(p)) + (by?.tokens !== undefined ? info("Daily limit", number(by.tokens) + " tokens") : "") +
        (date ? info(trialEnded(p) ? "Ended" : "Ends", date) : "")
      : info("Server URL", p.url ?? "") + info("API key", keyLabel(p));
    html(panel, `<button type="button" class="gs-btn quiet sp-back">${ICON.back} Providers</button>
      <div class="sp-heading"><h3 class="sp-current" tabindex="-1" dir="auto">${esc(p.label)}</h3>
        ${trial ? "" : '<button type="button" class="gs-btn sp-edit">Edit</button>'}</div>
      <dl class="sp-facts">${rows}${first ? "" : info("Used by", used.length ? used.join(", ") : "No graphs yet")}</dl>
      <div${first ? ' class="sp-next"' : ""}>
        <p role="status" class="sp-note sp-status">${esc(message ?? "")}</p>
        ${first ? '<button type="button" class="gs-btn primary sp-create">Create a graph</button>' : ""}
      </div>
      ${trial
        ? `<p class="sp-note">${esc(server(p))} can read the messages and files sent to this model.</p>`
        : `<div class="sp-heading"><h4>Models</h4><button type="button" class="gs-btn quiet sp-check">Check connection</button></div>
          <div class="sp-catalog">${modelList(p.models)}</div>`}`);
    panel.querySelector<HTMLButtonElement>(".sp-back")!.onclick = () => this.#draw("list", '[aria-current="true"]');
    if (first) panel.querySelector<HTMLButtonElement>(".sp-create")!.onclick = () => this.#createGraph?.(p.id);
    if (trial) return;
    panel.querySelector<HTMLButtonElement>(".sp-edit")!.onclick = () => this.#draw("edit", ".sp-label");
    const check = panel.querySelector<HTMLButtonElement>(".sp-check")!;
    const status = panel.querySelector<HTMLElement>(".sp-status")!;
    check.onclick = async () => {
      const revision = this.#revision;
      check.disabled = true;
      status.classList.remove("sp-warning");
      status.textContent = "Checking connection…";
      try {
        const reply = await this.#rpc.lookModel({ providerId: p.id });
        if (revision !== this.#revision) return;
        if (reply.refused) throw new Error(reply.refused);
        if (reply.wants) throw new Error("The server needs an API key. Choose Edit to add one.");
        if (!reply.as || (p.as && reply.as !== p.as)) {
          this.#recheck = p.id;
          throw new Error("The server address changed. Edit the provider to check it.");
        }
        this.#recheck = undefined;
        html(panel.querySelector(".sp-catalog")!, modelList(reply.models, reply.count));
        status.textContent = "Connected.";
      } catch (e) {
        if (revision !== this.#revision) return;
        status.textContent = errorText(e);
        status.classList.add("sp-warning");
      } finally {
        check.disabled = false;
      }
    };
  }

  #edit(panel: HTMLElement, p?: ProviderInfo): void {
    const used = p ? this.#used(p) : [], names = this.#state.secretNames ?? [];
    const original = p?.url ?? "", revision = this.#revision;
    const action = p ? "Save changes" : "Add provider";
    html(panel, `<div class="sp-heading"><h3>${p ? "Edit provider" : "Add provider"}</h3></div>
      <div class="sp-next sp-conflict" hidden>
        <p class="sp-note sp-warning" role="alert">Models changed on another device.</p>
        <button type="button" class="gs-btn">Reload</button>
      </div>
      <fieldset class="sp-form">
        <label>Server URL<input type="text" inputmode="url" autocomplete="off" autocapitalize="off" maxlength="2000" spellcheck="false" class="gs-field sp-url"
          placeholder="https://api.example.com/v1" value="${esc(original)}" aria-describedby="sp-form-status"></label>
        <label>Provider name<input type="text" autocomplete="off" spellcheck="false" maxlength="64" class="gs-field sp-label"
          placeholder="Local server" value="${esc(p?.label ?? "")}" aria-describedby="sp-form-status"></label>
        <div class="sp-auth" hidden>
          <label>API key<select class="gs-field sp-mode">
            <option value="keep">Keep saved key</option>
            <option value="none">No API key</option>
            <option value="enter">Enter a new key</option>
            ${names.length ? `<optgroup label="From Secrets">${names.map((name, i) => `<option value="${i}">${esc(name)}</option>`).join("")}</optgroup>` : ""}
          </select></label>
          <input class="gs-field sp-password" type="password" aria-label="New API key" autocomplete="new-password" spellcheck="false" autocapitalize="off" placeholder="Paste the key" aria-describedby="sp-form-status" hidden>
        </div>
        <p class="sp-note sp-secret" dir="auto"></p>
        <p class="sp-note sp-place"></p>
        <p class="sp-note sp-status" id="sp-form-status" role="status"></p>
        <div class="sp-actions">
          ${p ? '<button type="button" class="gs-btn quiet sp-remove">Remove provider</button>' : ""}
          <button type="button" class="gs-btn quiet sp-cancel">Cancel</button>
          <button type="button" class="gs-btn primary sp-probe">Check server</button>
          <button type="button" class="gs-btn primary sp-save" hidden>${action}</button>
        </div>
      </fieldset>
      <div class="sp-confirm" hidden>
        <p>Remove <bdi>${esc(p?.label ?? "")}</bdi> from this workspace?</p>
        <div class="sp-actions"><button type="button" class="gs-btn quiet sp-keep">Cancel</button>
          <button type="button" class="gs-btn danger sp-delete">Remove provider</button></div>
      </div>`);
    const get = <T extends HTMLElement = HTMLButtonElement>(selector: string) => panel.querySelector<T>(".sp-" + selector)!;
    const fieldset = get<HTMLFieldSetElement>("form"), url = get<HTMLInputElement>("url"), name = get<HTMLInputElement>("label");
    const auth = get<HTMLElement>("auth"), mode = get<HTMLSelectElement>("mode"), key = get<HTMLInputElement>("password");
    const status = get<HTMLElement>("status"), place = get<HTMLElement>("place"), probe = get("probe"), save = get("save");
    const remove = get("remove"), confirm = get<HTMLElement>("confirm"), del = get("delete");
    const secret = get<HTMLElement>("secret"), actions = get<HTMLElement>("actions");
    const notice = (text: string, invalidField?: HTMLElement) => {
      status.textContent = text;
      status.classList.toggle("sp-warning", !!text);
      for (const el of [url, name, key]) {
        if (text && invalidField === el) el.setAttribute("aria-invalid", "true");
        else el.removeAttribute("aria-invalid");
      }
    };
    let address = original, checked: ModelAnswer | undefined, attempt = 0;
    let initial = "none";
    this.#dirty = () => address !== original || name.value !== (p?.label ?? "") || !!key.value || mode.value !== initial;
    const selectedSecret = () => /^\d+$/.test(mode.value) ? names[Number(mode.value)] : undefined;
    const selectKey = () => {
      key.value = "";
      key.hidden = mode.value !== "enter";
      const source = mode.value === "keep" ? p?.secret : selectedSecret();
      secret.textContent = source ? `From Secrets · ${source}` : "";
    };
    const prepare = (answer?: ModelAnswer) => {
      checked = answer;
      auth.hidden = save.hidden = !answer;
      probe.hidden = !!answer;
      const same = !!p && !!answer?.as && sameDestination(p, address, answer.as);
      const keep = same && (p.key === "given" || p.key === "kept");
      mode.hidden = !!answer?.wants && !keep && !names.length;
      mode.options[0].hidden = mode.options[0].disabled = !keep;
      mode.options[0].textContent = p?.key === "given" ? "Keep key set on computer" : "Keep saved key";
      mode.options[1].hidden = mode.options[1].disabled = !!answer?.wants;
      initial = mode.value = keep ? "keep" : answer?.wants || (same && p.key === "missing") ? "enter" : "none";
      selectKey();
      const notes: string[] = [];
      if (answer?.as) {
        if (answer.as !== "public") {
          const location = modelLocation(answer.as);
          notes.push(location[0].toUpperCase() + location.slice(1) + ".");
        }
        if (answer.models?.length) {
          const n = answer.count ?? answer.models.length;
          notes.push(`${number(n)} ${n === 1 ? "model" : "models"} found.`);
        }
        if (!same && p && (p.key === "kept" || p.key === "given")) notes.push("The saved key stays with its original address.");
        if (!same && used.length) notes.push(`Requests from ${used.join(", ")} will go to ${hostOf(address)}.`);
        else if (answer.as === "public") notes.push(`${hostOf(address)} can read requests sent to its models.`);
      }
      place.textContent = notes.join(" ");
    };
    const known = p?.as && this.#recheck !== p.id ? { as: p.as } : undefined;
    prepare(known);
    mode.onchange = () => {
      selectKey();
      notice("");
      if (!key.hidden) key.focus();
    };
    name.oninput = key.oninput = () => notice("");
    // Enter runs "Check server" while probing; it never auto-triggers a signing Save.
    const onEnterProbe = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.isComposing && !probe.hidden && !probe.disabled) {
        e.preventDefault();
        probe.click();
      }
    };
    url.addEventListener("keydown", onEnterProbe);
    name.addEventListener("keydown", onEnterProbe);
    url.oninput = () => {
      const next = normalizeModelUrl(url.value);
      if (next === address) return;
      attempt++;
      address = next;
      probe.disabled = false;
      probe.textContent = "Check server";
      const cleared = !!key.value || selectedSecret() !== undefined;
      prepare(address === original ? known : undefined);
      notice(cleared ? "Server changed. Choose a key again if needed." : "");
    };
    probe.onclick = async () => {
      const target = providerUrl(url.value);
      if (!target) {
        notice("Enter a server URL without a password, query or fragment.", url);
        return url.focus();
      }
      const request = ++attempt;
      probe.disabled = true;
      probe.textContent = "Checking…";
      notice("");
      try {
        const reply = await this.#rpc.lookModel({ url: target });
        if (request !== attempt || revision !== this.#revision) return;
        if (reply.refused) throw new Error(reply.refused);
        if (!reply.as || !MODEL_AS.test(reply.as)) throw new Error("Couldn’t verify the server address. Try again.");
        url.value = target;
        if (!name.value.trim()) name.value = hostOf(target).slice(0, 64);
        prepare(reply);
        (key.hidden ? save : key).focus();
      } catch (e) {
        if (request === attempt && revision === this.#revision) notice(errorText(e));
      } finally {
        if (request === attempt) {
          probe.disabled = false;
          probe.textContent = "Check server";
        }
      }
    };

    get("cancel").onclick = () => this.#draw(p ? "details" : "list", p ? ".sp-edit" : ".sp-add");
    const current = () => this.#revision === revision && !this.#busy && panel.isConnected;
    const write = async (press: Press, input?: ProviderInput) => {
      this.#busy = fieldset.disabled = true;
      confirm.hidden = true;
      const shown = this.#state.n;
      save.textContent = input ? "Saving…" : action;
      notice("");
      try {
        const next = input
          ? await this.#rpc.saveProvider(press, input, shown)
          : await this.#rpc.removeProvider(press, p!.id, shown);
        if (revision !== this.#revision) return;
        this.#selected = input
          ? next.providers.find((x) => input.id ? x.id === input.id : !this.#state.providers.some((old) => old.id === x.id))
          : next.providers[0];
        this.#state = next;
        this.#recheck = undefined;
        this.#draw(input ? "details" : "list", input ? ".sp-current" : ".sp-add", input ? "Provider saved." : "Provider removed.");
        this.#saved(next);
      } catch (e) {
        if (revision !== this.#revision) return;
        this.#busy = fieldset.disabled = actions.hidden = false;
        save.textContent = action;
        const containsKey = input?.key && e instanceof Error && e.message.includes(input.key);
        if ((e as { code?: string })?.code === "conflict" || (!containsKey && /changed on another device/i.test(errorText(e)))) {
          return this.#conflict();
        }
        notice(containsKey ? "Couldn’t save the provider. Check the key and try again." : errorText(e));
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
          notice("Enter a provider name of up to 64 characters.");
          return name.focus();
        }
        if (!pin || providerUrl(url.value) !== address) {
          notice("Check the server address again.");
          return url.focus();
        }
        const input: ProviderInput = { ...(p ? { id: p.id } : {}), label, url: address, as: pin };
        if (mode.value === "enter") {
          if (!key.value.trim()) {
            notice("Enter an API key.");
            return key.focus();
          }
          input.key = key.value;
          key.value = "";
        } else if (mode.value === "none" && !checked?.wants) {
          if (p) input.clearKey = true;
        } else if (mode.value === "keep" && p && sameDestination(p, address, pin)) {
          // Omission keeps a key at the same endpoint only.
        } else if (selectedSecret()) input.secret = selectedSecret();
        else return notice("Select an API key.");
        void write(press, input);
      },
    });
    if (p) {
      remove.onclick = () => {
        if (used.length) return notice(`Switch ${used.join(", ")} to another provider before removing ${p.label}.`);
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
