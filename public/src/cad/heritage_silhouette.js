// Tescilli Yapılar (OSM historic / heritage / tarihi anıtlar) ve
// Galata Kulesi Siluet Koruma Konileri (Karaköy Rıhtımı & Şişhane bakış noktaları).
// Saf geometri ve değerlendirme fonksiyonları Three.js gerektirmez (Node birim testleriyle uyumludur).

import * as THREE from 'three';

const HERITAGE_NAME_RE =
  /galata kulesi|cami|camii|mescit|kilise|church|cathedral|katedral|sinagog|synagogue|medrese|hamam|saray|sarayı|kule|kulesi|manastır|şapel|chapel|st\.?\s*paul|saint\s*beno|sankt\s*georg|schneidertempel|podestat|ceneviz|hanı\b|\bhan\b/i;

const HERITAGE_BLDG_RE =
  /mosque|church|cathedral|synagogue|chapel|temple|monastery|castle|fort|tower|ruins/i;

/**
 * Bir GeoJSON bina özelliğinin tescilli kültür varlığı olup olmadığını sınıflandırır.
 */
export function classifyHeritageFeature(feature) {
  const p = feature?.properties || {};
  const name = String(p.name || p['name:tr'] || '').trim();
  const historic = String(p.historic || '').trim();
  const heritage = String(p.heritage || p['heritage:operator'] || '').trim();
  const amenity = String(p.amenity || '').trim().toLowerCase();
  const bldg = String(p.building || '').trim().toLowerCase();
  const tourism = String(p.tourism || '').trim().toLowerCase();

  const isTower = /galata kulesi|galata tower/i.test(name) || historic.toLowerCase() === 'tower';
  if (isTower) {
    return {
      isHeritage: true,
      category: 'Anıt Kule',
      label: name || 'Galata Kulesi',
      source: historic ? `OSM historic=${historic}` : 'Tescilli Anıt',
      isGalataTower: true
    };
  }

  if (heritage) {
    return {
      isHeritage: true,
      category: 'Tescilli Kültür Varlığı',
      label: name || 'Tescilli Yapı',
      source: `OSM heritage=${heritage}`,
      isGalataTower: false
    };
  }

  if (historic && historic.toLowerCase() !== 'no') {
    return {
      isHeritage: true,
      category: 'Tarihi Yapı',
      label: name || `Tarihi Yapı (${historic})`,
      source: `OSM historic=${historic}`,
      isGalataTower: false
    };
  }

  if (amenity === 'place_of_worship' || HERITAGE_BLDG_RE.test(bldg)) {
    let category = 'Tarihi Dini Yapı';
    if (/cami|mescit|mosque/i.test(`${name} ${bldg}`)) category = 'Tarihi Cami';
    else if (/kilise|church|cathedral|chapel|saint|st\./i.test(`${name} ${bldg}`)) category = 'Tarihi Kilise';
    else if (/sinagog|synagogue/i.test(`${name} ${bldg}`)) category = 'Tarihi Sinagog';
    return {
      isHeritage: true,
      category,
      label: name || category,
      source: amenity === 'place_of_worship' ? 'OSM place_of_worship' : `OSM building=${bldg}`,
      isGalataTower: false
    };
  }

  if (HERITAGE_NAME_RE.test(name)) {
    let category = 'Tarihi Anıt / Sivil Mimarlık';
    if (/saray/i.test(name)) category = 'Tarihi Saray / Konak';
    else if (/medrese/i.test(name)) category = 'Tarihi Medrese';
    else if (/han/i.test(name)) category = 'Tarihi Han';
    else if (/hamam/i.test(name)) category = 'Tarihi Hamam';
    else if (/kilise|church|saint|st\./i.test(name)) category = 'Tarihi Kilise';
    else if (/sinagog|schneidertempel/i.test(name)) category = 'Tarihi Sinagog';
    else if (/cami|mescit/i.test(name)) category = 'Tarihi Cami';
    return {
      isHeritage: true,
      category,
      label: name,
      source: tourism ? `OSM tourism=${tourism}` : 'Tarihi Envanter (OSM name)',
      isGalataTower: false
    };
  }

  return { isHeritage: false, category: null, label: name, source: null, isGalataTower: false };
}

