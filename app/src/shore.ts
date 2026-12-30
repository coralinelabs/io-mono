// Static, local artwork for Shore. A stable seed keeps the same shoreline when the light changes.
// Draw only on theme/size changes. A CSS gradient remains underneath if a canvas is unavailable.
export function shore(canvas: HTMLCanvasElement, dark: boolean) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const c = canvas.getContext("2d", { alpha: false });
  if (!c) return;
  const scale = Math.min(1.5, devicePixelRatio, 1900 / Math.max(w, h));
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  c.scale(canvas.width / w, canvas.height / h);
  const { sin, cos, PI } = Math;
  let seed = 496;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const sea = Math.round(h * .765), small = w < 720;
  const x = w * (small ? .24 : .17), y = sea - h * .104, sun = Math.min(w * .046, h * .038, 48);
  function gradient(top: number, bottom: number, colors: string[]) {
    const fill = c!.createLinearGradient(0, top, 0, bottom);
    colors.forEach((color, i) => fill.addColorStop(i / (colors.length - 1), color));
    c!.fillStyle = fill;
    c!.fillRect(0, top, w, bottom - top);
  }
  function fleck(x: number, y: number, r: number, color: string, height = r) {
    c!.beginPath();
    c!.ellipse(x, y, r, height, 0, 0, PI * 2);
    c!.fillStyle = color;
    c!.fill();
  }
  gradient(0, sea, dark
    ? ["#14192e", "#262c4b", "#393c5c", "#505175", "#696081", "#f5a28d"]
    : ["#8dbcd8", "#b8d5e6", "#d8e7e8", "#f9e9da", "#ffd9bb", "#ffbe98"]);
  const glow = c.createRadialGradient(x, y, 0, x, y, sun * 7);
  glow.addColorStop(0, dark ? "#ffb4887e" : "#ffde8ea1");
  glow.addColorStop(1, "#ffb86600");
  c.fillStyle = glow;
  c.fillRect(0, 0, w, sea);
  for (let i = 0; i < w / 3; i++) {
    c.globalAlpha = .16 + random() * .53;
    fleck(random() * w, random() * sea * .77, random() * .9, dark ? "#fff4dc" : "transparent");
  }
  c.globalAlpha = 1;
  fleck(x, y, sun, dark ? "#ffe0ae" : "#fff9dd");
  gradient(sea, h, dark
    ? ["#a27888", "#514d6f", "#293c5a", "#172539", "#101626"]
    : ["#d7b3a0", "#8caeb5", "#5d8e9b", "#356175", "#1c3c46"]);
  for (let i = 0; i < w * 6; i++) {
    const d = random() ** 1.3, z = sea + d * (h - sea);
    c.globalAlpha = random() * .22;
    fleck(w * random(), z, random() * (6 + 30 * d), random() > .5 ? "#f6eee6" : "#102738", .2 + random() * d);
    if (i % 7 === 0) {
      c.globalAlpha = random() * (1 - d);
      const dx = (random() + random() - 1) * sun * (1 + d * 4) + sin(z * .6) * 6;
      fleck(x + dx, z, random() * sun * .64, dark ? "#ffd89d" : "#fff7da", .3 + random() * .8);
    }
  }
  c.globalAlpha = 1;
  const hills = dark ? ["#a27787", "#756483", "#53506d", "#363957", "#232e48", "#142138", "#0c1729"]
    : ["#e4b098", "#ba9fa1", "#9c969c", "#728293", "#49667a", "#284959", "#163140"];
  // Successive headlands get craggier as they get closer.
  function ridge(from: number, to: number, base: number, height: number, layer: number) {
    const length = Math.ceil(w * Math.abs(to - from));
    c!.beginPath();
    c!.moveTo(from * w, base);
    for (let i = 0; i <= length; i++) {
      const u = i / length;
      const profile = .72 + .17 * cos(u * 9 + layer) + .09 * sin(36 * u) + .04 * sin(73 * u) + .02 * sin(141 * u);
      const rise = height * h * Math.pow(1 - u, .71) * profile + random() ** 5 * layer ** 1.36;
      c!.lineTo(w * (from + u * (to - from)), base - rise);
    }
    c!.lineTo(to * w, base);
    c!.fillStyle = hills[layer];
    c!.fill();
  }
  ridge(0, .39, sea, .052, 0);
  ridge(1, .08, sea, .134, 1);
  ridge(0, .148, sea + 2, .099, 2);
  ridge(1, .298, sea + 3, .19, 3);
  ridge(0, .086, sea + 12, .131, 4);
  ridge(1, .58, sea + 33, .242, 4);
  ridge(1, .72, sea + 62, .294, 5);
  ridge(0, .185, h + 1, .27, 5);
  ridge(0, .116, h + 1, .22, 6);
  ridge(1, .74, h + 1, .26, 6);
  c.translate(w * (small ? .76 : .29), sea + (h - sea) * .29);
  const boat = Math.min(1, w / 820);
  c.scale(boat, boat);
  c.fillStyle = hills[6];
  c.fill(new Path2D("M-13 0H13L9 4H-8ZM0 0V-36H1V0"));
  c.fillStyle = "#fff6d9";
  c.fill(new Path2D("M-1 -32V-2H-12ZM3 -24V-2H11Z"));
  for (let i = 0; i < 32; i++) fleck(random() * 10 - 5, 5 + random() * 27, random() * 5, "#ffefca66", .52);
}
