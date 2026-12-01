// Flight model for the drone (js/drone.js): one interface, three back-ends.
//
//   import { createSimModel, createOwnModel, createHelperModel } from './js/dronemodel.js';
//   const m = createSimModel();                      // built-in stand-in (default, tests)
//   const m = createOwnModel(params = OWN);          // our own quadcopter model, fitted to recordings (below; ?dronemodel=own)
//   m.resetFull({ n, e, d, vn, ve, vd, roll, pitch, yaw, p, q, r, m })   // own model only: full state injection
//   const m = createHelperModel({ url });            // local flight helper over a WebSocket (?dronemodel=helper)
//   m.reset({ n, e, d, yaw }, hold)                  // pose; hold = start landed (pinned until thr > 0.2)
//   m.step({ thr, roll, pitch, yaw, mode }, nTicks, floor)   // advance nTicks of 1/400 s; floor = NED d of surface + gear (or null)
//   m.state                                          // latest: { n, e, d, vn, ve, vd, roll, pitch, yaw, m: [4], landed }
//   m.settled()                                      // Promise: resolves when no request is outstanding (stand-in: at once)
//   m.close()
//
// Units are the model's own: NED metres (n north, e east, d down), m/s, radians; yaw is a compass
// bearing (clockwise seen from above); roll > 0 = right side down, pitch > 0 = nose up. Sticks are
// -1..1: thr > 0 climbs (neutral holds the height), roll > 0 right, pitch > 0 forward, yaw > 0
// clockwise. mode 0 = hover / position hold (the only mode so far): sticks command velocities, a
// released stick brakes to a stop. Ground rule (both back-ends): at d >= floor the drone is pinned
// there and reports landed until thr > 0.2.
//
// The stand-in is synchronous and deterministic: per tick a velocity command with a first-order
// lag (TAU_V), the acceleration itself lags (TAU_A) and the tilt follows from the acceleration;
// tuned (2026-11-23) against the helper: a 0.1 roll stick gives 2.7 deg of bank after 1 s and
// 0.72 m sideways after 2 s (helper 2.6 deg / 0.61 m); full stick about 25 deg (helper 34),
// climb 3.2 m/s at thr 0.5 and 8 m/s at full stick, sink 2 m/s at -0.5, yaw ~100 deg/s.
//
// The helper back-end never blocks the game loop: step() sends a request and returns; the newest
// reply wins (about one game step of latency); replies older than the last reset are dropped;
// at most two step requests are unanswered at a time, further ticks are owed (up to 14) and go
// out with the next request. On a socket error or close it falls back to the stand-in, seeded
// from the last state, with only a console.warn (quiet game).

const TICK = 1 / 400;
const G = 9.81;
// stand-in tuning (see the header)
export const SIM = {
  vh: 22,          // m/s horizontal velocity command at full stick (reached after ~10 s)
  tauV: 4,         // s velocity lag
  tauA: 0.35,      // s acceleration (attitude) lag
  maxTilt: 0.62,   // rad (about 35 deg)
  vUp: 8, vDown: 5, vPow: 1.32, tauZ: 0.35,   // climb / sink rate at full stick, stick curve, lag
  yawRate: 1.75, yawPow: 1.7, tauR: 0.15,     // rad/s at full stick (about 100 deg/s), stick curve, lag
  m0: 1087,        // rotor speed in hover (the visual)
  release: 0.2,    // thr above this lifts off the ground
};

const wrap = (a) => { a = (a + Math.PI) % (2 * Math.PI); if (a < 0) a += 2 * Math.PI; return a - Math.PI; };
const curve = (x, p) => Math.sign(x) * Math.min(1, Math.abs(x)) ** p;
const clamp1 = (x) => Math.max(-1, Math.min(1, +x || 0));

function blank() {
  return { n: 0, e: 0, d: 0, vn: 0, ve: 0, vd: 0, roll: 0, pitch: 0, yaw: 0, p: 0, q: 0, r: 0, m: [0, 0, 0, 0], landed: false };
}

