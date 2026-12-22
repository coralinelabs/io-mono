import { assert, assertEquals } from "../../test/assert.ts";
import { providerUrl, sameDestination, usesProvider } from "../src/studio_providers.ts";
import type { AgentGraph, ProviderInfo } from "../src/studio_types.ts";

Deno.test("provider addresses use Io's rules for local servers, cloud APIs and private credentials", () => {
  assertEquals(providerUrl(" 127.0.0.1:18000/v1/// "), "http://127.0.0.1:18000/v1");
  assertEquals(providerUrl("[::1]:18000/v1"), "http://[::1]:18000/v1");
  assertEquals(providerUrl("api.example/v1"), "https://api.example/v1");
  for (const value of [
    "", "https://", "http://plain text", "https://u:p@api.example", "https://api.example?key=example",
    "https://api.example/v1#api", "https://api.example:99999", "file:///tmp/config", "https://api.example/" + "a".repeat(2000),
  ]) assertEquals(providerUrl(value), undefined);
});

Deno.test("a saved provider credential is tied to both its endpoint and its pin", () => {
  const old: ProviderInfo = { id: "local", label: "Local", url: "http://server.local/v1", as: "10.0.0.3", key: "kept", kind: "own" };
  assert(sameDestination(old, old.url!, old.as!));
  assert(!sameDestination(old, "http://server.local/v2", old.as!));
  assert(!sameDestination(old, old.url!, "10.0.0.4"));
  assert(!sameDestination(old, old.url!, "public"));
  assert(!sameDestination({ ...old, as: undefined }, old.url!, ""));
});

Deno.test("in-use providers include dedicated workers under agents with their own login", () => {
  const g: AgentGraph = {
    id: "group", name: "Review", orchestrator: { providerId: "one", model: "a" },
    subagents: [
      { id: "a", agent: "agent-a", binding: { kind: "provider", providerId: "two", model: "b" } },
      { id: "b", agent: "agent-b", binding: { kind: "own-login" }, subsub: { count: 1, providerId: "three", model: "c" } },
    ],
  };
  for (const id of ["one", "two", "three"]) assert(usesProvider(g, id));
  assert(!usesProvider(g, "agent-b"));
  g.subagents[1].subsub!.count = 0;
  assert(!usesProvider(g, "three"));
});
