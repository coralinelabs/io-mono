import type { ModelAnswer } from "../../src/core/wire.ts";
import type { AgentGraph, ModelStudioState as Snapshot, ProviderInfo as Provider, ProviderInput } from "../../src/core/studio.ts";
import type { Press } from "./press.ts";

export type {
  AgentGraph, AgentInfoGraphExt, InstalledAgent, ModelMeta, ProviderInput,
  SeatBinding, SubAgentSeat, SubSubPool,
} from "../../src/core/studio.ts";

// Older hosts omit these fields. In particular, never promise an isolated context
// without an explicit capability from the host that will enforce the boundary.
export type ProviderInfo = Provider & { status?: "unavailable" | "unreachable" | "exhausted" | "changed" };
export type ModelStudioState = Snapshot & {
  freshContext?: boolean;
  held?: boolean;
  effectiveGraph?: AgentGraph;
  providers: ProviderInfo[];
};

export interface StudioRPC {
  readonly hasStudio?: boolean;
  readonly freshContext?: () => boolean | undefined;
  studio(): Promise<ModelStudioState>;
  lookModel(q: { url?: string; providerId?: string; name?: string }): Promise<ModelAnswer>;
  saveProvider(press: Press, input: ProviderInput, shown: number, fresh?: boolean): Promise<ModelStudioState>;
  removeProvider(press: Press, providerId: string, shown: number): Promise<ModelStudioState>;
  saveGraph(press: Press, graph: AgentGraph, opts: { activate?: boolean; shown: number; fresh?: boolean }): Promise<ModelStudioState>;
  activateGraph(press: Press, graphId: string, shown: number, fresh?: boolean): Promise<ModelStudioState>;
  deleteGraph(press: Press, graphId: string, shown: number): Promise<ModelStudioState>;
}
