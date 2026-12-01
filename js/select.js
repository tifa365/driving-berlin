// Vehicle choice on the start screen (2026-11-24): a row of three slowly turning models - Auto, Bus,
// Drohne - on the loading screen (js/loading.js `slot`) while the city keeps loading behind it, as in a
// classic racing game. The start screen is where text and choices are allowed (README Rules: quiet game).
//
//   import { createSelect } from './js/select.js';
//   const select = createSelect({ renderer, parent: loading.slot, initial: 'car', paint: 'red', paints: PAINTS,
//                                 paintNames: { red: 'Rot', ... }, coarse: isCoarse() });
//   loading.onKey(select.key);                         // keys on the start screen
//   loading.gate(() => select.ready().then(apply));    // the start waits for the player's choice
//   select.draw(now)       // index.html frame(), BEFORE the game's own render (see "Drawing" below)
//   select.ready()         // the start is possible from now: Promise of { kind: 'car' | 'bus' | 'drone', paint }
//                          // on confirm (at once when the player confirmed while loading: "armed")
//   select.focus(kind), select.move(+1 | -1), select.setPaint(name), select.confirm()
//   select.choice, select.paint, select.isOpen, select.waiting (ready, not confirmed), select.armed, select.loaded
//   select.close()         // = confirm (js/gamepad.js menu mode: Start)
//   select.dispose()       // the game runs: stop drawing, free models, textures, canvases
//
// Input: left / right (arrows, A / D; a pad's d-pad / left stick come as arrow keys through js/gamepad.js
// menu mode) move the focus; up / down (W / S) on the car cycle its six paints (live on the turning model,
// also the small swatches); Enter / Space, pad A (a click on the focused tile) or a tap / click on the
// focused tile or on the start button confirm; a tap on another tile focuses it. Confirming while the city
// still loads arms the start: it happens by itself as soon as the game would start today.
//
// Drawing: no second WebGL context. The game's renderer draws the three models, each in its own small
// scene and camera, into the bottom-left corner of the game canvas (viewport + scissor), and each tile's
// 2D canvas copies its part with drawImage in the same task (no preserveDrawingBuffer needed). index.html
// calls draw() at the top of frame(), so the game's own full-screen render overwrites that corner in the
// same frame; until the game loop runs (level files still loading, the canvas hidden under the dark
// cover) a small loop of our own draws. Each tile appears as soon as its own model is in (Car 97 KB,
// Bus 128 KB, then the drone 1.7 MB); the choice never waits for a model. Phones (coarse): every other
// frame, pixel ratio as the game (1). Models are our own copies (GLTFLoader; the browser cache serves
// the game's later loads), freed in dispose().

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { busPaintable } from './buspaint.js';

export const START_KINDS = ['car', 'bus', 'drone'];
const NAMES = { car: 'Auto', bus: 'Bus', drone: 'Drohne' };
const GO = { car: 'Losfahren', bus: 'Losfahren', drone: 'Losfliegen' };
// spelled unlike the game's own URL strings on purpose, so three's FileLoader never ties the game's own model loads
// (index.html 'models/Car.glb', js/drone.js) to ours (it shares in-flight requests per URL string)
const MODELS = { car: './models/Car.glb', bus: './models/Bus.glb', drone: 'models/Avata2.glb' };   // same files (HTTP cache), other strings
const TURN = { car: 0, bus: 0, drone: Math.PI };
const LIGHT = { car: 1, bus: 1, drone: 1.9 };   // the Avata is nearly black: more light so it reads on the dark tile   // the car and bus noses point -Z, the Avata's +Z (js/drone.js AVATA.turn)
// look: tile background (opaque, the copy needs no alpha), spin rad/s, focus scale / lift, camera elevation
const LOOK = { bg: 0x1b1e23, bgOn: 0x2c323b, spin: 0.45, focusScale: 1.12, focusLift: 0.06, elev: 0.32, fov: 28, dist: 3.5 };

