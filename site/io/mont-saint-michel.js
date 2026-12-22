import { play, stars } from "./ambience.js";

// Vespers. The second render is the reflection from a level sea, with
// the same camera, tide height and lighting as the still. Only water
// below the ramparts is drawn here.
const vertex = `
  attribute vec2 point;
  varying vec2 uv;
  void main() {
    gl_Position = vec4(point, 0., 1.);
    uv = point * vec2(.5,-.5) + .5;
  }`;
const fragment = `
  precision highp float;
  varying vec2 uv;
  uniform sampler2D mirror;
  uniform float time;
  uniform float fade;

  // Sum deep-water swell, a crossing wave and short capillary ripples.
  // Wave numbers in radians per metre. Suppress sub-pixel waves offshore.
  vec2 slope(vec2 p, vec2 dir, float k, float steepness, float phase, float pixel) {
    float t = sqrt(9.81 * k) * time * .58;
    float filterWeight = 1. - smoothstep(.8, 3.1, pixel * k);
    return dir * steepness * filterWeight * cos(k * dot(p, dir) - t + phase);
  }
  void main() {
    // 47 mm lens, 36 mm film gate. Camera 3.33 m above water.
    // Only the lower third of the camera frame is in the reflection pass.
    float down = .0057 + uv.y * .1436;
    float across = (uv.x - .118) * .766;
    float range = 3.33 / down;
    vec2 p = vec2(range * across, range);
    float pixel = range * range * .000095;
    vec2 d = slope(p, vec2(.45,-.893), 1.4,.0032,.7,pixel)
           + slope(p, vec2(-.29,-.957),2.3,.0029,1.7,pixel)
           + slope(p, vec2(.782,-.624),3.9,.0017,4.2,pixel)
           + slope(p, vec2(-.69,.724),6.5,.0015,2.4,pixel)
           + slope(p, vec2(.21,-.978),12.4,.0012,5.3,pixel)
           + slope(p, vec2(-.37,-.929),23.,.0009,3.4,pixel);
    // Reflection about the local normal. Reproject onto the level-sea
    // pass, accounting for the off-axis lens and grazing angle.
    vec3 ray = vec3(across, 1., -down);
    vec3 r = reflect(ray, normalize(vec3(-d, 1.)));
    vec2 at = vec2(.118 + r.x / (r.y * .766), (r.z / r.y - .0057) / .1436);
    vec3 color = texture2D(mirror, clamp(at, 0., 1.)).rgb;
    color *= 1. + 3. * (d.y + across * d.x);
    float edge = smoothstep(.01,.17,uv.y) * smoothstep(.0,.09,at.y)
               * (1. - smoothstep(.965,1.,at.y));
    gl_FragColor = vec4(color, edge * fade * .63);
  }`;

async function tide(host, night, signal) {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl", { alpha: true, antialias: false, depth: false, premultipliedAlpha: false });
  if (!gl) return null;
  const image = new Image();
  image.src = new URL(night ? "./img/tide-night.webp" : "./img/tide-day.webp", import.meta.url).href;
  await image.decode();
  if (signal.aborted) return null;

  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
  const point = gl.getAttribLocation(program, "point");
  gl.enableVertexAttribArray(point);
  gl.vertexAttribPointer(point, 2, gl.FLOAT, false, 0, 0);
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
  const time = gl.getUniformLocation(program, "time");
  const fade = gl.getUniformLocation(program, "fade");
  canvas.width = Math.min(2048, Math.ceil(host.clientWidth * devicePixelRatio));
  canvas.height = Math.ceil(canvas.width * 3 / 16);
  gl.viewport(0, 0, canvas.width, canvas.height);
  Object.assign(canvas.style, { position: "absolute", left: 0, bottom: 0, width: "100%", height: "33.333333%" });
  host.append(canvas);
  signal.addEventListener("abort", () => {
    gl.deleteTexture(texture);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }, { once: true });
  return (t, opacity) => {
    gl.uniform1f(time, t);
    gl.uniform1f(fade, opacity);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
}

play(async (host, night, signal) => {
  const water = await tide(host, night, signal);
  const sky = night && stars(host, [
    [.033,.141],[.065,.237],[.096,.088],[.176,.076],[.21,.202],[.265,.035],[.305,.255],
    [.343,.173],[.412,.079],[.57,.196],[.603,.045],[.724,.102],[.886,.164],[.954,.267],
  ], .72);
  return (t, fade) => {
    if (water) water(t, fade);
    if (sky) sky(t, fade);
  };
});
