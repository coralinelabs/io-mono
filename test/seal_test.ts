import { b64, random } from "../src/core/bytes.ts";
import { generate } from "../src/core/keys.ts";
import { checkSealKey, encodeDoorOffer, isSealed, makeDoorRecipient, seal, sealChallenge, sealHash, unseal, unfit } from "../src/core/seal.ts";
import { SIZE } from "../src/core/suite.ts";
import { assert, assertEquals, assertRejects } from "./assert.ts";

Deno.test("seal: the wrapper binds one encrypted value to a device, request, and purpose", async () => {
  const [root, device] = await Promise.all([generate(), generate()]);
  const request = b64(random(SIZE.hash)), doorKeyD = random(SIZE.hash);
  const context = { root: root.pub, doorKeyD, purpose: "secret" as const };
  const recipient = await makeDoorRecipient({
    ...context, root: root.party, deviceFp: device.party.fp, challenge: await sealChallenge(request, context.purpose),
    bootId: random(SIZE.id), expiresMs: Date.now() + 60_000,
  });
  const key = { request, offer: encodeDoorOffer(recipient.offer) };
  assert(await checkSealKey(device, request, key, context));
  assert(!await checkSealKey(root, request, key, context));
  assert(!await checkSealKey(device, b64(random(SIZE.hash)), key, context));
  assert(!await checkSealKey(device, request, key, { ...context, purpose: "model-key" }));
  assert(!await checkSealKey(device, request, key, { ...context, doorKeyD: random(SIZE.hash) }));

  const sealed = await seal(device, key, "café secret", context);
  assert(isSealed(sealed, "secret"));
  assert(!isSealed(sealed, "model-key"));
  assert(!isSealed({ ...sealed, envelope: { ...sealed.envelope, mac: "short" } }, "secret"));
  assertEquals((await sealHash(sealed)).length, 86);
  assertEquals(await unseal(recipient.private, device.pub, sealed, doorKeyD, { request, purpose: "secret" }), "café secret");
  await assertRejects(() => unseal(recipient.private, device.pub, sealed, doorKeyD, { request, purpose: "secret" }));
});

Deno.test("seal: invalid secret and model key values are rejected before encryption", () => {
  assert(unfit(""));
  assert(unfit("a\0b"));
  assert(unfit("two\nlines", true));
  assertEquals(unfit("a-valid-key", true), undefined);
});
