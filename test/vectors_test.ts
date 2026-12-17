import { differs, NAMES } from "../tools/vectors.ts";
import { assertEquals } from "./assert.ts";

for (const name of NAMES) {
  Deno.test(`vectors: test/vectors/${name} is what the code makes from its fixed inputs, byte for byte`, async () => {
    assertEquals(await differs(name), "", `the vectors of ${name} differ`);
  });
}
