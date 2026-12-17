import { unb64 } from "../src/core/bytes.ts";
import { generate } from "../src/core/keys.ts";
import { MemoryEventKV, NameService5 } from "../src/core/names5.ts";
import { checkBinding, makeClaim, newRecovery, signBind } from "../src/core/setup.ts";
import { random, SIZE } from "../src/core/suite.ts";
import { assert } from "./assert.ts";
import { newBox } from "./world.ts";

Deno.test("names: the setup wrapper verifies a binding against the claiming device's key and the first recovery key", async () => {
  const origin = "https://io.example", name = "river", now = Date.now();
  const [device, other, box, recovery] = await Promise.all([generate(), generate(), newBox(), newRecovery(origin, name)]);
  const kv = new MemoryEventKV(), names = new NameService5(origin, kv);
  const claim = await makeClaim(origin, name, unb64(device.fp, SIZE.hash), random(SIZE.secret), now + 60_000);
  assert((await names.claim(name, claim, now)).ok);
  const bind = await signBind(device.party, { origin, name, n: 1, claimDigest: claim.claimDigest, box: box.pub, relay: origin, recovery: recovery.pub });
  const result = await names.bind(name, bind, now);
  assert(result.ok && result.head.state === "bound");
  const load = (digest: string) => kv.getEvent(name, digest);
  const pins = { devicePub: device.pub, firstRecovery: recovery.pub };
  assert(await checkBinding(origin, name, result.head, load, pins));
  assert(!await checkBinding(origin, name, result.head, load, { ...pins, devicePub: other.pub }));
  assert(!await checkBinding(origin, name, result.head, load, { ...pins, firstRecovery: (await newRecovery(origin, name)).pub }));
  assert(!await checkBinding(origin, name, result.head, () => Promise.resolve(undefined), pins));
});
