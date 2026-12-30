// Offscreen scenes pause on the same frame. A film needs an explicit
// start so opening a page never downloads a multi-megabyte video.
export function motion(autoplay, update) {
  const button = document.querySelector(".scene-switch");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let running = autoplay, visible = false;
  function refresh() {
    button.hidden = reduced.matches || !!navigator.connection?.saveData;
    button.setAttribute("aria-pressed", String(running && !button.hidden));
  }
  button.onclick = () => {
    running = !running;
    refresh();
    update();
  };
  for (const preference of [reduced, navigator.connection]) {
    preference?.addEventListener("change", () => {
      refresh();
      update();
    });
  }
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    update();
  }).observe(document.querySelector(".opening"));
  refresh();
  return {
    get enabled() { return visible && running && !button.hidden; },
    finish() {
      running = false;
      refresh();
    },
  };
}

// Give each landscape one quiet take. Keep a single clock across lighting
// changes, bfcache restores and the switch to a portrait camera.
export function play(prepare, { start = 0, end = 48, fps = 24, camera } = {}) {
  const film = document.querySelector(".coast-film");
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const scene = motion(true, update);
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
    if (t >= end) {
      release();
      time = 0;
      previous = -1;
      return scene.finish();
    }
    if (t >= start && t - previous >= .995 / fps) {
      previous = t;
      active.draw(t, Math.max(0, Math.min(1, t / 2.5, (end - t) / 3)));
    }
    if (t < start - .1) timer = setTimeout(tick, 1000 * (start - t));
    else frame = requestAnimationFrame(tick);
  }
  function resume() {
    if (!scene.enabled || !visible || document.hidden || since != null || !active?.draw) return;
    since = performance.now();
    tick();
  }
  async function update() {
    if (!scene.enabled || !visible || document.hidden) return pause();
    const mode = document.body.dataset.mode;
    const night = mode === "dark" || (mode !== "light" && dark.matches);
    const portrait = camera?.matches;
    if (active?.night === night && active.portrait === portrait) return resume();
    release();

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
      if (!controller.signal.aborted) {
        release();
        scene.finish();
      }
    }
  }
  new MutationObserver(update).observe(document.body, { attributes: true, attributeFilter: ["data-mode"] });
  for (const source of [dark, camera]) source?.addEventListener?.("change", update);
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
  const preview = opening.querySelector(".showcase");
  function position() {
    const middle = opening.offsetTop + (hero.offsetTop + hero.offsetHeight + preview.offsetTop) / 2;
    film.style.setProperty("--reveal", `clamp(27vh, ${middle}px, 44vh)`);
  }
  const observer = new ResizeObserver(position);
  for (const part of [opening, hero, preview]) observer.observe(part);
  position();
}
