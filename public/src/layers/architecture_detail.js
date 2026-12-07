// Procedural Instanced 3D Architectural Detailing & Dusk/Night Interior Illumination
// Adds projecting slab balconies + railings, ground-floor glazed retail storefronts + awnings,
// rooftop green-roof planters + angled solar PV arrays, and smooth dusk/night warm interior glow.
import * as THREE from 'three';
import { settings, buildingFunctionValue } from '../core/settings.js';
import { getPolygonRings } from '../geo.js';
import { metersToLocal, buildingLevels } from '../core/data.js';
import { buildingBaseYForOuterRing, buildingHeightFromProps } from './buildings.js';
import { state } from '../core/state.js';

const sharedMats = {
  balconySlab: new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.72, metalness: 0.05 }),
  balconyGlass: new THREE.MeshStandardMaterial({
    color: 0x7dd3fc,
    roughness: 0.14,
    metalness: 0.25,
    transparent: true,
    opacity: 0.56
  }),
  awning: new THREE.MeshStandardMaterial({ color: 0x0f766e, roughness: 0.65, metalness: 0.08 }),
  storefrontGlass: new THREE.MeshStandardMaterial({
    color: 0x263547,
    emissive: 0xffd28a,
    emissiveIntensity: 0.12,
    roughness: 0.18,
    metalness: 0.35
  }),
  solarPanel: new THREE.MeshStandardMaterial({
    color: 0x162542,
    roughness: 0.22,
    metalness: 0.65
  }),
  greenRoof: new THREE.MeshStandardMaterial({ color: 0x4d8b46, roughness: 0.92, metalness: 0.0 }),
  planterCurb: new THREE.MeshStandardMaterial({ color: 0xd6d3cd, roughness: 0.85 }),
  warmWindow: new THREE.MeshStandardMaterial({
    color: 0xfff0c8,
    emissive: 0xffc66d,
    emissiveIntensity: 0.0,
    roughness: 0.2,
    transparent: true,
    opacity: 0.0,
    depthWrite: false
  })
};

let activeDetailGroup = null;
let warmWindowMesh = null;

function hash01(seed) {
  return Math.abs(Math.sin(seed * 12.9898 + 78.233) * 43758.5453) % 1;
}

function polygonEdgesInfo(ring) {
  const edges = [];
  if (!ring || ring.length < 3) return edges;
  let cx = 0;
  let cz = 0;
  const n = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
    ? ring.length - 1
    : ring.length;
  for (let i = 0; i < n; i++) {
    cx += ring[i][0];
    cz += ring[i][1];
  }
  cx /= Math.max(1, n);
  cz /= Math.max(1, n);

  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 3.2) continue;
    const mx = (a[0] + b[0]) * 0.5;
    const mz = (a[1] + b[1]) * 0.5;
    let nx = dz / len;
    let nz = -dx / len;
    // Ensure normal points outward from centroid
    if ((mx - cx) * nx + (mz - cz) * nz < 0) {
      nx = -nx;
      nz = -nz;
    }
    const yaw = Math.atan2(dx, dz);
    edges.push({ a, b, len, mx, mz, nx, nz, yaw });
  }
  return { edges, cx, cz };
}