/**
 * Bina GeoJSON koleksiyonundan tüm tescilli yapıları ve Galata Kulesi bilgisini ayıklar.
 */
export function extractHeritageBuildings(buildingsFc) {
  const features = buildingsFc?.features || [];
  const items = [];
  const byCategory = {};
  let towerFeature = null;
  let towerIndex = -1;

  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    const info = classifyHeritageFeature(f);
    if (!info.isHeritage) continue;
    items.push({ index: i, feature: f, ...info });
    byCategory[info.category] = (byCategory[info.category] || 0) + 1;
    if (info.isGalataTower && !towerFeature) {
      towerFeature = f;
      towerIndex = i;
    }
  }

  return {
    items,
    indices: items.map((x) => x.index),
    count: items.length,
    byCategory,
    towerFeature,
    towerIndex
  };
}

function featureCentroidLocal(feature, toLocal) {
  const g = feature?.geometry;
  if (!g) return null;
  const ring = g.type === 'Polygon' ? g.coordinates?.[0] : g.type === 'MultiPolygon' ? g.coordinates?.[0]?.[0] : null;
  if (!ring || ring.length < 3) return null;
  let sx = 0;
  let sz = 0;
  const n = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
    ? ring.length - 1
    : ring.length;
  for (let i = 0; i < n; i++) {
    const [lx, lz] = typeof toLocal === 'function' ? toLocal(ring[i][0], ring[i][1]) : [ring[i][0], ring[i][1]];
    sx += lx;
    sz += lz;
  }
  return { x: sx / Math.max(1, n), z: sz / Math.max(1, n) };
}

/**
 * Galata Kulesi siluet koruma bakış konilerini (Karaköy Rıhtımı ve Şişhane) yerel koordinatlarda döndürür.
 * Yerel koordinat yönü: +z = Kuzey, -z = Güney, -x = Doğu, +x = Batı (LOCAL_X_SIGN = -1).
 */
export function buildGalataViewCorridors(towerLocal, terrainYFn) {
  const tx = towerLocal?.x ?? 17;
  const tz = towerLocal?.z ?? 80;
  const sampleY = typeof terrainYFn === 'function' ? terrainYFn : () => 20;
  const towerBaseY = Number.isFinite(towerLocal?.baseY) ? towerLocal.baseY : sampleY(tx, tz);
  const towerHeightM = Number.isFinite(towerLocal?.heightM) ? towerLocal.heightM : 62.6;
  // Galata Kulesi seyir terası altı ve siluet gövde koruma hedefi (~48 m taban üstü)
  const targetOffsetM = Math.max(46, Math.min(50, towerHeightM * 0.77));
  const towerTargetY = towerBaseY + targetOffsetM;

  // 1) Karaköy Rıhtımı Bakış Noktası (Güney-Güneydoğu sahil şeridi, ~360 m)
  const karakoyX = tx - 72;
  const karakoyZ = tz - 340;
  const karakoyGroundY = Math.max(0.5, sampleY(karakoyX, karakoyZ));

  // 2) Şişhane Meydanı Bakış Noktası (Kuzeybatı sırt, ~260 m)
  const sishaneX = tx + 205;
  const sishaneZ = tz + 150;
  const sishaneGroundY = Math.max(2, sampleY(sishaneX, sishaneZ));

  return {
    tower: {
      x: tx,
      z: tz,
      baseY: towerBaseY,
      heightM: towerHeightM,
      targetY: towerTargetY
    },
    corridors: [
      {
        id: 'karakoy_rihtimi',
        name: 'Karaköy Rıhtımı Bakış Konisi',
        shortName: 'Karaköy Rıhtımı',
        observer: { x: karakoyX, z: karakoyZ, groundY: karakoyGroundY, eyeY: karakoyGroundY + 11.5 },
        target: { x: tx, z: tz, y: towerTargetY },
        halfAngleDeg: 17
      },
      {
        id: 'sishane',
        name: 'Şişhane Bakış Konisi',
        shortName: 'Şişhane',
        observer: { x: sishaneX, z: sishaneZ, groundY: sishaneGroundY, eyeY: sishaneGroundY + 13.5 },
        target: { x: tx, z: tz, y: towerTargetY },
        halfAngleDeg: 17
      }
    ]
  };
}

