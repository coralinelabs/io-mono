// The few drawings the app uses: small, single-stroke, coloured by what they stand for.
export const ICON = {
  project: '<svg viewBox="0 0 20 20"><path d="M2 7V5a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7h16"/></svg>',
  research: '<svg viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.75"/><path d="m13 13 4 4"/></svg>',
  watch: '<svg viewBox="0 0 20 20"><path d="M2 10h4l2.5-7L12 17l2.5-7H18"/></svg>',
  back: '<svg viewBox="0 0 12 12"><path d="M7.5 2.5 4 6l3.5 3.5"/></svg>',
  x: '<svg viewBox="0 0 12 12"><path d="M3 3l6 6M9 3 3 9"/></svg>',
  steps: '<svg viewBox="0 0 16 16"><path d="M3 4h10M3 8h7M3 12h4"/></svg>',
  gear: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="2.6"/><path d="M10 2.6v2M10 15.4v2M2.6 10h2M15.4 10h2M4.8 4.8l1.4 1.4M13.8 13.8l1.4 1.4M4.8 15.2l1.4-1.4M13.8 6.2l1.4-1.4"/></svg>',
  team: '<svg viewBox="0 0 16 16"><circle cx="5.5" cy="6" r="2.2"/><circle cx="11" cy="6.5" r="1.8"/><path d="M1.8 13c.5-2.2 2-3.4 3.7-3.4s3.2 1.2 3.7 3.4M9.6 10.2c.5-.4 1-.6 1.6-.6 1.4 0 2.6 1 3 2.9"/></svg>',
  mark: '<svg class="org-mark" viewBox="14 14 72 72" fill="currentColor" aria-hidden="true"><path d="M78.292 29.068A34 34 0 1 0 78.292 70.932A2.879 2.879 0 0 0 73.756 67.388A27.000 27.000 0 1 1 73.756 32.612A2.879 2.879 0 0 0 78.292 29.068Z"/><path d="M67.260 37.687A20 20 0 1 0 67.260 62.313A2.462 2.462 0 0 0 63.381 59.282A14.000 14.000 0 1 1 63.381 40.718A2.462 2.462 0 0 0 67.260 37.687Z"/><circle cx="51.5" cy="50" r="7"/></svg>',
  up: '<svg viewBox="0 0 20 20"><path d="M10 15.5V4.5M5 9.5l5-5 5 5"/></svg>',
  stop: '<svg viewBox="0 0 20 20"><rect x="5.8" y="5.8" width="8.4" height="8.4" rx="1.8"/></svg>',
  host: '<svg viewBox="0 0 20 20"><rect x="2.8" y="3.8" width="14.4" height="9.8" rx="1.8"/><path d="M7.2 16.6h5.6M10 13.6v3"/></svg>',
  clip: '<svg viewBox="0 0 16 16"><path d="M10.6 4.6 5.9 9.3a1.6 1.6 0 0 0 2.3 2.3l5-5a3 3 0 0 0-4.3-4.3L3.7 7.5a4.4 4.4 0 0 0 6.2 6.2l3.6-3.6"/></svg>',
  device: '<svg viewBox="0 0 20 20"><rect x="5.5" y="2.8" width="9" height="14.4" rx="2"/><path d="M8.6 14.4h2.8"/></svg>',
  ask: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="7.2"/><path d="M7.7 7.9a2.4 2.4 0 1 1 3.5 2.1c-.8.5-1.2 1-1.2 1.8M10 14.2v.2"/></svg>',
  key: '<svg viewBox="0 0 20 20"><circle cx="6.8" cy="13.2" r="3.2"/><path d="M9.2 10.8 16 4M13.4 6.6l2 2M11.2 8.8l1.6 1.6"/></svg>',
  path: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m8 12 4-4m-6 2L4.5 11.5a3.5 3.5 0 1 0 5 5L12 14m2-4 1.5-1.5a3.5 3.5 0 1 0-5-5L8 6"/></svg>',
  copy: '<svg viewBox="0 0 16 16"><rect x="5.2" y="5.2" width="8" height="8" rx="1.6"/><path d="M10.8 5.2V4a1.2 1.2 0 0 0-1.2-1.2H4A1.2 1.2 0 0 0 2.8 4v5.6A1.2 1.2 0 0 0 4 10.8h1.2"/></svg>',
  down: '<svg viewBox="0 0 16 16"><path d="M8 2.5v8M4.5 7.2 8 10.7l3.5-3.5M3 13.5h10"/></svg>',
  prev: '<svg viewBox="0 0 16 16"><path d="M4 10l4-4 4 4"/></svg>',
  next: '<svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4"/></svg>',
  wide: '<svg viewBox="0 0 16 16"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9"/></svg>',
  narrow: '<svg viewBox="0 0 16 16"><path d="M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5 14 2M6.5 9.5 2 14"/></svg>',
  keys: '<svg viewBox="0 0 20 20"><rect x="2.5" y="5" width="15" height="10" rx="2"/><path d="M5.5 8h1M8.5 8h1M11.5 8h1M14.5 8h0M6.5 12h7"/></svg>',
  term: '<svg viewBox="0 0 20 20"><rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="M6 8l2.5 2L6 12M10.5 12.5h3.5"/></svg>',
  spark: '<svg viewBox="0 0 20 20"><path d="M10 2.8c.5 3.6 1.6 4.7 5.2 5.2-3.6.5-4.7 1.6-5.2 5.2-.5-3.6-1.6-4.7-5.2-5.2 3.6-.5 4.7-1.6 5.2-5.2zM15.2 12.8c.2 1.5.7 2 2.2 2.2-1.5.2-2 .7-2.2 2.2-.2-1.5-.7-2-2.2-2.2 1.5-.2 2-.7 2.2-2.2z"/></svg>',
  upload: '<svg viewBox="0 0 16 16"><path d="M8 10.5v-8M4.5 5.8 8 2.3l3.5 3.5M3 13.5h10"/></svg>',
  search: '<svg viewBox="0 0 16 16"><circle cx="7.2" cy="7.2" r="4.5"/><path d="M10.6 10.6 13.8 13.8"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M6 3h8l5 5v12a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 20V4.5A1.5 1.5 0 0 1 6.5 3Z"/><path d="M14 3v5h5"/></svg>',
  check: '<svg viewBox="0 0 16 16"><path d="M3.5 8.5 6.5 11.5 12.8 4.8"/></svg>',
  sliders: '<svg viewBox="0 0 16 16"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="6.5" cy="11.5" r="1.4" fill="currentColor"/></svg>',
  code: '<svg viewBox="0 0 16 16"><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9 3.2 7 12.8"/></svg>',
  book: '<svg viewBox="0 0 16 16"><path d="M3 3.2h4.2c1 0 1.8.8 1.8 1.8v8c-.5-.6-1.2-1-2-1H3V3.2ZM13 3.2H8.8c-1 0-1.8.8-1.8 1.8v8c.5-.6 1.2-1 2-1H13V3.2Z"/></svg>',
  globe: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.6"/><path d="M2.4 8h11.2M8 2.4c1.6 1.5 2.4 3.4 2.4 5.6s-.8 4.1-2.4 5.6C6.4 12.1 5.6 10.2 5.6 8S6.4 3.9 8 2.4Z"/></svg>',
};

