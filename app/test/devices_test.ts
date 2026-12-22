import { assert } from "../../test/assert.ts";
import { devicesSection } from "../src/island.ts";

Deno.test("Devices directs new browsers to host approval and keeps the address outside the live device rows", () => {
  const address = "a".repeat(32) + ".io.example";
  const section = devicesSection(address, "Cora");
  assert(section.includes('id="s-device-rows"></div>'));
  assert(section.includes(`<bdi id="s-address">${address}</bdi>`));
  assert(section.indexOf(address) < section.indexOf("Connect this browser"));
  for (const text of ["Connect this browser", "check number", "Terminal", "AI agent", "Cora"]) assert(section.includes(text));
  assert(!/<(?:form|input|textarea)\b|pairing link|enrollment note/i.test(section));
});

Deno.test("Devices handles older unnamed connections and escapes the address and agent label", () => {
  const legacy = devicesSection(undefined, "Cora");
  assert(legacy.includes("your workspace address"));
  assert(!legacy.includes("s-address") && !legacy.includes("undefined"));
  const section = devicesSection("</bdi><input>", "<b>Moss</b>");
  assert(!section.includes("<input>") && !section.includes("<b>Moss</b>"));
  assert(section.includes("&lt;input&gt;") && section.includes("&lt;b&gt;Moss&lt;/b&gt;"));
});
