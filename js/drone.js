// A small quadcopter to fly over the city (2026-11-23, local branch `drone`). Built on the balloon
// pattern (js/balloon.js): own scene drawn after the car, own chase camera blended over the car's
// camera inside update(dt), the car waits parked. Quiet game: no prompt, no message, ever.
//
//   import { createDrone } from './js/drone.js';
//   const drone = createDrone({ level, camera, groundAt, ground, carY, roofs, noDrive, vehicle, busy, paused, mood, model });
//   drone.step(STEP)          // per physics step (index.html stepOnce, after roofs.step)
//   drone.update(dt)          // per frame after the physics steps (camera blend, rotors, shadow)
//   drone.draw(renderer, cam) // after balloon.draw
//
// The flight model lives in js/dronemodel.js (built-in stand-in, our own model with ?dronemodel=own, or the local flight helper with
// ?dronemodel=helper). Frames: the model flies in NED metres around the launch point; level frame
// X = x0 + e, Z = z0 - n, Y = y0 - d, heading = yaw (compass bearing, clockwise). y0 is chosen so
// the drone starts at d = D0 (50 m "up" in model terms, as the helper's own reference runs): the
// game hands the model its floor explicitly, so the model's own zero never matters.
//
// Launch: Q (or d-pad up) beside the car, only while the car stands (< 3 km/h) and no sequence runs
// (busy(): sinking, jump, rails, tunnel, roof, balloon ride, map drive, edge turn), not paused and
// not inside a no-fly zone; refused silently otherwise. Q / pad B ends the flight. The drone starts
// landed (hold) and lifts off with throttle.
// Floor under the drone: the drawn mesh (js/ground.js probe set, roofs included), else the last hit
// within 1 s, else the Bundestag roof deck (js/roofs.js deckAt; also what headless tests use where no
// tile is drawn), else the height model.
// Limits (hover mode: the sticks are shaped, the drone is pushed back; backstop = a reset to the
// clamped position): ceiling groundAt + CEIL; the level extent minus EDGE; every no-drive zone's
// bounding circle + NOFLY is no-fly (AGENTS.md: nothing playful within 100 m of a memorial).
// Keys (own listener on e.code, only while flying and not paused): W / S climb / sink, A / D turn,
// arrows forward / back / sideways. The drone as the vehicle also flies forward on Q and back on E (owner
// 2026-12-01; with the car as the vehicle Q stays launch / end, and E is held back as before).
// Ghost (model comparison, a development aid): when the flown model is the helper (or with ?droneghost=1,
// or useShadow(name)), a second "shadow" model gets the same limited sticks, tick counts and floor every
// step and is drawn as a translucent blue copy of the drone; the flight panel shows the gap (position m,
// tilt deg, speed km/h). Keys while a ghost exists: J snaps the ghost onto the flown model's state,
// K swaps which model is flown (in the air: the new flown model takes over the current state - our own
// model exactly, incl. velocities; the helper only by its reset, i.e. at rest at that pose - and the
// other becomes the ghost, re-synced the same way), G hides / shows the ghost. While flying every other game key is held back (car one-shots,
// E, G...), except the menu / map / help keys and B (PASS; B = next vehicle in index.html).
// The drone as the VEHICLE (2026-11-24, start screen / B / settings row "Fahrzeug"): launch({ vehicle: true })
// puts it on the car's own spot (no side offset; index.html hides and parks the car, its fixtures as sensors);
// Q and pad B do not end it, only end(true) from index.html's vehicle switch does. Its chase camera (VCAM,
// numbers from index.html CAM_PRESETS.drone via the `cam` option) is then the one camera: it eases in from the
// camera pose frozen at launch (no blend against the per-step car camera), is set fully every frame from the
// drone's state with exponential (dt-based) smoothing only, and the optional boom(eye, look, at, dt) hook
// (index.html: js/camcollide.js) shortens it when a building is between camera and drone. ownsCamera = the
// car camera may rest.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createSimModel, createHelperModel, createOwnModel } from './dronemodel.js';

// the drone's look: models/Avata2.glb ("DJI Avata2" by raphael.harris.gaffga, CC BY 4.0, reduced with
// gltf-transform to ~32k triangles / 256 px textures). 21 cm across in reality, drawn AVATA.span m wide so
// it reads from the chase camera; until it has loaded (or if it fails) the simple quad below stands in.
// span 0.85 until 2026-12-01 (owner: much smaller, then smaller again); 0.24 = barely over its real size
const AVATA = { url: './models/Avata2.glb', span: 0.24, real: 0.212, turn: Math.PI };   // turn: the model's nose points +Z, ours -Z

const STEP_TICKS = 20 / 3;            // 400 Hz model ticks per 60 Hz game step (7, 7, 6, ...)
const D0 = -50;                       // model d at the launch point (see the header)
const GEAR = 0.15;                    // m: body centre above the surface when standing
const LAUNCH_SIDE = 2.4;              // m to the right of the car centre
const TAKEOFF = 2.5;                  // m: body 'car' rises this far by itself after Q
const LIFT_LEAD = 2.8;                // m: the full-stick climb to liftTo lets go this far below it (the climb runs on that far)
const MAX_KMH = 3;                    // the car must be slower than this to launch
export const LIMITS = { ceil: 120, edge: 30, nofly: 100, band: 1.5, gain: 4, backstop: 5 };
// band: m/s^2 of comfortable braking toward a limit; gain: velocity error -> stick; backstop: m beyond -> reset
const KEY = { thr: 0.7, roll: 0.6, pitch: 0.6, yaw: 0.6, slew: 4 };   // keyboard stick deflection, ramp per s
const CAM = { back: 9, up: 4, ahead: 3, follow: 4, blendIn: 2, blendOut: 1.5 };
const CAM_CAR = { back: 17, up: 7, ahead: 4 };   // body 'car': the car itself flies, seen from further back
const SCALE = 1.6;                    // the model is ~0.5 m across; drawn 1.6x so it reads from the chase camera
const DRONE_KEYS = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const VEH_KEYS = new Set(['KeyQ', 'KeyE']);   // the drone as the vehicle: Q forward, E back, next to the arrows
const GHOST = { tint: 0x5fc8ff, opacity: 0.38, keySnap: 'KeyJ', keySwap: 'KeyK', keyShow: 'KeyG' };
const PASS = new Set(['Escape', 'KeyN', 'KeyH', 'Tab', 'F5', 'F11', 'F12', 'KeyB']);   // KeyB: index.html's vehicle switch
// the drone-as-vehicle chase camera (defaults; index.html CAM_PRESETS.drone overrides them, see there for the intent)
const VCAM0 = { back: 7, up: 2.6, lookUp: 0, ahead: 3, aheadPerMs: 0.35, aheadMax: 9, backPerMs: 0.12, backMax: 10,
                follow: 2.5, aheadRate: 1.5, clear: 1.5, blendIn: 1.2, blendOut: 1.2 };

