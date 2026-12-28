// Door-side Multi-Provider & 3-Tier Agent Graph Studio manager.
// Owns persisted provider registry, named graphs, credential-less Gateway profile tokens,
// optimistic concurrency (`n`), and runtime seat resolution for Tier 0 / Tier 1 / Tier 2.
import { b64, random } from "../core/bytes.ts";
import { parseUnixModelUrl } from "../core/log.ts";
import {
  type AgentGraph,
  type InstalledAgent,
  type ModelMeta,
  type ModelStudioState,
  normalizeGraphShape,
  normalizeProviderInput,
  type ProviderInfo,
  slugifyProviderId,
  type StoredProvider,
  type StoredStudio,
  STUDIO_LIMITS,
  StudioError,
  type SubAgentSeat,
  type SubSubPool,
  TRIAL_PROVIDER_ID,
  validateGraphReferences,
} from "../core/studio.ts";
import { isPrivateAddress, type ModelProfile } from "../net/gateway.ts";
import { type Choice, pick, type Probed, type TrialLike } from "./model.ts";
import { Locked } from "./secrets.ts";
import { TaskRefused } from "./tasks.ts";

export interface StudioVault {
  readonly locked: boolean;
  readonly choice: Choice | undefined;
  readonly hasModel: boolean;
  readonly studio: StoredStudio | undefined;
  modelKey(url: string): string | undefined;
  hasProviderKey(providerId: string): boolean;
  providerKey(providerId: string, url: string, as?: string): string | undefined;
  setStudio(
    studio: StoredStudio,
    opts?: {
      expectedN?: number;
      keyUpdate?: { providerId: string; url: string; as?: string; key: string | null };
      dropProviderIds?: string[];
      choiceSync?: { choice: Choice; key?: string };
    },
  ): Promise<void>;
}

export interface StudioDeps {
  vault: StudioVault;
  installed?: string; // legacy IO_MODEL_URL fallback
  trial?: TrialLike;
  lent?: string;
  gatewayHost(): string; // (asked each time: a gateway that starts again on bare metal listens somewhere else)
  probe(q: { url: string; key?: string; name?: string; as?: string }): Promise<Probed>;
  unseal(device: string, sealed: unknown): Promise<string>;
  secret(name: string): { value: string; request: string; bound: boolean } | undefined;
  secretNames(): string[] | undefined; // non-host-bound kept secret names when unlocked; undefined while locked
  installedAgents(): Promise<InstalledAgent[]>;
  pointProfiles(profiles: ModelProfile[]): Promise<void>;
  /** Before the gateway is told the profiles: the trial's key is asked for, or given up, as the active graph needs it (`Model.lend`). */
  lend?(): Promise<void>;
  /** The active graph's orchestrator is another, and kept as the box's model: to be taken up once the agents are done (`Model.moved`). */
  onOrchestratorChanged?: (info: { by: string; n: number }) => void;
  onStudioChanged?: (n: number) => void;
  review?(): Promise<void>;
  log(line: string): void;
}

export interface ResolvedSeatRuntime {
  graphId: string;
  seatId: string;
  modelEnv?: Record<string, string>;
  subsub?: SubSubPool;
  subsubModelEnv?: Record<string, string>;
}

/** What a change came to: the state since, and `held` where the box's model moves with it, once the agents are done. */
export type StudioAnswered = { state: ModelStudioState; held?: true } | { error: string; code: "conflict" | "locked" | "invalid" };

export function hostLabel(url: string): string {
  const unix = parseUnixModelUrl(url);
  if (unix) return `Local socket (${unix.socket.slice(unix.socket.lastIndexOf("/") + 1) || "unix"})`.slice(0, 64);
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    if (h === "127.0.0.1" || h === "localhost" || h === "::1") return `Local (${u.port || "80"})`;
    if (h.includes("anthropic")) return "Anthropic";
    if (h.includes("openai")) return "OpenAI";
    if (h.includes("deepseek")) return "DeepSeek";
    if (h.includes("openrouter")) return "OpenRouter";
    if (h.includes("generativelanguage.googleapis")) return "Gemini";
    return u.host.slice(0, 64);
  } catch {
    return "Custom server";
  }
}

