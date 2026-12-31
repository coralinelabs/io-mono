import { assert, assertEquals } from "../../test/assert.ts";
import { attachmentContent, localPlayback } from "../src/attachment_preview.ts";

const sample = (name: string, mime = "", text = "sample") => {
  const bytes = new TextEncoder().encode(text);
  return { name, mime, bytes, size: bytes.length };
};

Deno.test("attachment text is plain, bounded UTF-8 with no torn characters or mutated upload bytes", () => {
  const markup = "<script>alert(1)</script>\n<strong>你好</strong>";
  assertEquals(attachmentContent(sample("index.html", "text/html", markup)), { kind: "text", text: markup, truncated: false });
  const prefix = "x".repeat(16383);
  const file = sample("report.MD", "", prefix + "湖畔");
  assertEquals(attachmentContent(file), { kind: "text", text: prefix, truncated: true });
  assertEquals(new TextDecoder().decode(file.bytes), prefix + "湖畔");
  assertEquals(attachmentContent(sample("binary.txt", "", "\0")).kind, "file");
  assertEquals(attachmentContent({ ...sample("bad.txt"), bytes: Uint8Array.of(255) }).kind, "file");
  assertEquals(attachmentContent(sample("empty.txt", "", "")).kind, "file");
});

Deno.test("attachment images reuse only raster thumbnails, unsupported formats and oversized audio stay metadata", () => {
  const image = sample("picture.png", "image/png");
  const url = "data:image/png;base64,YWJj";
  assertEquals(attachmentContent({ ...image, thumb: url }), { kind: "image", url });
  for (const thumb of ["https://example.com/image.png", "data:image/svg+xml;base64,YWJj", "data:image/png;base64,YWJj\" onclick=x", "blob:local"]) {
    assertEquals(attachmentContent({ ...image, thumb }).kind, "file");
  }
  assertEquals(attachmentContent(sample("notes.pdf", "application/pdf")).kind, "file");
  assertEquals(attachmentContent(sample("voice.WAV")).kind, "audio");
  const voice = sample("voice", "audio/webm;codecs=opus");
  assertEquals(attachmentContent(voice).kind, "audio");
  assertEquals(attachmentContent({ ...voice, size: (2 << 20) + 1 }).kind, "file");
});

function player() {
  const events: string[] = [];
  const decode = Promise.withResolvers<AudioBuffer>();
  let submitted: ArrayBuffer | undefined;
  const node = {
    connect() {},
    start: () => events.push("start"),
    disconnect: () => events.push("disconnect"),
    stop: () => events.push("stop"),
    onended: null as (() => void) | null,
  };
  const audio = localPlayback((state) => events.push(state), () => {
    events.push("open");
    return {
      decodeAudioData(bytes: ArrayBuffer) { submitted = bytes; return decode.promise; },
      resume: () => Promise.resolve(),
      createBufferSource: () => node,
      close() { events.push("close"); return Promise.resolve(); },
    } as unknown as AudioContext;
  });
  return { audio, events, node, decode, submitted: () => submitted };
}

Deno.test("audio begins only on request, sends a copy to the decoder, and tears down on stop or natural end", async () => {
  for (const ended of [false, true]) {
    const { audio, events, node, decode, submitted } = player();
    assertEquals(events, []);
    const bytes = new Uint8Array([1, 2, 3]);
    const start = audio.toggle(bytes);
    assert(submitted() !== bytes.buffer);
    assertEquals(new Uint8Array(submitted()!), bytes);
    decode.resolve({} as AudioBuffer);
    await start;
    assertEquals(events, ["open", "loading", "start", "playing"]);
    if (ended) node.onended!();
    else await audio.toggle(bytes);
    audio.stop();
    assertEquals(events.slice(4), ["stop", "disconnect", "close", "idle"]);
  }
});

Deno.test("closing an audio preview during decode prevents later playback, unsupported codecs release the context", async () => {
  const { audio, events, decode } = player();
  const pending = audio.toggle(Uint8Array.of(1));
  audio.stop();
  decode.resolve({} as AudioBuffer);
  await pending;
  assertEquals(events, ["open", "loading", "close", "idle"]);
  const invalid = player();
  const retry = invalid.audio.toggle(Uint8Array.of(2));
  invalid.decode.reject(new Error("bad codec"));
  await retry;
  assertEquals(invalid.events, ["open", "loading", "close", "idle", "error"]);
});
