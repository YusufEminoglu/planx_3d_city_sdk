import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { computeLongitudinalRoadProfile } from '../public/src/road_platform.js';
import {
  DEMOGRAPHY_PARAMS,
  ZONING_CLASSES,
  classifyOsmBuilding,
  computeCityTotals,
  computeDemographicsFromGfa,
  sanitizeSceneUrbanData
} from '../public/src/core/urban_metrics.js';
import {
  extractUrbanBlocksFromScene,
  computeExistingBlockMetrics,
  rezoneExistingBlockBuildings,
  solveZoningBlockMassing,
  computeZoningPlanSummary,
  createZoningBlock,
  evaluateBlockCompliance,
  computePolylabel,
  formatBlockPlanNote,
  computePlanDiff,
  countBoundaryCrossingBuildings
} from '../public/src/cad/zoning_plan_engine.js';
import {
  DEFAULT_PARKING_CONFIG,
  generateParametricParking,
  computeCivicAmenityAudit
} from '../public/src/cad/urban_toolkit_engine.js';
import {
  buildTurkishZoningGeoJson,
  buildSinglePageA3PdfFromJpeg
} from '../public/src/cad/plan_sheet_export.js';
import {
  extractHeritageBuildings,
  evaluateSilhouetteCorridors
} from '../public/src/cad/heritage_silhouette.js';

function loadGalataDataset() {
  const roadsFc = JSON.parse(fs.readFileSync('public/data/vector/myroads.geojson', 'utf8'));
  const pedestrianPathsFc = JSON.parse(fs.readFileSync('public/data/vector/mypedestrian_paths.geojson', 'utf8'));
  const buildingsFc = JSON.parse(fs.readFileSync('public/data/vector/mybuildings.geojson', 'utf8'));
  const blocksFc = JSON.parse(fs.readFileSync('public/data/vector/myblocks.geojson', 'utf8'));
  const treesFc = JSON.parse(fs.readFileSync('public/data/vector/mytrees.geojson', 'utf8'));

  let sx = 0, sz = 0, n = 0;
  for (const f of buildingsFc.features) {
    const r = f.geometry.type === 'Polygon' ? f.geometry.coordinates[0] : f.geometry.coordinates[0][0];
    for (const c of r) { sx += c[0]; sz += c[1]; n++; }
  }
  const ox = sx / n;
  const oz = sz / n;
  // Matches LOCAL_X_SIGN = -1 in public/src/core/data.js
  const toLocal = (x, y) => [-(x - ox), y - oz];

  const layerData = {
    roadsFc,
    pedestrianPathsFc,
    buildingsFc,
    blocksFc,
    treesFc,
    hardscape: { type: 'FeatureCollection', features: [] }
  };
  const report = sanitizeSceneUrbanData(layerData);
  return { ...layerData, toLocal, report };
}

test('computeLongitudinalRoadProfile never sinks below steep 22% hillside near a junction', () => {
  const terrainYFn = (x) => 10 + 0.22 * Math.max(0, x);
  const pts = [];
  for (let x = 0; x <= 100; x += 2) {
    pts.push({ x, z: 0, along: x });
  }
  const roadLift = 1.36;
  const profile = computeLongitudinalRoadProfile(pts, {
    terrainYFn,
    roadLift,
    junctions: [{ id: 'j0', x: 0, z: 0, platformY: 10.2, radius: 4.5 }]
  });
  assert.equal(profile.ys.length, pts.length);
  for (let i = 0; i < pts.length; i++) {
    const minClearance = terrainYFn(pts[i].x, pts[i].z) + 0.55;
    assert.ok(
      profile.ys[i] >= minClearance,
      `Road station ${i} at x=${pts[i].x} sank to y=${profile.ys[i].toFixed(2)} below minClearance=${minClearance.toFixed(2)}`
    );
  }
});