const CSS = `
.bdsel { margin: 4px 0 10px; }
.bdsel .row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
.bdsel .tile { position: relative; display: flex; flex-direction: column; align-items: stretch; padding: 0; margin: 0;
  background: #1b1e23; border: 2px solid rgba(255, 255, 255, 0.12); border-radius: 10px; overflow: hidden; cursor: pointer;
  color: #cfd2d6; font: inherit; outline: none; transition: border-color 0.2s, transform 0.2s, color 0.2s; -webkit-tap-highlight-color: transparent; }
.bdsel .tile canvas { display: block; width: 100%; height: clamp(80px, 16vh, 150px); opacity: 0; transition: opacity 0.4s; }
.bdsel .tile.in canvas { opacity: 1; }
.bdsel .tile .nm { padding: 4px 0 7px; font-size: 15px; font-weight: 600; letter-spacing: 0.02em; text-align: center; }
.bdsel .tile.on { border-color: #ffd21f; color: #fff; transform: translateY(-3px); background: #2c323b; }
.bdsel .tile .wait { position: absolute; left: 0; right: 0; top: 40%; text-align: center; font-size: 13px; color: #8a8d93; }
.bdsel .tile.in .wait { display: none; }
.bdsel .sw { display: flex; justify-content: center; gap: 6px; padding: 0 0 8px; visibility: hidden; }
.bdsel .tile.on .sw { visibility: visible; }
.bdsel .sw i { width: 14px; height: 14px; border-radius: 50%; border: 2px solid transparent; box-sizing: border-box; }
.bdsel .sw i.on { border-color: #fff; }
/* the start button: large, on its own line in the middle, the key hint below it (owner 2026-12-01) */
.bdsel .go { display: flex; flex-direction: column; align-items: center; gap: 10px; margin-top: 18px; }
.bdsel .start { min-width: min(320px, 100%); padding: 15px 44px; font: 700 23px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; letter-spacing: 0.02em; color: #111;
  background: #ffd21f; border: 0; border-radius: 12px; cursor: pointer; box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45), 0 0 0 3px rgba(255, 210, 31, 0.25); transition: transform 0.15s, box-shadow 0.15s; }
.bdsel .start:hover { transform: translateY(-1px) scale(1.02); }
.bdsel .start.armed { background: #8a8d93; color: #fff; cursor: default; }
.bdsel .hint { font-size: 13px; color: #d0d3d8; background: rgba(10, 11, 13, 0.45); padding: 3px 8px; border-radius: 6px; }
.bdsel .hint .t, #loading.touch .bdsel .hint .k { display: none; }
#loading.touch .bdsel .hint .t { display: inline; }
.bdsel.nopaint .hint .pt { display: none; }
.bdsel .hint .p, body.padmode .bdsel .hint .k, body.padmode #loading .bdsel .hint .t { display: none; }
body.padmode .bdsel .hint .p { display: inline; }   /* a game controller in use (js/gamepad.js) */
@media (max-height: 880px) { #loading h1 { margin-bottom: 12px; } #loading .keys { margin-top: 14px; } #loading .datanote { margin-top: 8px; } #loading .bar { margin-top: 14px; } }
/* the large start button takes a line of its own: on lower windows the data note goes and the sign, title and button shrink a little */
@media (max-height: 800px) { #loading .datanote { display: none; } #loading { --ort-h: 64px; } #loading .enter { margin-bottom: 14px; min-height: 0; }
  #loading h1 { margin-bottom: 8px; } .bdsel .go { margin-top: 12px; } .bdsel .start { padding: 11px 40px; font-size: 20px; } #loading .keys { margin-top: 12px; } }
@media (max-height: 520px) { .bdsel .tile canvas { height: clamp(60px, 22vh, 90px); } .bdsel .go { margin-top: 6px; gap: 4px; } .bdsel .start { padding: 8px 30px; font-size: 18px; } #loading .datanote { display: none; } }
`;