// (a Map: a file's ending is the sandbox's to choose, and "constructor" is not a kind of file)
const TYPE = new Map(Object.entries({
  html: "#e8875f", css: "#6aa5e8", ts: "#5fc0c8", tsx: "#5fc0c8", js: "#e6c46b", md: "#c9b8f0", txt: "#d6cfc6",
  json: "#e6c46b", csv: "#92d7ae", py: "#e6c46b", sh: "#92d7ae", rs: "#e8875f", go: "#5fc0c8",
}));
export function fileIcon(name: string): string {
  const dot = TYPE.get((name.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase()) ?? "#cfc8bf";
  return `<svg class="fi" viewBox="0 0 16 16"><path d="M4 1.8h5.2L12.2 5v8c0 .7-.5 1.2-1.2 1.2H4c-.7 0-1.2-.5-1.2-1.2V3c0-.7.5-1.2 1.2-1.2z" fill="rgba(255,255,255,.10)" stroke="rgba(255,255,255,.55)" stroke-width="1.1"/><path d="M9 1.9V5h3.1" fill="none" stroke="rgba(255,255,255,.55)" stroke-width="1.1"/><circle cx="7.6" cy="10" r="1.9" fill="${dot}"/></svg>`;
}

// Each project gets its colour from its name, from a set chosen to sit well on the evening sky.
export const PAIRS: [string, string][] = [
  ["#98482e", "#b35735"], ["#315990", "#3e6dac"], ["#d6ad53", "#f4d790"], ["#83b59a", "#b4dbb9"],
  ["#69468b", "#82599f"], ["#6db7c0", "#9cdad9"], ["#983854", "#ac5073"], ["#50596c", "#646f87"],
];

const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;
export function avatarInitial(handle: string): string {
  const text = handle.normalize("NFC");
  if (graphemes) {
    for (const { segment } of graphemes.segment(text)) {
      if (/[\p{L}\p{N}]/u.test(segment)) return segment.toUpperCase();
    }
  }
  return text.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? "I";
}

export function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** Both stops of each swatch are either dark enough for white or light enough for ink. */
export const foreground = ([a, b]: [string, string]) =>
  Math.max(luminance(a), luminance(b)) <= 1.05 / 4.5 - 0.05 ? "#ffffff" : "#101a2c";

function colorIndex(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % PAIRS.length;
}

export function colorsOf(name: string): [string, string] {
  return PAIRS[colorIndex(name)];
}

// Resolve collisions in listing order, before filtering. Prefer the name's usual color and
// use every swatch before reusing one. Keep the last row distinct across palette boundaries.
export function projectColors(names: string[]): Map<string, [string, string]> {
  const colors = new Map<string, [string, string]>();
  const used = new Set<number>();
  const recent: number[] = [];
  for (const name of names) {
    if (used.size === PAIRS.length) used.clear();
    let index = colorIndex(name);
    // Stride through contrasting colors. The stride must be coprime to the eight swatches.
    while (used.has(index) || recent.includes(index)) index = (index + 3) % PAIRS.length;
    colors.set(name, PAIRS[index]);
    used.add(index);
    recent.push(index);
    if (recent.length > 2) recent.shift();
  }
  return colors;
}

export function folderIcon([back, front]: [string, string]): string {
  return `<svg class="af" viewBox="0 0 24 20"><path d="M2 4.6C2 3.2 3.1 2 4.5 2h4.4c.7 0 1.4.3 1.9.8l1.5 1.5h7.2c1.4 0 2.5 1.1 2.5 2.5v8.7c0 1.4-1.1 2.5-2.5 2.5h-15C3.1 18 2 16.9 2 15.5z" fill="${back}" opacity=".85"/><path d="M2 8.4C2 7 3.1 5.9 4.5 5.9h15C20.9 5.9 22 7 22 8.4v7.1c0 1.4-1.1 2.5-2.5 2.5h-15C3.1 18 2 16.9 2 15.5z" fill="${front}" opacity=".9"/></svg>`;
}
