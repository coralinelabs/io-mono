import { assert, assertEquals } from "../../../test/assert.ts";
import { patch, presets, ratio, tokens } from "./tokens.ts";

const navy = presets["Deep Navy Flagship"];
const day = presets["Daylight Crisp"];

Deno.test("Navy and Daylight reproduce Shore glass, specular edges and accent colors", () => {
  const keys = ["--base", "--glass", "--glass-card", "--glass-sheet", "--glass-hi", "--ring", "--accent", "--blur"];
  const dark = tokens(navy), light = tokens(day);
  assertEquals(keys.map((k) => dark[k]), [
    "#081932",
    "#0a214666",
    "#091f448a",
    "#071b3ba3",
    "#edf7ff38",
    "#d0e7ff33",
    "238,246,255",
    "blur(24px) saturate(150%)",
  ]);
  assertEquals(keys.map((k) => light[k]), [
    "#e2ecff",
    "#f8fcff78",
    "#fcfdffa1",
    "#f5faffa8",
    "#ffffffde",
    "#395a902b",
    "21,53,98",
    "blur(24px) saturate(150%)",
  ]);
});

Deno.test("each slider changes the matching token and hue wraps at 360 degrees", () => {
  const custom = tokens({ ...navy, luminance: 200, alpha: 0, blur: 0, saturation: 80, hairline: 100, hue: 180 });
  assertEquals(custom["--canvas-brightness"], "200%");
  assertEquals(custom["--base"], "#103264");
  assertEquals(custom["--blur"], "blur(0px) saturate(80%)");
  assertEquals(custom["--glass-card"], "#091f4400");
  assertEquals(custom["--glass-hi"], "#edf7ffff");
  assertEquals(custom["--accent"], "114,255,255");
  assertEquals(tokens({ ...day, hue: 360 }), tokens({ ...day, hue: 0 }));
  const warm = tokens({ ...navy, hue: 24, alpha: 100, hairline: 0 });
  assertEquals(warm["--accent"], "255,170,114");
  assertEquals(warm["--glass-card"], "#091f44ff");
  assertEquals(warm["--ring"], "#d0e7ff00");
  assertEquals(warm["--glint"], "#cceaff00");
});

Deno.test("patches export the live tokens for the selected Shore mode and preserve opaque fallbacks", () => {
  assertEquals(Object.keys(presets), ["Deep Navy Flagship", "Midnight High-Contrast", "Ocean Glass", "Daylight Crisp"]);
  for (const preset of Object.values(presets)) {
    const css = patch(preset);
    assert(css.startsWith(`:root[data-theme="sky"][data-bg="${preset.light ? "light" : "dark"}"] {`));
    assert(css.includes(".sky > canvas {\n  filter: brightness(var(--canvas-brightness));"));
    assert(css.includes("@media not (prefers-reduced-transparency: reduce)"));
    for (const [key, value] of Object.entries(tokens(preset))) {
      assert(css.includes(`${key}: ${value};`), key);
    }
    const ink = tokens(preset)["--accent"].split(",").map(Number);
    assert(ratio(ink, preset.light ? [255, 255, 255] : [11, 34, 71]) >= 4.5);
  }
});

Deno.test("WCAG contrast is symmetric and uses unrounded values across the AA threshold", () => {
  const white = [255, 255, 255], black = [0, 0, 0];
  assertEquals(ratio(white, black), 21);
  assertEquals(ratio(black, black), 1);
  assertEquals(ratio([10, 40, 80], white), ratio(white, [10, 40, 80]));
  assert(Math.abs(ratio([255, 0, 0], black) - 5.252) < 1e-10);
  assert(ratio([118, 118, 118], white) > 4.5);
  assert(ratio([119, 119, 119], white) < 4.5);
});