test('OSM building classification routes mosques/churches/schools to P1 family and avoids M1 over-classification', () => {
  assert.equal(classifyOsmBuilding({ name: 'Arap Camii', building: 'mosque' }, 2).code, 'D1');
  assert.equal(classifyOsmBuilding({ name: 'St. Pierre Kilisesi', amenity: 'place_of_worship' }, 2).code, 'D1');
  assert.equal(classifyOsmBuilding({ name: 'Galata İlkokulu', amenity: 'school' }, 4).code, 'E1');
  assert.equal(classifyOsmBuilding({ name: 'SALT Galata Müzesi', building: 'public' }, 4).code, 'P1');
  assert.equal(classifyOsmBuilding({ name: 'Karaköy İş Hanı', building: 'commercial' }, 5).code, 'C1');
  assert.equal(classifyOsmBuilding({ name: 'Doğan Apartmanı', building: 'apartments' }, 5).code, 'R2');
  assert.equal(classifyOsmBuilding({ building: 'yes' }, 4, { footprintArea: 140, nearestRoadClass: 'residential' }).code, 'R2');
});

test('Single Source of Truth demography matches explicit Beyoglu parameters (2.9 persons/household, 95 m2/dwelling)', () => {
  assert.equal(DEMOGRAPHY_PARAMS.householdSize, 2.9);
  assert.equal(DEMOGRAPHY_PARAMS.m2PerDwelling, 95);
  const res = computeDemographicsFromGfa(9500, 'R2');
  assert.equal(res.dwellings, 100);
  assert.equal(res.population, 290);
  const park = computeDemographicsFromGfa(9500, 'G1');
  assert.equal(park.dwellings, 0);
  assert.equal(park.population, 0);
});

test('Galata sanitization + planar Urban Blocks enforce >= 200 m2 blocks, 0 boundary crossings, 0 Base Plan violations, and unified totals', () => {
  const { roadsFc, pedestrianPathsFc, buildingsFc, blocksFc, toLocal, report } = loadGalataDataset();

  assert.ok(report.outliersFixed.length >= 1, 'Expected at least 1 OSM height outlier clamped');
  assert.ok(report.outliersFixed.some((o) => o.id === 'osm_b_1204026749'), 'Expected east-edge outlier osm_b_1204026749 clamped');
  assert.equal(report.galataPlazaConverted, true);
  assert.ok(report.galataTreesRemoved >= 1);
  assert.ok(report.strayRoadsRemoved >= 1);

  const m1Share = (report.classifiedCounts.M1 || 0) / buildingsFc.features.length;
  assert.ok(m1Share < 0.45, `M1 share too high: ${(m1Share * 100).toFixed(1)}%`);
  assert.ok((report.classifiedCounts.D1 || 0) >= 5, 'Expected mosques/churches classified as D1');
  assert.ok((report.classifiedCounts.E1 || 0) >= 3, 'Expected schools classified as E1');
  assert.ok((report.classifiedCounts.P1 || 0) >= 5, 'Expected civic/cultural buildings classified as P1');

  const blocks = extractUrbanBlocksFromScene({
    roadsFc,
    pedestrianPathsFc,
    buildingsFc,
    blocksFc,
    toLocal
  });

  assert.ok(blocks.length >= 60, `Expected >= 60 urban blocks, got ${blocks.length}`);
  for (const b of blocks) {
    assert.ok(b.grossAreaM2 >= 200, `Block ${b.id} is a sliver (${b.grossAreaM2} m2 < 200 m2)`);
    assert.ok((b.buildingIndices?.length || 0) >= 1 || b.code === 'G1' || b.code === 'G2', `Non-park block ${b.id} has 0 buildings`);
  }

  const crossingCount = countBoundaryCrossingBuildings(blocks, buildingsFc, toLocal);
  assert.equal(crossingCount, 0, `Expected 0 boundary-crossing buildings, got ${crossingCount}`);

  // A1: Base Plan MUST have 0 compliance violations and Galata Tower block must show "Tescilli yapı (koruma)"
  let assignedTotal = 0;
  const items = [];
  let maxKaks = 0;
  let baseViolations = 0;
  let galataBlock = null;
  for (const b of blocks) {
    const res = computeExistingBlockMetrics(b, buildingsFc, toLocal);
    assignedTotal += res.metrics.buildingCount;
    if (res.metrics.actualKaks > maxKaks) maxKaks = res.metrics.actualKaks;
    if (res.metrics.isCompliant === false) baseViolations++;
    if (b.isProtectedHeritage) galataBlock = b;
    items.push({ zone: b, metrics: res.metrics });
  }
  assert.equal(assignedTotal, buildingsFc.features.length, 'Every building must belong to exactly 1 urban block');
  assert.ok(maxKaks < 9, `Max block KAKS should be sanitized (< 9), got ${maxKaks}`);
  assert.equal(baseViolations, 0, `A1: Base Plan must have 0 compliance violations, got ${baseViolations}`);
  assert.ok(galataBlock, 'A1: Expected Galata Tower block marked as isProtectedHeritage');
  const galataNote = formatBlockPlanNote(galataBlock, false);
  assert.ok(galataNote.includes('Tescilli yapı (koruma)'), `A1: Expected "Tescilli yapı (koruma)", got "${galataNote}"`);
  assert.ok(!galataNote.includes('Hmax=62'), `A1: Must not display Hmax=62.60 on Galata block: "${galataNote}"`);

  const cityTotals = computeCityTotals(buildingsFc, blocks);
  const zoningSummary = computeZoningPlanSummary(items);
  const civicAudit = computeCivicAmenityAudit({ buildingsFc, blocksFc, urbanBlocks: blocks, toLocal });

  assert.equal(zoningSummary.zoneCount, cityTotals.blockCount);
  assert.equal(zoningSummary.totalBuildings, cityTotals.buildingCount);
  assert.equal(zoningSummary.totalDwellings, cityTotals.dwellings);
  assert.equal(zoningSummary.totalPopulation, cityTotals.population);
  assert.equal(civicAudit.population, cityTotals.population);
  assert.equal(civicAudit.dwellings, cityTotals.dwellings);
});

