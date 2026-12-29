// Multi-provider & 3-tier Agent Graph Studio shared wire types, error codes, and validators.
// Mirrors app/src/studio_types.ts structurally so frontend & backend share one exact contract.
import { MODEL_AS, MODEL_URL, normalizeModelUrl, parseUnixModelUrl, SECRET_NAME } from "./log.ts";

export const STUDIO_LIMITS = {
  maxSubagents: 8 as const,
  maxSubSubPerAgent: 16,
  maxTotalSubSub: 32,
  maxProviders: 32,
  maxGraphs: 32,
};

export const TRIAL_PROVIDER_ID = "trial";

export type StudioErrorCode = "conflict" | "unsupported" | "locked" | "invalid";

export class StudioError extends Error {
  readonly code: StudioErrorCode;
  constructor(code: StudioErrorCode, message: string) {
    super(message);
    this.name = "StudioError";
    this.code = code;
  }
}

export interface ModelMeta {
  id: string;
  window?: number;
}

export interface ProviderInfo {
  id: string;
  label: string;
  kind: "own" | "trial";
  url?: string;
  as?: string;
  key: "none" | "kept" | "given" | "missing" | "trial";
  secret?: string;
  trial?: { by: string; tokens?: number; ends?: number };
  models?: ModelMeta[];
}

export type SeatBinding =
  | { kind: "provider"; providerId: string; model: string }
  | { kind: "own-login" };

export interface SubSubPool {
  count: number;
  providerId: string;
  model: string;
  harness?: "dsh" | "acp";
  label?: string;
}

export interface SubAgentSeat {
  id: string;
  agent: string;
  label?: string;
  color?: number;
  binding: SeatBinding;
  subsub?: SubSubPool;
}

export interface AgentGraph {
  id: string;
  name: string;
  orchestrator: {
    providerId: string;
    model: string;
  };
  subagents: SubAgentSeat[];
  updatedAt?: number;
  updatedBy?: string;
}

export interface InstalledAgent {
  name: string;
  protocol: "acp" | "events" | "text" | "unset";
  command?: string[];
  supportsManagedModel: boolean;
}

export interface ModelStudioState {
  /** Door signature over JSON.stringify(state) before adding sig. */
  sig?: string;
  n: number;
  providers: ProviderInfo[];
  graphs: AgentGraph[];
  activeGraphId: string;
  installedAgents: InstalledAgent[];
  limits: {
    maxSubagents: 8;
    maxSubSubPerAgent: number;
    maxTotalSubSub: number;
  };
  lends?: boolean;
  secretNames?: string[];
}

export interface AgentInfoGraphExt {
  tier?: 0 | 1 | 2;
  graphId?: string;
  seatId?: string;
  parent?: string;
  subsubActive?: number;
  subsubMax?: number;
}

export interface ProviderInput {
  id?: string;
  label: string;
  url: string;
  as?: string;
  key?: string;
  secret?: string;
  clearKey?: boolean;
}

/** Cleartext persisted provider metadata stored beside vault.json (never holds secret values). */
export interface StoredProvider {
  id: string;
  label: string;
  url: string;
  as?: string;
  key?: true;
  secret?: string;
  models?: ModelMeta[];
}

/** Cleartext persisted studio record in vault.json.meta. */
export interface StoredStudio {
  n: number;
  providers: StoredProvider[];
  graphs: AgentGraph[];
  activeGraphId: string;
}

/** Encrypted per-provider secret entry inside vault.json. */
export interface KeptProviderKey {
  key: string;
  url: string;
  as?: string;
}

export type StudioOp =
  | { op: "get" }
  | { op: "saveProvider"; input: ProviderInput; shown: number; sealed?: unknown; secretRequest?: string }
  | { op: "removeProvider"; providerId: string; shown: number }
  | { op: "saveGraph"; graph: AgentGraph; activate?: boolean; shown: number }
  | { op: "activateGraph"; graphId: string; shown: number }
  | { op: "deleteGraph"; graphId: string; shown: number };

