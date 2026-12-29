// The still is the first exposure. The camera keeps its own time, even on
// a long scroll or a jump to an anchor. Let the final exposure come to rest.
(() => {
  const opening = document.querySelector(".opening");
  const film = opening.querySelector(".coast-film");
  const base = document.currentScript ? new URL("./", document.currentScript.src).href : "";
  const at = (p) => base ? new URL(p, base).href : p;
  const sources = {
    wide: {
      day: [at("img/golden-gate-day.mp4"), at("img/golden-gate-day.webm")],
      night: [at("img/golden-gate-night.mp4"), at("img/golden-gate-night.webm")],
    },
    narrow: {
      day: [at("img/golden-gate-day-phone.mp4"), at("img/golden-gate-day-phone.webm")],
      night: [at("img/golden-gate-night-phone.mp4"), at("img/golden-gate-night-phone.webm")],
    },
  };
  const narrow = matchMedia("(max-aspect-ratio: 3/2)");
  const system = matchMedia("(prefers-color-scheme: dark)");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let span;
  function measure() {
    span = Math.max(0, document.documentElement.scrollHeight - document.documentElement.clientHeight);
  }
  measure();
  new ResizeObserver(measure).observe(document.body);
  addEventListener("resize", measure);

  // Ease vertical wheel impulses on the document only. Let the browser own
  // touch, keyboard, zoom, dialogs, and the example's own scrolling surfaces.
  let wheel;
  function cancelWheel() {
    if (wheel) cancelAnimationFrame(wheel.raf);
    wheel = null;
  }
  function glide(now) {
    if (Math.abs(scrollY - wheel.position) > 1) return cancelWheel();
    const dt = Math.max(1, Math.min(40, now - wheel.last));
    wheel.last = now;
    const delta = wheel.target - wheel.position;
    wheel.position += delta * (1 - Math.exp(-dt * .0054));
    const done = Math.abs(delta) < .55;
    scrollTo({ top: done ? wheel.target : wheel.position, behavior: "instant" });
    if (done) wheel = null;
    else wheel.raf = requestAnimationFrame(glide);
  }
  function onWheel(event) {
    const mode = event.deltaMode;
    if (reduced.matches || event.defaultPrevented || !event.cancelable || !event.deltaY ||
        event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
        document.querySelector("dialog[open]") || event.target.closest?.(".inspector, input, select, textarea")) {
      return cancelWheel();
    }
    const scroller = event.target.closest?.(".thread, .island");
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 1) return cancelWheel();
    const scale = mode === 1 ? 16 : mode === 2 ? innerHeight : 1;
    const destination = (wheel?.target ?? scrollY) + event.deltaY * scale;
    const target = Math.min(span, Math.max(0, destination));
    if (!wheel && target === scrollY) return;
    event.preventDefault();
    if (!wheel) {
      wheel = { position: scrollY, last: performance.now() - 8, raf: requestAnimationFrame(glide) };
    }
    wheel.target = target;
  }
  addEventListener("wheel", onWheel, { passive: false });
  for (const type of ["pointerdown", "touchstart", "keydown", "resize", "pagehide"]) {
    addEventListener(type, cancelWheel, { capture: true, passive: true });
  }
  reduced.addEventListener("change", cancelWheel);

  let active, art, elapsed = 0, finished = false;
  let ready = document.readyState === "complete";

  function unload() {
    if (!active) return;
    const { clip, controller } = active;
    controller.abort();
    elapsed = clip.currentTime || elapsed;
    active = null;
    delete film.dataset.show;
    clip.pause();
    clip.removeAttribute("src");
    clip.load();
  }

  function play() {
    if (!active || document.hidden || !ready || finished) return;
    const { clip } = active;
    // Browsers in power-saving mode can refuse muted playback. Keep the poster.
    clip.play().catch(() => {});
  }

  function preferences() {
    const mode = document.body.dataset.mode;
    const dark = mode === "dark" || (mode !== "light" && system.matches);
    const hour = dark ? "night" : "day";
    const nextArt = getComputedStyle(opening).getPropertyValue("--art");
    if (art && art !== nextArt) film.style.setProperty("--previous", art);
    art = nextArt;
    if (reduced.matches || navigator.connection?.saveData) return unload();
    const clip = film.querySelector('[data-light="' + hour + '"]');
    if (!clip) return; // A still shares the same appearance and scroll behavior.
    const [avc, webm] = sources[narrow.matches ? "narrow" : "wide"][hour];
    const mp4 = clip.canPlayType(narrow.matches ? 'video/mp4; codecs="avc1.640028"' : 'video/mp4; codecs="avc1.640032"');
    const url = mp4 ? avc : webm;
    if (active && active.url !== url) unload();
    if (!ready || document.hidden) return active?.clip.pause();
    if (active) return play();
    if (finished) return;

    const controller = new AbortController();
    const { signal } = controller;
    active = { clip, url, controller };
    clip.muted = true;
    clip.addEventListener("playing", () => { film.dataset.show = hour; }, { signal });
    clip.addEventListener("ended", () => { finished = true; }, { signal });
    clip.addEventListener("error", () => {
      delete film.dataset.show;
      if (clip.getAttribute("src") === webm || !clip.canPlayType("video/webm")) return;
      clip.src = webm;
      play();
    }, { signal });
    // Both cameras and both lighting passes share one timeline.
    clip.addEventListener("loadedmetadata", () => {
      if (elapsed && elapsed < clip.duration) clip.currentTime = elapsed;
    }, { signal });
    clip.src = url;
    play();
  }

  new MutationObserver(preferences).observe(document.body, { attributes: true, attributeFilter: ["data-mode"] });
  for (const media of [narrow, system, reduced]) media.addEventListener("change", preferences);
  navigator.connection?.addEventListener?.("change", preferences);
  document.addEventListener("visibilitychange", preferences);
  addEventListener("pagehide", () => { ready = false; active?.clip.pause(); });
  addEventListener("pageshow", () => { ready = true; preferences(); });
  preferences();
})();