const ease = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
const wrap = (a) => { a = (a + Math.PI) % (2 * Math.PI); if (a < 0) a += 2 * Math.PI; return a - Math.PI; };
const clamp1 = (v) => Math.max(-1, Math.min(1, +v || 0));
const ticksAt = (k) => Math.floor((k + 1) * STEP_TICKS) - Math.floor(k * STEP_TICKS);

// the quad: X frame, body, motors, rotors (blades + blur disc), skids, front marker. Local frame:
// forward = -Z, right = +X, origin = body centre (GEAR above the skids' feet). Returns the group and
// the four rotor holders (in motor order front-right, rear-left, front-left, rear-right).
function buildQuad() {
  const g = new THREE.Group();
  const dark = new THREE.MeshLambertMaterial({ color: 0x3a3d42 }), mid = new THREE.MeshLambertMaterial({ color: 0x6b7078 });
  const front = new THREE.MeshLambertMaterial({ color: 0xf07a1a, emissive: 0x803a08 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.08, 0.26), mid); g.add(body);
  const top = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.03, 0.18), dark); top.position.y = 0.055; g.add(top);
  const nose = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.05, 0.05), front); nose.position.set(0, 0, -0.15); g.add(nose);
  const R = 0.19, rotors = [];
  const corners = [[1, -1], [-1, 1], [-1, -1], [1, 1]];   // (x, z) signs: FR, RL, FL, RR
  for (const [sx, sz] of corners) {
    const x = sx * R, z = sz * R;
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.025, Math.hypot(x, z)), sz < 0 ? front : dark);
    arm.position.set(x / 2, 0.01, z / 2); arm.rotation.y = Math.atan2(x, z); g.add(arm);
    const motor = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.026, 0.045, 10), dark); motor.position.set(x, 0.03, z); g.add(motor);
    const hub = new THREE.Group(); hub.position.set(x, 0.058, z); g.add(hub);
    const blade = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.004, 0.022), dark); hub.add(blade);
    const disc = new THREE.Mesh(new THREE.CircleGeometry(0.125, 24).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x1c1e22, transparent: true, opacity: 0, depthWrite: false }));
    hub.add(disc);
    rotors.push({ hub, blade, disc, dir: sx * sz > 0 ? 1 : -1, a: 0 });
  }
  for (const sx of [-1, 1]) {   // skids
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.11, 0.012), dark); leg.position.set(sx * 0.07, -0.085, 0); g.add(leg);
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.014, 0.014, 0.2), dark); bar.position.set(sx * 0.07, -GEAR / SCALE + 0.007, 0); g.add(bar);
  }
  g.scale.setScalar(SCALE);
  return { group: g, rotors };
}

