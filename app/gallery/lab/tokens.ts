export interface Settings {
  light: boolean;
  luminance: number; // Canvas brightness in percent, 100 keeps the original artwork.
  alpha: number;
  blur: number;
  saturation: number;
  hairline: number;
  hue: number;
}

export const presets: Record<string, Settings> = {
  "Deep Navy Flagship": { light: false, luminance: 100, alpha: 54, blur: 24, saturation: 150, hairline: 22, hue: 212 },
  "Midnight High-Contrast": {
    light: false,
    luminance: 64,
    alpha: 82,
    blur: 18,
    saturation: 110,
    hairline: 46,
    hue: 32,
  },
  "Ocean Glass": { light: false, luminance: 96, alpha: 52, blur: 34, saturation: 165, hairline: 30, hue: 184 },
  "Daylight Crisp": { light: true, luminance: 100, alpha: 63, blur: 24, saturation: 150, hairline: 87, hue: 215 },
};

function hex(value: number) {
  return Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, "0");
}

const tint = (color: string, opacity: number) => color + hex(opacity * 255 / 100);

// The original Navy accent is almost white. Increase chroma smoothly as the hue
// moves away from that pale blue, keeping warm and cyan controls distinguishable.
function accent({ hue, light }: Settings, hover = false) {
  const amount = Math.min(1, Math.abs(hue - (light ? 215 : 212)) / 32);
  const low = light ? (hover ? 15 : 21) : (hover ? 216 : 238) - 124 * amount;
  const high = light ? (hover ? 71 : 98) + 32 * amount : 255;
  const channel = (offset: number) => {
    const phase = (hue / 60 + offset) % 6;
    return Math.round(high - (high - low) * Math.max(0, Math.min(phase, 4 - phase, 1)));
  };
  return [channel(5), channel(3), channel(1)].join(",");
}

export function tokens(s: Settings): Record<string, string> {
  const { light, alpha, hairline } = s;
  const base = light ? [226, 236, 255] : [8, 25, 50];
  const rim = hairline / (light ? 87 : 22);
  // Keep the relative opacity of the island, card and sheet in app.css.
  const density = alpha / (light ? 63 : 54);
  return {
    "--canvas-brightness": `${s.luminance}%`,
    "--base": "#" + base.map((c) => hex(c * s.luminance / 100)).join(""),
    "--t1": light ? "#102440" : "#f7faff",
    "--t2": light ? "#243c5a" : "#dbe7fc",
    "--accent": accent(s),
    "--acc": "rgb(var(--accent))",
    "--acc-hover": `rgb(${accent(s, true)})`,
    "--on-accent": light ? "#ffffff" : "#0b2247",
    "--glass-hi": tint(light ? "#ffffff" : "#edf7ff", hairline),
    "--ring": light ? tint("#395a90", 17 * rim) : tint("#d0e7ff", 20 * rim),
    "--glint": light ? tint("#ffffff", 100 * rim) : tint("#cceaff", 74 * rim),
    "--edge": "inset 0 0 0 1px var(--ring), inset 0 1px 0 var(--glass-hi)",
    "--glass": light ? tint("#f8fcff", 47 * density) : tint("#0a2146", 40 * density),
    "--glass-card": tint(light ? "#fcfdff" : "#091f44", alpha),
    "--glass-sheet": light ? tint("#f5faff", 66 * density) : tint("#071b3b", 64 * density),
    "--blur": `blur(${s.blur}px) saturate(${s.saturation}%)`,
  };
}

// Match the specificity of the Shore rules when appended to app.css. Preserve
// the app's opaque fallbacks for reduced transparency and unsupported filters.
export function patch(s: Settings): string {
  const selector = `:root[data-theme="sky"][data-bg="${s.light ? "light" : "dark"}"]`;
  const normal: string[] = [], glass: string[] = [];
  for (const [key, value] of Object.entries(tokens(s))) {
    const declaration = `${key}: ${value};`;
    if (["--glass", "--glass-card", "--glass-sheet", "--blur"].includes(key)) glass.push("      " + declaration);
    else normal.push("  " + declaration);
  }
  return `${selector} {
${normal.join("\n")}
}
${selector} .sky > canvas {
  filter: brightness(var(--canvas-brightness));
}
@media not (prefers-reduced-transparency: reduce) {
  @supports (backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)) {
    ${selector} {
${glass.join("\n")}
    }
  }
}`;
}

// WCAG relative luminance of opaque, already composited sRGB channels in [0, 255].
function luminance(rgb: readonly number[]) {
  const linear = (channel: number) => {
    const v = channel / 255;
    return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
  };
  return .2126 * linear(rgb[0]) + .7152 * linear(rgb[1]) + .0722 * linear(rgb[2]);
}

export function ratio(a: readonly number[], b: readonly number[]): number {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
