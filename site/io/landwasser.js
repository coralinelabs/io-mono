import { play, placeHorizon } from "./ambience.js";

// The train passes through the gap above the window at the apex of the curve.
placeHorizon();
play(async (host, night, signal) => {
  const draw = await train(host, night, signal);
  // Clear the paper edge while the train crosses its strip of sky.
  // The scene layer is removed by the shared clock at the end of the pass.
  return t => {
    host.classList.toggle("train-passing", t < 43);
    draw(Math.min(1, Math.max(0, (t - 18) / 26)));
  };
}, { start: 18, end: 44, fps: 60 });

// ABe 4/16. The Cycles atlas is 48 px/m, with each car photographed in its
// own frame. Each body is a chord, supported by two bogies on the 100 m arc.
async function train(host, night, signal) {
  const image = new Image()
  image.src = new URL(night ? "./img/landwasser-cars-night.webp" : "./img/landwasser-cars-day.webp", import.meta.url).href
  await image.decode()
  if (signal.aborted) return () => {}

  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-hidden', 'true')
  // Just the part of the photograph that includes the railway.
  Object.assign(canvas.style, {
    position: 'absolute', top: '25%', left: '0', width: '78.125%',
    height: '33.3333333333%', pointerEvents: 'none',
  })
  const g = canvas.getContext('2d')
  if (!g) return () => {}
  const cars = [20.04, 18.07, 18.07, 20.252]
  const length = cars.reduce((a, b) => a + b)
  // Camera-relative metres, a 31.5 mm lens and the same basis as the plate.
  function project(x, y, z) {
    const q = 4480 / (0.4405823052*x + 0.7754248977*y - 0.4523311853*z)
    return [
      2560 + (0.8694565296*x - 0.4940094054*y)*q,
      1440 - (0.2234558612*x + 0.3932822943*y + 0.8918500543*z)*q,
    ]
  }
  const angle = s => 31.63 * Math.PI / 180 + s * 0.01
  function track(s, t = 0, z = 0) {
    const a = angle(s)
    return project(38.35 + (100-t)*Math.cos(a), 53.8 + (100-t)*Math.sin(a), z-61.64-0.02*s)
  }
  const portal = new Path2D('M0 725H3950L3934 889L3939 891L3900 1132V1670H0Z')
  function line(points, color, width) {
    g.beginPath()
    for (const p of points) g.lineTo(...p)
    if (width) {
      g.strokeStyle = color
      g.lineWidth = width
      g.stroke()
    } else {
      g.fillStyle = color
      g.fill()
    }
  }
  function glow([x, y], rx, ry, tint, alpha, slope = 0) {
    g.save()
    g.translate(x, y)
    g.rotate(slope)
    g.scale(rx, ry)
    const wash = g.createRadialGradient(0, 0, 0, 0, 0, 1)
    wash.addColorStop(0, 'rgba(' + tint + ',' + alpha + ')')
    wash.addColorStop(1, 'rgba(' + tint + ',0)')
    g.fillStyle = wash
    g.fillRect(-1, -1, 2, 2)
    g.restore()
  }
  // Short sections keep perspective continuous along a receding carriage.
  function sheet(row, left, right, top, bottom, point, n) {
    for (let i = 0; i < n; i++) {
      const l = left + (right-left)*i/n - (i ? 0.04 : 0)
      const r = left + (right-left)*(i+1)/n + (i+1 < n ? 0.04 : 0)
      const a = point(l, top), b = point(r, top), c = point(l, bottom), d = point(r, bottom)
      g.save()
      g.transform((b[0]-a[0]+d[0]-c[0])/2, (b[1]-a[1]+d[1]-c[1])/2,
        (c[0]-a[0]+d[0]-b[0])/2, (c[1]-a[1]+d[1]-b[1])/2,
        a[0]+(b[0]+c[0]-a[0]-d[0])/4, a[1]+(b[1]+c[1]-a[1]-d[1])/4)
      g.drawImage(image, 528+48*l, 288*row+48*top, 48*(r-l), 48*(bottom-top), 0, 0, 1, 1)
      g.restore()
    }
  }
  function carriage(i, s, size) {
    const a = angle(s), sn = Math.sin(a), cs = Math.cos(a)
    const h = size/2 - 0.304, radius = 100*Math.cos((h-2.491)/100)
    const direction = [1, 0, 0, -1][i]
    function body(x, y, z) {
      const along = (x+0.02*z)*0.9998
      return project(38.35+(radius-y)*cs-along*sn, 53.8+(radius-y)*sn+along*cs, z-61.64-0.02*(s+x))
    }
    const noCab = side => direction === side ? 0.80 : 0
    const l = -h + noCab(1), r = h - noCab(-1)
    // Side texture and rounded roof shoulder. Positive transverse distances
    // point toward the viewer and the nose travels toward screen left.
    sheet(2*i, -h-0.017, h+0.017, 1.4, 5.04, (u,v) => body(-u,1.334,5-v), 5)
    sheet(2*i+1, l, r, 1.77, 4.23, (u,v) => body(-u,v-3,3.54), 5)
    if (!i) {
      const x = -h+2.45
      line([body(x,0.32,3.71),body(x+1.113,0.12,4.34),body(x-0.20,0.46,5.215)],
        night ? '#0b1524' : '#373a3d', 2.1)
      line([body(x-0.21,-0.84,5.21),body(x-0.21,0.84,5.21)],'#171a20',2.4)
    }
    if (!direction) return
    const face = direction*(38.35*sn-53.8*cs+1.24)-h
    const cap = (u,v) => body(direction*(h-0.052-0.444*Math.max(0,3.19-v)),u*direction,5-v)
    // The inclined windshield comes into view well before the front skirt.
    sheet(i ? 9 : 8, -1.281, 1.281, 1.37, 3.22, cap, 1)
    if (face > 0) sheet(i ? 9 : 8, -1.277, 1.277, 3.18, 4.72, cap, 1)
    if (night && face > 0) {
      for (const side of [-0.76, 0.76]) {
        glow(cap(side,3.42), 15, 14, i ? '255,40,24' : '255,250,220', Math.min(0.43, face*0.028))
      }
    }
  }
  function paint(fraction) {
    if (signal.aborted) return
    g.setTransform(1,0,0,1,0,0)
    g.clearRect(0, 0, canvas.width, canvas.height)
    if (!(fraction > 0 && fraction < 1)) return
    g.setTransform(canvas.width/4000, 0, 0, canvas.height/960, 0, -0.75*canvas.height)
    g.save()
    g.clip(portal)
    const head = 1 + fraction*(154+length)
    const start = Math.max(head-length, 2)
    const end = Math.min(head, 153)
    if (night && head < 151) {
      const p = track(head+8), q = track(head+9)
      glow(p, 195, 22, '222,234,255', 0.25*Math.min(1, fraction*60), Math.atan((q[1]-p[1])/(q[0]-p[0])))
    }
    const rail = (t,z) => {
      const points = []
      for (let s = start; s < end; s += 2) points.push(track(s,t,z))
      points.push(track(end,t,z))
      return points
    }
    line([...rail(-1.7,0), ...rail(1.6,0).reverse()], 'rgba(8,6,5,.48)')
    const visible = []
    let leading = head
    cars.forEach((size, i) => {
      const s = leading - size/2
      leading -= size
      if (leading > 154 || leading+size < 1) return
      visible.push({s,i,size})
      if (night) {
        const p = track(s, 2.17, -0.01), q = track(s+1, 2.17, -0.01)
        glow(p, (p[0]-q[0])*size*0.55, 15, '255,168,75', 0.54* Math.min(1, (156-s)*0.13), Math.atan((q[1]-p[1])/(q[0]-p[0])))
      }
    })
    // All three flexible sleeves sit behind the four rigid bodies.
    // Following the arc here prevents a sleeve popping over a window as
    // the depth order of successive cars changes at the centre of the shot.
    for (const {i,s,size} of visible) {
      if (i === 3) continue
      const at = s-size/2
      const fold = dx => [track(at+dx,0.99,0.46), track(at+dx,0.99,3.39), track(at+dx,-1.31,3.39)]
      const join = [...fold(-0.59), ...fold(0.59).reverse()]
      line(join, night ? '#0b111b' : '#272728')
      for (let j = -2; j <= 2; j++) line(fold(j*0.116),night ? '#050914' : '#171719',1.5)
    }
    visible.sort((a,b) => Math.abs(a.s-40) - Math.abs(b.s-40))
    for (const {i,s,size} of visible) carriage(i,s,size)
    // Deep shadow just inside the portal and beneath the near-side trees.
    g.globalCompositeOperation = 'source-atop'
    const shade = g.createLinearGradient(0,0,3935,0)
    shade.addColorStop(0, 'rgba(0,8,18,.4)')
    shade.addColorStop(.14, 'rgba(0,8,18,0)')
    shade.addColorStop(.97, 'rgba(0,8,18,0)')
    shade.addColorStop(1, 'rgba(0,8,18,.65)')
    g.fillStyle = shade
    g.fillRect(0,720,4000,960)
    // The camera-side guard is in front of both the coach and its pool
    // of light. Only paint on the moving portion of the plate.
    const iron = night ? 'rgba(11,18,25,.77)' : 'rgba(55,54,49,.67)'
    const fenceEnd = Math.min(142, end+1)
    for (const height of [0.736, 0.312]) {
      const run = []
      for (let s = Math.max(start-1,3.3); s < fenceEnd; s += 1.5) run.push(track(s,2.606,height))
      run.push(track(fenceEnd,2.606,height))
      line(run,iron,1.48)
    }
    for (let s = 3.4; s < fenceEnd; s += 1.884) {
      if (s > start-1) line([track(s,2.606,-0.368),track(s,2.606,0.762)],iron,1.87)
    }
    // The unused right corner of the last cab frame stores the canopy
    // alpha pass. Keep individual leaves in front as the tail goes by.
    if (head > 126) {
      g.globalCompositeOperation = 'destination-out'
      g.drawImage(image,736,2592,288,288,0,1360,288,288)
    }
    g.restore()
  }
  let last = 0
  function resize(cssWidth) {
    const width = Math.min(4000, Math.ceil(cssWidth * devicePixelRatio))
    if (signal.aborted || !width || width === canvas.width) return
    canvas.width = width
    canvas.height = Math.ceil(width * 960/4000)
    paint(last)
  }
  resize(host.clientWidth)
  host.append(canvas)
  const observer = new ResizeObserver(([entry]) => resize(entry.contentRect.width))
  observer.observe(host)
  signal.addEventListener('abort', () => {
    observer.disconnect()
    canvas.remove()
    canvas.width = canvas.height = 0
  }, {once:true})
  return fraction => {
    if (last === fraction) return
    last = fraction
    paint(fraction)
  }
}