export function createSimModel(seed = null) {
  const s = blank();
  let an = 0, ae = 0, aUp = 0, r = 0, pin = null;
  function setMotors(idle) {
    if (idle) { s.m = [0, 0, 0, 0]; return; }
    const tilt = Math.hypot(an, ae) / G, k = Math.sqrt(Math.sqrt(1 + tilt * tilt) * Math.max(0.3, 1 + aUp / G));
    const dy = Math.max(-60, Math.min(60, r * 40));   // yaw: one diagonal pair faster
    s.m = [SIM.m0 * k + dy, SIM.m0 * k - dy, SIM.m0 * k + dy, SIM.m0 * k - dy];
  }
  function reset(pose, hold = false) {
    Object.assign(s, blank(), { n: +pose.n || 0, e: +pose.e || 0, d: +pose.d || 0, yaw: wrap(+pose.yaw || 0) });
    an = ae = aUp = r = 0;
    pin = hold ? { n: s.n, e: s.e, d: s.d } : null;
    s.landed = !!hold;
    setMotors(s.landed);
  }
  function step(input, nTicks, floor = null) {
    const thr = clamp1(input?.thr), roll = clamp1(input?.roll), pitch = clamp1(input?.pitch), ys = clamp1(input?.yaw);
    if (pin && thr > SIM.release) { pin = null; s.landed = false; }
    if (pin && floor !== null && Number.isFinite(floor)) pin.d = floor;   // the ground under the pinned drone moved
    const n = Math.max(0, nTicks | 0);
    if (pin) {
      Object.assign(s, { n: pin.n, e: pin.e, d: pin.d, vn: 0, ve: 0, vd: 0, roll: 0, pitch: 0, p: 0, q: 0, r: 0 });
      an = ae = aUp = r = 0; setMotors(true);
      return s;
    }
    const aMax = G * Math.tan(SIM.maxTilt);
    for (let i = 0; i < n; i++) {
      const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      const vf = SIM.vh * pitch, vr = SIM.vh * roll;                     // body-frame velocity command
      const vnC = vf * c - vr * sn, veC = vf * sn + vr * c;
      let acn = (vnC - s.vn) / SIM.tauV, ace = (veC - s.ve) / SIM.tauV;
      const am = Math.hypot(acn, ace);
      if (am > aMax) { acn *= aMax / am; ace *= aMax / am; }
      an += (acn - an) * TICK / SIM.tauA; ae += (ace - ae) * TICK / SIM.tauA;
      s.vn += an * TICK; s.ve += ae * TICK; s.n += s.vn * TICK; s.e += s.ve * TICK;
      const vdC = thr > 0 ? -SIM.vUp * curve(thr, SIM.vPow) : -SIM.vDown * curve(thr, SIM.vPow);
      const dvd = (vdC - s.vd) * TICK / SIM.tauZ;
      s.vd += dvd; s.d += s.vd * TICK; aUp = -dvd / TICK;
      const rC = SIM.yawRate * curve(ys, SIM.yawPow);
      r += (rC - r) * TICK / SIM.tauR; s.yaw = wrap(s.yaw + r * TICK);
    }
    // tilt from the acceleration in the body frame (forward accel = nose down)
    const c = Math.cos(s.yaw), sn = Math.sin(s.yaw), aF = an * c + ae * sn, aR = -an * sn + ae * c;
    s.pitch = -Math.atan(aF / G); s.roll = Math.atan(aR / G); s.r = r;
    setMotors(false);
    if (floor !== null && Number.isFinite(floor) && s.d >= floor && s.vd >= 0) {   // touched down (checked once per batch, as the helper)
      pin = { n: s.n, e: s.e, d: floor }; s.landed = true;
      Object.assign(s, { d: floor, vn: 0, ve: 0, vd: 0, roll: 0, pitch: 0, r: 0 });
      an = ae = aUp = r = 0; setMotors(true);
    }
    return s;
  }
  if (seed) {   // fallback from the helper: continue from its last state (velocities kept, landed kept)
    reset(seed, !!seed.landed);
    if (!seed.landed) Object.assign(s, { vn: +seed.vn || 0, ve: +seed.ve || 0, vd: +seed.vd || 0 });
  }
  return { kind: 'sim', reset, step, get state() { return s; }, settled: () => Promise.resolve(), close() {} };
}

// ---------------------------------------------------------------------------------------------
// Our own flight model: a quadcopter in hover (self-levelling, velocity-commanding) mode. Our own code,
// built from a written description of the reference model's hover-mode mechanisms and checked tick by
// tick against recorded complete states (tools/drone_bench.mjs --onetick). One tick (1/400 s), in the
// reference's order:
//   A sticks:     roll / pitch x rpScale, first-order filters in float32 (state x = u + c x')
//   B commands:   expo tables -> stick tilt -> speed table -> velocity command in the HEADING frame
//                 (x forward, y right); climb rate; yaw rate; turn feed-forward from the previous tick's
//                 forward speed; gain doubling while every command is zero
//   C plant:      motor % = lag output of the previous tick's state; rotor speed and thrust tables;
//                 acceleration = attitude x (stored body force + thrust) / mass; rates from thrust
//                 differences, rotor drag and rotor inertia; explicit Euler (quaternion kept unnormalised,
//                 the normalised one is reported); new body force = drag + gravity in body axes
//   D velocity:   80 Hz pre-filter -> 1.59 s reference -> slew -> PI (Kp branch; the 2 Kp branch is kept as
//                 state only) -> lead -> per-axis clamp x factor; + speed feed-forward + turn feed-forward
//   E tilt:       acceleration -> tilt rotation vector per axis, atan(a / g) (heading frame, 60 deg limit)
//   F attitude:   target = torsion(current heading) * tilt; body-frame error, swing (tilt) / twist (torsion);
//                 tilt -> lead -> vector limit; torsion -> lead -> clamp; + world-vertical yaw rate
//   G rates:      p, q: PI -> lead -> vector limit; r: PI -> lead -> clamp (its integrator = heading memory)
//   H vertical:   climb error -> lead -> clamp: acceleration command; acceleration error PI on the
//                 collective -> lead -> clamp; / cos(actual tilt, at most 45 deg); 2.5 .. 100 %
//   I mixer:      angular acceleration x inertia -> % ; roll/pitch vector limit, yaw clamp; X mixer 0..100 %
//   J update:     integrators, filter memories and the motor lag state advance at the end of the tick
// Frames: NED world; body x forward, y right, z down. Heading = torsion angle about the world vertical.
// expo tables (x = 0, 1/6 ... 1, linear in between): nodes are powers, (1/2)^k = 0.4 (roll, pitch, throttle) and
// (1/2)^k = 0.3 (yaw); measured on the recorded commands
const EXPO_HV = [0, 1, 2, 3, 4, 5, 6].map((i) => (i / 6) ** Math.log2(2.5));
const EXPO_YAW = [0, 1, 2, 3, 4, 5, 6].map((i) => (i / 6) ** (Math.log(0.3) / Math.log(0.5)));
const TILT_SPEED = [[0, 0], [10, 8.77], [15, 11.44], [20, 14.89], [60, 45]];   // stick tilt (deg) -> speed (m/s)
const MOT_PCT = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
const MOT_SPEED = [0, 642.1, 949.7, 1139.3, 1319.5, 1542.4, 1733.7, 1895.3, 2045.8, 2184.4, 2320];   // rad/s
const MOT_THRUST = [0, 1.31488, 2.18704, 3.22832, 4.40464, 5.99584, 7.62368, 9.12848, 10.6502, 12.0184, 13.6312];   // N
const MIX = [[-Math.SQRT1_2, Math.SQRT1_2, 1], [Math.SQRT1_2, Math.SQRT1_2, -1], [Math.SQRT1_2, -Math.SQRT1_2, 1], [-Math.SQRT1_2, -Math.SQRT1_2, -1]];   // roll, pitch, yaw per motor
const SPIN = [1, -1, 1, -1];
const f32 = Math.fround;
// the same in float32 (the stick-side code runs in single precision)
const expo7f = (t, x) => {
  const a = f32(f32(Math.min(1, Math.abs(x))) * 6), i = Math.min(5, Math.floor(a));
  const lo = f32(t[i]), hi = f32(t[i + 1]);
  return Math.sign(x) * f32(lo + f32(f32(hi - lo) * f32(a - i)));
};
const expo7 = (t, x) => {
  const a = Math.min(1, Math.abs(x)) * 6, i = Math.min(5, Math.floor(a));
  return Math.sign(x) * (t[i] + (t[i + 1] - t[i]) * (a - i));
};
const interp = (xs, ys, x) => {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) if (x <= xs[i]) return ys[i - 1] + (ys[i] - ys[i - 1]) * (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
  return ys[ys.length - 1];
};
// speed feed-forward table: tilt nodes every 5 deg up to 80, at the speed whose drag (linear up to 15 m/s,
// quadratic to 30, cubic above) the tilt holds; the tilt is interpolated linearly in degrees (measured on the recordings)
const FF_DEG = Array.from({ length: 17 }, (_, i) => 5 * i);
const ffSpeed = (deg, kd, mg) => {   // inverse of the piecewise drag: speed at which drag = m g tan(deg)
  const F = mg * Math.tan(deg * Math.PI / 180);
  if (F <= kd * 15) return F / kd;
  if (F <= kd * 30 * 30 / 15) return Math.sqrt(F * 15 / kd);
  return Math.cbrt(F * 450 / kd);
};
const ffTilt = (v, kd, mg) => interp(FF_DEG.map((d) => ffSpeed(d, kd, mg)), FF_DEG, v) * Math.PI / 180;
const tiltSpeed = (deg) => interp(TILT_SPEED.map((p) => p[0]), TILT_SPEED.map((p) => p[1]), deg);
const pctForThrust = (T) => interp(MOT_THRUST, MOT_PCT, T);
// Tustin first-order lead (1 + s/wz) / (1 + s/wp) in direct form II: w = u - a w', y = b0 w + b1 w'
function leadCoef(zHz, pHz) {
  const K = 2 / TICK, wz = 2 * Math.PI * zHz, wp = 2 * Math.PI * pHz, a0 = K / wp + 1;
  return { b0: (K / wz + 1) / a0, b1: (1 - K / wz) / a0, a: (1 - K / wp) / a0 };
}