export type StudioAnswer =
  | { state: ModelStudioState }
  | { error: string; code?: StudioErrorCode };

// deno-lint-ignore no-control-regex -- validate single-line user-supplied names/labels
const CTRL = /[\u0000-\u001f\u007f-\u009f]/;
const SLUG_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AGENT_NAME = /^[a-z][a-z0-9-]{0,30}$/;
const MODEL_ID = /^[\x21-\x7e]{1,200}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const KNOWN_SEAT_KEYS = new Set(["id", "agent", "label", "color", "binding", "subsub"]);

function isPlainObj(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function cleanText(v: unknown, max: number, field: string, optional = false): string | undefined {
  if (v === undefined || v === null) {
    if (optional) return undefined;
    throw new StudioError("invalid", `${field} is required.`);
  }
  if (typeof v !== "string") throw new StudioError("invalid", `${field} must be text.`);
  if (CTRL.test(v)) throw new StudioError("invalid", `${field} cannot contain control characters.`);
  const trimmed = v.trim();
  if (!trimmed) {
    if (optional) return undefined;
    throw new StudioError("invalid", `${field} cannot be empty.`);
  }
  if (trimmed.length > max) throw new StudioError("invalid", `${field} must be at most ${max} characters.`);
  return trimmed;
}

/** Also in the standalone Gateway, which runs without access to this module. */
export function parseNamedUnixModelUrl(url: string): { name: string; path: string } | null {
  const m = /^unix:\/\/([a-z0-9][a-z0-9._-]{0,63})(?::(\/[A-Za-z0-9._~!$&'()*+,;=@/-]*))?$/.exec(url);
  if (!m || m[1].includes("..")) return null;
  const path = m[2] ?? "";
  if (path.includes("//") || path.split("/").some((part) => part === "." || part === "..")) return null;
  return { name: m[1], path: path.replace(/\/$/, "") };
}

/** Historical absolute sockets remain readable in stored choices and Studio records. */
export function isModelAddress(url: string): boolean {
  if (url.length > 2000) return false;
  if (url.startsWith("unix://")) return !!(parseNamedUnixModelUrl(url) || (MODEL_URL.test(url) && parseUnixModelUrl(url)));
  return MODEL_URL.test(url) && URL.canParse(url);
}

/** An optional model name, when present, must be a single, nonempty line. */
export function modelNamed(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 200 && name === name.trim() && !CTRL.test(name);
}

export function isModelMeta(v: unknown): v is ModelMeta {
  if (!isPlainObj(v)) return false;
  const keys = Object.keys(v);
  if (!keys.every((k) => k === "id" || k === "window")) return false;
  return typeof v.id === "string" && MODEL_ID.test(v.id) &&
    (v.window === undefined || (Number.isSafeInteger(v.window) && (v.window as number) > 0));
}

export function isModelMetaList(v: unknown): v is ModelMeta[] {
  return Array.isArray(v) && v.length <= 64 && v.every(isModelMeta);
}

export function normalizeProviderInput(raw: unknown): ProviderInput {
  if (!isPlainObj(raw)) throw new StudioError("invalid", "Provider input must be an object.");
  const allowed = new Set(["id", "label", "url", "as", "key", "secret", "clearKey"]);
  if (!Object.keys(raw).every((k) => allowed.has(k))) throw new StudioError("invalid", "Unexpected field in provider input.");
  let id: string | undefined;
  if (raw.id !== undefined) {
    if (typeof raw.id !== "string" || !SLUG_ID.test(raw.id)) throw new StudioError("invalid", "Invalid provider id.");
    if (raw.id === TRIAL_PROVIDER_ID) throw new StudioError("invalid", "The built-in trial provider is read-only.");
    id = raw.id;
  }
  const label = cleanText(raw.label, 64, "Provider label")!;
  if (typeof raw.url !== "string" || !raw.url.trim()) throw new StudioError("invalid", "Provider URL is required.");
  const url = normalizeModelUrl(raw.url);
  if (!isModelAddress(url)) {
    throw new StudioError("invalid", "Invalid provider URL (expected http://, https://, or unix://NAME without query or credentials).");
  }
  let asPin: string | undefined;
  if (raw.as !== undefined && raw.as !== "") {
    if (typeof raw.as !== "string" || !MODEL_AS.test(raw.as)) throw new StudioError("invalid", "Invalid address pin.");
    asPin = raw.as;
  }
  const key = raw.key === undefined || raw.key === "" ? undefined : raw.key;
  const secret = raw.secret === undefined || raw.secret === "" ? undefined : raw.secret;
  const clearKey = raw.clearKey === true ? true : undefined;
  if (raw.clearKey !== undefined && typeof raw.clearKey !== "boolean") throw new StudioError("invalid", "clearKey must be boolean.");
  if (key !== undefined && typeof key !== "string") throw new StudioError("invalid", "API key must be text.");
  if (secret !== undefined && (typeof secret !== "string" || !SECRET_NAME.test(secret))) {
    throw new StudioError("invalid", "Invalid secret name.");
  }
  const credCount = [key !== undefined, secret !== undefined, clearKey === true].filter(Boolean).length;
  if (credCount > 1) {
    throw new StudioError("invalid", "Choose at most one of API key, saved secret, or clearKey.");
  }
  return {
    ...(id !== undefined ? { id } : {}),
    label,
    url,
    ...(asPin !== undefined ? { as: asPin } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(secret !== undefined ? { secret } : {}),
    ...(clearKey ? { clearKey: true } : {}),
  };
}

function sanitizeExtra(seat: Record<string, unknown>): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(seat)) {
    if (KNOWN_SEAT_KEYS.has(k) || v === undefined) continue;
    if (FORBIDDEN_KEYS.has(k) || CTRL.test(k) || k.length > 64) {
      throw new StudioError("invalid", `Invalid seat metadata field "${k}".`);
    }
    if (++count > 16) throw new StudioError("invalid", "Too many custom metadata fields on subagent seat.");
    extra[k] = v;
  }
  if (count > 0) {
    let serialized: string;
    try {
      serialized = JSON.stringify(extra);
    } catch {
      throw new StudioError("invalid", "Seat metadata must be JSON-serializable.");
    }
    if (serialized.length > 4096) throw new StudioError("invalid", "Seat metadata exceeds 4 KiB limit.");
    return JSON.parse(serialized) as Record<string, unknown>;
  }
  return extra;
}

export function normalizeGraphShape(
  raw: unknown,
  limits: { maxSubagents: number; maxSubSubPerAgent: number; maxTotalSubSub: number } = STUDIO_LIMITS,
): AgentGraph {
  if (!isPlainObj(raw)) throw new StudioError("invalid", "Graph must be an object.");
  const allowed = new Set(["id", "name", "orchestrator", "subagents", "updatedAt", "updatedBy"]);
  if (!Object.keys(raw).every((k) => allowed.has(k))) throw new StudioError("invalid", "Unexpected field in graph.");
  if (typeof raw.id !== "string" || !SLUG_ID.test(raw.id)) throw new StudioError("invalid", "Graph id must be a valid identifier or UUID.");
  const name = cleanText(raw.name, 64, "Graph name")!;
  if (!isPlainObj(raw.orchestrator)) throw new StudioError("invalid", "Graph orchestrator is required.");
  if (!Object.keys(raw.orchestrator).every((k) => k === "providerId" || k === "model")) {
    throw new StudioError("invalid", "Unexpected field in orchestrator.");
  }
  if (typeof raw.orchestrator.providerId !== "string" || !SLUG_ID.test(raw.orchestrator.providerId)) {
    throw new StudioError("invalid", "Orchestrator providerId is invalid.");
  }
  const orchModel = cleanText(raw.orchestrator.model, 200, "Orchestrator model")!;
  if (!MODEL_ID.test(orchModel)) throw new StudioError("invalid", "Orchestrator model id contains invalid characters.");

  if (!Array.isArray(raw.subagents)) throw new StudioError("invalid", "Graph subagents must be a list.");
  if (raw.subagents.length > limits.maxSubagents) {
    throw new StudioError("invalid", `A graph may have at most ${limits.maxSubagents} subagents.`);
  }

  const seenSeatIds = new Set<string>();
  const seenAgents = new Set<string>();
  let totalSubSub = 0;
  const subagents: SubAgentSeat[] = [];

  for (const s of raw.subagents) {
    if (!isPlainObj(s)) throw new StudioError("invalid", "Each subagent seat must be an object.");
    if (typeof s.id !== "string" || !SLUG_ID.test(s.id)) throw new StudioError("invalid", "Each subagent seat must have a valid id.");
    if (seenSeatIds.has(s.id)) throw new StudioError("invalid", `Duplicate subagent seat id "${s.id}".`);
    seenSeatIds.add(s.id);

    if (typeof s.agent !== "string" || !AGENT_NAME.test(s.agent)) {
      throw new StudioError("invalid", "Each subagent seat must reference a valid Linux-user agent name.");
    }
    if (seenAgents.has(s.agent)) {
      throw new StudioError("invalid", `Agent "${s.agent}" can only appear once in a graph.`);
    }
    seenAgents.add(s.agent);

    const label = cleanText(s.label, 40, "Seat label", true);
    let color: number | undefined;
    if (s.color !== undefined) {
      if (!Number.isSafeInteger(s.color) || (s.color as number) < 0 || (s.color as number) > 7) {
        throw new StudioError("invalid", "Seat color must be an integer from 0 to 7.");
      }
      color = s.color as number;
    }

    if (!isPlainObj(s.binding)) throw new StudioError("invalid", `Subagent "${s.agent}" requires a model binding.`);
    let binding: SeatBinding;
    if (s.binding.kind === "own-login") {
      if (!Object.keys(s.binding).every((k) => k === "kind")) {
        throw new StudioError("invalid", `Unexpected field in own-login binding for "${s.agent}".`);
      }
      binding = { kind: "own-login" };
    } else if (s.binding.kind === "provider") {
      if (!Object.keys(s.binding).every((k) => k === "kind" || k === "providerId" || k === "model")) {
        throw new StudioError("invalid", `Unexpected field in provider binding for "${s.agent}".`);
      }
      if (typeof s.binding.providerId !== "string" || !SLUG_ID.test(s.binding.providerId)) {
        throw new StudioError("invalid", `Invalid providerId for "${s.agent}".`);
      }
      const m = cleanText(s.binding.model, 200, `Model for ${s.agent}`)!;
      if (!MODEL_ID.test(m)) throw new StudioError("invalid", `Invalid model id for "${s.agent}".`);
      binding = { kind: "provider", providerId: s.binding.providerId, model: m };
    } else {
      throw new StudioError("invalid", `Invalid binding kind for "${s.agent}".`);
    }

    let subsub: SubSubPool | undefined;
    if (s.subsub !== undefined && s.subsub !== null) {
      if (!isPlainObj(s.subsub)) throw new StudioError("invalid", `Subsubagent config for "${s.agent}" must be an object.`);
      const subAllowed = new Set(["count", "providerId", "model", "harness", "label"]);
      if (!Object.keys(s.subsub).every((k) => subAllowed.has(k))) {
        throw new StudioError("invalid", `Unexpected field in subsubagent config for "${s.agent}".`);
      }
      if (!Number.isSafeInteger(s.subsub.count) || (s.subsub.count as number) < 0) {
        throw new StudioError("invalid", `Subsubagent count for "${s.agent}" must be a non-negative integer.`);
      }
      const count = s.subsub.count as number;
      if (count > 0) {
        if (count > limits.maxSubSubPerAgent) {
          throw new StudioError("invalid", `Subsubagent count for "${s.agent}" exceeds limit (${limits.maxSubSubPerAgent}).`);
        }
        totalSubSub += count;
        if (totalSubSub > limits.maxTotalSubSub) {
          throw new StudioError("invalid", `Total subsubagents across graph (${totalSubSub}) exceeds limit (${limits.maxTotalSubSub}).`);
        }
        if (typeof s.subsub.providerId !== "string" || !SLUG_ID.test(s.subsub.providerId)) {
          throw new StudioError("invalid", `Invalid subsubagent providerId for "${s.agent}".`);
        }
        const subModel = cleanText(s.subsub.model, 200, `Subsubagent model for ${s.agent}`)!;
        if (!MODEL_ID.test(subModel)) throw new StudioError("invalid", `Invalid subsubagent model id for "${s.agent}".`);
        let harness: "dsh" | "acp" | undefined;
        if (s.subsub.harness !== undefined) {
          if (s.subsub.harness !== "dsh" && s.subsub.harness !== "acp") {
            throw new StudioError("invalid", `Subsubagent harness for "${s.agent}" must be "dsh" or "acp".`);
          }
          harness = s.subsub.harness;
        }
        const subLabel = cleanText(s.subsub.label, 40, `Subsubagent label for ${s.agent}`, true);
        subsub = {
          count,
          providerId: s.subsub.providerId,
          model: subModel,
          ...(harness !== undefined ? { harness } : {}),
          ...(subLabel !== undefined ? { label: subLabel } : {}),
        };
      }
      // Tier 2 at count === 0 is intentionally omitted.
    }

    const extra = sanitizeExtra(s);
    const seat: SubAgentSeat = {
      ...extra,
      id: s.id,
      agent: s.agent,
      ...(label !== undefined ? { label } : {}),
      ...(color !== undefined ? { color } : {}),
      binding,
      ...(subsub !== undefined ? { subsub } : {}),
    };
    subagents.push(seat);
  }

  return {
    id: raw.id,
    name,
    orchestrator: { providerId: raw.orchestrator.providerId, model: orchModel },
    subagents,
    ...(typeof raw.updatedAt === "number" && Number.isSafeInteger(raw.updatedAt) && raw.updatedAt >= 0 ? { updatedAt: raw.updatedAt } : {}),
    ...(typeof raw.updatedBy === "string" && raw.updatedBy.length <= 128 && !CTRL.test(raw.updatedBy) ? { updatedBy: raw.updatedBy } : {}),
  };
}

export function validateGraphReferences(
  graph: AgentGraph,
  providers: ProviderInfo[],
  installedAgents: InstalledAgent[],
  existingGraphs: AgentGraph[],
): void {
  const provMap = new Map(providers.map((p) => [p.id, p]));
  const agentMap = new Map(installedAgents.map((a) => [a.name, a]));

  // Case-insensitive unique graph names across all graphs
  const lower = graph.name.toLowerCase();
  for (const g of existingGraphs) {
    if (g.id !== graph.id && g.name.toLowerCase() === lower) {
      throw new StudioError("invalid", `A graph named "${g.name}" already exists.`);
    }
  }

  const orchProv = provMap.get(graph.orchestrator.providerId);
  if (!orchProv) throw new StudioError("invalid", `Orchestrator provider "${graph.orchestrator.providerId}" does not exist.`);

  for (const seat of graph.subagents) {
    const installed = agentMap.get(seat.agent);
    if (!installed) {
      throw new StudioError("invalid", `Agent "${seat.agent}" is not installed on this machine.`);
    }
    if (installed.protocol === "unset") {
      throw new StudioError("invalid", `Agent "${seat.agent}" has no launch command configured (io-agent set) and cannot be added to a graph.`);
    }
    if (seat.binding.kind === "provider") {
      if (!installed.supportsManagedModel) {
        throw new StudioError("invalid", `Agent "${seat.agent}" does not support managed provider models; use its own login.`);
      }
      if (!provMap.has(seat.binding.providerId)) {
        throw new StudioError("invalid", `Provider "${seat.binding.providerId}" referenced by "${seat.agent}" does not exist.`);
      }
    }
    if (seat.subsub) {
      if (!provMap.has(seat.subsub.providerId)) {
        throw new StudioError("invalid", `Subsubagent provider "${seat.subsub.providerId}" referenced by "${seat.agent}" does not exist.`);
      }
    }
  }
}

export function isStoredProvider(v: unknown): v is StoredProvider {
  if (!isPlainObj(v)) return false;
  const allowed = new Set(["id", "label", "url", "as", "key", "secret", "models"]);
  if (!Object.keys(v).every((k) => allowed.has(k))) return false;
  return typeof v.id === "string" && SLUG_ID.test(v.id) && v.id !== TRIAL_PROVIDER_ID &&
    typeof v.label === "string" && v.label.length >= 1 && v.label.length <= 64 && !CTRL.test(v.label) &&
    typeof v.url === "string" && isModelAddress(v.url) &&
    (v.as === undefined || (typeof v.as === "string" && MODEL_AS.test(v.as))) &&
    (v.key === undefined || v.key === true) &&
    (v.secret === undefined || (typeof v.secret === "string" && SECRET_NAME.test(v.secret))) &&
    (v.models === undefined || isModelMetaList(v.models));
}

export function isStoredStudio(v: unknown): v is StoredStudio {
  if (!isPlainObj(v)) return false;
  const allowed = new Set(["n", "providers", "graphs", "activeGraphId"]);
  if (!Object.keys(v).every((k) => allowed.has(k))) return false;
  if (!Number.isSafeInteger(v.n) || (v.n as number) < 0) return false;
  if (!Array.isArray(v.providers) || v.providers.length > STUDIO_LIMITS.maxProviders || !v.providers.every(isStoredProvider)) return false;
  if (!Array.isArray(v.graphs) || v.graphs.length > STUDIO_LIMITS.maxGraphs) return false;
  if (typeof v.activeGraphId !== "string" || (v.activeGraphId !== "" && !SLUG_ID.test(v.activeGraphId))) return false;
  try {
    for (const g of v.graphs) normalizeGraphShape(g);
  } catch {
    return false;
  }
  return true;
}

export function isProviderInfo(v: unknown): v is ProviderInfo {
  if (!isPlainObj(v)) return false;
  const allowed = new Set(["id", "label", "kind", "url", "as", "key", "secret", "trial", "models"]);
  if (!Object.keys(v).every((k) => allowed.has(k))) return false;
  if (typeof v.id !== "string" || !SLUG_ID.test(v.id)) return false;
  if (typeof v.label !== "string" || v.label.length < 1 || v.label.length > 64 || CTRL.test(v.label)) return false;
  if (v.kind !== "own" && v.kind !== "trial") return false;
  if (v.url !== undefined && (typeof v.url !== "string" || !isModelAddress(v.url))) return false;
  if (v.as !== undefined && (typeof v.as !== "string" || !MODEL_AS.test(v.as))) return false;
  if (!["none", "kept", "given", "missing", "trial"].includes(v.key as string)) return false;
  if (v.secret !== undefined && (typeof v.secret !== "string" || !SECRET_NAME.test(v.secret))) return false;
  if (v.trial !== undefined) {
    if (!isPlainObj(v.trial)) return false;
    if (typeof v.trial.by !== "string" || v.trial.by.length < 1 || v.trial.by.length > 80 || CTRL.test(v.trial.by)) return false;
    if (v.trial.tokens !== undefined && (!Number.isSafeInteger(v.trial.tokens) || (v.trial.tokens as number) < 0)) return false;
    if (v.trial.ends !== undefined && (!Number.isSafeInteger(v.trial.ends) || (v.trial.ends as number) < 0)) return false;
  }
  if (v.models !== undefined && !isModelMetaList(v.models)) return false;
  return true;
}

export function isInstalledAgent(v: unknown): v is InstalledAgent {
  if (!isPlainObj(v)) return false;
  const allowed = new Set(["name", "protocol", "command", "supportsManagedModel"]);
  if (!Object.keys(v).every((k) => allowed.has(k))) return false;
  return typeof v.name === "string" && AGENT_NAME.test(v.name) &&
    ["acp", "events", "text", "unset"].includes(v.protocol as string) &&
    (v.command === undefined || (Array.isArray(v.command) && v.command.length <= 64 && v.command.every((c) => typeof c === "string" && c.length <= 512 && !CTRL.test(c)))) &&
    typeof v.supportsManagedModel === "boolean";
}

export function isModelStudioState(v: unknown): v is ModelStudioState {
  if (!isPlainObj(v)) return false;
  const allowed = new Set(["sig", "n", "providers", "graphs", "activeGraphId", "installedAgents", "limits", "lends", "secretNames"]);
  if (!Object.keys(v).every((k) => allowed.has(k))) return false;
  if (!Number.isSafeInteger(v.n) || (v.n as number) < 0) return false;
  if (!Array.isArray(v.providers) || v.providers.length > STUDIO_LIMITS.maxProviders + 1 || !v.providers.every(isProviderInfo)) return false;
  if (!Array.isArray(v.graphs) || v.graphs.length > STUDIO_LIMITS.maxGraphs) return false;
  if (typeof v.activeGraphId !== "string" || (v.activeGraphId !== "" && !SLUG_ID.test(v.activeGraphId))) return false;
  if (v.sig !== undefined && (typeof v.sig !== "string" || !v.sig || CTRL.test(v.sig))) return false;
  if (!Array.isArray(v.installedAgents) || v.installedAgents.length > 256 || !v.installedAgents.every(isInstalledAgent)) return false;
  if (!isPlainObj(v.limits) || v.limits.maxSubagents !== 8 || !Number.isSafeInteger(v.limits.maxSubSubPerAgent) || !Number.isSafeInteger(v.limits.maxTotalSubSub)) return false;
  if (v.lends !== undefined && typeof v.lends !== "boolean") return false;
  if (v.secretNames !== undefined && (!Array.isArray(v.secretNames) || v.secretNames.length > 256 || !v.secretNames.every((s) => typeof s === "string" && SECRET_NAME.test(s)))) return false;
  try {
    for (const g of v.graphs) normalizeGraphShape(g, v.limits as { maxSubagents: number; maxSubSubPerAgent: number; maxTotalSubSub: number });
  } catch {
    return false;
  }
  return true;
}

export function isStudioErrorCode(v: unknown): v is StudioErrorCode {
  return v === "conflict" || v === "unsupported" || v === "locked" || v === "invalid";
}

export function slugifyProviderId(label: string, existing: Set<string>): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "provider";
  const first = base === TRIAL_PROVIDER_ID ? "custom-trial" : base;
  if (!existing.has(first)) return first;
  for (let i = 2; i < 1000; i++) {
    const cand = `${first.slice(0, 56)}-${i}`;
    if (!existing.has(cand)) return cand;
  }
  return `p-${crypto.randomUUID().slice(0, 8)}`;
}

/** Canonical bytes bound into a Door `"model"` grant for any mutating Studio operation (never contains plaintext keys). */
export function studioGrantBytes(req: {
  op: string;
  shown: number;
  input?: ProviderInput;
  providerId?: string;
  graph?: AgentGraph;
  activate?: boolean;
  graphId?: string;
  sealHash?: string;
  secretRequest?: string;
}): Uint8Array {
  const safeInput = req.input
    ? {
      ...(req.input.id !== undefined ? { id: req.input.id } : {}),
      label: req.input.label,
      url: req.input.url,
      ...(req.input.as !== undefined ? { as: req.input.as } : {}),
      ...(req.input.secret !== undefined ? { secret: req.input.secret } : {}),
      ...(req.input.clearKey === true ? { clearKey: true } : {}),
    }
    : undefined;
  return new TextEncoder().encode(JSON.stringify({
    op: req.op,
    shown: req.shown,
    ...(safeInput !== undefined ? { input: safeInput } : {}),
    ...(req.providerId !== undefined ? { providerId: req.providerId } : {}),
    ...(req.graph !== undefined ? { graph: req.graph } : {}),
    ...(req.activate !== undefined ? { activate: req.activate } : {}),
    ...(req.graphId !== undefined ? { graphId: req.graphId } : {}),
    ...(req.sealHash !== undefined ? { sealHash: req.sealHash } : {}),
    ...(req.secretRequest !== undefined ? { secretRequest: req.secretRequest } : {}),
  }));
}
