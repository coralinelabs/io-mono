// Check actual painted layout after fonts and transitions settle. Keep these rules
// independent of fixture names so new scenarios receive the same checks.
async function checkFrame(page, scene) {
  const report = await page.evaluate(() => {
    const issues = new Set(), boxes = [];
    const width = document.documentElement.clientWidth, height = globalThis.innerHeight;
    const modal = document.activeElement?.closest("dialog:modal") ??
      [...document.querySelectorAll("dialog:modal")].at(-1);
    const root = modal ?? document;
    const controls = "button, a[href], input, textarea, select, summary, [role=button], [role=option], [role=tab]";
    // Include structural siblings. Hit tests on controls alone miss a translucent
    // drawer covering the edge of the canvas or text running into a toolbar.
    const regions = [
      "#attachment-preview header,.attachment-body,.attachment-status,.chip,#chips:not(:empty),#bench-grip",
      "#library header,.library-field,#library-filters,#library-list,#library-count",
      "h1,h2,h3,[role=heading],.g-card,.g-head,.g-actions,.s-head,.irow,.istatus,#agent-panel",
      "#finder,#arrival,#composer,.compose-field,.crow,.ask,.ask-h,.ask-b,.bar>*",
      "#workbench,.ibody,.vh,.vtitle,.preview-modes,.vbody,.vfoot,.artifact-nav label",
      ".markdown-outline,.json-row,.json-count",
      ".csv-actions,.csv-filter,#csv-summary,.diff-modes,.timeline summary",
      "#shortcuts header,#shortcuts-list,.shortcut-group,.shortcut-row,.shortcut-row dt,.shortcut-row dd",
      ".g-ways,.g-panel,.g-identity,.g-code,.g-foot,.g-out",
      "#palette header,#palette-results,#palette footer,.palette-group",
      ".gs-head,.gs-tools,.gs-summary,.gs-select,.gs-canvas,.gs-window,.gs-zoom,.gs-zoom label",
      ".gs-inspector,.gs-inspector-head,.gs-foot,.gs-context,.gs-actions",
    ].join(",");
    const name = (el) => el.id ? "#" + el.id : el.localName + [...el.classList].map((c) => "." + c).join("");
    const visible = (el) =>
      !el.closest("[inert],[hidden]") &&
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const styles = new Map();
    function style(el) {
      if (!styles.has(el)) styles.set(el, getComputedStyle(el));
      return styles.get(el);
    }
    const overflow = (el) => {
      const extra = el.scrollWidth - el.clientWidth;
      if (el.clientWidth && extra > 1 && style(el).textOverflow !== "ellipsis") {
        issues.add(name(el) + " overflows horizontally by " + extra + "px");
      }
    };
    overflow(document.documentElement);
    overflow(document.body);
    for (
      const el of root.querySelectorAll("#app,#scroller,#gate,#work-supplement,.face.on,.gs-content,.gs-work,.s-sheet")
    ) {
      if (visible(el)) overflow(el);
    }
    if (modal) overflow(modal);

    let count = 0;
    for (const el of root.querySelectorAll(controls + "," + regions)) {
      if (!visible(el)) continue;
      const layer = el.closest(":popover-open, dialog:modal, .cmds, .mpick");
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) continue;
      if (width <= 720 && el.matches(controls)) {
        // A wrapping label activates its input across the full painted field.
        const label = el.closest("label");
        const target = label?.control === el ? label.getBoundingClientRect() : rect;
        if (target.width < 43.99 || target.height < 43.99) {
          issues.add(name(el) + " target " + Math.round(target.width) + "×" + Math.round(target.height));
        }
      }
      // Clip to actual scrollports, stopping at the top layer. A popover is
      // painted outside its DOM parent's overflow and may cover it by design.
      let left = 0, top = 0, right = width, bottom = height, pannable = false;
      for (let node = el; node && node !== layer;) {
        node = node.parentElement;
        if (!node) break;
        const css = style(node);
        if (css.overflowX === "visible" && css.overflowY === "visible") continue;
        const bounds = node.getBoundingClientRect();
        if (css.overflowX !== "visible") {
          left = Math.max(left, bounds.left);
          right = Math.min(right, bounds.right);
          pannable ||= node.matches(".gs-window") ||
            (["auto", "scroll"].includes(css.overflowX) && node.scrollWidth > node.clientWidth);
        }
        if (css.overflowY !== "visible") {
          top = Math.max(top, bounds.top);
          bottom = Math.min(bottom, bounds.bottom);
        }
      }
      if (Math.min(bottom, rect.bottom) - Math.max(top, rect.top) <= 1) continue;
      if (!pannable && (rect.left < left - 1 || rect.right > right + 1)) issues.add(name(el) + " clipped horizontally");
      // Editable values, the panning world and native selects have their own
      // scrolling. Check their outside edges and surrounding controls instead.
      if (!el.matches("input,textarea,select,.gs-window")) overflow(el);
      for (const part of el.getClientRects()) {
        const box = {
          el,
          layer,
          left: Math.max(left, part.left),
          top: Math.max(top, part.top),
          right: Math.min(right, part.right),
          bottom: Math.min(bottom, part.bottom),
        };
        if (box.right - box.left <= 1 || box.bottom - box.top <= 1) continue;
        if (el.matches(controls)) count++;
        for (const b of boxes) {
          if (layer !== b.layer || el.contains(b.el) || b.el.contains(el)) continue;
          const dx = Math.min(box.right, b.right) - Math.max(box.left, b.left);
          const dy = Math.min(box.bottom, b.bottom) - Math.max(box.top, b.top);
          if (dx > 1 && dy > 1) {
            issues.add(name(el) + " overlaps " + name(b.el) + " by " + Math.round(dx) + "×" + Math.round(dy) + "px");
          }
        }
        boxes.push(box);
      }
    }
    if (!count) issues.add("No visible controls");
    return { width, height, controls: count, boxes: boxes.length, issues: [...issues] };
  });
  const { issues, ...metrics } = report;
  if (issues.length) throw new Error(scene + " " + report.width + "×" + report.height + " — " + issues.join(", "));
  return metrics;
}

module.exports = { checkFrame };