test('Compliance check flags UB8 rezoned to G1 Park with buildings as non-compliant and computes Plan Diff', () => {
  const { roadsFc, pedestrianPathsFc, buildingsFc, blocksFc, toLocal } = loadGalataDataset();
  const baseBlocks = extractUrbanBlocksFromScene({ roadsFc, pedestrianPathsFc, buildingsFc, blocksFc, toLocal });
  const baseResults = new Map();
  for (const b of baseBlocks) {
    baseResults.set(b.id, computeExistingBlockMetrics(b, buildingsFc, toLocal));
  }

  const proposedBlocks = baseBlocks.map((b) => ({ ...b, ring: b.ring.map((p) => [...p]) }));
  const target = proposedBlocks.find((b) => b.id === 'UB8') || proposedBlocks.find((b) => (b.buildingIndices?.length || 0) >= 5);
  assert.ok(target, 'Expected a built urban block (UB8)');

  target.code = 'G1';
  target.taks = ZONING_CLASSES.G1.defaultTaks;
  target.kaks = ZONING_CLASSES.G1.defaultKaks;
  target.maxFloors = ZONING_CLASSES.G1.defaultMaxFloors;
  target.hmax = ZONING_CLASSES.G1.defaultHmax;

  const activeResults = new Map();
  for (const b of proposedBlocks) {
    activeResults.set(b.id, computeExistingBlockMetrics(b, buildingsFc, toLocal));
  }

  const targetRes = activeResults.get(target.id);
  assert.equal(targetRes.metrics.compliant, false, 'Rezoning built UB8 to G1 Park must trigger non-compliance');
  assert.ok(targetRes.metrics.violations.length >= 2, 'Expected TAKS/KAKS/Park building violations');
  assert.ok(targetRes.metrics.violatingBuildingCount > 0, 'Expected non-compliant buildings counted');

  const diff = computePlanDiff(baseBlocks, baseResults, proposedBlocks, activeResults);
  assert.ok(diff.changedIds.includes(target.id));
  assert.ok(diff.deltaGreenM2 > 0, 'Rezoning UB8 to G1 should increase planned green area');
  assert.ok(diff.deltaGreenPerCapitaM2 >= 0);
});