/**
 * Bir noktanın (px, pz) bakış konisi içindeki izdüşüm oranını (t ∈ [0,1]) ve açı sapmasını hesaplar.
 */
export function projectPointIntoCorridor(px, pz, corridor) {
  const ox = corridor.observer.x;
  const oz = corridor.observer.z;
  const dx = corridor.target.x - ox;
  const dz = corridor.target.z - oz;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-6) return null;
  const len = Math.sqrt(lenSq);
  const ux = dx / len;
  const uz = dz / len;

  const vx = px - ox;
  const vz = pz - oz;
  const along = vx * ux + vz * uz;
  const t = along / len;
  if (t < 0.18 || t > 0.88) return null;

  const perp = Math.abs(vx * (-uz) + vz * ux);
  const maxPerp = along * Math.tan((corridor.halfAngleDeg * Math.PI) / 180);
  if (perp > maxPerp) return null;

  const sightlineY = corridor.observer.eyeY + t * (corridor.target.y - corridor.observer.eyeY);
  return { t, along, perp, maxPerp, sightlineY };
}

function zonePolyPoints(z) {
  if (Array.isArray(z?.ring) && z.ring.length >= 3) {
    return z.ring.map((p) => ({ x: p[0], z: p[1] }));
  }
  if (Array.isArray(z?.polygonLocal) && z.polygonLocal.length >= 3) {
    return z.polygonLocal.map((p) => (Array.isArray(p) ? { x: p[0], z: p[1] } : { x: p.x, z: p.z }));
  }
  return [];
}

function getZonePlanHmax(z, results) {
  let r = null;
  if (results instanceof Map) r = results.get(z.id)?.metrics || results.get(z.id) || null;
  else if (Array.isArray(results)) {
    const found = results.find((item) => (item?.zoneId || item?.id) === z.id);
    r = found?.metrics || found || null;
  }
  return Number(z?.hmax ?? z?.planHmax ?? r?.planHmaxM ?? 0);
}

/**
 * Tüm imar adalarını Galata Kulesi bakış konilerine (Karaköy Rıhtımı & Şişhane) göre denetler.
 * Adanın önerilen Plan Hmax yüksekliği görüş hattını kesiyorsa ihlal kaydı üretir.
 */
