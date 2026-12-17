import { play, stars } from "./ambience.js";

// Two cameras, with distinct horizons and sight lines.
const wide = [
  [0.017986, 0.007865], [0.027487, 0.106493], [0.046948, 0.173633], [0.087784, 0.228691],
  [0.192939, 0.219493], [0.228521, 0.090512], [0.264727, 0.036016], [0.305534, 0.192001],
  [0.311483, 0.131595], [0.315611, 0.035488], [0.362308, 0.109089], [0.393015, 0.181678],
  [0.404049, 0.121507], [0.412416, 0.038515], [0.417325, 0.279382], [0.480873, 0.118118],
  [0.494598, 0.063013], [0.55026, 0.257419], [0.563429, 0.194165], [0.594001, 0.235794],
  [0.632957, 0.211885], [0.643445, 0.108146], [0.681101, 0.096927], [0.70097, 0.156891],
  [0.705656, 0.216379], [0.881253, 0.232038], [0.915366, 0.215775], [0.934804, 0.07352],
  [0.966071, 0.221803], [0.967609, 0.097517],
];
const tall = [
  [0.124393, 0.114317], [0.192065, 0.084618], [0.204754, 0.198552], [0.316659, 0.207474],
  [0.333972, 0.159034], [0.345435, 0.081928], [0.38976, 0.024327], [0.476548, 0.209394],
  [0.488202, 0.139077], [0.582829, 0.196376], [0.616371, 0.147465], [0.62443, 0.276094],
  [0.641664, 0.08], [0.854994, 0.14175], [0.897907, 0.096253], [0.922651, 0.047908],
];

play((host, night, signal, portrait) => {
  const sky = night && stars(host, portrait ? tall : wide);
  // Three small gusts at the edge of the grove. Petals turn edge-on as
  // they fall, near ones moving further across the field of view.
  const petals = [4, 5.8, 16.5, 29, 29.7, 33].map((start, i) => {
    const petal = document.createElement("i");
    petal.className = "petal";
    petal.style.left = (portrait ? .6 + i * .6 : 1 + i * 1.8) + "%";
    petal.style.top = (portrait ? 62 : 68) + i % 3 * 2 + "%";
    host.append(petal);
    return t => {
      const age = t - start;
      if (age <= 0 || age >= 8) {
        petal.style.opacity = 0;
        return;
      }
      const u = age * (1.42 + .14 * i);
      const sway = Math.cos(u) + .32 * Math.sin(2.3 * u + i);
      const x = age * (portrait ? .46 : 1.04) + 1.1 * sway;
      const y = age * (3.2 + .24 * (i % 3)) + .86 * Math.sin(u);
      const z = 24 * Math.sin(u) - i * 43;
      petal.style.transform = `perspective(450px) translate3d(${x}vw,${y}vh,${z}px) rotate(${sway}rad) rotateY(${1.4*u}rad) rotateX(${u/2}rad)`;
      petal.style.opacity = Math.min(1, age, (8 - age) / 2) * (night ? .38 : .86);
    };
  });
  signal.addEventListener("abort", () => host.replaceChildren(), { once: true });
  return (t, fade) => {
    if (sky) sky(t, fade);
    for (const petal of petals) petal(t);
  };
}, { camera: matchMedia("(max-aspect-ratio: 5/4)") });