// OWN: described mechanism constants; the values marked (rec) were measured exactly on the recorded states.
export const OWN = {
  // A sticks
  rpScale: 0.8,
  rollC: 0.554309070110321,    // (rec) float32 roll filter coefficient
  rollB0: 0.48842236284279184, rollB1: 0.04273143981762013,   // (rec) output coefficients (float32)
  pitchC: 0.5095254182815552,  // (rec) float32 pitch filter coefficient
  pitchB0: 1 - 0.5095254182815552, pitchB1: 0,              // (rec) output = (1 - c) x
  // B commands
  stickTilt: 0.349,    // rad stick tilt at full (expo) deflection, also the vector limit
  vUp: 8, vDown: 5,    // m/s climb / sink rate at full stick
  yawRate: 1.745329,   // (rec) rad/s yaw-rate command at full stick
  f32cmd: 1,           // (rec) climb and yaw commands computed in float32
  cmdEps: 5e-16,       // m/s: a horizontal command below this counts as zero
  kTurn: 0.3,          // turn feed-forward: sideways acceleration = kTurn * forward speed (previous tick) * yaw-rate command
  brakeMul: 2,         // gain factor while the horizontal command is zero
  // C plant
  motB: 1 - Math.exp(-TICK / 0.008),   // motor lag (tau 8 ms): % = motB * state', state = mix + (1 - motB) * state'
  mass: 1.2, g: 9.81,
  drag: 0.24,          // N/(m/s) linear drag up to 15 m/s (quadratic above, cubic above 30)
  angP: 31.65472379040751,   // (rec) roll acceleration per N of thrust difference (arm / Ixx)
  angQ: 19.84645962768394,   // (rec) pitch, per N (arm / Iyy)
  angRT: 35.44960377977652,  // (rec) yaw, per N of signed thrust (1/18 / Izz)
  angRJ: 0.003070507666685913,   // (rec) yaw, per unit change of signed 400 Omega (J / Izz)
  // D velocity loop
  lp80A: 0.1583844403, lp80B: 0.4208077798,        // 80 Hz pre-warped Tustin low-pass
  refA: 0.9984304361, refB: 0.0007847819585,       // 1.59 s reference low-pass
  refSlew: 0.025,      // m/s per tick
  kP: 2.7, kIz: 0.05,  // Kp; integrator dI/dt = 2 pi kIz * P
  iMax: 9.81 * Math.tan(35 * Math.PI / 180),        // (rec) velocity integrator clamp = g tan 35 deg
  leadZ: 2.5, leadP: 5,
  accClampX: 9.81 * Math.tan(48 * Math.PI / 180), accX: 0.5,   // (rec) clamps = g tan 48 / 36 deg
  accClampY: 9.81 * Math.tan(36 * Math.PI / 180), accY: 0.6,
  kFF: 0.24,           // N/(m/s): the speed feed-forward holds the commanded speed against this drag
  // E tilt
  tiltMax: 1.047,
  // F attitude
  kTilt: 8, tiltLeadZ: 7.7, tiltLeadP: 14.63, tiltRateMax: 7.854,
  kTors: 10, torsLeadZ: 6, torsLeadP: 12, torsRateMax: 6.109,
  // G rates
  kRate: 57, rateIz: 10, rateLeadZ: 2.5, rateLeadP: 200, pqIntMax: 8726.6, pqOutMax: 20944,
  kRateY: 19, yawIz: 0.03, yawIntMax: 26.18, yawLeadZ: 0.96, yawLeadP: 1.6, yawOutMax: 104.72,
  // H vertical
  kZ: 5, zLeadZ: 1.5, zLeadP: 15, azMax: 8,
  kAz: 0.6, azIz: 6, collIntMax: 80, collLeadZ: 1, collLeadP: 4, tiltCos: Math.PI / 4, collMin: 2.5,
  // I allocation
  // (rec) % per rad/s^2 into the mixer (= inertia / arm x %/N x 0.5 for roll / pitch, inertia x 18 x %/N x 0.25 for yaw)
  mixR: 0.05062638072 / Math.SQRT1_2, mixP: 0.08074810998 / Math.SQRT1_2, mixY: 0.04520682663,
  limRP: 90, limY: 50,
  // ground rule
  release: 0.2,
};

