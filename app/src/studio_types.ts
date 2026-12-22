import type { ModelAnswer } from "../../src/core/wire.ts";
import type { AgentGraph, ModelStudioState, ProviderInput } from "../../src/core/studio.ts";
import type { Press } from "./press.ts";

export type {
  AgentGraph, AgentInfoGraphExt, InstalledAgent, ModelMeta, ModelStudioState, ProviderInfo, ProviderInput,
  SeatBinding, SubAgentSeat, SubSubPool,
} from "../../src/core/studio.ts";

export interface StudioRPC {
  readonly hasStudio?: boolean;
  studio(): Promise<ModelStudioState>;
  lookModel(q: { url?: string; providerId?: string; name?: string }): Promise<ModelAnswer>;
  saveProvider(press: Press, input: ProviderInput, shown: number): Promise<ModelStudioState>;
  removeProvider(press: Press, providerId: string, shown: number): Promise<ModelStudioState>;
  saveGraph(press: Press, graph: AgentGraph, opts: { activate?: boolean; shown: number }): Promise<ModelStudioState>;
  activateGraph(press: Press, graphId: string, shown: number): Promise<ModelStudioState>;
  deleteGraph(press: Press, graphId: string, shown: number): Promise<ModelStudioState>;
}
