import { assertEquals } from "../../test/assert.ts";
import { savedMode } from "../src/appearance.ts";

Deno.test("Navy is the initial color mode and an explicit device preference remains distinct", () => {
  for (const value of [null, "", "sky", "canvas", "unknown"]) assertEquals(savedMode(value), "dark");
  for (const value of ["light", "dark", "system"]) assertEquals(savedMode(value), value);
});