// state fields in the recorded traces, and where they live in our state (tools/drone_bench.mjs resetExact / --onetick)
export const STATE_FIELDS = ['pl_n', 'pl_e', 'pl_d', 'pl_vn', 'pl_ve', 'pl_vd', 'pl_qw', 'pl_qx', 'pl_qy', 'pl_qz', 'pl_p', 'pl_q', 'pl_r',
  'pl_fbx', 'pl_fby', 'pl_fbz', 'mot_lag0', 'mot_lag1', 'mot_lag2', 'mot_lag3', 'rotor_w400_0', 'rotor_w400_1', 'rotor_w400_2', 'rotor_w400_3',
  'vcmd_lp_x', 'vref_lp_x', 'vcmd_lp_y', 'vref_lp_y', 'vref_slew_x', 'vref_slew_y', 'vint_x_raw', 'vlead_x', 'vint2_x', 'vlead2_x',
  'vint_y_raw', 'vlead_y', 'vint2_y', 'vlead2_y', 'pint_p', 'pint_q', 'tilt_int_x', 'tilt_int_y', 'tilt_lead_x', 'tilt_lead_y',
  'plead_p', 'plead_q', 'tors_int', 'tors_lead', 'yaw_int_raw', 'r_lead', 'vz_int', 'vz_lead', 'coll_int_raw', 'coll_lead',
  'stick_roll_state', 'stick_pitch_state', 'vh_x_prev'];

