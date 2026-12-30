import { PNG } from "pngjs";

function luminance(rgb) {
  const [r, g, b] = rgb.map((channel) => {
    const s = channel / 255;
    return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b;
}

export function ratio(foreground, background) {
  const a = luminance(foreground), b = luminance(background);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}

function pixel(png, x, y) {
  const index = 4 * (y * png.width + x);
  return [png.data[index], png.data[index + 1], png.data[index + 2]];
}

// Runs in the browser. Collect each line separately so wrapped labels sample
// the actual glass behind that line. Never assume a flat fill under a blur.
function foregrounds() {
  const root = document.querySelector(":modal, :popover-open") ?? document.body;
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const samples = [];
  function add(el, rect, name, style, kind = "text", color = style.color) {
    if (!rect.width || !rect.height || el.closest(".sr-only, :disabled, [aria-disabled=true]")) return;
    if (el.closest("details:not([open])") && !el.closest("summary")) return;
    const points = [];
    const y = Math.floor(rect.top + rect.height / 2);
    for (const fraction of [.15, .5, .85]) {
      const x = Math.floor(rect.left + rect.width * fraction);
      const top = document.elementFromPoint(x, y);
      if (!top || !(el.contains(top) || top.contains(el))) continue;
      // A clipped line may hit an ancestor outside the scrollport. Preserve
      // pointer-events:none labels, but only within each clipping ancestor.
      let visible = true;
      if (top !== el && top.contains(el)) {
        for (let node = el; node !== top; node = node.parentElement) {
          const css = getComputedStyle(node), box = node.getBoundingClientRect();
          if (
            (css.overflowX !== "visible" && (x < box.left || x >= box.right)) ||
            (css.overflowY !== "visible" && (y < box.top || y >= box.bottom))
          ) {
            visible = false;
            break;
          }
        }
      }
      if (visible) points.push([x, y]);
    }
    if (!points.length) return;
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = color;
    paint.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data;
    let opacity = a / 255;
    for (let node = el; node; node = node.parentElement) {
      const css = getComputedStyle(node);
      if (css.visibility !== "visible" || css.opacity === "0") return;
      opacity *= Number(css.opacity);
    }
    const size = parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 14 * 96 / 72 && Number(style.fontWeight) >= 700);
    const threshold = kind === "control" || large ? 3 : 4.5;
    const path = el.closest("[data-state-id]")?.dataset.stateId ?? root.localName;
    samples.push({
      name: path + " / " + name.replace(/\s+/g, " ").trim().slice(0, 64),
      rgb: [r, g, b],
      opacity,
      points,
      threshold,
      kind: kind === "control" ? kind : large ? "large" : "text",
    });
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (walker.nextNode()) {
    const text = walker.currentNode, el = text.parentElement;
    if (!text.data.trim() || el.closest("style,script,select,textarea,svg")) continue;
    range.selectNodeContents(text);
    const style = getComputedStyle(el);
    const kind = el.closest("button") && !/[\p{L}\p{N}]/u.test(text.data) ? "control" : "text";
    for (const rect of range.getClientRects()) add(el, rect, text.data, style, kind);
  }
  for (const field of root.querySelectorAll("input, textarea, select")) {
    // These inputs paint a native control. Their form value is not displayed as text.
    if (field.matches("input:is([type=checkbox],[type=radio],[type=range])")) continue;
    const label = field.selectedOptions?.[0]?.text ?? field.value;
    if (!label && !field.placeholder) continue;
    const style = getComputedStyle(field, label ? null : "::placeholder");
    // Exclude padding occupied by the overlaid language glyph and disclosure
    // chevrons of native controls. Neither is the backdrop under the text.
    const rect = field.getBoundingClientRect(), layout = getComputedStyle(field);
    const start = parseFloat(layout.paddingLeft), end = parseFloat(layout.paddingRight);
    rect.x += start;
    rect.width = Math.max(0, rect.width - start - end);
    add(field, rect, label || field.placeholder, style);
  }
  for (const control of root.querySelectorAll("button, [role=button], [role=separator]")) {
    if (control.textContent.trim()) continue;
    const name = control.getAttribute("aria-label") || control.title || control.localName;
    const svg = control.querySelector("svg"), path = svg?.querySelector("path, circle, rect, polyline");
    if (path) {
      const style = getComputedStyle(path);
      const color = style.stroke !== "none" ? style.stroke : style.fill;
      add(path, svg.getBoundingClientRect(), name, style, "control", color);
    } else if (control.matches("[role=separator]")) {
      const style = getComputedStyle(control, "::before");
      add(control, control.getBoundingClientRect(), name, style, "control", style.backgroundColor);
    }
  }
  return samples;
}

// Suppress glyph paint without removing nodes, changing layout, or replacing
// currentColor on borders. Chromium still composites all backdrops and shadows.
const hideInk = `
  *, *::placeholder { -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }
  select { color: transparent !important; }
  :is(button, [role=button]) svg, [role=separator]::before { visibility: hidden !important; }
`;

export async function samplePage(page) {
  const results = [];
  const bottom = await page.evaluate(() =>
    document.querySelector(":modal, :popover-open")
      ? 0
      : Math.max(0, document.scrollingElement.scrollHeight - innerHeight)
  );
  for (let offset = 0;; offset = Math.min(bottom, offset + page.viewportSize().height - 48)) {
    await page.evaluate((y) => scrollTo(0, y), offset);
    const samples = await page.evaluate(foregrounds);
    const mask = await page.addStyleTag({ content: hideInk });
    const png = PNG.sync.read(await page.screenshot());
    await mask.evaluate((el) => el.remove());
    for (const { name, rgb, opacity, points, threshold, kind } of samples) {
      const minimum = Math.min(...points.map(([x, y]) => {
        const background = pixel(png, x, y);
        const foreground = rgb.map((channel, i) => channel * opacity + background[i] * (1 - opacity));
        return ratio(foreground, background);
      }));
      results.push({ name, minimum, threshold, kind });
    }
    if (offset === bottom) break;
  }
  await page.evaluate(() => scrollTo(0, 0));
  return results;
}

// Compare screenshots of the same pixels before and after blur. A computed
// outline alone can be transparent, hidden behind a parent or clipped away.
export async function focusPixels(page) {
  const clip = await page.evaluate(() => {
    const active = document.activeElement;
    const box = (active.closest("label") ?? active).getBoundingClientRect();
    const x = Math.max(0, Math.floor(box.left - 8)), y = Math.max(0, Math.floor(box.top - 8));
    const width = Math.min(innerWidth, Math.ceil(box.right + 8)) - x;
    const height = Math.min(innerHeight, Math.ceil(box.bottom + 8)) - y;
    return { x, y, width, height };
  });
  if (clip.width <= 0 || clip.height <= 0) return 0;
  const focused = PNG.sync.read(await page.screenshot({ clip }));
  const target = await page.evaluateHandle(() => {
    const el = document.activeElement;
    el.blur();
    return el;
  });
  const blurred = PNG.sync.read(await page.screenshot({ clip }));
  await target.evaluate((el) => el.focus({ preventScroll: true }));
  await target.dispose();
  let count = 0;
  for (let y = 0; y < focused.height; y++) {
    for (let x = 0; x < focused.width; x++) {
      // Ignore the caret and label, retaining outer outlines and inset rings.
      const edge = Math.min(x, y, focused.width - 1 - x, focused.height - 1 - y);
      if (edge > 13) continue;
      if (ratio(pixel(focused, x, y), pixel(blurred, x, y)) >= 3) count++;
    }
  }
  return count;
}