test('computePolylabel finds an interior point on a concave L-shaped block and formats unified Turkish plan note (A2/A3)', () => {
  const lShape = [[0, 0], [30, 0], [30, 8], [8, 8], [8, 30], [0, 30]];
  const [px, pz, dist] = computePolylabel(lShape, 0.5);
  assert.ok(dist >= 3.5, `Expected pole of inaccessibility radius >= 3.5, got ${dist}`);
  assert.ok(px >= 0 && px <= 30 && pz >= 0 && pz <= 30);
  assert.ok(!(px > 8 && pz > 8), `Polylabel (${px}, ${pz}) landed in concave cutout!`);

  const zone = createZoningBlock('UB12', lShape, 'R2');
  const fullNote = formatBlockPlanNote(zone, false);
  const compactNote = formatBlockPlanNote(zone, true);
  assert.ok(fullNote.includes('Plan E=2.00'), `Expected "Plan E=2.00" in "${fullNote}"`);
  assert.ok(fullNote.includes('Hmax=15.50'), `Expected "Hmax=15.50" in "${fullNote}"`);
  assert.ok(fullNote.includes('Bitişik'), `Expected "Bitişik" in "${fullNote}"`);
  assert.ok(compactNote.includes('Plan E=2.00'), `Expected "Plan E=2.00" in compact "${compactNote}"`);
  assert.ok(compactNote.includes('B-5'), `Expected "B-5" in compact "${compactNote}"`);
});

test('B1: Turkish GeoJSON uses Turkish field names and single-page A3 Landscape PDF builder produces valid PDF 1.4', () => {
  const { roadsFc, pedestrianPathsFc, buildingsFc, blocksFc, toLocal } = loadGalataDataset();
  const blocks = extractUrbanBlocksFromScene({ roadsFc, pedestrianPathsFc, buildingsFc, blocksFc, toLocal });
  const results = new Map();
  for (const b of blocks) results.set(b.id, computeExistingBlockMetrics(b, buildingsFc, toLocal));

  const fc = buildTurkishZoningGeoJson(blocks, results, (x, z) => [x, z], 'Baz Plan');
  assert.equal(fc.type, 'FeatureCollection');
  assert.equal(fc.features.length, blocks.length);
  const props = fc.features[0].properties;
  for (const key of ['ada_no', 'fonksiyon', 'taks', 'emsal', 'hmax', 'nizam']) {
    assert.ok(Object.prototype.hasOwnProperty.call(props, key), `Missing Turkish GeoJSON key: ${key}`);
  }
  const galataFeat = fc.features.find((f) => f.properties.tescilli_koruma);
  assert.ok(galataFeat, 'Expected protected Galata feature in GeoJSON');
  assert.equal(galataFeat.properties.hmax, 'Tescilli yapı (koruma)');

  // Valid minimal single-page A3 Landscape PDF (1190.55 x 841.89 pt)
  const dummyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const pdf = buildSinglePageA3PdfFromJpeg(dummyJpeg, 2480, 1754);
  const text = new TextDecoder('latin1').decode(pdf);
  assert.ok(text.startsWith('%PDF-1.4'));
  assert.ok(text.includes('/MediaBox [0 0 1190.55 841.89]'));
  assert.ok(text.includes('/Count 1'));
  assert.ok(text.trimEnd().endsWith('%%EOF'));
});

