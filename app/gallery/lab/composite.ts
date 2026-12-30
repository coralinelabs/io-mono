import { shore } from "../../src/shore.ts";
import { ratio, type Settings } from "./tokens.ts";

type RGB = [number, number, number];

// These are the pixels displayed under the preview text. Draw the filtered
// artwork and tint once, so the meter never needs to approximate a CSS blur.
export function preview(scene: HTMLElement) {
  const art = scene.querySelector<HTMLCanvasElement>(".lab-art")!;
  const card = scene.querySelector<HTMLElement>(".lab-card")!;
  const glass = card.querySelector("canvas")!;
  const background = art.getContext("2d", { alpha: false })!;
  const surface = glass.getContext("2d", { alpha: false, willReadFrequently: true })!;
  const source = document.createElement("canvas");
  // shore() sizes its backing store from the element's CSS dimensions.
  source.className = "lab-source";
  source.setAttribute("aria-hidden", "true");
  scene.prepend(source);
  let lastLight: boolean | undefined;

  return (settings: Settings) => {
    const css = getComputedStyle(scene);
    const style = (name: string) => css.getPropertyValue("--" + name).trim();
    const width = scene.clientWidth, height = scene.clientHeight;
    if (lastLight !== settings.light || art.width !== width || art.height !== height) {
      shore(source, !settings.light);
      lastLight = settings.light;
      art.width = width;
      art.height = height;
    }
    background.filter = "brightness(" + style("canvas-brightness") + ")";
    background.drawImage(source, 0, 0, width, height);
    glass.width = card.clientWidth;
    glass.height = card.clientHeight;
    surface.fillStyle = style("base");
    surface.fillRect(0, 0, glass.width, glass.height);
    surface.filter = style("blur");
    surface.drawImage(art, -card.offsetLeft, -card.offsetTop);
    surface.filter = "none";
    surface.fillStyle = style("glass-card");
    surface.fillRect(0, 0, glass.width, glass.height);

    const pixels = surface.getImageData(0, 0, glass.width, glass.height).data;
    const bounds = glass.getBoundingClientRect();
    const rgb = (selector: string, key: "color" | "backgroundColor" | "outlineColor" = "color") =>
      getComputedStyle(card.querySelector(selector)!)[key].match(/\d+/g)!.map(Number) as RGB;

    // Check each text line and the full ring, including the gradient behind
    // the control. Ignore antialiased glyph edges as in the gallery AA audit.
    function minimum(selector: string, ring = false) {
      const target = card.querySelector(selector)!;
      const ink = rgb(selector, ring ? "outlineColor" : "color");
      const text = document.createRange();
      text.selectNodeContents(target);
      const rects = ring ? [target.getBoundingClientRect()] : text.getClientRects();
      let min = 21;
      for (const rect of rects) {
        const left = rect.left - bounds.left, top = rect.top - bounds.top;
        const right = left + rect.width, bottom = top + rect.height;
        const extra = ring ? 7 : 0;
        for (let y = Math.max(0, Math.floor(top) - extra); y < Math.min(glass.height, bottom + extra); y++) {
          for (let x = Math.max(0, Math.floor(left) - extra); x < Math.min(glass.width, right + extra); x++) {
            if (ring) {
              // Distance to the button's rounded rectangle (12px radius).
              const dx = Math.max(left + 12 - x - .5, x + .5 - right + 12, 0);
              const dy = Math.max(top + 12 - y - .5, y + .5 - bottom + 12, 0);
              const distance = Math.hypot(dx, dy) - 12;
              if (distance < 4 || distance > 7) continue;
            }
            const i = (y * glass.width + x) * 4;
            min = Math.min(min, ratio(ink, [pixels[i], pixels[i + 1], pixels[i + 2]]));
          }
        }
      }
      return min;
    }
    return {
      primary: minimum(".lab-primary"),
      muted: minimum(".lab-muted"),
      button: ratio(rgb("#lab-action"), rgb("#lab-action", "backgroundColor")),
      focus: minimum("#lab-action", true),
    };
  };
}