/** Whether a provider is on this computer or its own network: by its pin where it has one, else by its address (a number, not a name that begins like one). */
export function isLocalEndpoint(url: string, as?: string): boolean {
  if (as === "unix" || url.startsWith("unix:///")) return true;
  if (as) return isPrivateAddress(as);
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
    return h === "localhost" || h.endsWith(".local") || isPrivateAddress(h);
  } catch {
    return false;
  }
}

function withCurrentModels(models: ModelMeta[] | undefined, referenced: Set<string>): ModelMeta[] | undefined {
  const list: ModelMeta[] = models ? [...models] : [];
  const have = new Set(list.map((m) => m.id));
  for (const id of referenced) {
    if (id && !have.has(id)) {
      list.push({ id });
      have.add(id);
    }
  }
  return list.length ? list.slice(0, 64) : undefined;
}

export class Studio {
  #d: StudioDeps;
  #chain: Promise<unknown> = Promise.resolve();
  /** Per-provider 128-bit random capability tokens minted for this Door start (never persisted). */
  #tokens = new Map<string, string>();
  #lastProfiles?: string;

  constructor(d: StudioDeps) {
    this.#d = d;
  }

  #tokenFor(providerId: string): string {
    let t = this.#tokens.get(providerId);
    if (!t) {
      t = b64(random(16));
      this.#tokens.set(providerId, t);
    }
    return t;
  }

  /** Reads persisted studio record or synthesizes a clean migration snapshot from legacy single-Choice state. */
  #stored(): StoredStudio {
    const existing = this.#d.vault.studio;
    if (existing) return existing;

    const c = this.#d.vault.choice;
    const providers: StoredProvider[] = [];
    const graphs: AgentGraph[] = [];
    let activeGraphId = "";
    const n = c?.set?.n ?? 0;

    if (c && "url" in c) {
      providers.push({
        id: "default",
        label: hostLabel(c.url),
        url: c.url,
        ...(c.as ? { as: c.as } : {}),
        ...(c.key === true ? { key: true as const } : {}),
        ...(c.secret ? { secret: c.secret } : {}),
        ...(c.name ? { models: [{ id: c.name }] } : {}),
      });
      if (c.name) {
        graphs.push({
          id: "default",
          name: "Solo",
          orchestrator: { providerId: "default", model: c.name },
          subagents: [],
          ...(c.set ? { updatedAt: c.set.at, updatedBy: c.set.by } : {}),
        });
        activeGraphId = "default";
      }
    } else if (!c && this.#d.installed) {
      providers.push({
        id: "default",
        label: hostLabel(this.#d.installed),
        url: this.#d.installed,
        ...(this.#d.vault.hasModel ? { key: true as const } : {}),
      });
    } else if (this.#trialAvailable()) {
      graphs.push({
        id: "default",
        name: "Solo",
        orchestrator: { providerId: TRIAL_PROVIDER_ID, model: TRIAL_PROVIDER_ID },
        subagents: [],
        ...(c?.set ? { updatedAt: c.set.at, updatedBy: c.set.by } : {}),
      });
      activeGraphId = "default";
    }

    return { n, providers, graphs, activeGraphId };
  }

  #trialAvailable(): boolean {
    const t = this.#d.trial;
    if (!this.#d.lent || !t || t.none) return false;
    const said = t.said();
    const l = said && "trial" in said ? said.trial : undefined;
    if (!l) return false;
    return t.ended === undefined && !(l.ends !== undefined && l.ends <= Date.now());
  }

  #trialProvider(): ProviderInfo | undefined {
    if (!this.#trialAvailable()) return undefined;
    const said = this.#d.trial?.said();
    const l = said && "trial" in said ? said.trial : undefined;
    if (!l) return undefined;
    return {
      id: TRIAL_PROVIDER_ID,
      label: l.by || "Trial",
      kind: "trial",
      key: "trial",
      trial: { by: l.by, tokens: l.tokens, ...(l.ends !== undefined ? { ends: l.ends } : {}) },
      models: [{ id: TRIAL_PROVIDER_ID }],
    };
  }

  #providerKeyValue(p: StoredProvider): string | undefined {
    const fromStudio = this.#d.vault.providerKey(p.id, p.url, p.as);
    if (fromStudio !== undefined) return fromStudio;
    // Fallback for migrated "default" provider whose key still lives in legacy vault.model
    if (p.id === "default") return this.#d.vault.modelKey(p.url);
    return undefined;
  }

  #providerKeyStatus(p: StoredProvider): ProviderInfo["key"] {
    if (p.key !== true) return "none";
    const val = this.#providerKeyValue(p);
    if (val !== undefined) return this.#d.vault.studio ? "kept" : (this.#d.vault.choice ? "kept" : "given");
    if (this.#d.vault.locked && (this.#d.vault.hasProviderKey(p.id) || (p.id === "default" && this.#d.vault.hasModel))) {
      return "kept";
    }
    return "missing";
  }

  #providersInfo(stored: StoredStudio): ProviderInfo[] {
    // Collect model IDs referenced by graphs so active/configured models always appear even if discovery failed
    const refs = new Map<string, Set<string>>();
    const addRef = (pid: string, mid: string) => {
      let s = refs.get(pid);
      if (!s) refs.set(pid, s = new Set());
      s.add(mid);
    };
    for (const g of stored.graphs) {
      addRef(g.orchestrator.providerId, g.orchestrator.model);
      for (const s of g.subagents) {
        if (s.binding.kind === "provider") addRef(s.binding.providerId, s.binding.model);
        if (s.subsub) addRef(s.subsub.providerId, s.subsub.model);
      }
    }
    const list: ProviderInfo[] = stored.providers.map((p): ProviderInfo => {
      const key = this.#providerKeyStatus(p);
      const models = withCurrentModels(p.models, refs.get(p.id) ?? new Set());
      return {
        id: p.id,
        label: p.label,
        kind: "own",
        url: p.url,
        ...(p.as ? { as: p.as } : {}),
        key,
        ...(p.secret && key !== "none" ? { secret: p.secret } : {}),
        ...(models ? { models } : {}),
      };
    });
    const trial = this.#trialProvider();
    if (trial) list.push(trial);
    return list;
  }

  /** Builds full authenticated ModelStudioState snapshot for clients. */
  async state(): Promise<ModelStudioState> {
    const stored = this.#stored();
    const installedAgents = await this.#d.installedAgents().catch(() => []);
    const secretNames = this.#d.secretNames();
    const lends = this.#trialAvailable();
    return {
      n: stored.n,
      providers: this.#providersInfo(stored),
      graphs: stored.graphs,
      activeGraphId: stored.activeGraphId,
      installedAgents,
      limits: {
        maxSubagents: STUDIO_LIMITS.maxSubagents,
        maxSubSubPerAgent: STUDIO_LIMITS.maxSubSubPerAgent,
        maxTotalSubSub: STUDIO_LIMITS.maxTotalSubSub,
      },
      ...(lends ? { lends: true } : {}),
      ...(secretNames !== undefined ? { secretNames } : {}),
    };
  }

  /** Builds multi-provider Gateway profiles and pushes them whenever changed. */
  async syncGateway(): Promise<void> {
    await this.#d.lend?.();
    const stored = this.#stored();
    const profiles: ModelProfile[] = [];
    for (const p of stored.providers) {
      const key = p.key === true ? this.#providerKeyValue(p) : undefined;
      const status = this.#providerKeyStatus(p);
      profiles.push({
        id: p.id,
        token: this.#tokenFor(p.id),
        url: p.url,
        ...(p.as ? { as: p.as } : {}),
        ...(p.key === true ? { keyed: status === "missing" ? "missing" as const : "door" as const } : {}),
        ...(key !== undefined ? { key } : {}),
        local: isLocalEndpoint(p.url, p.as),
      });
    }
    // (only while an agent of the active graph asks it: a trial nobody asks is asked for no key)
    if (this.seatsOnTrial()) {
      profiles.push({
        id: TRIAL_PROVIDER_ID,
        token: this.#tokenFor(TRIAL_PROVIDER_ID),
        url: this.#d.lent!,
        keyed: "trial",
        local: false,
      });
    }
    const serialized = JSON.stringify(profiles);
    if (serialized === this.#lastProfiles) return;
    this.#lastProfiles = serialized;
    await this.#d.pointProfiles(profiles).catch((e) => {
      this.#lastProfiles = undefined;
      throw e;
    });
  }

  /** Returns the currently active AgentGraph (if any). */
  activeGraph(): AgentGraph | undefined {
    const stored = this.#stored();
    if (!stored.activeGraphId) return undefined;
    return stored.graphs.find((g) => g.id === stored.activeGraphId);
  }

  /** Whether an agent beside the person's own is on the trial in the active graph, or its subsubagents are (the orchestrator's model is the box's, src/exec/model.ts). */
  seatsOnTrial(): boolean {
    if (!this.#trialAvailable()) return false;
    return !!this.activeGraph()?.subagents.some((s) =>
      (s.binding.kind === "provider" && s.binding.providerId === TRIAL_PROVIDER_ID) || s.subsub?.providerId === TRIAL_PROVIDER_ID
    );
  }

  /** Builds credential-less Gateway env vars (`IO_MODEL_URL`, `IO_MODEL_KEY`, `IO_MODEL_NAME`) for any `(providerId, model)`. */
  profileEnv(providerId: string, model: string): Record<string, string> | undefined {
    if (providerId === TRIAL_PROVIDER_ID) {
      if (!this.#d.lent || !this.#trialAvailable()) return undefined;
      const parsed = new URL(this.#d.lent);
      return {
        IO_MODEL_URL: `http://${this.#d.gatewayHost()}${parsed.pathname.replace(/\/$/, "")}`,
        IO_MODEL_KEY: this.#tokenFor(TRIAL_PROVIDER_ID),
        ...(model && model !== TRIAL_PROVIDER_ID ? { IO_MODEL_NAME: model } : {}),
      };
    }
    const stored = this.#stored();
    const p = stored.providers.find((x) => x.id === providerId);
    if (!p) return undefined;
    const unix = parseUnixModelUrl(p.url);
    const path = unix ? unix.path : new URL(p.url).pathname.replace(/\/$/, "");
    const clean = unix ? p.url.replace(/\/+$/, "") : `${new URL(p.url).origin}${path}`;
    return {
      IO_MODEL_URL: `http://${this.#d.gatewayHost()}${path}`,
      IO_MODEL_KEY: this.#tokenFor(p.id),
      IO_MODEL_ADDRESS: clean,
      IO_MODEL_NAME: model,
    };
  }

  /**
   * Resolves the active graph seat configuration for a Tier 1 Linux-user agent at dispatch time. A seat that is bound
   * to a provider runs on that provider or not at all: never, for want of it, on the agent's own login (`TaskRefused`).
   */
  seatRuntime(agentName: string): ResolvedSeatRuntime | undefined {
    const g = this.activeGraph();
    if (!g) return undefined;
    const seat: SubAgentSeat | undefined = g.subagents.find((s) => s.agent === agentName);
    if (!seat) return undefined;
    const modelEnv = seat.binding.kind === "provider"
      ? this.profileEnv(seat.binding.providerId, seat.binding.model)
      : undefined;
    if (seat.binding.kind === "provider" && !modelEnv) {
      throw new TaskRefused(`${agentName} runs on the provider "${seat.binding.providerId}" in the active graph "${g.name}", which is not available: choose another model for it in Model Studio`);
    }
    const subsubModelEnv = seat.subsub
      ? this.profileEnv(seat.subsub.providerId, seat.subsub.model)
      : undefined;
    return {
      graphId: g.id,
      seatId: seat.id,
      ...(modelEnv ? { modelEnv } : {}),
      ...(seat.subsub ? { subsub: seat.subsub } : {}),
      ...(subsubModelEnv ? { subsubModelEnv } : {}),
    };
  }

  /**
   * Resolves and verifies a Tier 2 subsubagent's Gateway model environment directly against the active graph seat
   * for `parentAgent`, so the Door never trusts unverified provider/model overrides from the daemon.
   */
  tier2ModelEnv(parentAgent: string | undefined, providerId: string, model: string): Record<string, string> {
    const g = this.activeGraph();
    if (!g) throw new TaskRefused("no active Model Studio graph allows subsubagent tasks");
    const seat = parentAgent
      ? g.subagents.find((s) => s.agent === parentAgent)
      : g.subagents.find((s) => s.subsub?.providerId === providerId && s.subsub?.model === model);
    if (!seat?.subsub || seat.subsub.providerId !== providerId || seat.subsub.model !== model) {
      throw new TaskRefused(`subsubagent model (${providerId}/${model}) is not authorized by the active graph "${g.name}"`);
    }
    const env = this.profileEnv(seat.subsub.providerId, seat.subsub.model);
    if (!env) {
      throw new TaskRefused(`subsubagent provider "${seat.subsub.providerId}" in graph "${g.name}" is not available`);
    }
    return env;
  }

  /** Probes a saved provider using ONLY its stored URL, pin, and Vault-kept key. */
  async lookProvider(providerId: string, name?: string): Promise<Record<string, unknown>> {
    const stored = this.#stored();
    if (providerId === TRIAL_PROVIDER_ID) {
      if (!this.#trialAvailable()) return { refused: "No trial model is available." };
      return { models: [{ id: TRIAL_PROVIDER_ID }], count: 1, as: "public", n: stored.n };
    }
    const p = stored.providers.find((x) => x.id === providerId);
    if (!p) return { refused: `Provider "${providerId}" was not found.` };
    let key: string | undefined;
    if (p.key === true) {
      if (this.#d.vault.locked) return { refused: "This computer's vault is locked: unlock it to probe a keyed provider." };
      key = this.#providerKeyValue(p);
      if (key === undefined) return { refused: `No API key is kept for "${p.label}": save its key again.` };
    }
    const asked = await this.#d.probe({
      url: p.url,
      ...(key !== undefined ? { key } : {}),
      ...(name ? { name } : {}),
      ...(p.as ? { as: p.as } : {}),
    });
    if ("error" in asked || !asked.as) return { refused: pick({ count: 0, models: [] }) as string };
    const needsAuth = asked.wants === true || asked.status === 401 || asked.status === 403 || asked.status === 407;
    if (needsAuth) return { wants: true, as: asked.as, n: stored.n };
    if (asked.status !== 200 || !asked.count) return { refused: pick({ count: 0, models: [] }) as string };
    return { models: asked.models, count: asked.count, as: asked.as, n: stored.n };
  }

  /** Serialized mutating studio operations (one write at a time, atomic optimistic concurrency on `shown === n`). */
  async handle(device: string, req: Record<string, unknown>): Promise<StudioAnswered> {
    const op = req.op;
    if (op === "get") {
      try {
        return { state: await this.state() };
      } catch (e) {
        return this.#err(e);
      }
    }
    const run = this.#chain.then(() => this.#mutate(device, req));
    this.#chain = run.catch(() => {});
    return await run;
  }

  async #done(moved: boolean): Promise<StudioAnswered> {
    return { state: await this.state(), ...(moved ? { held: true as const } : {}) };
  }

  #err(e: unknown): { error: string; code: "conflict" | "locked" | "invalid" } {
    if (e instanceof StudioError) {
      const code = e.code === "conflict" || e.code === "locked" ? e.code : "invalid";
      return { error: e.message, code };
    }
    if (e instanceof Locked) {
      return { error: "Your computer's vault is locked: reconnect an enrolled device to unlock it first.", code: "locked" };
    }
    const msg = String((e as Error)?.message ?? e).slice(0, 500);
    if (msg.includes("changed on another device")) return { error: msg, code: "conflict" };
    return { error: msg, code: "invalid" };
  }

  #checkShown(shown: unknown, currentN: number): void {
    if (!Number.isSafeInteger(shown) || (shown as number) !== currentN) {
      throw new StudioError("conflict", `Model Studio changed on another device (expected version ${currentN}). Refresh and try again.`);
    }
  }

  /**
   * The box's model as the active graph's orchestrator has it, with its key: one that takes a key is none without it
   * (kept without its key it would be another choice, asked without one). No `set`: no statement made it, and none is forged.
   */
  #choiceForActive(
    stored: StoredStudio,
    overrideKey?: { providerId: string; key: string | null },
  ): { choice: Choice; key?: string } | undefined {
    const g = stored.graphs.find((x) => x.id === stored.activeGraphId);
    if (!g) return undefined;
    if (g.orchestrator.providerId === TRIAL_PROVIDER_ID) {
      return { choice: { trial: true } };
    }
    const p = stored.providers.find((x) => x.id === g.orchestrator.providerId);
    if (!p) return undefined;
    let key: string | undefined;
    if (p.key === true) {
      if (overrideKey && overrideKey.providerId === p.id) key = overrideKey.key ?? undefined;
      else key = this.#providerKeyValue(p);
      if (key === undefined) {
        if (this.#d.vault.locked) throw new Locked();
        throw new StudioError("invalid", `No API key is kept for "${p.label}": save its key again first.`);
      }
    }
    return {
      choice: {
        url: p.url,
        name: g.orchestrator.model,
        ...(key !== undefined ? { key: true as const } : {}),
        ...(p.as ? { as: p.as } : {}),
        ...(p.secret && key !== undefined ? { secret: p.secret } : {}),
      },
      ...(key !== undefined ? { key } : {}),
    };
  }

  /** A graph that is made the active one: what it names is there, and every provider it names that takes a key has one. */
  async #fitToRun(graph: AgentGraph, cur: StoredStudio): Promise<void> {
    const providers = this.#providersInfo(cur);
    validateGraphReferences(graph, providers, await this.#d.installedAgents().catch(() => []), cur.graphs);
    const named = new Set([
      graph.orchestrator.providerId,
      ...graph.subagents.flatMap((s) => [...(s.binding.kind === "provider" ? [s.binding.providerId] : []), ...(s.subsub ? [s.subsub.providerId] : [])]),
    ]);
    const without = providers.find((p) => named.has(p.id) && p.key === "missing");
    if (without) throw new StudioError("invalid", `No API key is kept for "${without.label}": save its key again first.`);
  }

  async #mutate(device: string, req: Record<string, unknown>): Promise<StudioAnswered> {
    try {
      const op = req.op;
      const cur = this.#stored();
      this.#checkShown(req.shown, cur.n);

      if (op === "saveProvider") {
        const norm = normalizeProviderInput(req.input);
        const existing = norm.id ? cur.providers.find((p) => p.id === norm.id) : undefined;
        if (norm.id && !existing) throw new StudioError("invalid", `Provider "${norm.id}" does not exist.`);
        if (!existing && cur.providers.length >= STUDIO_LIMITS.maxProviders) {
          throw new StudioError("invalid", `At most ${STUDIO_LIMITS.maxProviders} providers can be saved.`);
        }
        const id = existing ? existing.id : slugifyProviderId(norm.label, new Set([...cur.providers.map((p) => p.id), TRIAL_PROVIDER_ID]));

        let resolvedKey: string | undefined;
        let keyUpdate: { providerId: string; url: string; as?: string; key: string | null } | undefined;
        let secretName: string | undefined;
        let hasKeyFlag = false;

        if (req.sealed !== undefined) {
          if (this.#d.vault.locked) throw new Locked();
          await this.#d.review?.();
          resolvedKey = await this.#d.unseal(device, req.sealed);
          hasKeyFlag = true;
        } else if (norm.key !== undefined) {
          // Only allowed for local tests/direct callers; wire protocol always uses `sealed`.
          if (this.#d.vault.locked) throw new Locked();
          await this.#d.review?.();
          resolvedKey = norm.key;
          hasKeyFlag = true;
        } else if (norm.secret !== undefined) {
          if (this.#d.vault.locked) throw new Locked();
          const sec = this.#d.secret(norm.secret);
          if (!sec) throw new StudioError("invalid", `Secret "${norm.secret}" does not exist.`);
          if (sec.bound) throw new StudioError("invalid", `Secret "${norm.secret}" is host-bound and cannot be used as a provider API key.`);
          if (typeof req.secretRequest === "string" && sec.request !== req.secretRequest) {
            throw new StudioError("conflict", `Secret "${norm.secret}" changed since you selected it. Refresh and try again.`);
          }
          await this.#d.review?.();
          resolvedKey = sec.value;
          secretName = norm.secret;
          hasKeyFlag = true;
        } else if (norm.clearKey === true) {
          resolvedKey = undefined;
          hasKeyFlag = false;
          keyUpdate = { providerId: id, url: norm.url, as: norm.as, key: null };
        } else if (existing && existing.key === true) {
          // Omitted key/secret/clearKey retains stored credential ONLY if BOTH url and pin are unchanged.
          const pinChanged = norm.as !== undefined && norm.as !== existing.as;
          if (existing.url !== norm.url || pinChanged) {
            throw new StudioError("invalid", "Changing the provider URL or address pin requires fresh credentials or clearKey: true.");
          }
          if (this.#d.vault.locked) throw new Locked();
          resolvedKey = this.#providerKeyValue(existing);
          if (resolvedKey === undefined) {
            throw new StudioError("invalid", `The stored API key for "${existing.label}" is missing: provide a fresh key or clearKey: true.`);
          }
          secretName = existing.secret;
          hasKeyFlag = true;
        }

        let pinToUse = norm.as ?? (existing && existing.url === norm.url ? existing.as : undefined);
        // Never send an API key without an address pin: discover pin keyless first if caller omitted `as`.
        if (resolvedKey !== undefined && pinToUse === undefined) {
          const discover = await this.#d.probe({ url: norm.url });
          if ("error" in discover || !discover.as) {
            throw new StudioError("invalid", `Could not reach ${hostLabel(norm.url)}: verify the URL and that the server is running.`);
          }
          pinToUse = discover.as;
        }
        const asked = await this.#d.probe({
          url: norm.url,
          ...(resolvedKey !== undefined ? { key: resolvedKey } : {}),
          ...(pinToUse !== undefined ? { as: pinToUse } : {}),
        });
        if ("error" in asked || !asked.as) {
          throw new StudioError("invalid", `Could not reach ${hostLabel(norm.url)}: verify the URL and that the server is running.`);
        }
        if (asked.wants === true || asked.status === 401 || asked.status === 403 || asked.status === 407) {
          throw new StudioError("invalid", resolvedKey !== undefined ? "That server rejected the API key." : "That server requires an API key.");
        }
        const finalPin = pinToUse ?? asked.as;
        if (resolvedKey !== undefined) {
          keyUpdate = { providerId: id, url: norm.url, as: finalPin, key: resolvedKey };
        }
        const freshModels: ModelMeta[] | undefined = asked.status === 200 && asked.models.length ? asked.models.slice(0, 64) : existing?.models;
        const storedProv: StoredProvider = {
          id,
          label: norm.label,
          url: norm.url,
          as: finalPin,
          ...(hasKeyFlag ? { key: true as const } : {}),
          ...(secretName ? { secret: secretName } : {}),
          ...(freshModels?.length ? { models: freshModels } : {}),
        };
        const nextProviders = existing
          ? cur.providers.map((p) => p.id === id ? storedProv : p)
          : [...cur.providers, storedProv];
        const nextStored: StoredStudio = { ...cur, n: cur.n + 1, providers: nextProviders };
        const activeG = nextStored.graphs.find((g) => g.id === nextStored.activeGraphId);
        const orchTouched = !!activeG && activeG.orchestrator.providerId === id;
        const choiceSync = orchTouched
          ? this.#choiceForActive(nextStored, keyUpdate ? { providerId: id, key: keyUpdate.key } : undefined)
          : undefined;

        await this.#d.vault.setStudio(nextStored, {
          expectedN: cur.n,
          ...(keyUpdate ? { keyUpdate } : {}),
          ...(choiceSync ? { choiceSync } : {}),
        });
        const moved = orchTouched && !!existing &&
          (existing.url !== storedProv.url || existing.as !== storedProv.as || keyUpdate !== undefined || existing.key !== storedProv.key || existing.secret !== storedProv.secret);
        if (moved) this.#d.onOrchestratorChanged?.({ by: device, n: nextStored.n });
        await this.syncGateway();
        this.#d.onStudioChanged?.(nextStored.n);
        this.#d.log(`studio: saved provider ${id} (${storedProv.label})`);
        return await this.#done(moved);
      }

      if (op === "removeProvider") {
        const providerId = typeof req.providerId === "string" ? req.providerId : "";
        if (!providerId) throw new StudioError("invalid", "providerId is required.");
        if (providerId === TRIAL_PROVIDER_ID) throw new StudioError("invalid", "The built-in trial provider cannot be removed.");
        if (!cur.providers.some((p) => p.id === providerId)) throw new StudioError("invalid", `Provider "${providerId}" was not found.`);
        for (const g of cur.graphs) {
          if (g.orchestrator.providerId === providerId) {
            throw new StudioError("invalid", `Cannot remove provider: used as orchestrator in graph "${g.name}".`);
          }
          for (const s of g.subagents) {
            if (s.binding.kind === "provider" && s.binding.providerId === providerId) {
              throw new StudioError("invalid", `Cannot remove provider: used by subagent "${s.agent}" in graph "${g.name}".`);
            }
            if (s.subsub && s.subsub.providerId === providerId) {
              throw new StudioError("invalid", `Cannot remove provider: used by subsubagents under "${s.agent}" in graph "${g.name}".`);
            }
          }
        }
        const nextStored: StoredStudio = {
          ...cur,
          n: cur.n + 1,
          providers: cur.providers.filter((p) => p.id !== providerId),
        };
        await this.#d.vault.setStudio(nextStored, { expectedN: cur.n, dropProviderIds: [providerId] });
        await this.syncGateway();
        this.#d.onStudioChanged?.(nextStored.n);
        this.#d.log(`studio: removed provider ${providerId}`);
        return { state: await this.state() };
      }

      if (op === "saveGraph") {
        const graph = normalizeGraphShape(req.graph, STUDIO_LIMITS);
        if (req.activate === true || cur.activeGraphId === graph.id) await this.#fitToRun(graph, cur);
        else validateGraphReferences(graph, this.#providersInfo(cur), await this.#d.installedAgents().catch(() => []), cur.graphs);
        const exists = cur.graphs.some((g) => g.id === graph.id);
        if (!exists && cur.graphs.length >= STUDIO_LIMITS.maxGraphs) {
          throw new StudioError("invalid", `At most ${STUDIO_LIMITS.maxGraphs} graphs can be saved.`);
        }
        const stamped: AgentGraph = { ...graph, updatedAt: Date.now(), updatedBy: device };
        const nextGraphs = exists ? cur.graphs.map((g) => g.id === graph.id ? stamped : g) : [...cur.graphs, stamped];
        const activate = req.activate === true;
        const prevActive = cur.graphs.find((g) => g.id === cur.activeGraphId);
        const nextActiveId = activate ? stamped.id : cur.activeGraphId;
        const nextStored: StoredStudio = {
          ...cur,
          n: cur.n + 1,
          graphs: nextGraphs,
          activeGraphId: nextActiveId,
        };
        const isNowActive = nextActiveId === stamped.id;
        const orchChanged = isNowActive && (
          !prevActive ||
          prevActive.orchestrator.providerId !== stamped.orchestrator.providerId ||
          prevActive.orchestrator.model !== stamped.orchestrator.model
        );
        const choiceSync = orchChanged ? this.#choiceForActive(nextStored) : undefined;
        await this.#d.vault.setStudio(nextStored, { expectedN: cur.n, ...(choiceSync ? { choiceSync } : {}) });
        if (orchChanged) this.#d.onOrchestratorChanged?.({ by: device, n: nextStored.n });
        await this.syncGateway();
        this.#d.onStudioChanged?.(nextStored.n);
        this.#d.log(`studio: saved graph "${stamped.name}" (${stamped.id})${activate ? " [activated]" : ""}`);
        return await this.#done(orchChanged);
      }

      if (op === "activateGraph") {
        const graphId = typeof req.graphId === "string" ? req.graphId : "";
        const target = cur.graphs.find((g) => g.id === graphId);
        if (!target) throw new StudioError("invalid", `Graph "${graphId}" was not found.`);
        await this.#fitToRun(target, cur);
        const prevActive = cur.graphs.find((g) => g.id === cur.activeGraphId);
        const orchChanged = !prevActive ||
          prevActive.orchestrator.providerId !== target.orchestrator.providerId ||
          prevActive.orchestrator.model !== target.orchestrator.model;
        const nextStored: StoredStudio = { ...cur, n: cur.n + 1, activeGraphId: target.id };
        const choiceSync = orchChanged ? this.#choiceForActive(nextStored) : undefined;
        await this.#d.vault.setStudio(nextStored, { expectedN: cur.n, ...(choiceSync ? { choiceSync } : {}) });
        if (orchChanged) this.#d.onOrchestratorChanged?.({ by: device, n: nextStored.n });
        await this.syncGateway();
        this.#d.onStudioChanged?.(nextStored.n);
        this.#d.log(`studio: activated graph "${target.name}" (${target.id})`);
        return await this.#done(orchChanged);
      }

      if (op === "deleteGraph") {
        const graphId = typeof req.graphId === "string" ? req.graphId : "";
        if (!cur.graphs.some((g) => g.id === graphId)) throw new StudioError("invalid", `Graph "${graphId}" was not found.`);
        if (cur.activeGraphId === graphId) {
          throw new StudioError("invalid", "Cannot delete the active graph: switch to another graph first.");
        }
        const nextStored: StoredStudio = {
          ...cur,
          n: cur.n + 1,
          graphs: cur.graphs.filter((g) => g.id !== graphId),
        };
        await this.#d.vault.setStudio(nextStored, { expectedN: cur.n });
        this.#d.onStudioChanged?.(nextStored.n);
        this.#d.log(`studio: deleted graph ${graphId}`);
        return { state: await this.state() };
      }

      throw new StudioError("invalid", "Unknown studio operation.");
    } catch (e) {
      return this.#err(e);
    }
  }
}