export function createOwnModel(params = OWN) {
  const P = { ...OWN, ...params };
  const dt = TICK;
  const s = blank();
  const L = { v: leadCoef(P.leadZ, P.leadP), t: leadCoef(P.tiltLeadZ, P.tiltLeadP), o: leadCoef(P.torsLeadZ, P.torsLeadP),
              pq: leadCoef(P.rateLeadZ, P.rateLeadP), r: leadCoef(P.yawLeadZ, P.yawLeadP), z: leadCoef(P.zLeadZ, P.zLeadP),
              c: leadCoef(P.collLeadZ, P.collLeadP) };
  const fR = [f32(P.rollC), f32(P.rollB0), f32(P.rollB1)], fP = [f32(P.pitchC), f32(P.pitchB0), f32(P.pitchB1)];
  const X = {};   // complete state, named as in the traces
  for (const k of STATE_FIELDS) X[k] = 0;
  X.pl_qw = 1;
  const sig = {};
  let pin = null;

  const R = (w, x, y, z) => [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x), 2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)];
  const qmul = (a, b) => [a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3], a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1], a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0]];
  const dragF = (v) => (v <= 15 ? P.drag * v : v <= 30 ? P.drag * v * v / 15 : P.drag * v * v * v / 450);
  const bodyForce = (qn, vn, ve, vd) => {   // R(q)^T (D(v) + m g z)
    const M = R(...qn), sp = Math.hypot(vn, ve, vd), f = sp > 0 ? dragF(sp) / sp : 0;
    const fn = -f * vn, fe = -f * ve, fd = -f * vd + P.mass * P.g;
    return [M[0] * fn + M[3] * fe + M[6] * fd, M[1] * fn + M[4] * fe + M[7] * fd, M[2] * fn + M[5] * fe + M[8] * fd];
  };
  function report(qn, a) {
    // the reported state is the plant state BEFORE this tick's advance (as the reference's outputs)
    s.roll = Math.atan2(2 * (qn[0] * qn[1] + qn[2] * qn[3]), 1 - 2 * (qn[1] * qn[1] + qn[2] * qn[2]));
    s.pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (qn[0] * qn[2] - qn[3] * qn[1]))));
    s.yaw = Math.atan2(2 * (qn[0] * qn[3] + qn[1] * qn[2]), 1 - 2 * (qn[2] * qn[2] + qn[3] * qn[3]));
    s.q4 = qn; s.acc = a;
  }

  // one tick; returns nothing, updates X, s (reported = state at the start of the tick), sig
  // over (bench diagnostic only): { cvx, cvy } replaces the horizontal velocity command (heading frame)
  function tick(thr, roll, pitch, ys, over = null) {
    // A sticks (float32)
    const ur = f32(Math.max(-1, Math.min(1, f32(P.rpScale * roll)))), up = f32(Math.max(-1, Math.min(1, f32(P.rpScale * pitch))));
    const xr = f32(ur + f32(fR[0] * X.stick_roll_state)), xp = f32(up + f32(fP[0] * X.stick_pitch_state));
    const yr = f32(f32(fR[1] * xr) + f32(fR[2] * X.stick_roll_state)), yp = f32(f32(fP[1] * xp) + f32(fP[2] * X.stick_pitch_state));
    // B commands
    let tR = expo7(EXPO_HV, yr) * P.stickTilt, tP = expo7(EXPO_HV, yp) * P.stickTilt;
    const tm = Math.hypot(tR, tP);
    if (tm > P.stickTilt) { tR *= P.stickTilt / tm; tP *= P.stickTilt / tm; }
    const spdC = tiltSpeed(Math.min(tm, P.stickTilt) * 180 / Math.PI);
    let cvx = tm > 0 ? spdC * tP / tm : 0, cvy = tm > 0 ? spdC * tR / tm : 0;
    if (Math.hypot(cvx, cvy) < P.cmdEps) { cvx = 0; cvy = 0; }
    const et = P.f32cmd ? expo7f(EXPO_HV, thr) : expo7(EXPO_HV, thr);
    const cvd = P.f32cmd ? -f32(et >= 0 ? f32(P.vUp) * et : f32(P.vDown) * et) : -(et >= 0 ? P.vUp * et : P.vDown * et);
    const cr = P.f32cmd ? f32(f32(P.yawRate) * expo7f(EXPO_YAW, ys)) : P.yawRate * expo7(EXPO_YAW, ys);
    const ffTurn = P.kTurn * X.vh_x_prev * cr;
    const mul = cvx === 0 && cvy === 0 ? P.brakeMul : 1;   // horizontal command only (measured: climb and yaw do not count)
    if (over && (cvx !== 0 || cvy !== 0)) { cvx = over.cvx; cvy = over.cvy; }
    // C plant: motors (lag output of the previous state), forces, explicit Euler
    const pct = [0, 1, 2, 3].map((i) => P.motB * X['mot_lag' + i]);
    const Om = pct.map((p) => interp(MOT_PCT, MOT_SPEED, p)), T = pct.map((p) => interp(MOT_PCT, MOT_THRUST, p));
    const w400 = Om.map((o) => 400 * o);
    const nq = Math.hypot(X.pl_qw, X.pl_qx, X.pl_qy, X.pl_qz), qn = [X.pl_qw / nq, X.pl_qx / nq, X.pl_qy / nq, X.pl_qz / nq];
    const M = R(...qn), sumT = T[0] + T[1] + T[2] + T[3];
    const bx = X.pl_fbx, by = X.pl_fby, bz = X.pl_fbz - sumT;
    const an = (M[0] * bx + M[1] * by + M[2] * bz) / P.mass, ae = (M[3] * bx + M[4] * by + M[5] * bz) / P.mass, ad = (M[6] * bx + M[7] * by + M[8] * bz) / P.mass;
    const y = { n: X.pl_n, e: X.pl_e, d: X.pl_d, vn: X.pl_vn, ve: X.pl_ve, vd: X.pl_vd, p: X.pl_p, q: X.pl_q, r: X.pl_r };
    const fbNew = bodyForce(qn, y.vn, y.ve, y.vd);
    const dqd = qmul(qn, [0, y.p, y.q, y.r]);
    const dp = P.angP * (-T[0] + T[1] + T[2] - T[3]), dqr = P.angQ * (T[0] + T[1] - T[2] - T[3]);
    let dr = 0;
    for (let i = 0; i < 4; i++) dr += SPIN[i] * (P.angRT * T[i] + P.angRJ * (w400[i] - X['rotor_w400_' + i]));
    const nx = {   // plant state after this tick
      pl_n: y.n + y.vn * dt, pl_e: y.e + y.ve * dt, pl_d: y.d + y.vd * dt,
      pl_vn: y.vn + an * dt, pl_ve: y.ve + ae * dt, pl_vd: y.vd + ad * dt,
      pl_qw: X.pl_qw + 0.5 * dqd[0] * dt, pl_qx: X.pl_qx + 0.5 * dqd[1] * dt, pl_qy: X.pl_qy + 0.5 * dqd[2] * dt, pl_qz: X.pl_qz + 0.5 * dqd[3] * dt,
      pl_p: y.p + dp * dt, pl_q: y.q + dqr * dt, pl_r: y.r + dr * dt,
      pl_fbx: fbNew[0], pl_fby: fbNew[1], pl_fbz: fbNew[2],
    };
    // D velocity loop (heading frame from the reported attitude)
    const psi = 2 * Math.atan2(qn[3], qn[0]), cps = Math.cos(psi), sps = Math.sin(psi);
    const vx = y.vn * cps + y.ve * sps, vy = -y.vn * sps + y.ve * cps;
    const lxS = cvx + P.lp80A * X.vcmd_lp_x, lyS = cvy + P.lp80A * X.vcmd_lp_y;
    const fcx = P.lp80B * (lxS + X.vcmd_lp_x), fcy = P.lp80B * (lyS + X.vcmd_lp_y);
    const rxS = fcx + P.refA * X.vref_lp_x, ryS = fcy + P.refA * X.vref_lp_y;
    const rfx = P.refB * (rxS + X.vref_lp_x), rfy = P.refB * (ryS + X.vref_lp_y);
    const srx = X.vref_slew_x + Math.max(-P.refSlew, Math.min(P.refSlew, rfx - X.vref_slew_x));
    const sry = X.vref_slew_y + Math.max(-P.refSlew, Math.min(P.refSlew, rfy - X.vref_slew_y));
    const ex = srx - vx, ey = sry - vy;
    const kp = P.kP * mul;
    const Px = kp * ex, Py = kp * ey, P2x = 2 * kp * ex, P2y = 2 * kp * ey;
    const wvx = Px + X.vint_x_raw - L.v.a * X.vlead_x, wvy = Py + X.vint_y_raw - L.v.a * X.vlead_y;
    const lx = L.v.b0 * wvx + L.v.b1 * X.vlead_x, ly = L.v.b0 * wvy + L.v.b1 * X.vlead_y;
    const w2x = P2x + X.vint2_x - L.v.a * X.vlead2_x, w2y = P2y + X.vint2_y - L.v.a * X.vlead2_y;
    const lax = P.accX * Math.max(-P.accClampX, Math.min(P.accClampX, lx));
    const lay = P.accY * Math.max(-P.accClampY, Math.min(P.accClampY, ly));
    const fcm = Math.hypot(fcx, fcy), thFF = fcm > 0 ? ffTilt(fcm, P.kFF, P.mass * P.g) : 0, aFF = P.g * Math.tan(thFF);
    const ax = lax + (fcm > 0 ? aFF * fcx / fcm : 0), ay = lay + (fcm > 0 ? aFF * fcy / fcm : 0) + ffTurn;
    // E tilt command
    // per axis (measured on the recordings): roll = atan(a_y / g), pitch = -atan(a_x / g); then the 60 deg vector limit
    let tcx = Math.atan(ay / P.g), tcy = -Math.atan(ax / P.g);
    const tcm = Math.hypot(tcx, tcy);
    if (tcm > P.tiltMax) { tcx *= P.tiltMax / tcm; tcy *= P.tiltMax / tcm; }
    // F attitude
    const tl = Math.hypot(tcx, tcy), sh = tl > 0 ? Math.sin(tl / 2) / tl : 0.5;
    const qt = qmul([Math.cos(psi / 2), 0, 0, Math.sin(psi / 2)], [Math.cos(tl / 2), sh * tcx, sh * tcy, 0]);
    let e = qmul([qn[0], -qn[1], -qn[2], -qn[3]], qt);
    if (e[0] < 0) e = e.map((v) => -v);
    const tn = Math.hypot(e[0], e[3]) || 1, tw = [e[0] / tn, 0, 0, e[3] / tn];
    const sw = qmul(e, [tw[0], 0, 0, -tw[3]]);
    const sa = 2 * Math.acos(Math.max(-1, Math.min(1, sw[0]))), ss = Math.sin(sa / 2);
    const tex = ss > 0 ? sa * sw[1] / ss : 2 * sw[1], tey = ss > 0 ? sa * sw[2] / ss : 2 * sw[2];
    const tors = 2 * Math.atan2(tw[3], tw[0]);
    const wtx = P.kTilt * tex + X.tilt_int_x - L.t.a * X.tilt_lead_x, wty = P.kTilt * tey + X.tilt_int_y - L.t.a * X.tilt_lead_y;
    let rtx = L.t.b0 * wtx + L.t.b1 * X.tilt_lead_x, rty = L.t.b0 * wty + L.t.b1 * X.tilt_lead_y;
    const rtm = Math.hypot(rtx, rty);
    if (rtm > P.tiltRateMax) { rtx *= P.tiltRateMax / rtm; rty *= P.tiltRateMax / rtm; }
    const wto = P.kTors * tors + X.tors_int - L.o.a * X.tors_lead;
    const rTors = Math.max(-P.torsRateMax, Math.min(P.torsRateMax, L.o.b0 * wto + L.o.b1 * X.tors_lead));
    const pC = rtx + M[6] * cr, qC = rty + M[7] * cr, rC = rTors + M[8] * cr;
    // G rate loops
    const ep = pC - y.p, eq = qC - y.q, er = rC - y.r;
    const Pp = P.kRate * ep, Pq = P.kRate * eq, Pr = P.kRateY * er;
    let ipx = X.pint_p, ipy = X.pint_q;
    const im = Math.hypot(ipx, ipy);
    if (im > P.pqIntMax) { ipx *= P.pqIntMax / im; ipy *= P.pqIntMax / im; }
    const wpp = Pp + ipx - L.pq.a * X.plead_p, wpq = Pq + ipy - L.pq.a * X.plead_q;
    let op = L.pq.b0 * wpp + L.pq.b1 * X.plead_p, oq = L.pq.b0 * wpq + L.pq.b1 * X.plead_q;
    const om = Math.hypot(op, oq);
    if (om > P.pqOutMax) { op *= P.pqOutMax / om; oq *= P.pqOutMax / om; }
    const wr = Pr + X.yaw_int_raw - L.r.a * X.r_lead;
    const or = Math.max(-P.yawOutMax, Math.min(P.yawOutMax, L.r.b0 * wr + L.r.b1 * X.r_lead));
    // H vertical
    const wz = P.kZ * (cvd - y.vd) + X.vz_int - L.z.a * X.vz_lead;
    const azC = Math.max(-P.azMax, Math.min(P.azMax, L.z.b0 * wz + L.z.b1 * X.vz_lead));
    const Pz = P.kAz * (ad - azC);
    const wc = Pz + X.coll_int_raw - L.c.a * X.coll_lead;
    const u = Math.max(0, Math.min(100, L.c.b0 * wc + L.c.b1 * X.coll_lead));
    const tilt = Math.min(P.tiltCos, Math.acos(Math.max(-1, Math.min(1, M[8]))));
    const coll = Math.max(P.collMin, Math.min(100, u / Math.cos(tilt)));
    // I allocation and mixer
    let uR = op * P.mixR, uP = oq * P.mixP;
    const uY = Math.max(-P.limY, Math.min(P.limY, or * P.mixY));
    const um = Math.hypot(uR, uP);
    if (um > P.limRP) { uR *= P.limRP / um; uP *= P.limRP / um; }
    const mix = MIX.map(([a, b, c]) => Math.max(0, Math.min(100, coll + a * uR + b * uP + c * uY)));
    // J end-of-tick updates
    const tp = 2 * Math.PI * dt;
    Object.assign(X, nx, {
      stick_roll_state: xr, stick_pitch_state: xp, vh_x_prev: vx,
      vcmd_lp_x: lxS, vcmd_lp_y: lyS, vref_lp_x: rxS, vref_lp_y: ryS, vref_slew_x: srx, vref_slew_y: sry,
      vint_x_raw: Math.max(-P.iMax, Math.min(P.iMax, X.vint_x_raw + tp * P.kIz * Px)), vlead_x: wvx,
      vint_y_raw: Math.max(-P.iMax, Math.min(P.iMax, X.vint_y_raw + tp * P.kIz * Py)), vlead_y: wvy,
      vlead2_x: w2x, vlead2_y: w2y,
      tilt_lead_x: wtx, tilt_lead_y: wty, tors_lead: wto,
      pint_p: X.pint_p + tp * P.rateIz * Pp, pint_q: X.pint_q + tp * P.rateIz * Pq, plead_p: wpp, plead_q: wpq,
      yaw_int_raw: Math.max(-P.yawIntMax, Math.min(P.yawIntMax, X.yaw_int_raw + tp * P.yawIz * Pr)), r_lead: wr,
      vz_lead: wz, coll_int_raw: Math.max(0, Math.min(P.collIntMax, X.coll_int_raw + tp * P.azIz * Pz)), coll_lead: wc,
    });
    for (let i = 0; i < 4; i++) { X['mot_lag' + i] = mix[i] + (1 - P.motB) * X['mot_lag' + i]; X['rotor_w400_' + i] = w400[i]; }
    // reported state: the plant state at the start of this tick
    Object.assign(s, { n: y.n, e: y.e, d: y.d, vn: y.vn, ve: y.ve, vd: y.vd, p: y.p, q: y.q, r: y.r, m: Om });
    report(qn, [an, ae, ad]);
    Object.assign(sig, { fmu_roll: yr, fmu_pitch: yp, cmd_vx: cvx, cmd_vy: cvy, cmd_vd: cvd, cmd_r: cr, ff_ay: ffTurn, vref_x: srx, vref_y: sry,
      acc_x: ax, acc_y: ay, tilt_ff: thFF, vint_x: X.vint_x_raw, vint_y: X.vint_y_raw, psi_tors: psi,
      mot_pct0: pct[0], mot_pct1: pct[1], mot_pct2: pct[2], mot_pct3: pct[3], m0: Om[0], m1: Om[1], m2: Om[2], m3: Om[3],
      tilt_cmd_x: tcx, tilt_cmd_y: tcy, tilt_err_x: tex, tilt_err_y: tey, tors_err: tors, r_tors: rTors, p_cmd: pC, q_cmd: qC, r_cmd_body: rC,
      yaw_int: X.yaw_int_raw, rate_out_p: op, rate_out_q: oq, rate_out_r: or, az_cmd: azC, coll_int: X.coll_int_raw, coll_pct: coll,
      mix_pct0: mix[0], mix_pct1: mix[1], mix_pct2: mix[2], mix_pct3: mix[3], qw: qn[0], qx: qn[1], qy: qn[2], qz: qn[3],
      n: y.n, e: y.e, d: y.d, vn: y.vn, ve: y.ve, vd: y.vd, p_raw: y.p, q_raw: y.q, r_raw: y.r, phi: s.roll, theta: s.pitch, psi: s.yaw });
  }

  // a consistent steady controller around a plant state: hover motors, filters settled on the current
  // heading-frame velocity (the reference re-tracks from there), integrators 0 unless given
  function settle(pose, v, yaw, roll = 0, pitch = 0, rates = [0, 0, 0], x = {}) {
    for (const k of STATE_FIELDS) X[k] = 0;
    const cr = Math.cos(roll / 2), sr = Math.sin(roll / 2), cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2), cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2);
    const q4 = [cr * cp * cy + sr * sp * sy, sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy, cr * cp * sy - sr * sp * cy];
    Object.assign(X, { pl_n: pose.n, pl_e: pose.e, pl_d: pose.d, pl_vn: v[0], pl_ve: v[1], pl_vd: v[2],
      pl_qw: q4[0], pl_qx: q4[1], pl_qy: q4[2], pl_qz: q4[3], pl_p: rates[0], pl_q: rates[1], pl_r: rates[2] });
    const fb = bodyForce(q4, v[0], v[1], v[2]);
    X.pl_fbx = fb[0]; X.pl_fby = fb[1]; X.pl_fbz = fb[2];
    const tilt = Math.acos(Math.max(-1, Math.min(1, 1 - 2 * (q4[1] * q4[1] + q4[2] * q4[2]))));
    const hov = pctForThrust(P.mass * P.g / 4 / Math.max(0.3, Math.cos(tilt)));
    for (let i = 0; i < 4; i++) { X['mot_lag' + i] = hov / P.motB; X['rotor_w400_' + i] = 400 * interp(MOT_PCT, MOT_SPEED, hov); }
    const psi = 2 * Math.atan2(q4[3], q4[0]), vx = v[0] * Math.cos(psi) + v[1] * Math.sin(psi), vy = -v[0] * Math.sin(psi) + v[1] * Math.cos(psi);
    const vrx = Number.isFinite(+x.vref_x) ? +x.vref_x : vx, vry = Number.isFinite(+x.vref_y) ? +x.vref_y : vy;
    X.vref_lp_x = vrx / (2 * P.refB); X.vref_lp_y = vry / (2 * P.refB); X.vref_slew_x = vrx; X.vref_slew_y = vry;
    X.vint_x_raw = Number.isFinite(+x.vint_x) ? +x.vint_x : 0; X.vint_y_raw = Number.isFinite(+x.vint_y) ? +x.vint_y : 0;
    X.yaw_int_raw = Number.isFinite(+x.yaw_int) ? +x.yaw_int : 0;
    const ci = Number.isFinite(+x.coll_int) ? +x.coll_int : pctForThrust(P.mass * P.g / 4);
    X.coll_int_raw = ci; X.coll_lead = ci / (1 + L.c.a);
    X.vh_x_prev = vx;
    if (Array.isArray(x.mot_pct) && x.mot_pct.every(Number.isFinite)) for (let i = 0; i < 4; i++) X['mot_lag' + i] = x.mot_pct[i] / P.motB;
    Object.assign(s, blank(), { n: pose.n, e: pose.e, d: pose.d, vn: v[0], ve: v[1], vd: v[2], p: rates[0], q: rates[1], r: rates[2], roll, pitch, yaw: wrap(yaw), m: [0, 0, 0, 0] });
  }
  function reset(pose, hold = false) {
    settle({ n: +pose.n || 0, e: +pose.e || 0, d: +pose.d || 0 }, [0, 0, 0], +pose.yaw || 0);
    pin = hold ? { n: s.n, e: s.e, d: s.d } : null;
    s.landed = !!hold;
  }
  // plant state (n e d vn ve vd roll pitch yaw p q r) with a settled controller; recorded restart states
  // (vref_x / y, vint_x / y, yaw_int, coll_int, mot_pct) used when given. For the game (the ghost's snap).
  function resetFull(x) {
    settle({ n: +x.n || 0, e: +x.e || 0, d: +x.d || 0 }, [+x.vn || 0, +x.ve || 0, +x.vd || 0], +x.yaw || 0, +x.roll || 0, +x.pitch || 0,
      [+x.p || 0, +x.q || 0, +x.r || 0], x);
    pin = null; s.landed = false;
  }
  // exact restart from a complete recorded state (every name in STATE_FIELDS); the next tick reproduces the
  // reference's next row. Reported state = that row's outputs (given as x.out, optional).
  function resetExact(x) {
    for (const k of STATE_FIELDS) X[k] = +x[k];
    if (x.out) Object.assign(s, blank(), x.out);
    pin = null; s.landed = false;
  }

  function step(input, nTicks, floor = null) {
    const thr = clamp1(input?.thr), roll = clamp1(input?.roll), pitch = clamp1(input?.pitch), ys = clamp1(input?.yaw);
    if (pin && thr > P.release) { pin = null; s.landed = false; settle({ n: s.n, e: s.e, d: s.d }, [0, 0, 0], s.yaw); }
    if (pin && floor !== null && Number.isFinite(floor)) pin.d = floor;
    const n = Math.max(0, nTicks | 0);
    if (pin) {
      settle({ n: pin.n, e: pin.e, d: pin.d }, [0, 0, 0], s.yaw);
      for (let i = 0; i < 4; i++) X['mot_lag' + i] = 0;
      s.landed = true; s.m = [0, 0, 0, 0];
      return s;
    }
    for (let i = 0; i < n; i++) tick(thr, roll, pitch, ys);
    if (floor !== null && Number.isFinite(floor) && s.d >= floor && s.vd >= 0) {   // touched down (once per batch, as the helper)
      pin = { n: s.n, e: s.e, d: floor };
      settle({ n: s.n, e: s.e, d: floor }, [0, 0, 0], s.yaw);
      s.landed = true; s.m = [0, 0, 0, 0];
    }
    return s;
  }
  // BENCH DIAGNOSTICS ONLY (tools/drone_bench.mjs), never used in flight: the complete state, and a heading override
  function forceHeading(yv) {
    const nq = Math.hypot(X.pl_qw, X.pl_qx, X.pl_qy, X.pl_qz), psi = 2 * Math.atan2(X.pl_qz / nq, X.pl_qw / nq), d = (yv - psi) / 2;
    const r = [Math.cos(d), 0, 0, Math.sin(d)], q2 = qmul(r, [X.pl_qw, X.pl_qx, X.pl_qy, X.pl_qz]);
    X.pl_qw = q2[0]; X.pl_qx = q2[1]; X.pl_qy = q2[2]; X.pl_qz = q2[3];
  }
  return { kind: 'own', params: P, reset, resetFull, resetExact, step, tick, forceHeading, sig, X, get state() { return s; },
           settled: () => Promise.resolve(), close() {} };
}

