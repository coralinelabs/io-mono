// Give each landscape one quiet take. Keep a single clock across lighting
// changes, bfcache restores and the switch to a portrait camera.
export function play(prepare, { start = 0, end = 48, fps = 24, camera } = {}) {
  const film = document.querySelector(".coast-film");
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let active, frame, timer, time = 0, since, previous = -1;
  let visible = document.readyState === "complete";

  function pause() {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    if (since != null) time += (performance.now() - since) / 1000;
    since = null;
  }
  function release() {
    pause();
    active?.controller.abort();
    active?.host.remove();
    active = null;
  }
  function tick() {
    const t = time + (performance.now() - since) / 1000;
    if (t >= end) return release();
    if (t >= start && t - previous >= .995 / fps) {
      previous = t;
      active.draw(t, Math.max(0, Math.min(1, t / 2.5, (end - t) / 3)));
    }
    if (t < start - .1) timer = setTimeout(tick, 1000 * (start - t));
    else frame = requestAnimationFrame(tick);
  }
  function resume() {
    if (!visible || document.hidden || since != null || !active?.draw) return;
    since = performance.now();
    tick();
  }
  async function update() {
    if (reduce.matches || navigator.connection?.saveData || time >= end) return release();
    if (!visible || document.hidden) return pause();
    const mode = document.body.dataset.mode;
    const night = mode === "dark" || (mode !== "light" && dark.matches);
    const portrait = camera?.matches;
    if (active?.night === night && active.portrait === portrait) return resume();
    release();
    if (time >= end) return;
    const controller = new AbortController(), host = document.createElement("div");
    host.className = "scene-layer";
    active = { controller, host, night, portrait };
    try {
      film.append(host);
      const draw = await prepare(host, night, controller.signal, portrait);
      if (controller.signal.aborted) return;
      active.draw = draw;
      resume();
    } catch {
      // An unavailable pass leaves the complete still intact.
      if (!controller.signal.aborted) release();
    }
  }
  new MutationObserver(update).observe(document.body, { attributes: true, attributeFilter: ["data-mode"] });
  for (const source of [dark, reduce, camera, navigator.connection]) source?.addEventListener?.("change", update);
  document.addEventListener("visibilitychange", update);
  addEventListener("pagehide", () => { visible = false; pause(); });
  addEventListener("pageshow", () => { visible = true; update(); });
  update();
}

// A faint second exposure at selected positions in the sky. Different
// periods keep the points from blinking together.
export function stars(host, points, strength = 1) {
  const dots = points.map(([x,y], i) => {
    const dot = document.createElement("i");
    dot.className = "starlight";
    dot.style.left = x * 100 + "%";
    dot.style.top = y * 100 + "%";
    dot.style.width = 1 + (i * 7 % 11) / 11 + "px";
    host.append(dot);
    return dot;
  });
  return (t, fade) => dots.forEach((dot, i) => {
    const a = Math.sin(t * (.42 + i % 6 * .098) + i * 12.07);
    const b = Math.sin(t * (1.21 + i % 4 * .19) + i * 7.49);
    dot.style.opacity = (strength * fade * (.15 + .105 * a + .043 * b)).toFixed(2);
  });
}

// Register the view with the space below the introduction after fonts,
// orientation or viewport changes. Scrolling should never steer the camera.
export function placeHorizon() {
  const opening = document.querySelector(".opening");
  const film = opening.querySelector(".coast-film");
  const hero = opening.querySelector(".hero");
  const preview = opening.querySelector(".workspace");
  function position() {
    const middle = opening.offsetTop + (hero.offsetTop + hero.offsetHeight + preview.offsetTop) / 2;
    film.style.setProperty("--reveal", `clamp(27vh, ${middle}px, 44vh)`);
  }
  const observer = new ResizeObserver(position);
  for (const part of [opening, hero, preview]) observer.observe(part);
  position();
}
