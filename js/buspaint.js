// Bus paint (2026-12-01, owner: a colour choice for the bus as for the car). The car has a plain 'Body'
// material whose colour is set; the bus (models/Bus.glb) is one textured material, body, windows and wheels
// in one picture. Its body is the picture's light neutral area (230 / 255 of 255, two thirds of it), so the
// paint multiplies only texels that are light and without colour: windows, wheels, lamps and the blue seats
// keep theirs. 'white' leaves the picture as it is.
//
//   import { BUS_PAINTS, BUS_PAINT_TXT, busPaintable } from './js/buspaint.js';
//   const set = busPaintable(material);   // once per material named 'Bus'
//   set(BUS_PAINTS.yellow);

import * as THREE from 'three';

export const BUS_PAINTS = { white: 0xffffff, yellow: 0xf2bf16, red: 0xd01818, blue: 0x1f5fd6, green: 0x1e9a3c, orange: 0xf0670f, purple: 0x8a2bd0 };
export const BUS_PAINT_TXT = { white: 'Weiß', yellow: 'Gelb', red: 'Rot', blue: 'Blau', green: 'Grün', orange: 'Orange', purple: 'Lila' };

// linear values: sRGB 230 = 0.79, the next darker neutral of the picture (201) = 0.58
const GLSL = `#include <map_fragment>
  {
    float bpLo = min(diffuseColor.r, min(diffuseColor.g, diffuseColor.b)), bpHi = max(diffuseColor.r, max(diffuseColor.g, diffuseColor.b));
    float bpBody = smoothstep(0.62, 0.72, bpLo) * (1.0 - smoothstep(0.04, 0.1, bpHi - bpLo));
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * uBusPaint, bpBody);
  }`;

export function busPaintable(mat) {
  const u = { value: new THREE.Color(1, 1, 1) };
  const inner = mat.onBeforeCompile, hasInner = inner !== THREE.Material.prototype.onBeforeCompile, innerKey = mat.customProgramCacheKey();
  mat.onBeforeCompile = function (sh, r) {
    if (hasInner) inner.call(this, sh, r);
    sh.uniforms.uBusPaint = u;
    sh.fragmentShader = sh.fragmentShader.replace('void main() {', 'uniform vec3 uBusPaint;\nvoid main() {').replace('#include <map_fragment>', GLSL);
  };
  mat.customProgramCacheKey = () => innerKey + '|buspaint1';
  mat.needsUpdate = true;
  return (hex) => { u.value.set(hex); };
}
