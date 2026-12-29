import { assert, assertEquals } from "../../test/assert.ts";
import { destinationAddress, transportWarning } from "../src/destination.ts";
import { providerChangesRoute, providerUrl, sameDestination, socketParts, socketUrl, usesProvider } from "../src/studio_providers.ts";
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

Deno.test("local socket fields round trip named bindings and legacy paths without guessing a filesystem location", () => {
  for (const value of ["unix://alpha", "unix://local_1-a.b:/v1", "unix:///run/io-model.sock:/v1", "unix:///run/io.sock"]) {
    const parts = socketParts(value)!;
    assertEquals(socketUrl(parts.socket, parts.path), value);
    assertEquals(providerUrl(value), value);
  }
  assertEquals(socketUrl("a".repeat(64), "/v1/"), "unix://" + "a".repeat(64) + ":/v1");
  for (const name of ["", "UPPER", ".dot", "../escape", "/run//a", "/run/../x", "a:b", "a".repeat(65)]) {
    assertEquals(socketUrl(name, "/v1"), undefined);
  }
  for (const path of ["api", "/../admin", "/a//b", "/%2f", "/a?b", "/#x"]) {
    assertEquals(socketUrl("test", path), undefined);
  }
  assertEquals(providerUrl("unix://model/v1"), undefined);
});

Deno.test("a provider rename never requests replay while replacing the key, host or pin always does", () => {
  const p: ProviderInfo = { id: "one", label: "One", kind: "own", url: "https://server.example/v1", as: "public", key: "kept" };
  const rename = { id: "one", label: "Two", url: p.url!, as: p.as };
  assert(!providerChangesRoute(p, rename));
  for (const change of [{ key: "test" }, { secret: "KEY" }, { clearKey: true }, { as: "10.1.1.2" }, { url: p.url + "/other" }]) {
    assert(providerChangesRoute(p, { ...rename, ...change }));
  }
});

Deno.test("destination review identifies unencrypted HTTP, path changes and resolved numeric addresses", () => {
  assert(transportWarning("http://public.example/v1").includes("public.example"));
  assert(transportWarning("http://localhost:1234/v1").includes("Unencrypted HTTP"));
  assertEquals(transportWarning("https://server.example/v1"), "");
  assertEquals(transportWarning("unix://test"), "");
  const dest = destinationAddress("https://user:password@models.example/api/v2?secret=test", "203.0.113.17");
  assert(dest.includes("https://models.example/api/v2") && dest.includes("203.0.113.17"));
  assert(!dest.includes("password") && !dest.includes("secret"));
});