export function createDrone({ level, camera, groundAt, ground = () => null, carY = () => null, roofs = () => null, noDrive = null,
                              vehicle = () => null, busy = () => false, paused = () => false, mood = null, model: modelName = 'sim',
                              body = 'quad', land = null, ghost: ghostOn = false, cam: vcamOpts = null, boom = null, liftTo = null }) {
  const VCAM = { ...VCAM0, ...(vcamOpts || {}) };   // the drone-as-vehicle camera (live: drone.vcam)
  let asVeh = false;   // the drone is the vehicle (launch({ vehicle: true })), not the beside-the-car flight
  // body: 'car' = the car itself is the aircraft (it lifts off where it stands; index.html draws the car at carPose;
  //   landed + Q leaves it where it came down via land(x, z, heading, y); Q in the air puts it back at the launch spot)
  //   'quad' = the small quadcopter beside the parked car
  let asCar = body !== 'quad';
  let gear = asCar ? 0 : GEAR;   // the car model's origin is on the road
  const ex = level.extent;
  // no-fly circles: each no-drive zone's bounding circle + NOFLY m
  const noFly = (noDrive?.zones || []).map((q) => {
    let r = 0; for (const [x, z] of q.poly) r = Math.max(r, Math.hypot(x - q.cx, z - q.cz));
    return { x: q.cx, z: q.cz, r: r + LIMITS.nofly, name: q.name };
  });
  const inNoFly = (x, z) => noFly.some((c) => Math.hypot(x - c.x, z - c.z) < c.r);

  // ---- scene ----
  const scene = new THREE.Scene();
  const P = mood?.preset || null;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x667080, P ? P.carHemi : 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, P ? P.carSun : 1.6);
  const sd = mood?.uniforms?.uSunDir?.value;
  if (sd && sd.length() > 0.1) sun.position.copy(sd).normalize(); else sun.position.set(-0.5, 1, 0.3);
  scene.add(sun);
  const { group: rig, rotors } = buildQuad();
  rig.visible = false; scene.add(rig);
  let avata = null;
  new GLTFLoader().load(AVATA.url, (g) => {
    avata = g.scene;
    const k = AVATA.span / AVATA.real / SCALE;   // rig is already scaled by SCALE
    avata.scale.setScalar(k); avata.rotation.y = AVATA.turn;
    avata.position.y = 0.0428 * k - GEAR / SCALE;   // its underside stands where the skids' feet were
    for (const c of [...rig.children]) c.visible = false;   // the stand-in quad goes
    rig.add(avata);
  }, undefined, (e) => console.warn('drone model off, simple quad stays:', e?.message || e));
  // the ghost: a translucent, tinted copy of the drone (the Avata once loaded, else the stand-in quad)
  const ghostRig = new THREE.Group();
  ghostRig.visible = false; scene.add(ghostRig);
  let ghostFrom = null;   // 'avata' | 'quad': what the ghost was built from
  function buildGhost() {
    const from = avata ? 'avata' : 'quad';
    if (ghostFrom === from) return;
    ghostRig.clear(); ghostFrom = from;
    let g;
    if (avata) { g = new THREE.Group(); g.scale.setScalar(SCALE); g.add(avata.clone(true)); }
    else g = buildQuad().group;
    const tint = new THREE.Color(GHOST.tint);
    g.traverse((o) => {
      if (!o.isMesh) return;
      o.material = (Array.isArray(o.material) ? o.material : [o.material]).map((m0) => {
        const m = m0.clone();
        m.transparent = true; m.opacity = GHOST.opacity * (m0.transparent ? m0.opacity : 1); m.depthWrite = false;
        if (m.color) m.color.lerp(tint, 0.6);
        if (m.emissive) m.emissive.copy(tint).multiplyScalar(0.25);
        return m;
      });
      if (o.material.length === 1) o.material = o.material[0];
      o.visible = true;
    });
    ghostRig.add(g);
  }
  // soft disc shadow straight below on the probed surface, fading out by SHADOW.fadeTo m
  // bias: pulled this many m toward the camera when drawn (the balloon's trick: the probed point lies a few cm
  // under bumps of the drawn mesh around it, which would hide a flat disc seen at a low angle)
  const SHADOW = { size: 1.3, opacity: 0.5, fadeTo: 40, bias: 1.5 };
  const shBase = new THREE.Vector3(), shOff = new THREE.Vector3();
  const shMat = new THREE.ShaderMaterial({
    uniforms: { uOpacity: { value: 0 } },
    vertexShader: 'varying vec2 vP; void main() { vP = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'uniform float uOpacity; varying vec2 vP; void main() { float a = uOpacity * (1.0 - smoothstep(0.25, 1.0, length(vP))); if (a < 0.002) discard; gl_FragColor = vec4(0.0, 0.0, 0.0, a); }',
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const shadow = new THREE.Mesh(new THREE.CircleGeometry(1, 24).rotateX(-Math.PI / 2), shMat);
  shadow.visible = false; shadow.frustumCulled = false; shadow.renderOrder = -1; scene.add(shadow);

  // ---- state ----
  const kindOf = (name) => (name === 'helper' || name === 'own' ? name : 'sim');
  let model = null, kind = kindOf(modelName);
  // shadow model (the ghost): null = none; default: our own model beside the helper, or with ?droneghost=1
  let shadowKind = kind === 'helper' || ghostOn ? (kind === 'own' ? 'sim' : 'own') : null;
  let twin = null, ghostShow = true;
  const gap = { pos: 0, tilt: 0, kmh: 0 };
  let flying = false, scripted = false, k = 0, time = 0;
  let x0 = 0, z0 = 0, y0 = 0;
  const pos = new THREE.Vector3();
  let yaw = 0, roll = 0, pitch = 0, landed = true, kmh = 0, vx = 0, vz = 0;
  let floorY = 0, floorSrc = 'none', lastHit = null, limited = '';
  let override = null, padIn = null, auto = false, autoLift = true, liftY = 0;   // liftY: the launch surface (liftTo counts from it)
  const keyStick = { thr: 0, roll: 0, pitch: 0, yaw: 0 };
  const held = new Set();
  let view = null;   // camera: { t, out } (out = blend-out time or null)
  let spin = 0;      // rotor speed shown (rad/s)

  function makeModel(k = kind) {
    if (k === 'helper') return createHelperModel({ url: 'ws://127.0.0.1:8766' });
    if (k === 'own') return createOwnModel();
    return createSimModel();
  }
  // put model m onto the state of model src (our own model takes the full state, the others only the pose)
  function syncTo(m, src) {
    const s = src.state;
    if (m.resetFull && !s.landed) m.resetFull({ ...s });
    else m.reset({ n: s.n, e: s.e, d: s.d, yaw: s.yaw }, !!s.landed);
  }
  const toLevel = (s) => ({ x: x0 + s.e, y: y0 - s.d, z: z0 - s.n });
  const toModel = (x, y, z) => ({ n: z0 - z, e: x - x0, d: y0 - y });

  function surfaceAt(x, z, y) {
    const g = ground();
    let s = null;
    try { s = g ? g.highest(x, z, y - 60, y + 0.3) : null; } catch { s = null; }
    if (s !== null) { lastHit = { y: s, t: time }; floorSrc = 'mesh'; return s; }
    if (lastHit && time - lastHit.t < 1) { floorSrc = 'held'; return lastHit.y; }
    const dk = roofs()?.deckAt?.(x, z);
    if (dk && dk.y <= y + 0.3) { floorSrc = 'deck'; return dk.y; }
    floorSrc = 'height';
    return groundAt(x, z);
  }

  // ---- launch / end ----
  function canLaunch(atCar = false) {   // atCar: on the car's own spot (the drone as the vehicle)
    const car = vehicle();
    if (flying || !car || paused() || busy()) return null;
    if (Math.abs(car.speedKmh) >= MAX_KMH) return null;
    const p = car.getPosition(), h = car.getHeading();
    const side = asCar || atCar ? 0 : LAUNCH_SIDE;
    const x = p.x + Math.cos(h) * side, z = p.y + Math.sin(h) * side;
    if (inNoFly(x, z) || inNoFly(p.x, p.y)) return null;
    if (x < ex.minX + LIMITS.edge || x > ex.maxX - LIMITS.edge || z < ex.minZ + LIMITS.edge || z > ex.maxZ - LIMITS.edge) return null;
    return { x, z, h, cy: carY() ?? groundAt(p.x, p.y) };
  }
  function launch(opts = {}) {   // opts.vehicle: the drone becomes the vehicle (see the header)
    const veh = !!opts.vehicle && !asCar;
    const L = canLaunch(veh);
    if (!L) return false;
    asVeh = veh;
    if (!model) model = makeModel();
    time = 0; lastHit = null;
    const s0 = surfaceAt(L.x, L.z, L.cy + 1.5);
    x0 = L.x; z0 = L.z; y0 = s0 + gear + D0;   // Y = y0 - d: at d = D0 the drone stands on the surface
    floorY = s0; liftY = s0;
    model.reset({ n: 0, e: 0, d: D0, yaw: wrap(L.h) }, true);
    if (shadowKind) { if (!twin) twin = makeModel(shadowKind); twin.reset({ n: 0, e: 0, d: D0, yaw: wrap(L.h) }, true); }
    k = 0; flying = true; held.clear(); auto = autoLift && !override;   // lifts off by itself (not under the test hook)
    for (const c of Object.keys(keyStick)) keyStick[c] = 0;
    sync();
    view = asCar ? null : { t: 0, out: null, yaw: yaw };   // body 'car': the game's own camera follows the flying car (index.html updateCamera)
    if (asVeh) {   // vehicle camera: eases in from the camera pose of this moment (frozen), see update()
      view.vehicle = true; view.p0 = camera.position.clone(); view.q0 = camera.quaternion.clone(); view.ahead = VCAM.ahead;
    }
    return true;
  }
  function end(force = false) {   // force: index.html's vehicle switch (the drone as the vehicle ends only so)
    if (!flying || (asVeh && !force)) return false;
    asVeh = false;
    flying = false; held.clear(); padIn = null; ghostRig.visible = false;
    if (asCar && landed && land) land(pos.x, pos.z, yaw, pos.y);   // the car stays where it came down
    if (view && view.out === null) view.out = 0;
    return true;
  }

  // ---- input ----
  function readInput(dt) {
    if (override) return { thr: clamp1(override.thr), roll: clamp1(override.roll), pitch: clamp1(override.pitch), yaw: clamp1(override.yaw) };
    const tgt = {
      thr: ((held.has('KeyW') ? 1 : 0) - (held.has('KeyS') ? 1 : 0)) * KEY.thr,
      yaw: ((held.has('KeyD') ? 1 : 0) - (held.has('KeyA') ? 1 : 0)) * KEY.yaw,
      pitch: ((held.has('ArrowUp') || held.has('KeyQ') ? 1 : 0) - (held.has('ArrowDown') || held.has('KeyE') ? 1 : 0)) * KEY.pitch,   // Q / E: only held while the drone is the vehicle (keydown)
      roll: ((held.has('ArrowRight') ? 1 : 0) - (held.has('ArrowLeft') ? 1 : 0)) * KEY.roll,
    };
    const out = {};
    for (const c of ['thr', 'roll', 'pitch', 'yaw']) {
      const d = tgt[c] - keyStick[c], m = KEY.slew * dt;
      keyStick[c] += Math.max(-m, Math.min(m, d));
      const p = padIn ? clamp1(padIn[c]) : 0;
      out[c] = Math.abs(p) > Math.abs(keyStick[c]) ? p : keyStick[c];
    }
    return out;
  }

  // ---- limits: shape the sticks so the drone is held back / pushed back ----
  // allowed outward speed at `dist` m inside a limit (negative outside = back in), and the stick
  // component that asks for it given the current outward speed v (stand-in scale: SIM vh 22 m/s)
  const allowSpeed = (dist) => (dist > 0 ? Math.sqrt(2 * LIMITS.band * dist) : dist * 0.5);
  function shape(inp, s) {
    const x = pos.x, z = pos.z;
    const fx = Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = Math.sin(yaw);
    let wx = inp.pitch * fx + inp.roll * rx, wz = inp.pitch * fz + inp.roll * rz;   // stick as a level-frame vector
    const cons = [
      [-1, 0, x - (ex.minX + LIMITS.edge)], [1, 0, ex.maxX - LIMITS.edge - x],
      [0, -1, z - (ex.minZ + LIMITS.edge)], [0, 1, ex.maxZ - LIMITS.edge - z],
    ];
    for (const c of noFly) {
      const d = Math.hypot(x - c.x, z - c.z) || 1e-6;
      cons.push([(c.x - x) / d, (c.z - z) / d, d - c.r]);
    }
    limited = '';
    for (const [nx, nz, dist] of cons) {
      if (dist > 120) continue;
      const v = vx * nx + vz * nz, va = allowSpeed(dist);
      const cap = clamp1((va + (va - v) * LIMITS.gain) / 22);
      const c = wx * nx + wz * nz;
      if (c > cap) { wx += (cap - c) * nx; wz += (cap - c) * nz; limited = limited || 'side'; }
    }
    const out = { thr: inp.thr, roll: clamp1(wx * rx + wz * rz), pitch: clamp1(wx * fx + wz * fz), yaw: inp.yaw };
    const above = pos.y - groundAt(x, z), dist = LIMITS.ceil - above, vUp = -s.vd, va = allowSpeed(dist);
    const capT = clamp1((va + (va - vUp) * LIMITS.gain) / 8);
    if (out.thr > capT) { out.thr = capT; limited = limited || 'ceiling'; }
    return out;
  }
  // backstop: more than LIMITS.backstop m beyond a limit -> reset to the clamped position
  function backstop() {
    let x = pos.x, z = pos.z, y = pos.y, moved = false;
    const lo = (v, m) => v < m - LIMITS.backstop;
    if (lo(x, ex.minX + LIMITS.edge)) { x = ex.minX + LIMITS.edge; moved = true; }
    if (x > ex.maxX - LIMITS.edge + LIMITS.backstop) { x = ex.maxX - LIMITS.edge; moved = true; }
    if (lo(z, ex.minZ + LIMITS.edge)) { z = ex.minZ + LIMITS.edge; moved = true; }
    if (z > ex.maxZ - LIMITS.edge + LIMITS.backstop) { z = ex.maxZ - LIMITS.edge; moved = true; }
    for (const c of noFly) {
      const d = Math.hypot(x - c.x, z - c.z) || 1e-6;
      if (d < c.r - LIMITS.backstop) { x = c.x + (x - c.x) / d * c.r; z = c.z + (z - c.z) / d * c.r; moved = true; }
    }
    const top = groundAt(x, z) + LIMITS.ceil;
    if (y > top + LIMITS.backstop) { y = top; moved = true; }
    if (!moved) return false;
    model.reset({ ...toModel(x, y, z), yaw }, false);
    if (twin) syncTo(twin, model);
    sync();
    return true;
  }

  function measureGap() {
    if (!twin) { gap.pos = gap.tilt = gap.kmh = 0; return; }
    const a = model.state, b = twin.state;
    gap.pos = Math.hypot(a.n - b.n, a.e - b.e, a.d - b.d);
    gap.tilt = Math.hypot(a.roll - b.roll, a.pitch - b.pitch) * 180 / Math.PI;
    gap.kmh = Math.hypot(a.vn - b.vn, a.ve - b.ve, a.vd - b.vd) * 3.6;
  }
  function snapGhost() { if (!twin || !flying) return false; syncTo(twin, model); measureGap(); return true; }
  function swapModels() {
    if (!twin || !flying) return false;
    const was = model, wasKind = kind;
    model = twin; kind = shadowKind; twin = was; shadowKind = wasKind;
    syncTo(model, twin);   // the new flown model continues from the old one's state
    syncTo(twin, model);   // the old one becomes the ghost, re-synced
    sync(); measureGap();
    return true;
  }
  function sync() {
    const s = model.state, p = toLevel(s);
    pos.set(p.x, p.y, p.z);
    yaw = s.yaw; roll = s.roll; pitch = s.pitch; landed = !!s.landed;
    vx = s.ve; vz = -s.vn; kmh = Math.hypot(vx, vz) * 3.6;
  }

  // one game step: inputs -> limits -> floor -> model
  function stepNow(dt) {
    time += dt;
    sync();
    const raw = readInput(dt);
    // body 'car': it lifts off by itself to TAKEOFF m, so the flight is seen to have begun (no text); any climb / sink input takes over
    // liftTo (a trial level, the drone as the vehicle): up to that height above the launch surface at full climb instead
    if (auto) {
      const far = asVeh && liftTo > TAKEOFF;
      if (override || Math.abs(raw.thr) > 0.05 || (far ? pos.y - gear - liftY >= liftTo - LIFT_LEAD : pos.y - gear - floorY >= TAKEOFF)) auto = false;
      else raw.thr = far ? 1 : 0.5;
    }
    const inp = shape(raw, model.state);
    floorY = surfaceAt(pos.x, pos.z, pos.y);
    const floorD = y0 - (floorY + gear);
    hud.raw = raw; hud.sent = inp; hud.auto = auto;
    const nT = ticksAt(k++);
    model.step({ ...inp, mode: 0 }, nT, floorD);
    twin?.step({ ...inp, mode: 0 }, nT, floorD);   // the ghost: same sticks, ticks and floor
    sync();
    measureGap();
    backstop();
    return inp;
  }
  function step(dt) {
    if (!flying || scripted) return;
    stepNow(dt);
  }

  // ---- camera, rotors, shadow (per frame) ----
  const eye = new THREE.Vector3(), look = new THREE.Vector3(), camFrom = new THREE.Vector3(), qFrom = new THREE.Quaternion();
  const camOut = new THREE.Vector3(NaN, 0, 0), qOut = new THREE.Quaternion();
  const tmpCam = new THREE.Camera();   // a camera's lookAt points -Z at the target (a plain Object3D's would point +Z)
  // ---- flight panel (T toggles; a development aid on this branch, not for the quiet game) ----
  // Left: the two sticks (ring = what you ask for, dot = what is sent to the model after the limits; left stick = climb /
  // turn, right stick = forward / sideways). Middle: horizon seen from the cockpit (banks against the roll, climbs with
  // the pitch). Right: model in use, height over the surface, speed, climb rate, heading, roll / pitch, state.
  const hud = { raw: null, sent: null, auto: false, on: true, el: null, g: null };
  try { hud.on = localStorage.getItem('berlinDrive.droneHud') !== '0'; } catch { /* no storage */ }
  function hudDraw() {
    if (!hud.el) {
      if (typeof document === 'undefined') return;
      const c = document.createElement('canvas');
      c.width = 620; c.height = 150;
      c.style.cssText = 'position:fixed;left:50%;bottom:14px;transform:translateX(-50%);width:620px;height:150px;pointer-events:none;z-index:20;display:none';
      document.body.appendChild(c); hud.el = c; hud.g = c.getContext('2d');
    }
    const show = hud.on && flying;
    hud.el.style.display = show ? 'block' : 'none';
    if (!show) return;
    const W = twin ? 860 : 620, H = 150, s = model?.state || {}, deg = 180 / Math.PI;
    if (hud.el.width !== W) { hud.el.width = W; hud.el.style.width = W + 'px'; }
    const g = hud.g;
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(12,16,22,0.72)'; g.beginPath(); g.roundRect(0, 0, W, H, 10); g.fill();
    g.font = '11px system-ui, sans-serif'; g.textBaseline = 'middle';
    const stick = (cx, label, ax, ay, bx, by, lx, ly) => {   // a = asked, b = sent; x right, y up
      const R = 46, cy = 64;
      g.strokeStyle = 'rgba(255,255,255,0.35)'; g.lineWidth = 1; g.strokeRect(cx - R, cy - R, 2 * R, 2 * R);
      g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();
      g.strokeStyle = '#ffffff'; g.lineWidth = 2; g.beginPath(); g.arc(cx + ax * R, cy - ay * R, 7, 0, 7); g.stroke();
      g.fillStyle = '#f07a1a'; g.beginPath(); g.arc(cx + bx * R, cy - by * R, 4.5, 0, 7); g.fill();
      g.fillStyle = 'rgba(255,255,255,0.8)'; g.textAlign = 'center';
      g.fillText(label, cx, 132); g.fillText(lx, cx, 143);
      g.save(); g.translate(cx - R - 9, cy); g.rotate(-Math.PI / 2); g.fillText(ly, 0, 0); g.restore();
    };
    const a = hud.raw || { thr: 0, yaw: 0, pitch: 0, roll: 0 }, b = hud.sent || a;
    stick(72, 'W S / A D', a.yaw, a.thr, b.yaw, b.thr, 'drehen', 'steigen');
    stick(192, 'Pfeiltasten', a.roll, a.pitch, b.roll, b.pitch, 'seitwärts', 'vorwärts');
    // horizon: sky above, ground below, as seen from the aircraft
    const hx = 318, hy = 64, hr = 48;
    g.save(); g.beginPath(); g.arc(hx, hy, hr, 0, 7); g.clip();
    g.translate(hx, hy); g.rotate(-roll); g.translate(0, pitch * deg * 1.6);
    g.fillStyle = '#3f86c9'; g.fillRect(-200, -200, 400, 200); g.fillStyle = '#7a5a3a'; g.fillRect(-200, 0, 400, 200);
    g.strokeStyle = '#ffffff'; g.lineWidth = 1.5; g.beginPath(); g.moveTo(-200, 0); g.lineTo(200, 0); g.stroke();
    g.restore();
    g.strokeStyle = '#ffd24a'; g.lineWidth = 2.5; g.beginPath(); g.moveTo(hx - 26, hy); g.lineTo(hx - 8, hy); g.moveTo(hx + 8, hy); g.lineTo(hx + 26, hy); g.stroke();
    g.fillStyle = '#ffd24a'; g.beginPath(); g.arc(hx, hy, 2.5, 0, 7); g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.5)'; g.lineWidth = 1; g.beginPath(); g.arc(hx, hy, hr, 0, 7); g.stroke();
    g.fillStyle = 'rgba(255,255,255,0.8)'; g.textAlign = 'center'; g.fillText('Horizont', hx, 132);
    // numbers
    const mk = model?.kind, hdg = ((yaw * deg) % 360 + 360) % 360;
    const NAME = { helper: ['Original (Helfer)', '#7fe08a'], own: ['Eigenes Modell', '#7fc8ff'], sim: ['Ersatz (eingebaut)', '#ffb347'] };
    const rows = [
      ['Modell', ...(NAME[mk] || NAME.sim)],
      ['Höhe', (pos.y - gear - floorY).toFixed(1) + ' m'],
      ['Tempo', kmh.toFixed(0) + ' km/h'],
      ['Steigen', (-(s.vd || 0)).toFixed(1) + ' m/s'],
      ['Kurs', hdg.toFixed(0) + '°'],
      ['Rollen / Nicken', (roll * deg).toFixed(1) + '° / ' + (pitch * deg).toFixed(1) + '°'],
      ['Zustand', landed ? 'am Boden' : hud.auto ? 'hebt ab' : limited ? 'Grenze: ' + limited : 'fliegt'],
    ];
    g.textAlign = 'left'; g.font = '12px system-ui, sans-serif';
    rows.forEach(([kk, v, col], i) => {
      const y = 18 + i * 19;
      g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillText(kk, 392, y);
      g.fillStyle = col || '#ffffff'; g.fillText(v, 500, y);
    });
    if (twin) {   // the ghost's column: which model, and the gap to the flown one
      const gr = [
        ['Geist', (NAME[twin.kind] || NAME.sim)[0] + (ghostShow ? '' : ' (aus)'), '#7fc8ff'],
        ['Abstand', gap.pos.toFixed(2) + ' m'],
        ['Neigung Δ', gap.tilt.toFixed(1) + '°'],
        ['Tempo Δ', gap.kmh.toFixed(1) + ' km/h'],
        ['J / K / G', 'holen / tauschen / zeigen', 'rgba(255,255,255,0.55)'],
      ];
      gr.forEach(([kk, v, col], i) => {
        const y = 18 + i * 19;
        g.fillStyle = 'rgba(255,255,255,0.55)'; g.fillText(kk, 628, y);
        g.fillStyle = col || '#ffffff'; g.fillText(v, 700, y);
      });
    }
  }

  // the drone-as-vehicle chase camera (VCAM): behind the smoothed yaw and a little above, looking past the drone
  // along its heading (look-ahead and boom grow with the ground speed, both eased), horizon in frame; the camera
  // stays level (no roll), so the drone's bank shows. Only exponential smoothing with dt: frame-rate independent.
  const vPivot = new THREE.Vector3();
  function vehicleCam(dt) {
    const C = VCAM, sp = Math.hypot(vx, vz);
    view.yaw += wrap(yaw - view.yaw) * (1 - Math.exp(-C.follow * dt));
    const wantAhead = Math.min(C.aheadMax, C.ahead + C.aheadPerMs * sp);
    view.ahead += (wantAhead - view.ahead) * (1 - Math.exp(-C.aheadRate * dt));
    const back = Math.min(C.backMax, C.back + C.backPerMs * sp);
    view.back = view.back === undefined ? back : view.back + (back - view.back) * (1 - Math.exp(-C.aheadRate * dt));
    const fx = Math.sin(view.yaw), fz = -Math.cos(view.yaw);
    eye.set(pos.x - fx * view.back, pos.y + C.up, pos.z - fz * view.back);
    look.set(pos.x + fx * view.ahead, pos.y + C.lookUp, pos.z + fz * view.ahead);
    vPivot.set(pos.x, pos.y + 0.5, pos.z);
    if (boom && view.out === null && view.t >= C.blendIn) boom(eye, look, vPivot, dt);   // buildings: shorter boom
    eye.y = Math.max(eye.y, groundAt(eye.x, eye.z) + C.clear);   // never inside the ground
  }

  function update(dt) {
    hudDraw();
    if (!view && !flying) return;
    // pose
    rig.visible = !asCar && (!!view || flying);
    rig.position.copy(pos);
    rig.rotation.set(pitch, -yaw, -roll, 'YXZ');   // three: forward -Z, pitch > 0 nose up, roll > 0 right side down
    ghostRig.visible = !!twin && flying && ghostShow;
    if (ghostRig.visible) {
      buildGhost();
      const gs = twin.state, gp = toLevel(gs);
      ghostRig.position.set(gp.x, gp.y, gp.z);
      ghostRig.rotation.set(gs.pitch, -gs.yaw, -gs.roll, 'YXZ');
      ghostRig.scale.setScalar(asCar ? 4 : 1);   // body 'car': the car flies; the ghost is a larger quad so it reads
    }
    // rotors: speed from the motor speeds in the air, spinning down on the ground
    const m = model?.state?.m || [0, 0, 0, 0], mAvg = (m[0] + m[1] + m[2] + m[3]) / 4;
    const want = flying && !landed ? 60 * mAvg / 1087 : 0;
    spin += (want - spin) * (1 - Math.exp(-(want > spin ? 6 : 1.5) * dt));
    rotors.forEach((r, i) => {
      const w = spin * (mAvg > 1 ? m[i] / mAvg : 1);
      r.a += r.dir * w * dt; r.hub.rotation.y = r.a;
      r.disc.material.opacity = Math.min(0.35, spin / 60 * 0.35); r.blade.visible = spin < 45;
    });
    // shadow straight below
    const h = Math.max(0, pos.y - gear - floorY), a = SHADOW.opacity * (1 - ease(h / SHADOW.fadeTo));
    shadow.visible = (asCar ? flying : rig.visible) && a > 0.01;
    shMat.uniforms.uOpacity.value = a;
    shBase.set(pos.x, floorY + 0.03, pos.z);
    shadow.scale.setScalar((asCar ? 3.2 : SHADOW.size * SCALE * 0.5 * (avata ? AVATA.span / 0.85 : 1)) * (1 + 0.02 * h));   // the Avata's shadow shrinks with it (SHADOW.size fitted span 0.85)
    // chase camera behind the yaw, blended over the car's camera (set this frame by updateCamera)
    if (!view) return;
    view.t += dt;
    if (view.vehicle) vehicleCam(dt);
    else {
      view.yaw = view.yaw + wrap(yaw - view.yaw) * (1 - Math.exp(-CAM.follow * dt));
      const fx = Math.sin(view.yaw), fz = -Math.cos(view.yaw);
      const C = asCar ? CAM_CAR : CAM;
      eye.set(pos.x - fx * C.back, pos.y + C.up, pos.z - fz * C.back);
      eye.y = Math.max(eye.y, groundAt(eye.x, eye.z) + 1.5);
      look.set(pos.x + fx * C.ahead, pos.y + (asCar ? 1 : 0), pos.z + fz * C.ahead);
    }
    tmpCam.position.copy(eye); tmpCam.up.set(0, 1, 0); tmpCam.lookAt(look);
    const bIn = view.vehicle ? VCAM.blendIn : CAM.blendIn, bOut = view.vehicle ? VCAM.blendOut : CAM.blendOut;
    let kb;
    if (view.out !== null) { view.out += dt; kb = 1 - ease(view.out / bOut); if (view.out >= bOut) { view = null; rig.visible = false; shadow.visible = false; return; } }
    else kb = ease(view.t / bIn);
    // the drone as the vehicle, easing in: from the pose frozen at launch (the car camera is not updated meanwhile)
    if (view.vehicle && view.out === null) { camFrom.copy(view.p0); qFrom.copy(view.q0); }
    // the car's camera is set once per physics step, this runs once per frame: on a frame without a step the
    // camera still holds our own blended pose from the last frame -> keep blending from the car's pose seen last
    else if (!(camera.position.equals(camOut) && camera.quaternion.equals(qOut))) { camFrom.copy(camera.position); qFrom.copy(camera.quaternion); }
    camera.position.lerpVectors(camFrom, eye, kb);
    camera.quaternion.slerpQuaternions(qFrom, tmpCam.quaternion, kb);
    camOut.copy(camera.position); qOut.copy(camera.quaternion);
    camera.updateMatrixWorld();
  }
  function draw(renderer, cam) {
    if (!rig.visible && !shadow.visible && !ghostRig.visible) return;
    shOff.copy(cam.position).sub(shBase);
    shadow.position.copy(shBase).addScaledVector(shOff, Math.min(SHADOW.bias, 0.5 * shOff.length()) / (shOff.length() || 1));
    const ac = renderer.autoClear; renderer.autoClear = false;
    renderer.render(scene, cam);
    renderer.autoClear = ac;
  }

  // ---- keys: Q launches / ends; the flight keys only while flying (capture: before the game's own handlers) ----
  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'KeyQ' && !asVeh) { if (!e.repeat && !paused()) { if (flying) end(); else launch(); } return; }   // the drone as the vehicle: Q is a flight key (forward), below
    if (!flying || paused()) return;
    if (e.code === 'KeyT' && !e.repeat) { hud.on = !hud.on; try { localStorage.setItem('berlinDrive.droneHud', hud.on ? '1' : '0'); } catch { /* no storage */ } }
    if (twin && !e.repeat) {   // the ghost's keys (only while one exists)
      if (e.code === GHOST.keySnap) snapGhost();
      else if (e.code === GHOST.keySwap) swapModels();
      else if (e.code === GHOST.keyShow) ghostShow = !ghostShow;
    }
    if (DRONE_KEYS.has(e.code) || (asVeh && VEH_KEYS.has(e.code))) { held.add(e.code); e.preventDefault(); }
    if (!PASS.has(e.code)) e.stopPropagation();   // no car one-shot (R, B, U, V, Space ...), no E / G while flying
  }, true);
  addEventListener('keyup', (e) => { held.delete(e.code); }, true);
  addEventListener('blur', () => held.clear());

  // lockstep run for tests / the helper comparison: steps = [{ n, thr, roll, pitch, yaw }, ...];
  // the game's own drone stepping waits meanwhile; returns one sample per game step
  async function script(steps) {
    if (!flying) return null;
    scripted = true;
    const trace = [];
    try {
      for (const sg of steps) {
        override = { thr: sg.thr || 0, roll: sg.roll || 0, pitch: sg.pitch || 0, yaw: sg.yaw || 0 };
        for (let i = 0; i < (sg.n | 0); i++) {
          await model.settled();
          stepNow(1 / 60);
          await model.settled();
          sync();
          const s = model.state;
          trace.push({ n: s.n, e: s.e, d: s.d, vn: s.vn, ve: s.ve, vd: s.vd, roll: s.roll, pitch: s.pitch, yaw: s.yaw, landed: !!s.landed, tick: s.tick ?? null,
                       x: pos.x, y: pos.y, z: pos.z });
        }
      }
    } finally { override = null; scripted = false; }
    return trace;
  }

  return {
    step, update, draw, scene, rig, launch, end, canLaunch: (atCar = false) => !!canLaunch(atCar),
    get flying() { return flying; }, get landed() { return landed; }, get viewing() { return !!view; },
    // the drone as the vehicle (launch({ vehicle: true })); ownsCamera: its camera is the one camera (the car's may rest)
    get asVehicle() { return asVeh && flying; }, get ownsCamera() { return !!view && !!view.vehicle && view.out === null; },
    get floorY() { return floorY; }, vcam: VCAM,
    get position() { return pos.clone(); }, get heading() { return yaw; }, get kmh() { return kmh; },
    get velocity() { return { x: vx, z: vz }; },
    // body 'car': where index.html draws the car while it flies (null otherwise)
    get carPose() { return asCar && flying ? { x: pos.x, y: pos.y, z: pos.z, pitch, yaw, roll } : null; },
    get body() { return asCar ? 'car' : 'quad'; },
    useBody(name) { if (flying) return this.body; asCar = name !== 'quad'; gear = asCar ? 0 : GEAR; return this.body; },   // tests fly the quad
    state() {
      const s = model?.state;
      return { flying, landed, x: pos.x, y: pos.y, z: pos.z, heading: yaw, roll, pitch, kmh, floorY, floorSrc, limited,
               above: pos.y - groundAt(pos.x, pos.z), model: model ? model.kind : kind,
               n: s?.n ?? 0, e: s?.e ?? 0, d: s?.d ?? 0, vn: s?.vn ?? 0, ve: s?.ve ?? 0, vd: s?.vd ?? 0, origin: { x0, y0, z0 } };
    },
    // back-end: 'sim' (built-in stand-in), 'own' (our own model) or 'helper' (local flight helper); in flight the
    // new one starts from the current state (our own model: full state; the others: the pose)
    useModel(name) {
      kind = kindOf(name);
      const old = model; model = makeModel();
      if (flying && old) { syncTo(model, old); sync(); }
      old?.close();
      if (twin) { syncTo(twin, model); measureGap(); }
      return kind;
    },
    // the ghost's model: 'own' | 'sim' | 'helper' | null (none); in flight it starts on the flown model's state
    useShadow(name) {
      const old = twin; shadowKind = name ? kindOf(name) : null; twin = null; old?.close();
      if (shadowKind && flying) { twin = makeModel(shadowKind); syncTo(twin, model); }
      measureGap();
      return shadowKind;
    },
    get twin() { return twin; },
    // the ghost as seen: pose in the level frame and the gap to the flown model (null without a ghost)
    get ghost() {
      if (!twin) return null;
      const gs = twin.state, p = toLevel(gs);
      return { kind: twin.kind, shown: ghostShow, x: p.x, y: p.y, z: p.z, heading: gs.yaw, roll: gs.roll, pitch: gs.pitch,
               landed: !!gs.landed, gap: { ...gap }, visible: ghostRig.visible };
    },
    snapGhost, swapModels, showGhost(on) { ghostShow = !!on; return ghostShow; },
    get model() { return model; },
    setInput(v) { override = v ? { ...v } : null; },   // test hook: overrides keys and pad while set
    setAutoLift(on) { autoLift = !!on; },             // tests: no lift-off by itself after launch
    setPad(v) { padIn = v ? { ...v } : null; },        // js/gamepad.js 'drone' mode
    get pad() { return padIn && { ...padIn }; },
    script, noFly, limits: LIMITS, cam: CAM, shadow: SHADOW,
  };
}