export function buildArchitecturalDetails(buildingsFc, targetGroup) {
  if (activeDetailGroup && activeDetailGroup.parent) {
    activeDetailGroup.parent.remove(activeDetailGroup);
    activeDetailGroup.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
    });
  }
  activeDetailGroup = null;
  warmWindowMesh = null;

  const wantBalconies = settings.showBalconies !== false;
  const wantStorefronts = settings.showStorefronts !== false;
  const wantSolar = settings.showRooftopSolar !== false;
  const wantNightGlow = settings.nightWindowGlow !== false;

  if (!buildingsFc?.features?.length || (!wantBalconies && !wantStorefronts && !wantSolar && !wantNightGlow)) {
    return;
  }

  const balconyMatrices = [];
  const railingMatrices = [];
  const storefrontMatrices = [];
  const awningMatrices = [];
  const solarMatrices = [];
  const greenRoofMatrices = [];
  const curbMatrices = [];
  const warmWinMatrices = [];

  const dummy = new THREE.Object3D();
  const MAX_BALCONIES = 1600;
  const MAX_STOREFRONTS = 650;
  const MAX_SOLAR = 900;
  const MAX_WINDOWS = 1800;

  const features = buildingsFc.features;
  for (let fi = 0; fi < features.length; fi++) {
    const f = features[fi];
    const props = f.properties || {};
    const fn = String(buildingFunctionValue(props)).toUpperCase();
    const levels = buildingLevels(props);
    if (levels < 1) continue;
    const floorH = Math.max(2.6, Math.min(4.8, Number(settings.floorHeight) || 3.2));
    const height = buildingHeightFromProps(props, levels, floorH);

    const polys = getPolygonRings(f.geometry);
    const outer = polys?.[0]?.[0];
    if (!outer || outer.length < 3) continue;
    const localRing = outer.map((c) => metersToLocal(c[0], c[1]));
    const baseY = buildingBaseYForOuterRing(outer);
    const { edges, cx, cz } = polygonEdgesInfo(localRing);
    if (!edges.length) continue;

    // Sort longest facade faces first
    edges.sort((a, b) => b.len - a.len);
    const isCommercial = /COMMERC|RETAIL|MIXED|OFFICE|CIVIC/.test(fn);
    const isResidential = !isCommercial && !/INDUST|PARKING/.test(fn);

    // 1. Projecting Slab Balconies + Glass Balustrades on upper floors
    if (wantBalconies && levels >= 3 && balconyMatrices.length < MAX_BALCONIES) {
      const faceLimit = Math.min(2, edges.length);
      const depth = 1.05;
      for (let ei = 0; ei < faceLimit; ei++) {
        const e = edges[ei];
        if (e.len < 6.5) continue;
        const bays = Math.min(3, Math.max(1, Math.floor((e.len - 2.4) / 6.2)));
        const balW = Math.min(3.4, (e.len - 2.2) / bays - 1.1);
        if (balW < 1.8) continue;
        const maxFl = Math.min(levels - 1, 9);
        const stepFl = levels > 6 ? 2 : 1;
        for (let fl = 2; fl <= maxFl; fl += stepFl) {
          for (let bi = 0; bi < bays; bi++) {
            if (balconyMatrices.length >= MAX_BALCONIES) break;
            if (hash01(fi * 31 + fl * 7 + bi * 13 + ei) < 0.22) continue;
            const u = (bi + 0.5) / bays;
            const px = e.a[0] + (e.b[0] - e.a[0]) * u + e.nx * (depth * 0.48);
            const pz = e.a[1] + (e.b[1] - e.a[1]) * u + e.nz * (depth * 0.48);
            const py = baseY + fl * floorH - 0.14;

            dummy.position.set(px, py, pz);
            dummy.rotation.set(0, Math.atan2(e.nx, e.nz), 0);
            dummy.scale.set(balW, 0.18, depth);
            dummy.updateMatrix();
            balconyMatrices.push(dummy.matrix.clone());

            // Glass railing sitting along outer edge of slab
            dummy.position.set(px + e.nx * (depth * 0.42), py + 0.56, pz + e.nz * (depth * 0.42));
            dummy.scale.set(balW * 0.96, 0.92, 0.08);
            dummy.updateMatrix();
            railingMatrices.push(dummy.matrix.clone());
          }
        }
      }
    }

    // 2. Ground-floor Glazed Retail Storefronts & Cantilevered Awnings
    if (wantStorefronts && (isCommercial || levels >= 4) && storefrontMatrices.length < MAX_STOREFRONTS) {
      const primary = edges[0];
      if (primary && primary.len >= 5.0) {
        const w = Math.min(primary.len - 1.2, 16);
        const sfH = Math.min(floorH * 0.84, 3.1);
        const rotY = Math.atan2(primary.nx, primary.nz);

        dummy.position.set(primary.mx + primary.nx * 0.14, baseY + sfH * 0.5, primary.mz + primary.nz * 0.14);
        dummy.rotation.set(0, rotY, 0);
        dummy.scale.set(w, sfH, 0.22);
        dummy.updateMatrix();
        storefrontMatrices.push(dummy.matrix.clone());

        // Awning canopy above storefront (YXZ order so X-pitch slopes cleanly along outward facade normal)
        dummy.position.set(primary.mx + primary.nx * 0.72, baseY + sfH + 0.12, primary.mz + primary.nz * 0.72);
        dummy.rotation.order = 'YXZ';
        dummy.rotation.set(0.18, rotY, 0);
        dummy.scale.set(w + 0.3, 0.12, 1.35);
        dummy.updateMatrix();
        awningMatrices.push(dummy.matrix.clone());
        dummy.rotation.order = 'XYZ';
      }
    }

    // 3. Rooftop Green Roof Planters & Angled Solar PV Arrays
    if (wantSolar && solarMatrices.length < MAX_SOLAR) {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const [x, z] of localRing) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const spanX = maxX - minX;
      const spanZ = maxZ - minZ;
      if (spanX >= 7.5 && spanZ >= 7.5) {
        const roofY = baseY + height + 0.16;
        const primaryYaw = edges[0] ? Math.atan2(edges[0].nx, edges[0].nz) : 0;
        const padW = Math.min(spanX, spanZ) * 0.42;

        if (hash01(fi * 17 + 3) < 0.55) {
          // Green roof lawn bed + stone border curb
          dummy.position.set(cx, roofY + 0.08, cz);
          dummy.rotation.set(0, primaryYaw, 0);
          dummy.scale.set(padW, 0.2, padW * 0.85);
          dummy.updateMatrix();
          curbMatrices.push(dummy.matrix.clone());

          dummy.position.set(cx, roofY + 0.2, cz);
          dummy.scale.set(padW * 0.88, 0.18, padW * 0.72);
          dummy.updateMatrix();
          greenRoofMatrices.push(dummy.matrix.clone());
        } else {
          // Angled solar PV array rows facing south
          const rows = Math.min(3, Math.max(1, Math.floor(padW / 2.2)));
          for (let r = 0; r < rows; r++) {
            if (solarMatrices.length >= MAX_SOLAR) break;
            const zOff = (r - (rows - 1) * 0.5) * 2.1;
            dummy.position.set(cx, roofY + 0.42, cz + zOff);
            dummy.rotation.set(-0.36, 0, 0);
            dummy.scale.set(Math.min(padW * 1.05, 8.5), 0.08, 1.35);
            dummy.updateMatrix();
            solarMatrices.push(dummy.matrix.clone());
          }
        }
      }
    }

    // 4. Warm Dusk/Night Illuminated Interior Window Strips
    if (wantNightGlow && levels >= 2 && warmWinMatrices.length < MAX_WINDOWS) {
      const fCount = Math.min(2, edges.length);
      for (let ei = 0; ei < fCount; ei++) {
        const e = edges[ei];
        if (e.len < 5.0) continue;
        const rotY = Math.atan2(e.nx, e.nz);
        const maxFl = Math.min(levels, 10);
        for (let fl = 1; fl < maxFl; fl++) {
          if (warmWinMatrices.length >= MAX_WINDOWS) break;
          // Deterministic lit occupancy (~48% of floors glowing warmly at dusk/night)
          if (hash01(fi * 53 + fl * 19 + ei * 7) > (isResidential ? 0.52 : 0.44)) continue;
          const segW = Math.min(e.len * 0.62, 11.0);
          const shift = (hash01(fi * 11 + fl * 23) - 0.5) * (e.len - segW) * 0.5;
          const tx = (e.b[0] - e.a[0]) / e.len;
          const tz = (e.b[1] - e.a[1]) / e.len;
          const px = e.mx + tx * shift + e.nx * 0.09;
          const pz = e.mz + tz * shift + e.nz * 0.09;
          const py = baseY + (fl + 0.52) * floorH;

          dummy.position.set(px, py, pz);
          dummy.rotation.set(0, rotY, 0);
          dummy.scale.set(segW, Math.min(1.45, floorH * 0.46), 0.06);
          dummy.updateMatrix();
          warmWinMatrices.push(dummy.matrix.clone());
        }
      }
    }
  }

  const group = new THREE.Group();
  group.name = 'PlanX_Architectural_Details';

  const addInstanced = (matrices, geo, mat, castShadow = true) => {
    if (!matrices.length) return null;
    const mesh = new THREE.InstancedMesh(geo, mat, matrices.length);
    for (let i = 0; i < matrices.length; i++) mesh.setMatrixAt(i, matrices[i]);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  };

  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  const addBoxInstanced = (matrices, mat, castShadow = true) => {
    if (!matrices.length) return null;
    return addInstanced(matrices, boxGeo.clone(), mat, castShadow);
  };
  addBoxInstanced(balconyMatrices, sharedMats.balconySlab, true);
  addBoxInstanced(railingMatrices, sharedMats.balconyGlass, false);
  addBoxInstanced(storefrontMatrices, sharedMats.storefrontGlass, false);
  addBoxInstanced(awningMatrices, sharedMats.awning, true);
  addBoxInstanced(curbMatrices, sharedMats.planterCurb, true);
  addBoxInstanced(greenRoofMatrices, sharedMats.greenRoof, false);
  addBoxInstanced(solarMatrices, sharedMats.solarPanel, true);
  warmWindowMesh = addBoxInstanced(warmWinMatrices, sharedMats.warmWindow, false);
  boxGeo.dispose();

  activeDetailGroup = group;
  targetGroup.add(group);
  updateArchitecturalNightGlow(state.solar?.elevationDeg ?? 30);
}

export function updateArchitecturalNightGlow(elevationDeg = 30) {
  const glowEnabled = settings.nightWindowGlow !== false;
  // Smooth dusk transition starting at solar elevation +5 deg down to -5 deg
  const nightFactor = glowEnabled ? Math.max(0, Math.min(1, (5 - elevationDeg) / 10)) : 0;
  sharedMats.storefrontGlass.emissiveIntensity = 0.08 + nightFactor * 1.45;
  sharedMats.warmWindow.emissiveIntensity = nightFactor * 1.85;
  sharedMats.warmWindow.opacity = nightFactor * 0.88;
  if (warmWindowMesh) {
    warmWindowMesh.visible = nightFactor > 0.04;
  }
}