test('B2: Real Galata heritage layer detects >= 18 historic structures and Galata silhouette cones pass at 15m and warn at 40m', () => {
  const { roadsFc, pedestrianPathsFc, buildingsFc, blocksFc, toLocal } = loadGalataDataset();
  const heritage = extractHeritageBuildings(buildingsFc);
  assert.ok(heritage.count >= 18, `Expected >= 18 real heritage structures, got ${heritage.count}`);
  assert.ok(heritage.towerFeature, 'Expected Galata Kulesi in heritage layer');

  const blocks = extractUrbanBlocksFromScene({ roadsFc, pedestrianPathsFc, buildingsFc, blocksFc, toLocal });
  const results = new Map();
  for (const b of blocks) results.set(b.id, computeExistingBlockMetrics(b, buildingsFc, toLocal));

  // Realistic sloping Galata hillside model: ~3m at Karaköy shore (z=-260), ~36m at Galata Tower (z=+80)
  const hillsideY = (x, z) => Math.max(1.5, Math.min(48, 22 + z * 0.08));

  const baseRep = evaluateSilhouetteCorridors({ zones: blocks, results, buildingsFc, toLocal, terrainYFn: hillsideY });
  assert.equal(baseRep.corridors.length, 2, 'Expected Karaköy Rıhtımı and Şişhane view corridors');
  const corridorCandidate = baseRep.corridors[0].zonesInCone[0] || baseRep.corridors[1].zonesInCone[0];
  assert.ok(corridorCandidate, 'Expected at least one urban block inside Galata Tower view corridors');

  const testBlocks = blocks.map((b) => ({ ...b, ring: b.ring.map((p) => [...p]) }));
  const target = testBlocks.find((b) => b.id === corridorCandidate.zoneId);
  assert.ok(target);

  // At Hmax = 15 m, block must NOT trigger silhouette violation
  target.hmax = 15;
  const rep15 = evaluateSilhouetteCorridors({ zones: testBlocks, results, buildingsFc, toLocal, terrainYFn: hillsideY });
  assert.equal(rep15.violatingZoneIds.includes(target.id), false, `Block ${target.id} at Hmax=15m must NOT violate silhouette`);

  // At Hmax = 40 m, block MUST trigger silhouette violation!
  target.hmax = 40;
  const rep40 = evaluateSilhouetteCorridors({ zones: testBlocks, results, buildingsFc, toLocal, terrainYFn: hillsideY });
  assert.equal(rep40.violatingZoneIds.includes(target.id), true, `Block ${target.id} at Hmax=40m MUST violate Galata Tower silhouette`);
});

test('Turkish Urban Toolkit parking uses Otopark Yonetmeligi 5% accessible stalls and TRY currency', () => {
  assert.equal(DEFAULT_PARKING_CONFIG.adaPct, 5);
  const site = [[0, 0], [60, 0], [60, 40], [0, 40]];
  const res = generateParametricParking(site, DEFAULT_PARKING_CONFIG);
  assert.ok(res.metrics.totalStalls >= 30);
  assert.ok(res.metrics.adaStalls >= 1);
  assert.ok(res.metrics.estimatedCostTry > 0);
});

test('rezoneExistingBlockBuildings updates function non-destructively without removing or altering geometry', () => {
  const toLocal = (x, y) => [x, -y];
  const buildingsFc = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, -10], [0, -10], [0, 0]]] },
        properties: { building_id: 'b1', function: 'Ticaret+Konut', floors: 5 }
      },
      {
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [[[50, 0], [60, 0], [60, -10], [50, -10], [50, 0]]] },
        properties: { building_id: 'b2', function: 'Konut', floors: 4 }
      }
    ]
  };
  const zone = createZoningBlock('UB1', [[-2, -2], [14, -2], [14, 14], [-2, 14]], 'C1', {
    origin: 'existing',
    massingMode: 'preserve'
  });
  zone.buildingIndices = [0];

  const geomBefore = JSON.stringify(buildingsFc.features[0].geometry);
  const updated = rezoneExistingBlockBuildings(zone, buildingsFc, toLocal);

  assert.equal(updated, 1);
  assert.equal(buildingsFc.features.length, 2);
  assert.equal(JSON.stringify(buildingsFc.features[0].geometry), geomBefore);
  assert.equal(buildingsFc.features[0].properties.zoning_code, 'C1');
  assert.equal(buildingsFc.features[0].properties.function, 'Ticaret');
  assert.equal(buildingsFc.features[0].properties.urban_block_id, 'UB1');
  assert.equal(buildingsFc.features[1].properties.function, 'Konut');
});

test('solveZoningBlockMassing generates compliant TAKS/KAKS redevelopment buildings', () => {
  const toLocal = (x, y) => [x, -y];
  const toMeters = (x, z) => [x, -z];
  const zone = createZoningBlock('Z1', [[0, 0], [60, 0], [60, 40], [0, 40]], 'R3', {
    origin: 'custom',
    massingMode: 'parametric'
  });
  const solved = solveZoningBlockMassing(zone, {
    roadsFc: { type: 'FeatureCollection', features: [] },
    toLocal,
    toMeters,
    floorHeight: 3.2
  });
  assert.ok(solved.buildings.length >= 1);
  assert.ok(solved.metrics.actualGfaM2 > 0);
  assert.ok(solved.metrics.actualTaks <= zone.taks + 0.08);
});