export function evaluateSilhouetteCorridors({
  zones = [],
  results = null,
  buildingsFc = null,
  toLocal = null,
  terrainYFn = null,
  towerLocal = null
}) {
  const sampleY = typeof terrainYFn === 'function' ? terrainYFn : () => 20;
  let resolvedTower = towerLocal;
  if (!resolvedTower && buildingsFc) {
    const h = extractHeritageBuildings(buildingsFc);
    if (h.towerFeature) {
      const c = featureCentroidLocal(h.towerFeature, toLocal);
      if (c) {
        const baseY = sampleY(c.x, c.z);
        const hProp = Number(h.towerFeature.properties?.height || 62.6);
        resolvedTower = { x: c.x, z: c.z, baseY, heightM: Math.max(58, hProp) };
      }
    }
  }
  const setup = buildGalataViewCorridors(resolvedTower || { x: 17, z: 80, baseY: sampleY(17, 80), heightM: 62.6 }, sampleY);

  const violations = [];
  const violatingZoneIds = new Set();
  const corridorZones = new Map(setup.corridors.map((c) => [c.id, []]));

  for (const z of zones) {
    if (!z || z.isProtectedHeritage) continue;
    const poly = zonePolyPoints(z);
    if (poly.length < 3) continue;
    const planHmax = getZonePlanHmax(z, results);
    if (planHmax <= 0.5) continue;

    // Test edilecek noktalar: ada merkezi (centroid) + köşeler
    let cx = 0; let cz = 0;
    for (const p of poly) { cx += p.x; cz += p.z; }
    cx /= poly.length; cz /= poly.length;
    const testPts = [{ x: cx, z: cz }, ...poly];

    let worstViolation = null;
    for (const corr of setup.corridors) {
      let inCone = false;
      let bestAllowed = Infinity;
      let worstExcess = 0;
      let worstSample = null;

      for (const pt of testPts) {
        const proj = projectPointIntoCorridor(pt.x, pt.z, corr);
        if (!proj) continue;
        inCone = true;
        const gY = sampleY(pt.x, pt.z);
        const allowedHmax = Math.max(0, proj.sightlineY - gY);
        const topY = gY + planHmax;
        const excess = topY - proj.sightlineY;
        if (allowedHmax < bestAllowed) bestAllowed = allowedHmax;
        if (excess > worstExcess) {
          worstExcess = excess;
          worstSample = { groundY: gY, sightlineY: proj.sightlineY, topY, t: proj.t, allowedHmax };
        }
      }

      if (inCone) {
        corridorZones.get(corr.id).push({
          zoneId: z.id,
          zoneName: z.name || z.id,
          planHmax,
          allowedHmaxM: Number(bestAllowed.toFixed(1))
        });
      }

      // 0.6 m tolerans üstündeki kesmeler siluet ihlali sayılır
      if (worstSample && worstExcess > 0.6) {
        const rec = {
          zoneId: z.id,
          zoneName: z.name || z.id,
          corridorId: corr.id,
          corridorName: corr.name,
          corridorShort: corr.shortName,
          planHmaxM: Number(planHmax.toFixed(2)),
          allowedHmaxM: Number(worstSample.allowedHmax.toFixed(2)),
          excessM: Number(worstExcess.toFixed(2)),
          groundY: Number(worstSample.groundY.toFixed(2)),
          sightlineY: Number(worstSample.sightlineY.toFixed(2)),
          blockTopY: Number(worstSample.topY.toFixed(2))
        };
        if (!worstViolation || rec.excessM > worstViolation.excessM) {
          worstViolation = rec;
        }
      }
    }

    if (worstViolation) {
      violations.push(worstViolation);
      violatingZoneIds.add(z.id);
    }
  }

  return {
    tower: setup.tower,
    corridors: setup.corridors.map((c) => ({
      ...c,
      zoneCount: (corridorZones.get(c.id) || []).length,
      zonesInCone: corridorZones.get(c.id) || []
    })),
    violations,
    violatingZoneIds: Array.from(violatingZoneIds),
    violationCount: violations.length
  };
}

/**
 * 3B sahne için Tescilli Yapılar altın vurgu katmanını (heritageGroup) oluşturur.
 */
