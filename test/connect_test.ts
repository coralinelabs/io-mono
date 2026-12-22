import { assert, assertEquals, assertRejects } from "./assert.ts";
import { b64, concat, hex, unb64, utf8 } from "../src/core/bytes.ts";
import { BROWSER_REQUEST_MOST, BROWSER_REQUEST_MS, normalizeCheckCode, openBrowserRequest, sealBrowserRequest } from "../src/core/connect.ts";
import { fingerprint, generate, publicBytes, sign } from "../src/core/keys.ts";
import { encodeLetNote, type LetNote } from "../src/core/note.ts";
import { openOffer, sealBrowserEnvelope } from "../src/core/setup.ts";
import { encodeTuple, random, SIZE } from "../src/core/suite.ts";

Deno.test("an owner handoff carries one signed browser request sealed to the workspace computer", async (t) => {
  const [root, me, other] = await Promise.all([generate(), generate(), generate()]);
  const name = "mara", relay = "https://io.example/relay";
  const note: LetNote = {
    target: hex(root.party.id),
    public: publicBytes(me.pub),
    requestId: random(SIZE.id),
    token: random(SIZE.secret),
    label: "Chrome on Mac",
    expires: Date.now() + BROWSER_REQUEST_MS,
  };
  const text = encodeLetNote(note), data = { name, relay, text };
  const { request, code } = await sealBrowserRequest(me, root.pub, name, relay, text);
  const prefix = "io-connect1.", sealed = unb64(request.slice(prefix.length));
  const invalid = async (input: string) => {
    const error = await assertRejects(() => openBrowserRequest(root, input));
    assertEquals(error.message, "Couldn't verify this browser request. Copy a new request from Io.");
  };

  await t.step("only the intended host reads the note, and both show the browser key's own fingerprint", async () => {
    assert(/^io-connect1\.[\w-]+$/.test(request) && request.length <= BROWSER_REQUEST_MOST);
    assert(/^([0-9A-HJKMNP-TV-Z]{5}-){3}[0-9A-HJKMNP-TV-Z]{5}$/.test(code));
    assertEquals(code, await fingerprint(me.pub));
    // Sealing again gives other bytes under the same code. Another key's request never shows it.
    const again = await sealBrowserRequest(me, root.pub, name, relay, text);
    assert(again.request !== request && again.code === code);
    const swapped = await sealBrowserRequest(other, root.pub, name, relay, encodeLetNote({ ...note, public: publicBytes(other.pub) }));
    assertEquals((await openBrowserRequest(root, swapped.request)).code, await fingerprint(other.pub));
    assert(swapped.code !== code);
    assert(!request.includes(b64(note.token)) && !request.includes(b64(note.requestId)) && !request.includes(text));
    const opened = await openBrowserRequest(root, request);
    assert(opened.text === text);
    assertEquals([opened.name, opened.relay, opened.code], [name, relay, code]);
    await assertRejects(() => openBrowserRequest(other, request), "Couldn't verify");
    // The same recipient's setup-answer decoder must not accept the new envelope.
    assertEquals(await openOffer(root.party, { name, origin: relay, claimDigest: b64(random(SIZE.hash)) }, sealed), undefined);
  });

  await t.step("normalizeCheckCode accepts the whole code in any case or spacing and rejects everything else", () => {
    for (const typed of [code, code.replaceAll("-", ""), code.replaceAll("-", " "), `  ${code.toLowerCase()}  `]) {
      assertEquals(normalizeCheckCode(typed), code);
    }
    // (six digits were the whole of an earlier check number: they are never a check code)
    for (const bad of ["", "123456", "123 456", code.slice(0, -1), code.slice(0, 17), code + "0", code.replaceAll("-", "_"), true, undefined]) {
      assertEquals(normalizeCheckCode(bad), "");
    }
  });

  await t.step("a browser may seal only a fresh note with its own key for this exact root", async () => {
    for (const changes of [
      { public: publicBytes(other.pub) }, { target: hex(other.party.id) }, { requestId: random(16) },
      { expires: Date.now() - 1 }, { expires: Date.now() + 2 * BROWSER_REQUEST_MS }, { label: "Laptop\u202e" },
    ]) {
      await assertRejects(() => sealBrowserRequest(me, root.pub, name, relay, encodeLetNote({ ...note, ...changes })));
    }
    await assertRejects(() => sealBrowserRequest(me, root.pub, "admin", relay, text));
    await assertRejects(() => sealBrowserRequest(me, root.pub, name, "http://io.example/relay", text));
    await assertRejects(() => sealBrowserRequest(me, root.pub, name, relay, " " + text));
  });

  await t.step("the host refuses damaged, truncated, noncanonical and oversized input", async () => {
    for (const malformed of [
      "", text, prefix, request.slice(0, -2), request + "=", request + "\n", " " + request,
      request.replace(prefix, "io-connect2."), prefix + "a".repeat(BROWSER_REQUEST_MOST),
    ]) await invalid(malformed);
    for (const offset of [0, SIZE.point, SIZE.point + SIZE.rsa, sealed.length - SIZE.tags - 10, sealed.length - 1]) {
      const changed = sealed.slice();
      changed[offset] ^= 1;
      await invalid(prefix + b64(changed));
    }
  });

  await t.step("the host checks the signed contents independently of the sender's form validation", async () => {
    // Anyone can encrypt to a public key. Give the receiver well-sealed bytes with
    // a wrong signer, swapped fields or an invalid but correctly signed body.
    const signed = async (json: string, signer = me, fp = root.party.fp) => {
      const message = encodeTuple("browser-request", fp, utf8.encode(json));
      return unb64(await sign(signer, "browser request", message), SIZE.signature);
    };
    const seal = async (json: string, sig: Uint8Array) =>
      prefix + b64(await sealBrowserEnvelope(root.pub, concat(sig, utf8.encode(json))));
    const original = JSON.stringify(data);
    const signature = await signed(original);
    await invalid(await seal(original, await signed(original, other)));
    await invalid(await seal(original, await signed(original, me, other.party.fp)));
    for (const change of [
      { name: "studio" }, { relay: "https://other.example/relay" },
      { text: encodeLetNote({ ...note, requestId: random(SIZE.id) }) },
      { text: encodeLetNote({ ...note, token: random(SIZE.secret) }) },
    ]) await invalid(await seal(JSON.stringify({ ...data, ...change }), signature));
    for (const json of [
      original + " ", JSON.stringify({ ...data, extra: 1 }), JSON.stringify({ ...data, name: "admin" }),
      JSON.stringify({ ...data, relay: "http://io.example/relay" }),
      JSON.stringify({ ...data, text: encodeLetNote({ ...note, target: hex(other.party.id) }) }),
    ]) await invalid(await seal(json, await signed(json)));
  });

  await t.step("the receiving computer enforces both ends of the approval window", async () => {
    const now = Date.now;
    try {
      Date.now = () => note.expires - BROWSER_REQUEST_MS - 1;
      await assertRejects(() => openBrowserRequest(root, request), "clocks");
      Date.now = () => note.expires;
      await assertRejects(() => openBrowserRequest(root, request), "expired");
    } finally {
      Date.now = now;
    }
  });
});