export function createHelperModel({ url = 'ws://127.0.0.1:8766' } = {}) {
  let s = blank(), seq = 0, resetSeq = -1, outstanding = 0, owed = 0, lastIn = null;
  let fallback = null, ws = null, waiters = [], pending = [];
  const MAX_OWED = 14;
  const wake = () => { if (outstanding <= 0 || fallback) { const w = waiters; waiters = []; w.forEach((f) => f()); } };
  function fail(why) {
    if (fallback) return;
    console.warn('drone helper off, built-in model takes over:', why);
    fallback = createSimModel(s);
    outstanding = 0; wake();
    try { ws?.close(); } catch { /* already closed */ }
  }
  try {
    ws = new WebSocket(url);
    ws.onopen = () => { for (const m of pending) ws.send(m); pending = []; };
    ws.onmessage = (ev) => {
      let r; try { r = JSON.parse(ev.data); } catch { return; }
      if (r.t !== 'state') return;
      outstanding = Math.max(0, outstanding - 1);
      if (r.seq >= resetSeq) {   // replies to requests sent before the last reset are stale
        s = { n: r.n, e: r.e, d: r.d, vn: r.vn, ve: r.ve, vd: r.vd, roll: r.roll, pitch: r.pitch, yaw: r.yaw,
              p: r.p, q: r.q, r: r.r, m: r.m || [0, 0, 0, 0], landed: !!r.landed, tick: r.tick, ms: r.ms };
      }
      wake();
    };
    ws.onerror = () => fail('socket error');
    ws.onclose = () => fail('socket closed');
  } catch (e) { fail(e?.message || e); }
  function send(msg) {
    const t = JSON.stringify(msg);
    if (ws && ws.readyState === 1) ws.send(t); else if (ws && ws.readyState === 0) pending.push(t); else { fail('socket not open'); return false; }
    return true;
  }
  function reset(pose, hold = false) {
    if (fallback) return fallback.reset(pose, hold);
    seq++; resetSeq = seq; owed = 0;
    // the pose is known at once (the helper echoes it): no frame with the old pose
    s = Object.assign(blank(), { n: +pose.n || 0, e: +pose.e || 0, d: +pose.d || 0, yaw: +pose.yaw || 0, landed: !!hold });
    pending = pending.filter((m) => !m.includes('"t":"step"'));
    if (send({ t: 'reset', seq, n: s.n, e: s.e, d: s.d, yaw: s.yaw, hold: !!hold })) outstanding++;
  }
  function step(input, nTicks, floor = null) {
    if (fallback) return fallback.step(input, nTicks, floor);
    lastIn = input;
    const n = owed + Math.max(0, nTicks | 0);
    if (outstanding >= 2) { owed = Math.min(MAX_OWED, n); return s; }   // back-pressure: owe the ticks
    owed = 0;
    seq++;
    if (send({ t: 'step', seq, n: Math.min(MAX_OWED, n), thr: clamp1(input?.thr), roll: clamp1(input?.roll), pitch: clamp1(input?.pitch),
               yaw: clamp1(input?.yaw), mode: input?.mode | 0, floor: floor !== null && Number.isFinite(floor) ? floor : null })) outstanding++;
    return s;
  }
  return {
    get kind() { return fallback ? 'sim' : 'helper'; },
    reset, step,
    get state() { return fallback ? fallback.state : s; },
    get outstanding() { return outstanding; },
    settled() { return outstanding <= 0 || fallback ? Promise.resolve() : new Promise((res) => waiters.push(res)); },
    close() { fallback = fallback || createSimModel(s); try { ws.onclose = null; ws.close(); } catch { /* closed */ } wake(); },
    get lastInput() { return lastIn; },
  };
}
