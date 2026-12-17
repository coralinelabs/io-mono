// What a test gives the relay's Worker (deploy/relay-cf/worker.ts) for the module "cloudflare:workers": the base class
// of a Durable Object as the Worker's code uses it, which keeps the object's state and its environment. The state a
// test makes (its storage, its blockConcurrencyWhile) is the test's own (test/releases_test.ts).
export class DurableObject<Env = unknown> {
  constructor(readonly ctx: unknown, readonly env: Env) {}
}