export function buildHeritageLayerMeshes({
  group,
  buildingsFc,
  toLocal,
  terrainYFn,
  floorHeight = 3.2,
  plan2D = false
}) {
  while (group.children.length) {
    const ch = group.children[0];
    group.remove(ch);
    ch.traverse?.((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose());
        else o.material.dispose();
      }
    });
  }

  const heritage = extractHeritageBuildings(buildingsFc);
  if (!heritage.count) return heritage;

  const outlineMat = new THREE.LineBasicMaterial({
    color: 0xd97706,
    transparent: true,
    opacity: 0.96,
    depthTest: !plan2D
  });
  const capMat = new THREE.MeshStandardMaterial({
    color: 0xf59e0b,
    emissive: 0x92400e,
    emissiveIntensity: plan2D ? 0.1 : 0.35,
    roughness: 0.45,
    metalness: 0.15,
    transparent: true,
    opacity: plan2D ? 0.55 : 0.42,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4
  });

  for (const item of heritage.items) {
    const g = item.feature?.geometry;
    const rings = g?.type === 'Polygon'
      ? [g.coordinates[0]]
      : g?.type === 'MultiPolygon'
        ? g.coordinates.map((p) => p[0])
        : [];
    const props = item.feature?.properties || {};
    const hRaw = Number(props.height || 0);
    const lvls = Number(props['building:levels'] || props.floors || props.levels || 0);
    const estH = item.isGalataTower
      ? Math.max(60, hRaw || 62.6)
      : Math.max(5.5, hRaw > 1 ? hRaw : (lvls > 0 ? lvls * floorHeight : 12.5));

    for (const ring of rings) {
      if (!ring || ring.length < 3) continue;
      const pts2 = [];
      let sumY = 0;
      let maxY = -Infinity;
      for (const pt of ring) {
        const [lx, lz] = toLocal(pt[0], pt[1]);
        pts2.push(new THREE.Vector2(lx, -lz));
        const gy = terrainYFn(lx, lz);
        sumY += gy;
        if (gy > maxY) maxY = gy;
      }
      if (pts2.length < 3) continue;
      const avgY = sumY / pts2.length;

      // Altın çatı / koruma şapkası + kontur
      const shape = new THREE.Shape(pts2);
      const shapeGeo = new THREE.ShapeGeometry(shape);
      shapeGeo.rotateX(-Math.PI / 2);
      const capY = plan2D ? (maxY + 2.6) : (avgY + estH + 0.85);
      const mesh = new THREE.Mesh(shapeGeo, capMat);
      mesh.position.y = capY;
      mesh.renderOrder = plan2D ? 52 : 28;
      mesh.userData = { isHeritageHighlight: true, heritageLabel: item.label, heritageCategory: item.category };
      group.add(mesh);

      const linePts = ring.map((pt) => {
        const [lx, lz] = toLocal(pt[0], pt[1]);
        const y0 = plan2D ? (maxY + 2.8) : (terrainYFn(lx, lz) + estH + 1.05);
        return new THREE.Vector3(lx, y0, lz);
      });
      if (linePts.length >= 2) {
        const lineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
        const line = new THREE.Line(lineGeo, outlineMat);
        line.renderOrder = plan2D ? 54 : 30;
        group.add(line);
      }
    }
  }

  return heritage;
}

/**
 * 3B sahne için Galata Kulesi siluet koruma bakış konilerini (Karaköy Rıhtımı & Şişhane)
 * ve ihlal eden adaların kırmızı uyarı prizmalarını oluşturur.
 */
