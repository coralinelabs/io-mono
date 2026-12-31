// The still is the first exposure. The camera keeps its own time, even on
// a long scroll or a jump to an anchor. Let the final exposure come to rest.
import { motion } from "./ambience.js";

(() => {
  const opening = document.querySelector(".opening");
  const film = opening.querySelector(".coast-film");
  const at = (p) => new URL(p, import.meta.url).href;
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
  const scene = motion(false, preferences);
  let active, art, elapsed = 0;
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
    if (!active || document.hidden || !ready || !scene.enabled) return;
    const { clip } = active;
    // Browsers in power-saving mode can refuse muted playback. Keep the poster.
    clip.play().catch((error) => {
      if (error.name === "NotAllowedError") scene.finish();
    });
  }

  function preferences() {
    const mode = document.body.dataset.mode;
    const dark = mode === "dark" || (mode !== "light" && system.matches);
    const hour = dark ? "night" : "day";
    const nextArt = getComputedStyle(opening).getPropertyValue("--art");
    if (art && art !== nextArt) film.style.setProperty("--previous", art);
    art = nextArt;
    const clip = film.querySelector('[data-light="' + hour + '"]');
    const [avc, webm] = sources[narrow.matches ? "narrow" : "wide"][hour];
    const mp4 = clip.canPlayType(narrow.matches ? 'video/mp4; codecs="avc1.640028"' : 'video/mp4; codecs="avc1.640032"');
    const url = mp4 ? avc : webm;
    if (active && active.url !== url) unload();
    if (!scene.enabled || !ready || document.hidden) return active?.clip.pause();
    if (active) return play();

    const controller = new AbortController();
    const { signal } = controller;
    active = { clip, url, controller };
    clip.muted = true;
    clip.addEventListener("playing", () => { film.dataset.show = hour; }, { signal });
    clip.addEventListener("ended", () => { elapsed = 0; scene.finish(); }, { signal });
    clip.addEventListener("error", () => {
      delete film.dataset.show;
      if (clip.getAttribute("src") === webm || !clip.canPlayType("video/webm")) {
        unload();
        return scene.finish();
      }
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
  for (const media of [narrow, system]) media.addEventListener("change", preferences);
  document.addEventListener("visibilitychange", preferences);
  addEventListener("pagehide", () => { ready = false; active?.clip.pause(); });
  addEventListener("pageshow", () => { ready = true; preferences(); });
  preferences();
})();