// onFocus(kind): the tile in focus changed (and once at the start) - js/loading.js shows that vehicle's keys
export function createSelect({ renderer, parent, initial = 'car', paint = 'red', paints = {}, paintNames = {}, coarse = false, onFocus = null,
                               busPaint = 'white', busPaints = {}, busPaintNames = {} }) {   // the bus's own paints (js/buspaint.js), chosen like the car's
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);
  const paintList = Object.keys(paints);
  let kind = START_KINDS.includes(initial) ? initial : 'car';
  let paintNow = paintList.includes(paint) ? paint : paintList[0];
  const busList = Object.keys(busPaints);
  let busNow = busList.includes(busPaint) ? busPaint : busList[0], busSet = null;   // busSet: the tile bus's paint setter, once its model is in
  let open = true, armed = false, isReady = false, disposed = false, resolveReady = null, readyP = null;

  // ---- DOM ----
  const root = document.createElement('div');
  root.className = 'bdsel';
  root.setAttribute('role', 'radiogroup');
  root.setAttribute('aria-label', 'Fahrzeug');
  const swOf = (list, map, names) => list.map((p) => `<i data-paint="${p}" title="${names[p] || p}" style="background:#${new THREE.Color(map[p]).getHexString()}"></i>`).join('');
  const sw = swOf(paintList, paints, paintNames), swBus = swOf(busList, busPaints, busPaintNames);
  root.innerHTML = `<div class="row">${START_KINDS.map((k) => `<button type="button" class="tile" data-kind="${k}" role="radio" aria-checked="false">
      <canvas></canvas><span class="wait">lädt …</span><span class="nm">${NAMES[k]}</span><span class="sw">${k === 'car' ? sw : k === 'bus' ? swBus : ''}</span></button>`).join('')}</div>
    <div class="go"><button type="button" class="start">${GO[kind]}</button>
      <span class="hint"><span class="k">&larr; &rarr; wählen${paintList.length ? '<span class="pt"> &middot; &uarr; &darr; Farbe</span>' : ''} &middot; Enter starten</span><span class="t">antippen: wählen, nochmal: starten</span><span class="p">Steuerkreuz oder Stick: wählen${paintList.length ? '<span class="pt"> &middot; hoch / runter: Farbe</span>' : ''} &middot; A: starten</span></span></div>`;
  parent.appendChild(root);
  const tiles = {};
  for (const el of root.querySelectorAll('.tile')) {
    const k = el.dataset.kind;
    tiles[k] = { kind: k, el, canvas: el.querySelector('canvas'), ctx: null, model: null, holder: null, scene: null, cam: null, s: 1, angle: 0.7 + START_KINDS.indexOf(k) * 0.9 };
    el.addEventListener('click', (e) => {
      const p = e.target?.dataset?.paint;
      if (p) { focus(k); if (k === 'bus') setBusPaint(p); else setPaint(p); return; }   // a swatch sits in its own tile
      if (k !== kind) focus(k); else confirm();
    });
  }
  const startBtn = root.querySelector('.start');
  startBtn.addEventListener('click', () => confirm());

  function show() {
    root.classList.toggle('nopaint', !(kind === 'car' ? paintList : kind === 'bus' ? busList : []).length);   // the paint hint only where there are paints: car and bus
    for (const k of START_KINDS) {
      const t = tiles[k], on = k === kind;
      t.el.classList.toggle('on', on);
      t.el.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    for (const i of root.querySelectorAll('.sw i')) i.classList.toggle('on', i.dataset.paint === (i.closest('.tile').dataset.kind === 'bus' ? busNow : paintNow));
    startBtn.textContent = armed ? 'Gleich geht’s los …' : GO[kind];
    startBtn.classList.toggle('armed', armed);
  }
  function focus(k) {
    if (armed || !open || !START_KINDS.includes(k)) return kind;
    kind = k; show(); onFocus?.(kind);
    try { tiles[k].el.focus({ preventScroll: true }); } catch { /* not focusable */ }   // pad A clicks the focused element
    return kind;
  }
  const move = (d) => focus(START_KINDS[(START_KINDS.indexOf(kind) + d + START_KINDS.length) % START_KINDS.length]);
  function setPaint(p) {
    if (armed || !paintList.includes(p)) return paintNow;
    paintNow = p; repaint(); show();
    return paintNow;
  }
  const stepPaint = (d) => setPaint(paintList[(paintList.indexOf(paintNow) + d + paintList.length) % paintList.length]);
  function setBusPaint(p) {
    if (armed || !busList.includes(p)) return busNow;
    busNow = p; busSet?.(busPaints[busNow]); show();
    return busNow;
  }
  const stepBus = (d) => setBusPaint(busList[(busList.indexOf(busNow) + d + busList.length) % busList.length]);
  function confirm() {
    if (!open || armed) return false;
    armed = true; show();
    if (isReady) resolveReady?.({ kind, paint: paintNow, busPaint: busNow });
    return true;
  }
  function ready() {
    if (!readyP) readyP = new Promise((res) => { resolveReady = res; });
    isReady = true;
    if (armed) resolveReady({ kind, paint: paintNow, busPaint: busNow });
    return readyP;
  }
  // keys (js/loading.js onKey: called for every keydown while the screen is up; it swallows them afterwards)
  function key(e) {
    if (!open || armed || e.ctrlKey || e.metaKey || e.altKey) return false;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k === 'ArrowLeft' || k === 'a') move(-1);
    else if (k === 'ArrowRight' || k === 'd') move(1);
    else if ((k === 'ArrowUp' || k === 'w') && kind === 'car') stepPaint(-1);
    else if ((k === 'ArrowDown' || k === 's') && kind === 'car') stepPaint(1);
    else if ((k === 'ArrowUp' || k === 'w') && kind === 'bus' && busList.length) stepBus(-1);
    else if ((k === 'ArrowDown' || k === 's') && kind === 'bus' && busList.length) stepBus(1);
    else if ((k === 'Enter' || k === ' ') && !e.repeat) confirm();
    else return false;
    return true;
  }

  // ---- models ----
  const loader = new GLTFLoader();
  function mkScene() {
    const sc = new THREE.Scene();
    sc.add(new THREE.HemisphereLight(0xffffff, 0x50586a, 2.0));
    const sun = new THREE.DirectionalLight(0xffffff, 1.8); sun.position.set(-1.2, 2, 1.6); sc.add(sun);
    const rim = new THREE.DirectionalLight(0xbfd4ff, 0.8); rim.position.set(1.5, 1, -2); sc.add(rim);
    return sc;
  }
  function place(t, g) {
    // fit: largest horizontal extent -> 2 units, centred, standing on y = 0, nose turned (TURN) inside the holder
    const inner = new THREE.Group(); inner.rotation.y = TURN[t.kind]; inner.add(g);
    g.traverse((o) => { if (/shadow/i.test(o.name || '')) o.visible = false; });   // the models' built-in shadow plate
    const box = new THREE.Box3().setFromObject(inner), size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3());
    const s = 2 / Math.max(size.x, size.z, 1e-6);
    g.position.sub(new THREE.Vector3(c.x, box.min.y, c.z).applyAxisAngle(new THREE.Vector3(0, 1, 0), -TURN[t.kind]));
    const holder = new THREE.Group(); holder.add(inner); holder.scale.setScalar(s);
    t.s = s; t.h = size.y * s; t.holder = holder; t.model = g;
    t.scene = mkScene(); t.scene.add(holder);
    for (const l of t.scene.children) if (l.isLight) { l.intensity *= LIGHT[t.kind]; l.userData.i0 = l.intensity; }
    t.cam = new THREE.PerspectiveCamera(LOOK.fov, 1, 0.05, 50);
    t.el.classList.add('in');
  }
  function repaint() {
    const g = tiles.car.model; if (!g || !paints[paintNow]) return;
    g.traverse((o) => { if (o.material?.name === 'Body') o.material.color.set(paints[paintNow]); });
  }
  function paintBusTile(g) {   // our own copy of the bus: its textured material takes the paint (js/buspaint.js)
    if (!busList.length) return;
    const sets = []; g.traverse((o) => { if (o.material?.name === 'Bus' && !o.material.userData.busPaint) { o.material.userData.busPaint = true; sets.push(busPaintable(o.material)); } });
    busSet = (hex) => { for (const s of sets) s(hex); };
    busSet(busPaints[busNow]);
  }
  const loadOne = (k) => loader.loadAsync(MODELS[k]).then((gl) => { if (disposed) return; place(tiles[k], gl.scene); if (k === 'car') repaint(); if (k === 'bus') paintBusTile(gl.scene); })
    .catch((e) => { console.warn(`start screen: ${MODELS[k]} not shown:`, e?.message || e); tiles[k].el.querySelector('.wait').textContent = ''; });
  Promise.all([loadOne('car'), loadOne('bus')]).then(() => loadOne('drone'));   // the small ones first; the start never waits

  // ---- drawing ----
  const vp = new THREE.Vector4(), sc0 = new THREE.Vector4(), col0 = new THREE.Color(), bg = new THREE.Color();
  let last = 0, frameN = 0, external = false, ownRaf = 0;
  function draw(now = performance.now(), fromGame = true) {
    if (fromGame) external = true;
    if (!open || disposed) return;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 0; last = now;
    for (const k of START_KINDS) {   // turn (also on skipped frames, so the speed stays the same)
      const t = tiles[k]; t.angle += LOOK.spin * dt;
      t.f = (t.f ?? 0) + ((k === kind ? 1 : 0) - (t.f ?? 0)) * (1 - Math.exp(-8 * dt));
    }
    if (coarse && (frameN++ & 1)) return;   // phones: every other frame
    const list = START_KINDS.map((k) => tiles[k]).filter((t) => t.scene);
    if (!list.length) return;
    const gl = renderer.domElement, rp = renderer.getPixelRatio();
    // sizes in device pixels; all tiles side by side in the bottom-left corner of the game canvas
    let x = 0;
    for (const t of list) {
      const w = Math.max(1, Math.round(t.canvas.clientWidth * rp)), h = Math.max(1, Math.round(t.canvas.clientHeight * rp));
      if (t.canvas.width !== w || t.canvas.height !== h) { t.canvas.width = w; t.canvas.height = h; t.ctx = null; }
      t.x = x; x += w;
    }
    const H = Math.max(...list.map((t) => t.canvas.height));
    if (x > gl.width || H > gl.height || !(gl.width > 0)) return;   // canvas too small (tiny window): skip
    const rt0 = renderer.getRenderTarget(), ac0 = renderer.autoClear, st0 = renderer.getScissorTest(), a0 = renderer.getClearAlpha();
    renderer.getViewport(vp); renderer.getScissor(sc0); renderer.getClearColor(col0);
    renderer.setRenderTarget(null); renderer.setScissorTest(true); renderer.autoClear = false;
    for (const t of list) {
      const w = t.canvas.width, h = t.canvas.height, f = t.f ?? 0;
      renderer.setViewport(t.x / rp, 0, w / rp, h / rp); renderer.setScissor(t.x / rp, 0, w / rp, h / rp);
      renderer.setClearColor(bg.set(LOOK.bg).lerp(new THREE.Color(LOOK.bgOn), f), 1); renderer.clear(true, true, false);
      t.holder.rotation.y = t.angle;
      t.holder.scale.setScalar(t.s * (1 + (LOOK.focusScale - 1) * f));
      t.holder.position.y = LOOK.focusLift * f;
      for (const l of t.scene.children) if (l.isLight) l.intensity = l.userData.i0 * (0.8 + 0.3 * f);   // the focused one a little brighter
      const aspect = w / h, r = 1.25, ty = 0.4 * (t.h || 0.6) + 0.04;
      const d = Math.max(LOOK.dist, r / Math.tan(THREE.MathUtils.degToRad(LOOK.fov / 2)) / Math.min(1, aspect) * 0.66);
      t.cam.aspect = aspect; t.cam.updateProjectionMatrix();
      t.cam.position.set(0, ty + Math.sin(LOOK.elev) * d, Math.cos(LOOK.elev) * d); t.cam.lookAt(0, ty, 0);
      renderer.render(t.scene, t.cam);
    }
    renderer.setRenderTarget(rt0); renderer.setViewport(vp); renderer.setScissor(sc0); renderer.setScissorTest(st0);
    renderer.autoClear = ac0; renderer.setClearColor(col0, a0);
    for (const t of list) {   // the copy, in this same task (the drawing buffer is still there)
      if (!t.ctx) t.ctx = t.canvas.getContext('2d');
      t.ctx.drawImage(gl, t.x, gl.height - t.canvas.height, t.canvas.width, t.canvas.height, 0, 0, t.canvas.width, t.canvas.height);
    }
  }
  const tick = (now) => { if (disposed || external) return; draw(now, false); ownRaf = requestAnimationFrame(tick); };
  ownRaf = requestAnimationFrame(tick);

  function dispose() {
    if (disposed) return;
    disposed = true; open = false; cancelAnimationFrame(ownRaf);
    for (const t of Object.values(tiles)) {
      t.scene?.traverse((o) => {
        o.geometry?.dispose();
        for (const m of [].concat(o.material || [])) { for (const v of Object.values(m)) if (v?.isTexture) v.dispose(); m.dispose(); }
      });
      t.scene = t.model = t.holder = null;
      if (t.canvas) { t.canvas.width = t.canvas.height = 0; }
    }
    root.remove(); style.remove();
  }

  show(); onFocus?.(kind);
  try { tiles[kind].el.focus({ preventScroll: true }); } catch { /* not focusable */ }
  return {
    draw, key, ready, focus, move, setPaint, confirm, dispose,
    close: () => confirm(),   // js/gamepad.js menu mode: Start
    get choice() { return kind; }, get paint() { return paintNow; }, get busPaint() { return busNow; }, setBusPaint,
    get isOpen() { return open && !disposed; }, get armed() { return armed; }, get waiting() { return isReady && !armed; },
    get loaded() { return Object.fromEntries(START_KINDS.map((k) => [k, !!tiles[k].scene])); },
    get el() { return root; },
  };
}