export function buildSilhouetteOverlayGroup({
  group,
  report,
  zones = [],
  terrainYFn,
  showCones = true,
  plan2D = false
}) {
  while (group.children.length) {
    const ch = group.children[0];
    group.remove(ch);
    ch.traverse?.((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose());
        else o.material.dispose();
      }
    });
  }

  if (!report) return;

  const violMap = new Map((report.violations || []).map((v) => [v.zoneId, v]));
  const violatingCorridors = new Set((report.violations || []).map((v) => v.corridorId));

  // 1. Bakış konileri (yarı saydam zümrüt / ihlal varsa kırmızı)
  if (showCones && Array.isArray(report.corridors)) {
    for (const corr of report.corridors) {
      const hasViol = violatingCorridors.has(corr.id);
      const colorHex = hasViol ? 0xdc2626 : 0x0d9488;
      const ox = corr.observer.x;
      const oz = corr.observer.z;
      const oy = plan2D ? (corr.observer.groundY + 4) : corr.observer.eyeY;
      const tx = corr.target.x;
      const tz = corr.target.z;
      const ty = plan2D ? (corr.observer.groundY + 4) : corr.target.y;

      const dx = tx - ox;
      const dz = tz - oz;
      const len = Math.hypot(dx, dz);
      if (len < 1) continue;
      const ux = dx / len;
      const uz = dz / len;
      const px = -uz;
      const pz = ux;
      const halfW = len * Math.tan((corr.halfAngleDeg * Math.PI) / 180);

      const leftX = tx + px * halfW;
      const leftZ = tz + pz * halfW;
      const rightX = tx - px * halfW;
      const rightZ = tz - pz * halfW;

      // Koni görüş düzlemi üçgeni (gözlemci → kule hedef sol/sağ)
      const triGeo = new THREE.BufferGeometry();
      const verts = new Float32Array([
        ox, oy, oz,
        leftX, ty, leftZ,
        rightX, ty, rightZ
      ]);
      triGeo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
      triGeo.computeVertexNormals();
      const triMat = new THREE.MeshBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: hasViol ? 0.24 : 0.14,
        side: THREE.DoubleSide,
        depthWrite: false
      });
      const coneMesh = new THREE.Mesh(triGeo, triMat);
      coneMesh.renderOrder = plan2D ? 48 : 34;
      group.add(coneMesh);

      // Koni kenar ve merkez bakış çizgisi
      const borderMat = new THREE.LineBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: hasViol ? 0.95 : 0.72
      });
      const edges = [
        [new THREE.Vector3(ox, oy, oz), new THREE.Vector3(leftX, ty, leftZ)],
        [new THREE.Vector3(ox, oy, oz), new THREE.Vector3(rightX, ty, rightZ)],
        [new THREE.Vector3(ox, oy, oz), new THREE.Vector3(tx, ty, tz)]
      ];
      for (const pair of edges) {
        const lg = new THREE.BufferGeometry().setFromPoints(pair);
        const ln = new THREE.Line(lg, borderMat);
        ln.renderOrder = plan2D ? 49 : 35;
        group.add(ln);
      }

      // Gözlem noktası işaretçisi (Karaköy Rıhtımı / Şişhane)
      const obsGeo = new THREE.CylinderGeometry(4.5, 4.5, plan2D ? 1.5 : 8, 16);
      const obsMat = new THREE.MeshBasicMaterial({ color: colorHex });
      const obsPin = new THREE.Mesh(obsGeo, obsMat);
      obsPin.position.set(ox, oy + (plan2D ? 1 : 4), oz);
      obsPin.renderOrder = 50;
      group.add(obsPin);
    }
  }

  // 2. Silueti kesen ada kütleleri — parlak kırmızı kütle prizması + dış çerçeve
  if (violMap.size > 0) {
    const violMat = new THREE.MeshStandardMaterial({
      color: 0xdc2626,
      emissive: 0x991b1b,
      emissiveIntensity: 0.45,
      roughness: 0.35,
      transparent: true,
      opacity: plan2D ? 0.72 : 0.62,
      side: THREE.DoubleSide
    });
    const edgeMat = new THREE.LineBasicMaterial({ color: 0x7f1d1d });

    for (const z of zones) {
      const v = violMap.get(z.id);
      const polyPts = zonePolyPoints(z);
      if (!v || polyPts.length < 3) continue;
      const pts2 = polyPts.map((p) => new THREE.Vector2(p.x, -p.z));
      const shape = new THREE.Shape(pts2);

      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of polyPts) {
        const gy = terrainYFn(p.x, p.z);
        if (gy < minY) minY = gy;
        if (gy > maxY) maxY = gy;
      }

      if (plan2D) {
        const sg = new THREE.ShapeGeometry(shape);
        sg.rotateX(-Math.PI / 2);
        const m = new THREE.Mesh(sg, violMat);
        m.position.y = maxY + 3.2;
        m.renderOrder = 58;
        group.add(m);
      } else {
        const h = Math.max(3, v.planHmaxM);
        const eg = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false });
        eg.rotateX(-Math.PI / 2);
        const m = new THREE.Mesh(eg, violMat);
        m.position.y = minY;
        m.renderOrder = 36;
        group.add(m);

        const wire = new THREE.LineSegments(new THREE.EdgesGeometry(eg), edgeMat);
        wire.position.y = minY;
        wire.renderOrder = 37;
        group.add(wire);
      }
    }
  }
}
