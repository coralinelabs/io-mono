import { play, stars, placeHorizon } from "./ambience.js";

// Coordinates of the stars and the lamp render borders in the Jinshanling master.
const points = [
  [0.026553, 0.050845], [0.030051, 0.195012], [0.065476, 0.125377], [0.08455, 0.202858],
  [0.129453, 0.190263], [0.136664, 0.097554], [0.161513, 0.238836], [0.180161, 0.041255],
  [0.183836, 0.121477], [0.220446, 0.02924], [0.227575, 0.150366], [0.318904, 0.162674],
  [0.336825, 0.045143], [0.363244, 0.162145], [0.405168, 0.098038], [0.440726, 0.029768],
  [0.466221, 0.15789], [0.515849, 0.125875], [0.516687, 0.051604], [0.553186, 0.089447],
  [0.576093, 0.18982], [0.604997, 0.047515], [0.624392, 0.149696], [0.660835, 0.18326],
  [0.696985, 0.222418], [0.711838, 0.111756], [0.760107, 0.091039], [0.777614, 0.172522],
  [0.79884, 0.02402], [0.822218, 0.09093], [0.830376, 0.197245], [0.882328, 0.062027],
  [0.920314, 0.228668], [0.925224, 0.119801], [0.963935, 0.214138], [0.976673, 0.033801],
];
const lights = [
  [[0.2890625, 0.71944444, 0.07792969, 0.09166667], "./img/wall-arch-ember.webp", "./img/wall-arch-flare.webp"],
  [[0.253125, 0.71319444, 0.05605469, 0.10347222], "./img/wall-copper-ember.webp", "./img/wall-copper-flare.webp"],
  [[0.26210937, 0.628125, 0.10957031, 0.06666667], "./img/wall-watch-ember.webp", "./img/wall-watch-flare.webp"],
  [[0.49804688, 0.48402778, 0.04589844, 0.05416667], "./img/wall-ridge-ember.webp", "./img/wall-ridge-flare.webp"],
];

// Animate the light falling through the actual openings, including the
// reflected warmth on the stone. Each exposure is a separate Cycles pass.
async function lantern(host, [rect, ember, flare], i) {
  const pair = await Promise.all([ember, flare].map(async src => {
    const pass = new Image();
    pass.src = src;
    pass.alt = "";
    await pass.decode();
    const [x,y,w,h] = rect;
    Object.assign(pass.style, {
      left: x * 100 + "%", top: y * 100 + "%", width: w * 100 + "%",
      height: h * 100 + "%", position: "absolute", opacity: 0,
    });
    host.append(pass);
    return pass;
  }));
  return (t, fade) => {
    // The arch and its copper reflector share one flame. Gusts reach the
    // tower higher up the ridge independently.
    const u = t * (1 + .037 * i) + 47 * i;
    const breath = Math.sin(1.41 * u) + .44 * Math.sin(2.73 * u);
    const flutter = Math.sin(7.17 * u + breath) + .63 * Math.sin(11.91 * u) + .32 * Math.sin(21.06 * u);
    const light = fade * (.06 + breath * .15 + flutter * (.097 + .032 * Math.sin(.69 * u)));
    pair[0].style.opacity = Math.max(0, -light).toFixed(3);
    pair[1].style.opacity = Math.max(0, light).toFixed(3);
  };
}

// Two swifts catching the same updraft, alternating glides and short beats.
function swifts(host) {
  const birds = [0, 1].map(() => {
    const bird = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    bird.setAttribute("viewBox", "-12 -12 24 24");
    bird.setAttribute("class", "swift");
    const wing = document.createElementNS(bird.namespaceURI, "path");
    bird.append(wing);
    host.append(bird);
    return { bird, wing };
  });
  return t => birds.forEach(({ bird, wing }, i) => {
    const age = t - 5 - i * 1.53;
    if (age <= 0 || age > 32) {
      bird.style.opacity = 0;
      return;
    }
    const u = age / 32;
    const depth = 1 + .85 * u + .16 * i;
    const bank = .53 * Math.sin(12 * u + i) + .23;
    const pulse = Math.max(0, Math.sin(age * 1.26 + i) - .56) / .44;
    const tip = -2 - 5 * pulse * Math.sin(age * 32);
    const span = 10 * Math.cos(bank);
    wing.setAttribute("d", `M-${span},${tip} Q-4,-3 0,0 Q5,-4 ${span},${tip} Q5,${tip + .6} 0,2 Q-4,${tip + 1} -${span},${tip}Z`);
    bird.style.left = 20 + 37 * u - 2.2 * i + "%";
    bird.style.top = 36 - 9 * Math.sin(3.6 * u) + 1.5 * Math.cos(11 * u + i) - .5 * i + "%";
    bird.style.transform = `scale(${1 / depth}) rotate(${bank}rad)`;
    bird.style.opacity = Math.min(1, age / 3, (32 - age) / 7) * .69 / depth;
  });
}

placeHorizon();
play(async (host, night) => {
  if (!night) return swifts(host);
  const sky = stars(host, points, 1.32);
  const lamps = await Promise.all(lights.map((record, i) => lantern(host, record, Math.max(0, i - 1))));
  return (t, fade) => {
    sky(t, fade);
    for (const lamp of lamps) lamp(t, fade);
  };
}, { fps: 30 });
