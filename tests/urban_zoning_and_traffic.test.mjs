import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { computeLongitudinalRoadProfile } from '../public/src/road_platform.js';
import {
  extractUrbanBlocksFromScene,
  computeExistingBlockMetrics,
  rezoneExistingBlockBuildings,
  solveZoningBlockMassing,
  computeZoningPlanSummary,
  createZoningBlock
} from '../public/src/cad/zoning_plan_engine.js';

test('computeLongitudinalRoadProfile never sinks below steep 22% hillside near a junction', () => {
  // Steep Galata hillside climbing 22m over 100m (22% grade) starting from a lower junction at x=0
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

test('extractUrbanBlocksFromScene extracts road-bounded Urban Blocks from real Galata data with zero double-counting', () => {
  const roadsFc = JSON.parse(fs.readFileSync('public/data/vector/myroads.geojson', 'utf8'));
  const pedestrianPathsFc = JSON.parse(fs.readFileSync('public/data/vector/mypedestrian_paths.geojson', 'utf8'));
  const buildingsFc = JSON.parse(fs.readFileSync('public/data/vector/mybuildings.geojson', 'utf8'));
  const blocksFc = JSON.parse(fs.readFileSync('public/data/vector/myblocks.geojson', 'utf8'));

  let sx = 0, sz = 0, n = 0;
  for (const f of buildingsFc.features) {
    const r = f.geometry.type === 'Polygon' ? f.geometry.coordinates[0] : f.geometry.coordinates[0][0];
    for (const c of r) { sx += c[0]; sz += c[1]; n++; }
  }
  const ox = sx / n;
  const oz = sz / n;
  const toLocal = (x, y) => [x - ox, -(y - oz)];

  const blocks = extractUrbanBlocksFromScene({
    roadsFc,
    pedestrianPathsFc,
    buildingsFc,
    blocksFc,
    toLocal
  });

  assert.ok(blocks.length >= 60, `Expected >= 60 real Urban Blocks, got ${blocks.length}`);
  assert.ok(blocks.every((b) => b.origin === 'existing' && b.massingMode === 'preserve'));

  let totalBld = 0;
  const items = [];
  for (const b of blocks) {
    const res = computeExistingBlockMetrics(b, buildingsFc, toLocal);
    totalBld += res.metrics.buildingCount;
    assert.equal(res.metrics.complianceStatus, 'Existing Fabric');
    assert.ok(res.metrics.grossAreaM2 >= 80);
    items.push({ zone: b, metrics: res.metrics });
  }
  assert.ok(totalBld > 550 && totalBld <= buildingsFc.features.length,
    `Expected exclusive building count between 550 and ${buildingsFc.features.length}, got ${totalBld}`);

  const summary = computeZoningPlanSummary(items);
  assert.equal(summary.zoneCount, blocks.length);
  assert.ok(summary.totalGfaM2 > 100000);
});

test('rezoneExistingBlockBuildings updates function non-destructively without removing or altering geometry', () => {
  const toLocal = (x, y) => [x, -y];
  const buildingsFc = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, -10], [0, -10], [0, 0]]] },
        properties: { building_id: 'b1', function: 'Mixed Use', floors: 5 }
      },
      {
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [[[50, 0], [60, 0], [60, -10], [50, -10], [50, 0]]] },
        properties: { building_id: 'b2', function: 'Residential', floors: 4 }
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
  assert.equal(buildingsFc.features[0].properties.function, 'Commercial');
  assert.equal(buildingsFc.features[0].properties.urban_block_id, 'UB1');
  assert.equal(buildingsFc.features[1].properties.function, 'Residential');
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
