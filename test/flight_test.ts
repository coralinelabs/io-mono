import { assert, assertEquals } from "./assert.ts";

const film = (name: string) => Deno.readFile(new URL(`../site/io/img/golden-gate-${name}`, import.meta.url));

// The browser plays the take straight through. Check just the properties
// relied on for streaming and switching sources, without indexing samples.
Deno.test("site: day, dusk and portrait share one fast-start, silent timeline", async () => {
  for (const hour of ["day", "night"]) {
    for (const phone of [false, true]) {
      const angle = hour + (phone ? "-phone" : "");
      const name = angle + ".mp4";
      const bytes = await film(name);
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      const boxes = new Map<string, number>();
      for (let i = 0; i < bytes.length;) {
        const size = data.getUint32(i);
        assert(size >= 8 && i + size <= bytes.length, name);
        boxes.set(String.fromCharCode(...bytes.subarray(i + 4, i + 8)), i);
        i += size;
      }
      const moov = boxes.get("moov"), mdat = boxes.get("mdat");
      assert(moov !== undefined && mdat !== undefined && moov < mdat, name);
      // Latin-1 keeps a one-to-one mapping from character indices to byte offsets.
      const header = new TextDecoder("latin1").decode(bytes.subarray(moov, moov + data.getUint32(moov)));
      const offset = (tag: string) => {
        const at = header.indexOf(tag);
        assert(at >= 0, name + " missing " + tag);
        return moov + at + 4;
      };
      assert(header.includes("vide") && !header.includes("soun"), name);
      const mvhd = offset("mvhd"), config = offset("avcC"), video = offset("avc1");
      assertEquals(data.getUint8(mvhd), 0);
      assertEquals(data.getUint32(mvhd + 16) / data.getUint32(mvhd + 12), 19.3, name);
      assertEquals([...bytes.slice(config + 1, config + 4)], [100, 0, phone ? 40 : 50], name);
      assertEquals([data.getUint16(video + 24), data.getUint16(video + 26)], phone ? [1080, 1920] : [2560, 1440], name);
      assertEquals(data.getUint32(offset("stsz") + 8), 579, name);
      const webm = await film(angle + ".webm");
      assertEquals([...webm.slice(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);
      assert(new TextDecoder().decode(webm.slice(0, 4096)).includes("V_VP9"));
    }
  }
});
