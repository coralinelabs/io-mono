// Glass compositing depends on the artwork underneath. Measure the rendered
// backdrop, not a CSS background-color or the antialiased edges of glyphs.
async function checkContrast(page, scene) {
  const samples = await page.evaluate(() => {
    const labels = [
      ".chip-n",
      ".chip-sz",
      "#attachment-preview :is(h2,small,pre,p,button span)",
      "#library :is(h2,button,bdi,mark,small,.library-body span,#library-count,input)",
      ".g-card :is(h1,p,button,.g-excerpt,.g-identity bdi,.g-address,.g-code,#g-count)",
      "#shortcuts :is(h2,h3,dt,kbd,p)",
      "#g-name",
      "#g-domain",
      ".s-head h2",
      ".s-nav button",
      "#hello :is(h2,p)",
      "#starters button",
      "#scene-name",
      "#input",
      "#model-name",
      "#arrival :is(h2,span,button:not(#arrival-close))",
      ".b p",
      ".b strong",
      ".destination :is(h2,p,h3,bdi,button)",
      ".ask-h b",
      ".ask :is(dt,dd,.script,.cbtn,.q-t,.q-l,.q-l small)",
      "#bar :is(.bar-l,.bar-t b,.bar-sub,button)",
      "#iname",
      "#istatus",
      "#review",
      "#team-state",
      "#team-activity",
      "#workbench button",
      "#work-supplement :is(h2,p,bdi,.step-duration,.timeline-context)",
      "#face-open :is(.rn,.meta)",
      "#face-file :is(.nm,.artifact-state,.preview-modes button,h1,h2,p,td,.diff-head div,.cl bdi)",
      "#face-file .code .cl > span",
      "#face-file :is(.json-label bdi,.json-count,[data-json],.doc h3)",
      ".gs-head h2",
      ".gs-tabs button",
      ".gs-node :is(strong,.gs-model)",
      ".gs-inspector :is(h3,label,.gs-capacity b)",
      "#palette-input",
      ".palette-group",
      ".palette-label",
      ".palette-detail",
      "#palette-empty",
    ];
    const ink = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const result = [];
    for (const el of document.querySelectorAll(labels.join(","))) {
      if (!el.getClientRects().length || el.closest("[inert], [aria-hidden=true], :disabled, [aria-disabled=true]")) {
        continue;
      }
      const field = el.matches("input,textarea");
      const placeholder = field && !el.value;
      const style = getComputedStyle(el, placeholder ? "::placeholder" : null);
      if (style.visibility !== "visible") continue;
      const size = parseFloat(style.fontSize);
      const min = size >= 24 || (size >= 14 * 96 / 72 && +style.fontWeight >= 700) ? 3 : 4.5;
      // Canvas also understands computed colors expressed as color(srgb ...).
      ink.clearRect(0, 0, 1, 1);
      ink.fillStyle = style.webkitTextFillColor;
      ink.fillRect(0, 0, 1, 1);
      const color = Array.from(ink.getImageData(0, 0, 1, 1).data);
      let opacity = placeholder ? +style.opacity : 1;
      for (let p = el; p; p = p.parentElement) opacity *= +getComputedStyle(p).opacity;
      if (!opacity) continue;
      const name = el.id || el.className || el.tagName;
      const sample = (left, width, center) => {
        if (width < 3) return;
        for (const fraction of [0.15, 0.5, 0.85]) {
          const x = Math.floor(left + width * fraction), y = Math.floor(center);
          const hit = document.elementFromPoint(x, y);
          // The welcome copy is intentionally click-through.
          if (hit !== el && !(el.closest("#hello") && (hit?.id === "chat" || hit?.closest("#scroller")))) continue;
          result.push({ name, x, y, color, opacity, min });
        }
      };
      if (field) {
        const box = el.getBoundingClientRect(), s = getComputedStyle(el);
        ink.font = s.font;
        const width = ink.measureText(el.value || el.placeholder).width;
        const pad = parseFloat(s.paddingLeft);
        sample(box.left + pad, Math.min(width, box.width - 2 * pad), box.top + box.height / 2);
      } else {for (const node of el.childNodes) {
          if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const box of range.getClientRects()) sample(box.left, box.width, box.top + box.height / 2);
        }}
    }
    return result;
  });
  if (!samples.length) throw new Error(scene + " has no visible contrast samples");

  // A constructable sheet leaves the app's CSP, markup and layout intact.
  const sheet = await page.evaluateHandle(() => {
    const style = new CSSStyleSheet();
    const scope = document.querySelector("dialog[open]") ? "dialog[open] *" : "*";
    style.replaceSync(
      scope + ", " + scope +
        "::placeholder { -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important }",
    );
    document.adoptedStyleSheets.push(style);
    return style;
  });
  let png;
  try {
    png = await page.screenshot({ scale: "css", type: "png" });
  } finally {
    await sheet.evaluate((style) => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== style);
    });
    await sheet.dispose();
  }
  const backgrounds = await page.evaluate(async ({ bytes, samples }) => {
    const data = Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([data], { type: "image/png" }));
    const canvas = new OffscreenCanvas(image.width, image.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    image.close();
    return samples.map(({ x, y }) => Array.from(ctx.getImageData(x, y, 1, 1).data).slice(0, 3));
  }, { bytes: png.toString("base64"), samples });

  const linear = (c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  const luminance = ([r, g, b]) => 0.2126 * linear(r / 255) + 0.7152 * linear(g / 255) + 0.0722 * linear(b / 255);
  const issues = new Map();
  samples.forEach(({ name, x, y, color, opacity, min }, i) => {
    const bg = backgrounds[i], alpha = opacity * color[3] / 255;
    const a = luminance(bg), b = luminance(bg.map((v, k) => v + (color[k] - v) * alpha));
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < min && !issues.has(name)) {
      issues.set(name, name + " at " + x + "," + y + " measured " + ratio.toFixed(2) + " < " + min);
    }
  });
  if (issues.size) throw new Error(scene + " contrast " + [...issues.values()].join(", "));
  return samples.length;
}
module.exports = { checkContrast };
