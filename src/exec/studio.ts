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
  modelNamed,
  normalizeGraphShape,
  normalizeProviderInput,
  parseNamedUnixModelUrl,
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
import { canActivateModelUrl, type Choice, pick, type Probed, type TrialLike } from "./model.ts";
import { Locked } from "./secrets.ts";
import { RUN_SCOPE, type RunBinding, type TaskModelEnv, TaskRefused } from "./tasks.ts";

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
  signState?: (payload: string) => Promise<string>;
  allowUnlistedAgents?: boolean;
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
  modelEnv?: TaskModelEnv;
  subsub?: SubSubPool;
  subsubModelEnv?: Record<string, string>;
}

/** What a change came to: the state since, and `held` where the box's model moves with it, once the agents are done. */
export type StudioAnswered = { state: ModelStudioState; held?: true } | { error: string; code: "conflict" | "locked" | "invalid" };

export function hostLabel(url: string): string {
  const named = parseNamedUnixModelUrl(url);
  if (named) return `Local socket (${named.name})`.slice(0, 64);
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
  if (as === "unix" || url.startsWith("unix://")) return true;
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
  #runs = new Map<string, RunBinding & { token: string }>();
  #lastProfiles?: ModelProfile[];
  #unconfirmed = false;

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
    // Only a synthesized provider may use the legacy credential.
    if (!this.#d.vault.studio && p.id === "default") return this.#d.vault.modelKey(p.url);
    return undefined;
  }

  #providerKeyStatus(p: StoredProvider): ProviderInfo["key"] {
    if (p.key !== true) return "none";
    const val = this.#providerKeyValue(p);
    if (val !== undefined) return this.#d.vault.studio ? "kept" : (this.#d.vault.choice ? "kept" : "given");
    if (this.#d.vault.locked && (this.#d.vault.hasProviderKey(p.id) || (!this.#d.vault.studio && p.id === "default" && this.#d.vault.hasModel))) {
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
    const state: ModelStudioState = {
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
    if (this.#d.signState) state.sig = await this.#d.signState(JSON.stringify(state));
    return state;
  }

  // A gateway snapshot cannot race an edit, another mint or a revocation and restore an older token.
  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(operation);
    this.#chain = run.catch(() => {});
    return run;
  }

  #forget(providerId: string): void {
    this.#tokens.delete(providerId);
    for (const [id, run] of this.#runs) if (run.providerId === providerId) this.#runs.delete(id);
  }

  #graphChanged(graphId: string, switched: boolean): void {
    for (const [id, run] of this.#runs) {
      if (switched || run.graphId === graphId) this.#runs.delete(id);
    }
  }

  mintRunToken({ runId, ...binding }: RunBinding & { runId: string }, expectedModel?: string): Promise<string> {
    // The agent and tier have just been resolved. Do not mint against a seat edited while queued.
    const version = this.#stored().n;
    return this.#serial(async () => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(runId) || this.#runs.has(runId)) {
        throw new TaskRefused("invalid or duplicate model run id");
      }
      const { graphId, seatId, providerId, model } = binding;
      const stored = this.#stored();
      if (stored.n !== version) throw new TaskRefused("Model Studio changed during dispatch");
      const graph = stored.graphs.find((g) => g.id === graphId);
      const seat = graph?.subagents.find((s) => s.id === seatId);
      const matches = (v?: { providerId: string; model: string }) => v?.providerId === providerId && v.model === model;
      if (!seat || !(seat.binding.kind === "provider" && matches(seat.binding) || matches(seat.subsub))) {
        throw new TaskRefused("the model is not authorized for this graph seat");
      }
      const env = this.profileEnv(providerId, model);
      if (!env) throw new TaskRefused("the provider is unavailable");
      // Authorize the stored graph alias above, then scope the run to the concrete model.
      // The gateway requires an allowedModel on every run token.
      if (!env.IO_MODEL_NAME) throw new TaskRefused("the trial has not advertised its model yet");
      if (expectedModel && expectedModel !== env.IO_MODEL_NAME) throw new TaskRefused("the model changed during dispatch");
      const token = b64(random(16));
      this.#runs.set(runId, { ...binding, model: env.IO_MODEL_NAME, token });
      try {
        await this.#sync();
        if (!this.#runs.has(runId) || this.#stored().n !== version) throw new TaskRefused("the provider changed during dispatch");
        return token;
      } catch (e) {
        this.#runs.delete(runId);
        // A failed write could have reached the gateway. Retract it before another run is dispatched.
        await this.#sync().catch(() => {});
        throw e;
      }
    });
  }

  revokeRunToken(runId: string, expectedToken?: string): Promise<void> {
    return this.#serial(async () => {
      // A graph or provider edit can release the id before the old runner has exited.
      const current = this.#runs.get(runId);
      if (current && expectedToken !== undefined && expectedToken !== current.token) return;
      if (this.#runs.delete(runId) || this.#unconfirmed) {
        // Retry an unacknowledged withdrawal with a fresh, complete snapshot.
        await this.#sync().catch(() => this.#sync());
      }
    });
  }

  /** Builds multi-provider Gateway profiles and pushes them whenever changed. */
  syncGateway(): Promise<void> {
    return this.#serial(() => this.#sync());
  }

  async #sync(): Promise<void> {
    await this.#d.lend?.();
    const stored = this.#stored();
    const profiles: ModelProfile[] = [];
    for (const p of stored.providers) {
      if (!canActivateModelUrl(p.url)) continue;
      const key = p.key === true ? this.#providerKeyValue(p) : undefined;
      const status = this.#providerKeyStatus(p);
      // A vault update (e.g. forgetting a shared secret) may also invalidate a capability.
      const old = this.#lastProfiles?.find((v) => v.id === p.id && !v.runId);
      if (old && (old.url !== p.url || old.as !== p.as || old.key !== key || (old.keyed === "missing") !== (status === "missing"))) {
        this.#forget(p.id);
      }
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
    const byId = new Map(profiles.map((p) => [p.id, p]));
    for (const id of this.#tokens.keys()) if (!byId.has(id)) this.#forget(id);
    for (const [runId, run] of this.#runs) {
      const base = byId.get(run.providerId);
      if (!base) continue;
      // Keep the trial provider at /model for key renewal. Run tokens authorize discovery
      // at <base>/models, so their base must be the relay's versioned API root.
      const url = base.keyed === "trial" ? `${base.url.replace(/\/$/, "")}/v1` : base.url;
      profiles.push({ ...base, url, runId, token: run.token, allowedModel: run.model });
    }
    if (!this.#unconfirmed && JSON.stringify(profiles) === JSON.stringify(this.#lastProfiles)) return;
    // Retain the last acknowledged credentials for rotation even when a write loses its acknowledgment.
    this.#unconfirmed = true;
    await this.#d.pointProfiles(profiles);
    this.#lastProfiles = profiles;
    this.#unconfirmed = false;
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
    if ([...this.#runs.values()].some((r) => r.providerId === TRIAL_PROVIDER_ID)) return true;
    return !!this.activeGraph()?.subagents.some((s) =>
      (s.binding.kind === "provider" && s.binding.providerId === TRIAL_PROVIDER_ID) || s.subsub?.providerId === TRIAL_PROVIDER_ID
    );
  }

  /** Builds credential-less Gateway env vars (`IO_MODEL_URL`, `IO_MODEL_KEY`, `IO_MODEL_NAME`) for any `(providerId, model)`. */
  profileEnv(providerId: string, model: string): Record<string, string> | undefined {
    if (providerId === TRIAL_PROVIDER_ID) {
      if (!this.#d.lent || !this.#trialAvailable()) return undefined;
      const parsed = new URL(this.#d.lent);
      const name = model && model !== TRIAL_PROVIDER_ID ? model : this.#d.trial?.offer?.model;
      return {
        IO_MODEL_URL: `http://${this.#d.gatewayHost()}${parsed.pathname.replace(/\/$/, "")}`,
        IO_MODEL_KEY: this.#tokenFor(TRIAL_PROVIDER_ID),
        ...(name && /^[\x21-\x7e]{1,200}$/.test(name) ? { IO_MODEL_NAME: name } : {}),
      };
    }
    const stored = this.#stored();
    const p = stored.providers.find((x) => x.id === providerId);
    if (!p || this.#providerKeyStatus(p) === "missing") return undefined;
    const unix = parseNamedUnixModelUrl(p.url);
    if (!canActivateModelUrl(p.url)) return undefined;
    const path = unix ? unix.path : new URL(p.url).pathname.replace(/\/$/, "");
    const clean = unix ? p.url.replace(/\/+$/, "") : `${new URL(p.url).origin}${path}`;
    return {
      IO_MODEL_URL: `http://${this.#d.gatewayHost()}${path}`,
      IO_MODEL_KEY: this.#tokenFor(p.id),
      IO_MODEL_ADDRESS: clean,
      IO_MODEL_NAME: model,
    };
  }

  #runtimeGraph(graphId?: string, seatId?: string): AgentGraph | undefined {
    if (graphId === undefined && seatId === undefined) return this.activeGraph();
    const graph = this.#stored().graphs.find((g) => g.id === graphId);
    if (!graph || !seatId) throw new TaskRefused("unknown or incomplete graph seat");
    return graph;
  }

  #managed(graph: AgentGraph, seat: SubAgentSeat, binding: { providerId: string; model: string }): TaskModelEnv {
    const { providerId, model } = binding;
    const env = this.profileEnv(providerId, model);
    if (!env) throw new TaskRefused(`provider "${providerId}" in graph "${graph.name}" is not available`);
    const scope = { studio: this, binding: { graphId: graph.id, seatId: seat.id, providerId, model } };
    return Object.defineProperty(env, RUN_SCOPE, { value: scope });
  }

  /** Resolve exactly the requested seat, or the active graph's seat when both ids are omitted. */
  seatRuntime(agentName: string, graphId?: string, seatId?: string): ResolvedSeatRuntime | undefined {
    const g = this.#runtimeGraph(graphId, seatId);
    if (!g) return undefined;
    const seat = g.subagents.find((s) => s.agent === agentName && (seatId === undefined || seatId === s.id));
    if (!seat) {
      if (seatId === undefined && (!this.#d.vault.studio || this.#d.allowUnlistedAgents)) return undefined;
      throw new TaskRefused(`${agentName} has no matching seat in graph "${g.name}"`);
    }
    return {
      graphId: g.id,
      seatId: seat.id,
      ...(seat.binding.kind === "provider" ? { modelEnv: this.#managed(g, seat, seat.binding) } : {}),
      ...(seat.subsub ? { subsub: seat.subsub, subsubModelEnv: this.profileEnv(seat.subsub.providerId, seat.subsub.model) } : {}),
    };
  }

  /** Only the parent's configured worker binding may be delegated. */
  tier2ModelEnv(parentAgent: string | undefined, providerId: string, model: string, graphId?: string, seatId?: string, harness?: SubSubPool["harness"]): TaskModelEnv {
    const g = this.#runtimeGraph(graphId, seatId);
    if (!g) throw new TaskRefused("no active Model Studio graph allows subsubagent tasks");
    const seat = g.subagents.find((s) =>
      (seatId === undefined || seatId === s.id) && (!parentAgent || s.agent === parentAgent) &&
      s.subsub?.providerId === providerId && s.subsub.model === model
    );
    if (!seat?.subsub) throw new TaskRefused(`subsubagent model (${providerId}/${model}) is not authorized by graph "${g.name}"`);
    if (harness !== undefined && harness !== seat.subsub.harness) throw new TaskRefused("the worker harness does not match its graph seat");
    return this.#managed(g, seat, seat.subsub);
  }

  /** Probes a saved provider using ONLY its stored URL, pin, and Vault-kept key. */
  async lookProvider(providerId: string, name?: string): Promise<Record<string, unknown>> {
    if (name !== undefined && !modelNamed(name)) return { refused: "Invalid model name." };
    const stored = this.#stored();
    if (providerId === TRIAL_PROVIDER_ID) {
      if (!this.#trialAvailable()) return { refused: "No trial model is available." };
      return { models: [{ id: TRIAL_PROVIDER_ID }], count: 1, as: "public", n: stored.n };
    }
    const p = stored.providers.find((x) => x.id === providerId);
    if (p && !canActivateModelUrl(p.url)) return { refused: "This provider needs a named local model socket on a supported host." };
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
    return await this.#serial(() => this.#mutate(device, req));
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
    if (cur.providers.some((p) => named.has(p.id) && !canActivateModelUrl(p.url))) {
      throw new StudioError("invalid", "This graph needs a named local model socket on a supported host.");
    }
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
        if (req.sealed !== undefined && (norm.clearKey || norm.secret !== undefined || norm.key !== undefined)) {
          throw new StudioError("invalid", "A sealed key cannot be combined with another credential or clearKey.");
        }
        if (!canActivateModelUrl(norm.url)) {
          throw new StudioError("invalid", "A local provider requires a named Unix socket on a supported host.");
        }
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
        const changed = !!existing && (
          existing.url !== storedProv.url || existing.as !== storedProv.as || existing.key !== storedProv.key ||
          existing.secret !== storedProv.secret || (existing.key === true && this.#providerKeyValue(existing) !== resolvedKey)
        );
        const moved = orchTouched && changed;
        const choiceSync = moved
          ? this.#choiceForActive(nextStored, keyUpdate ? { providerId: id, key: keyUpdate.key } : undefined)
          : undefined;

        await this.#d.vault.setStudio(nextStored, {
          expectedN: cur.n,
          ...(keyUpdate ? { keyUpdate } : {}),
          ...(choiceSync ? { choiceSync } : {}),
        });
        if (changed) this.#forget(id);
        if (moved) this.#d.onOrchestratorChanged?.({ by: device, n: nextStored.n });
        await this.#sync();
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
        this.#forget(providerId);
        await this.#sync();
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
        this.#graphChanged(graph.id, nextActiveId !== cur.activeGraphId);
        if (orchChanged) this.#d.onOrchestratorChanged?.({ by: device, n: nextStored.n });
        await this.#sync();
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
        if (cur.activeGraphId !== target.id) this.#graphChanged(target.id, true);
        if (orchChanged) this.#d.onOrchestratorChanged?.({ by: device, n: nextStored.n });
        await this.#sync();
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
        this.#graphChanged(graphId, false);
        await this.#sync();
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
