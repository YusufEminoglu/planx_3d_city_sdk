import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VERSION = '0.1.2';
const MANIFEST_SCHEMA = 'planx-3d-city-manifest/v1';
const ASSET_LIBRARY_VERSION = '2026.05-procedural-v2';

const SAMPLE_EPSG = 32635;
const SAMPLE_CRS = `EPSG:${SAMPLE_EPSG}`;
const ORIGIN_X = 500000.0;
const ORIGIN_Y = 4500000.0;
const EXTENT_M = 600.0;
const DEM_RES_M = 3.0;
const TEXTURE_RES_M = 1.0;
const BLOCK_GRID = 3;
const ROAD_WIDTH_M = 20.0;
const ROI_MARGIN_M = 8.0;

const STREAM_LOCAL_PTS = [
  [50.0, 100.0],
  [250.0, 250.0],
  [450.0, 300.0],
  [550.0, 500.0],
];

const HYPSOMETRIC_STOPS = [
  [0.0, [118, 168, 126]],
  [0.18, [150, 191, 134]],
  [0.38, [194, 210, 146]],
  [0.58, [224, 206, 152]],
  [0.76, [206, 173, 132]],
  [0.9, [182, 154, 132]],
  [1.0, [226, 221, 214]],
];

const VECTOR_TARGETS = {
  roi: 'roi.geojson',
  roads: 'myroads.geojson',
  buildings: 'mybuildings.geojson',
  blocks: 'myblocks.geojson',
  parcels: 'myparcels.geojson',
  trees: 'mytrees.geojson',
  hardscape: 'myhardscape.geojson',
  sidewalks: 'mysidewalks.geojson',
  pedestrian_paths: 'mypedestrian_paths.geojson',
  bike_lanes: 'mybikelanes.geojson',
  lights: 'mylights.geojson',
  benches: 'mybenches.geojson',
  trashbins: 'mytrashbins.geojson',
  busstops: 'mybusstops.geojson',
  fences: 'myfences.geojson',
  waterlines: 'mywaterlines.geojson',
  mosques: 'mymosques.geojson',
  tumulus: 'mytumulus.geojson',
};

const LABELS = {
  dem: 'DEM',
  plan_texture: 'Plan texture GeoTIFF',
  basemap: 'Basemap texture',
  roi: 'ROI',
  roads: 'Roads',
  buildings: 'Buildings',
  blocks: 'Blocks',
  parcels: 'Parcels',
  trees: 'Trees',
  hardscape: 'Hardscape',
  sidewalks: 'Sidewalks',
  pedestrian_paths: 'Pedestrian paths',
  bike_lanes: 'Bike lanes',
  lights: 'Lights',
  benches: 'Benches',
  trashbins: 'Trash bins',
  busstops: 'Bus stops',
  fences: 'Fences / Borders',
  waterlines: 'Water lines / Streams',
  mosques: 'Mosques',
  tumulus: 'Tumulus',
};

const VECTOR_OPTIONAL_INPUTS = [
  'dem',
  'plan_texture',
  'roi',
  'roads',
  'buildings',
  'blocks',
  'parcels',
  'trees',
  'hardscape',
  'sidewalks',
  'pedestrian_paths',
  'bike_lanes',
  'lights',
  'benches',
  'trashbins',
  'busstops',
  'fences',
  'waterlines',
  'mosques',
  'tumulus',
];

const FIELD_MAPPING_KEYS = [
  'road_hierarchy_field',
  'road_width_field',
  'building_population_field',
  'building_dwelling_field',
  'building_vehicle_field',
  'building_floors_field',
  'building_floor_area_field',
  'landuse_function_field',
  'odor_source_field',
  'tree_height_field',
  'light_angle_field',
  'bench_angle_field',
  'trashbin_angle_field',
  'busstop_angle_field',
  'block_category_field',
  'waterline_width_field',
];

const WKB_TYPES = {
  Point: 1,
  LineString: 2,
  Polygon: 3,
  MultiPoint: 4,
  MultiLineString: 5,
  MultiPolygon: 6,
};

// Deterministic 64-bit Knuth MMIX LCG matching sample.py
class LCG {
  static A = 6364136223846793005n;
  static C = 1442695040888963407n;
  static M = (1n << 64n) - 1n;

  constructor(seed = 0) {
    this._s = (BigInt(seed) * 2n + 0x9e3779b97f4a7c15n) & LCG.M;
  }

  random() {
    this._s = (LCG.A * this._s + LCG.C) & LCG.M;
    return Number(this._s >> 11n) / 9007199254740992;
  }

  uniform(low, high) {
    return low + (high - low) * this.random();
  }

  randint(low, high) {
    return low + Math.floor(this.random() * (high - low + 1));
  }

  choice(seq) {
    return seq[Math.floor(this.random() * seq.length)];
  }
}

// Krueger 3rd-order inverse UTM -> WGS84 (from crs.py)
const WGS84_A = 6378137.0;
const WGS84_F = 1.0 / 298.257223563;
const UTM_K0 = 0.9996;
const UTM_E0 = 500000.0;
const UTM_N0_SOUTH = 10000000.0;
const N_FLATTENING = WGS84_F / (2.0 - WGS84_F);
const UTM_AA =
  (WGS84_A / (1.0 + N_FLATTENING)) *
  (1.0 + N_FLATTENING ** 2 / 4.0 + N_FLATTENING ** 4 / 64.0);
const UTM_BETA = [
  N_FLATTENING / 2.0 - (2.0 * N_FLATTENING ** 2) / 3.0 + (37.0 * N_FLATTENING ** 3) / 96.0,
  N_FLATTENING ** 2 / 48.0 + N_FLATTENING ** 3 / 15.0,
  (17.0 * N_FLATTENING ** 3) / 480.0,
];
const UTM_DELTA = [
  2.0 * N_FLATTENING - (2.0 * N_FLATTENING ** 2) / 3.0 - 2.0 * N_FLATTENING ** 3,
  (7.0 * N_FLATTENING ** 2) / 3.0 - (8.0 * N_FLATTENING ** 3) / 5.0,
  (56.0 * N_FLATTENING ** 3) / 15.0,
];

function utmToLonLat(x, y, zone, northern = true) {
  const lam0 = (((zone - 1) * 6 - 180 + 3) * Math.PI) / 180.0;
  const xi = (y - (northern ? 0.0 : UTM_N0_SOUTH)) / (UTM_K0 * UTM_AA);
  const eta = (x - UTM_E0) / (UTM_K0 * UTM_AA);
  let xiP = xi;
  let etaP = eta;
  for (let i = 0; i < UTM_BETA.length; i++) {
    const j = i + 1;
    xiP -= UTM_BETA[i] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    etaP -= UTM_BETA[i] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xiP) / Math.cosh(etaP));
  let phi = chi;
  for (let i = 0; i < UTM_DELTA.length; i++) {
    const j = i + 1;
    phi += UTM_DELTA[i] * Math.sin(2 * j * chi);
  }
  const lam = lam0 + Math.atan2(Math.sinh(etaP), Math.cos(xiP));
  return [(lam * 180.0) / Math.PI, (phi * 180.0) / Math.PI];
}

function distToStream(lx, ly) {
  let best = Infinity;
  for (let i = 0; i < STREAM_LOCAL_PTS.length - 1; i++) {
    const [ax, ay] = STREAM_LOCAL_PTS[i];
    const [bx, by] = STREAM_LOCAL_PTS[i + 1];
    const vx = bx - ax;
    const vy = by - ay;
    const denom = vx * vx + vy * vy;
    let t = ((lx - ax) * vx + (ly - ay) * vy) / denom;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const dx = lx - (ax + t * vx);
    const dy = ly - (ay + t * vy);
    const d2 = dx * dx + dy * dy;
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

function sampleElevation(lx, ly) {
  const u = lx / EXTENT_M;
  const v = ly / EXTENT_M;
  const baseSlope = 36.0 + 18.0 * (1.0 - u) + 14.0 * v;
  const nwRidge = 74.0 * Math.exp(-(((u - 0.14) / 0.3) ** 2 + ((v - 0.84) / 0.28) ** 2));
  const seRidge = 52.0 * Math.exp(-(((u - 0.87) / 0.27) ** 2 + ((v - 0.17) / 0.29) ** 2));
  const neKnoll = 24.0 * Math.exp(-(((u - 0.78) / 0.22) ** 2 + ((v - 0.8) / 0.22) ** 2));
  const spurs =
    4.5 * Math.sin(u * 9.5 + v * 4.2) * Math.cos(v * 7.0 - u * 3.1) +
    2.2 * Math.cos(u * 17.0 - v * 13.0);
  const d = distToStream(lx, ly);
  const trough = -19.5 * Math.exp(-((d / 68.0) ** 2)) - 4.2 * Math.exp(-((d / 14.0) ** 2));
  return Math.max(18.0, baseSlope + nwRidge + seRidge + neKnoll + spurs + trough);
}

function hypsometricColor(t) {
  const tc = Math.max(0, Math.min(1, t));
  for (let i = 0; i < HYPSOMETRIC_STOPS.length - 1; i++) {
    const [t0, c0] = HYPSOMETRIC_STOPS[i];
    const [t1, c1] = HYPSOMETRIC_STOPS[i + 1];
    if (tc <= t1) {
      const f = t1 > t0 ? (tc - t0) / (t1 - t0) : 0;
      return [
        c0[0] + (c1[0] - c0[0]) * f,
        c0[1] + (c1[1] - c0[1]) * f,
        c0[2] + (c1[2] - c0[2]) * f,
      ];
    }
  }
  const last = HYPSOMETRIC_STOPS[HYPSOMETRIC_STOPS.length - 1][1];
  return [last[0], last[1], last[2]];
}

// Baseline GeoTIFF writer (little-endian, DEFLATE strips, GeoTIFF tags)
const T_ASCII = 2;
const T_SHORT = 3;
const T_LONG = 4;
const T_DOUBLE = 12;

function packTagValues(ftype, values) {
  if (ftype === T_ASCII) {
    return Buffer.from(values, 'ascii');
  }
  if (ftype === T_SHORT) {
    const buf = Buffer.alloc(values.length * 2);
    for (let i = 0; i < values.length; i++) buf.writeUInt16LE(values[i], i * 2);
    return buf;
  }
  if (ftype === T_LONG) {
    const buf = Buffer.alloc(values.length * 4);
    for (let i = 0; i < values.length; i++) buf.writeUInt32LE(values[i] >>> 0, i * 4);
    return buf;
  }
  if (ftype === T_DOUBLE) {
    const buf = Buffer.alloc(values.length * 8);
    for (let i = 0; i < values.length; i++) buf.writeDoubleLE(values[i], i * 8);
    return buf;
  }
  throw new Error(`Unsupported TIFF field type: ${ftype}`);
}

function writeGeoTiff(outPath, { rawBytes, rows, cols, bands, bits, sampleFormat, origin, pixelSize, epsg, nodata }) {
  const itemSize = bits / 8;
  const rowBytes = cols * bands * itemSize;
  const rowsPerStrip = Math.max(1, Math.min(rows, Math.floor((64 * 1024) / Math.max(1, rowBytes))));
  const strips = [];
  for (let start = 0; start < rows; start += rowsPerStrip) {
    const end = Math.min(rows, start + rowsPerStrip);
    const chunk = rawBytes.subarray(start * rowBytes, end * rowBytes);
    strips.push(zlib.deflateSync(chunk, { level: 6 }));
  }

  const px = Math.abs(pixelSize[0]);
  const py = Math.abs(pixelSize[1]);
  const photometric = bands >= 3 && bits === 8 && sampleFormat === 1 ? 2 : 1;

  const headerSize = 8;
  const stripOffsets = [];
  let pos = headerSize;
  for (const s of strips) {
    stripOffsets.push(pos);
    pos += s.length;
  }
  const padToIfd = pos % 2;
  const ifdOffset = pos + padToIfd;

  const tags = [
    [256, T_LONG, [cols]],
    [257, T_LONG, [rows]],
    [258, T_SHORT, Array(bands).fill(bits)],
    [259, T_SHORT, [8]], // DEFLATE
    [262, T_SHORT, [photometric]],
    [273, T_LONG, stripOffsets],
    [277, T_SHORT, [bands]],
    [278, T_LONG, [rowsPerStrip]],
    [279, T_LONG, strips.map((s) => s.length)],
    [284, T_SHORT, [1]], // chunky
    [339, T_SHORT, Array(bands).fill(sampleFormat)],
    [33550, T_DOUBLE, [px, py, 0.0]],
    [33922, T_DOUBLE, [0.0, 0.0, 0.0, origin[0], origin[1], 0.0]],
  ];

  if (epsg) {
    const geographic = epsg === 4326;
    const keys = [
      1, 1, 0, 3,
      1024, 0, 1, geographic ? 2 : 1,
      1025, 0, 1, 1,
      geographic ? 2048 : 3072, 0, 1, epsg,
    ];
    tags.push([34735, T_SHORT, keys]);
  }
  if (nodata !== null && nodata !== undefined) {
    const nodataStr = Number.isInteger(nodata) ? `${nodata}\0` : `${String(nodata)}\0`;
    tags.push([42113, T_ASCII, nodataStr]);
  }
  tags.sort((a, b) => a[0] - b[0]);

  const ifdSize = 2 + 12 * tags.length + 4;
  const valuePos = ifdOffset + ifdSize;
  const entryBuffers = [];
  const blobBuffers = [];
  let blobLength = 0;

  for (const [tag, ftype, values] of tags) {
    const payload = packTagValues(ftype, values);
    const count = ftype === T_ASCII ? payload.length : values.length;
    const entry = Buffer.alloc(12);
    entry.writeUInt16LE(tag, 0);
    entry.writeUInt16LE(ftype, 2);
    entry.writeUInt32LE(count, 4);
    if (payload.length <= 4) {
      payload.copy(entry, 8);
    } else {
      entry.writeUInt32LE(valuePos + blobLength, 8);
      blobBuffers.push(payload);
      blobLength += payload.length;
      if (blobLength % 2 === 1) {
        blobBuffers.push(Buffer.from([0]));
        blobLength += 1;
      }
    }
    entryBuffers.push(entry);
  }

  const header = Buffer.alloc(8);
  header.write('II', 0, 'ascii');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(ifdOffset, 4);

  const ifdCount = Buffer.alloc(2);
  ifdCount.writeUInt16LE(tags.length, 0);
  const nextIfd = Buffer.alloc(4);

  const parts = [header, ...strips];
  if (padToIfd) parts.push(Buffer.from([0]));
  parts.push(ifdCount, ...entryBuffers, nextIfd, ...blobBuffers);

  fs.writeFileSync(outPath, Buffer.concat(parts));
  return {
    width: cols,
    height: rows,
    crs: epsg ? `EPSG:${epsg}` : null,
    bounds: {
      minX: origin[0],
      minY: origin[1] - py * rows,
      maxX: origin[0] + px * cols,
      maxY: origin[1],
    },
  };
}

function generateSampleDem(outPath, seed = 42) {
  const n = Math.round(EXTENT_M / DEM_RES_M);
  const rnd = new LCG(seed);
  const floats = new Float32Array(n * n);
  for (let r = 0; r < n; r++) {
    const ly = EXTENT_M - (r + 0.5) * DEM_RES_M;
    for (let c = 0; c < n; c++) {
      const lx = (c + 0.5) * DEM_RES_M;
      const jitter = rnd.uniform(-0.18, 0.18);
      floats[r * n + c] = sampleElevation(lx, ly) + jitter;
    }
  }
  const rawBytes = Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
  return writeGeoTiff(outPath, {
    rawBytes,
    rows: n,
    cols: n,
    bands: 1,
    bits: 32,
    sampleFormat: 3,
    origin: [ORIGIN_X, ORIGIN_Y + EXTENT_M],
    pixelSize: [DEM_RES_M, -DEM_RES_M],
    epsg: SAMPLE_EPSG,
    nodata: -9999.0,
  });
}

function generateSamplePlanTexture(outPath) {
  const n = Math.round(EXTENT_M / TEXTURE_RES_M);
  const step = TEXTURE_RES_M;
  const elevations = new Float32Array(n * n);
  let zMin = Infinity;
  let zMax = -Infinity;

  for (let r = 0; r < n; r++) {
    const ly = EXTENT_M - (r + 0.5) * TEXTURE_RES_M;
    for (let c = 0; c < n; c++) {
      const lx = (c + 0.5) * TEXTURE_RES_M;
      const z = sampleElevation(lx, ly);
      elevations[r * n + c] = z;
      if (z < zMin) zMin = z;
      if (z > zMax) zMax = z;
    }
  }

  const zSpan = Math.max(1.0, zMax - zMin);
  const rawBytes = Buffer.allocUnsafe(n * n * 3);
  const radToDeg = 180.0 / Math.PI;

  for (let r = 0; r < n; r++) {
    const ly = EXTENT_M - (r + 0.5) * TEXTURE_RES_M;
    const lyPlus = Math.min(EXTENT_M, ly + step);
    const lyMinus = Math.max(0.0, ly - step);
    for (let c = 0; c < n; c++) {
      const lx = (c + 0.5) * TEXTURE_RES_M;
      const idx = r * n + c;
      const z = elevations[idx];

      const lxPlus = Math.min(EXTENT_M, lx + step);
      const lxMinus = Math.max(0.0, lx - step);
      const zx = (sampleElevation(lxPlus, ly) - sampleElevation(lxMinus, ly)) / (2.0 * step);
      const zy = (sampleElevation(lx, lyPlus) - sampleElevation(lx, lyMinus)) / (2.0 * step);

      const inv = 1.0 / Math.sqrt(zx * zx + zy * zy + 1.0);
      const nx = -zx * inv;
      const ny = -zy * inv;
      const nz = inv;
      const slope = Math.acos(Math.max(-1.0, Math.min(1.0, nz))) * radToDeg;
      const shade =
        0.42 +
        0.52 * Math.max(0.0, nx * -0.5 + ny * 0.5 + nz * 0.7071) +
        0.16 * Math.max(0.0, nx * 0.42 + ny * 0.42 + nz * 0.8049);

      let [cr, cg, cb] = hypsometricColor((z - zMin) / zSpan);

      if (slope > 18.0) {
        const t = Math.min(0.65, (slope - 18.0) / 28.0);
        cr = cr * (1 - t) + 168.0 * t;
        cg = cg * (1 - t) + 158.0 * t;
        cb = cb * (1 - t) + 148.0 * t;
      }

      const d = distToStream(lx, ly);
      if (d < 5.5) {
        const t = Math.max(0.0, Math.min(0.85, (5.5 - d) / 4.0));
        cr = cr * (1 - t) + 64.0 * t;
        cg = cg * (1 - t) + 136.0 * t;
        cb = cb * (1 - t) + 188.0 * t;
      }

      cr *= shade;
      cg *= shade;
      cb *= shade;

      const grad = Math.max(0.08, Math.hypot(zx, zy) * step);
      const modMajor = (((z + 12.5) % 25.0) + 25.0) % 25.0;
      const modMinor = (((z + 2.5) % 5.0) + 5.0) % 5.0;
      const dMajor = Math.abs(modMajor - 12.5) / grad;
      const dMinor = Math.abs(modMinor - 2.5) / grad;

      if (dMajor < 1.15) {
        const t = 0.52 * (1.0 - dMajor / 1.15);
        cr = cr * (1 - t) + 92.0 * t;
        cg = cg * (1 - t) + 66.0 * t;
        cb = cb * (1 - t) + 44.0 * t;
      } else if (dMinor < 0.85) {
        const t = 0.26 * (1.0 - dMinor / 0.85);
        cr = cr * (1 - t) + 112.0 * t;
        cg = cg * (1 - t) + 86.0 * t;
        cb = cb * (1 - t) + 60.0 * t;
      }

      const offset = idx * 3;
      rawBytes[offset] = Math.max(0, Math.min(255, Math.round(cr)));
      rawBytes[offset + 1] = Math.max(0, Math.min(255, Math.round(cg)));
      rawBytes[offset + 2] = Math.max(0, Math.min(255, Math.round(cb)));
    }
  }

  return writeGeoTiff(outPath, {
    rawBytes,
    rows: n,
    cols: n,
    bands: 3,
    bits: 8,
    sampleFormat: 1,
    origin: [ORIGIN_X, ORIGIN_Y + EXTENT_M],
    pixelSize: [TEXTURE_RES_M, -TEXTURE_RES_M],
    epsg: SAMPLE_EPSG,
    nodata: null,
  });
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function rectangle(x0, y0, x1, y1) {
  const rx0 = round3(x0);
  const ry0 = round3(y0);
  const rx1 = round3(x1);
  const ry1 = round3(y1);
  return {
    type: 'Polygon',
    coordinates: [
      [
        [rx0, ry0],
        [rx1, ry0],
        [rx1, ry1],
        [rx0, ry1],
        [rx0, ry0],
      ],
    ],
  };
}

function feature(geometry, properties) {
  return { type: 'Feature', properties, geometry };
}

// Interior-only road definitions in local [0..600] coordinates (no roads along
// the 4 outer ROI boundaries): two crossing arterial boulevards, two crossing
// collector avenues, and four internal residential local T-streets.
function sampleRoadDefs() {
  const cell = EXTENT_M / BLOCK_GRID; // 200 m
  const edgeStop = 18.0; // keep road stubs cleanly inside ROI
  return [
    // Primary East-West Arterial Boulevard (y = 200)
    { id: 'R1', road_type: 'arterial', width: 14.0, pts: [[edgeStop, cell], [EXTENT_M - edgeStop, cell]] },
    // Primary North-South Arterial Boulevard (x = 200) — crosses R1 at (200, 200) -> Roundabout
    { id: 'R2', road_type: 'arterial', width: 14.0, pts: [[cell, edgeStop], [cell, EXTENT_M - edgeStop]] },
    // Secondary East-West Collector Avenue (y = 400)
    { id: 'R3', road_type: 'collector', width: 9.5, pts: [[edgeStop, cell * 2], [EXTENT_M - edgeStop, cell * 2]] },
    // Secondary North-South Collector Avenue (x = 400)
    { id: 'R4', road_type: 'collector', width: 9.5, pts: [[cell * 2, edgeStop], [cell * 2, EXTENT_M - edgeStop]] },
    // Internal Local Streets forming realistic T-junctions inside blocks (never on ROI edges)
    { id: 'R5', road_type: 'local', width: 7.0, pts: [[100.0, cell * 2], [100.0, EXTENT_M - 34.0]] },
    { id: 'R6', road_type: 'local', width: 7.0, pts: [[cell * 2, 500.0], [EXTENT_M - 34.0, 500.0]] },
    { id: 'R7', road_type: 'local', width: 7.0, pts: [[500.0, cell], [500.0, cell * 2]] },
    { id: 'R8', road_type: 'local', width: 7.0, pts: [[cell, 100.0], [34.0, 100.0]] },
  ];
}

function distPointToSeg(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const l2 = vx * vx + vy * vy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / l2));
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}

function minRoadClearanceLocal(lx, ly, roadDefs) {
  let best = Infinity;
  for (const r of roadDefs) {
    const halfCorridor = r.width * 0.5 + (r.road_type === 'arterial' ? 4.8 : r.road_type === 'collector' ? 3.8 : 2.8);
    for (let i = 1; i < r.pts.length; i++) {
      const d = distPointToSeg(lx, ly, r.pts[i - 1][0], r.pts[i - 1][1], r.pts[i][0], r.pts[i][1]) - halfCorridor;
      if (d < best) best = d;
    }
  }
  return best;
}

function blockCells() {
  const cell = EXTENT_M / BLOCK_GRID;
  const roadInset = ROAD_WIDTH_M * 0.5 + 1.5; // 11.5 m clear of interior boulevard/collector ROW
  const localInset = 6.8;
  const outerInset = ROI_MARGIN_M;
  const cells = [];

  for (let r = 0; r < BLOCK_GRID; r++) {
    for (let c = 0; c < BLOCK_GRID; c++) {
      const lx0 = c === 0 ? outerInset : c * cell + roadInset;
      const lx1 = c === BLOCK_GRID - 1 ? EXTENT_M - outerInset : (c + 1) * cell - roadInset;
      const ly0 = r === 0 ? outerInset : r * cell + roadInset;
      const ly1 = r === BLOCK_GRID - 1 ? EXTENT_M - outerInset : (r + 1) * cell - roadInset;

      // Split the 4 blocks traversed by internal local T-streets cleanly into sub-blocks.
      if (c === 0 && r === 2) {
        // Split by R5 (x = 100)
        cells.push([c, r, ORIGIN_X + lx0, ORIGIN_Y + ly0, ORIGIN_X + (100 - localInset), ORIGIN_Y + ly1]);
        cells.push([c, r, ORIGIN_X + (100 + localInset), ORIGIN_Y + ly0, ORIGIN_X + lx1, ORIGIN_Y + ly1]);
      } else if (c === 2 && r === 2) {
        // Split by R6 (y = 500)
        cells.push([c, r, ORIGIN_X + lx0, ORIGIN_Y + ly0, ORIGIN_X + lx1, ORIGIN_Y + (500 - localInset)]);
        cells.push([c, r, ORIGIN_X + lx0, ORIGIN_Y + (500 + localInset), ORIGIN_X + lx1, ORIGIN_Y + ly1]);
      } else if (c === 2 && r === 1) {
        // Split by R7 (x = 500)
        cells.push([c, r, ORIGIN_X + lx0, ORIGIN_Y + ly0, ORIGIN_X + (500 - localInset), ORIGIN_Y + ly1]);
        cells.push([c, r, ORIGIN_X + (500 + localInset), ORIGIN_Y + ly0, ORIGIN_X + lx1, ORIGIN_Y + ly1]);
      } else if (c === 0 && r === 0) {
        // Split by R8 (y = 100)
        cells.push([c, r, ORIGIN_X + lx0, ORIGIN_Y + ly0, ORIGIN_X + lx1, ORIGIN_Y + (100 - localInset)]);
        cells.push([c, r, ORIGIN_X + lx0, ORIGIN_Y + (100 + localInset), ORIGIN_X + lx1, ORIGIN_Y + ly1]);
      } else {
        cells.push([c, r, ORIGIN_X + lx0, ORIGIN_Y + ly0, ORIGIN_X + lx1, ORIGIN_Y + ly1]);
      }
    }
  }
  return cells;
}

function generateSampleLayers(seed = 7) {
  const layers = {};
  const roadDefs = sampleRoadDefs();

  layers.roi = {
    name: 'sample_roi',
    geometryType: 'Polygon',
    features: [
      feature(
        rectangle(ORIGIN_X, ORIGIN_Y, ORIGIN_X + EXTENT_M, ORIGIN_Y + EXTENT_M),
        { name: 'Study area' }
      ),
    ],
  };

  const blockFunctions = [
    'RESIDENTIAL',
    'RESIDENTIAL',
    'COMMERCIAL',
    'MIXED',
    'EDUCATION',
    'HEALTH',
    'PARK',
    'RESIDENTIAL',
    'RESIDENTIAL',
    'RESIDENTIAL',
    'MIXED',
    'COMMERCIAL',
    'RESIDENTIAL',
  ];
  const cells = blockCells();
  layers.blocks = {
    name: 'sample_blocks',
    geometryType: 'Polygon',
    features: cells.map(([, , x0, y0, x1, y1], i) =>
      feature(rectangle(x0, y0, x1, y1), {
        block_id: `B${i + 1}`,
        function: blockFunctions[i % blockFunctions.length],
      })
    ),
  };

  const rnd = new LCG(seed);
  const functions = ['RESIDENTIAL', 'COMMERCIAL', 'MIXED', 'EDUCATION', 'HEALTH'];
  const buildings = [];
  let bid = 0;
  for (const [, , x0, y0, x1, y1] of cells) {
    const cellW = x1 - x0;
    const cellH = y1 - y0;
    const areaScale = Math.max(0.45, Math.min(1.0, (cellW * cellH) / (175 * 175)));
    const count = Math.max(2, Math.round(rnd.randint(4, 7) * areaScale));
    for (let k = 0; k < count; k++) {
      const bw = Math.min(cellW * 0.45, rnd.uniform(11.0, 22.0));
      const bh = Math.min(cellH * 0.45, rnd.uniform(11.0, 22.0));
      if (bw < 7 || bh < 7) continue;
      let placed = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        const cx = rnd.uniform(x0 + bw * 0.55 + 2.5, x1 - bw * 0.55 - 2.5);
        const cy = rnd.uniform(y0 + bh * 0.55 + 2.5, y1 - bh * 0.55 - 2.5);
        const lx = cx - ORIGIN_X;
        const ly = cy - ORIGIN_Y;
        const clear = minRoadClearanceLocal(lx, ly, roadDefs);
        const diagR = Math.hypot(bw, bh) * 0.52;
        if (clear >= diagR + 1.5 && Math.hypot(lx - 200, ly - 200) > diagR + 18.0) {
          placed = [cx, cy];
          break;
        }
      }
      if (!placed) continue;
      const [cx, cy] = placed;
      const floors = rnd.randint(2, 9);
      bid += 1;
      buildings.push(
        feature(rectangle(cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2), {
          building_id: `B${bid}`,
          floors,
          function: rnd.choice(functions),
          aream2: Math.round(bw * bh * 10) / 10,
        })
      );
    }
  }
  layers.buildings = {
    name: 'sample_buildings',
    geometryType: 'Polygon',
    features: buildings,
  };

  layers.roads = {
    name: 'sample_roads',
    geometryType: 'LineString',
    features: roadDefs.map((r) =>
      feature(
        {
          type: 'LineString',
          coordinates: r.pts.map(([lx, ly]) => [round3(ORIGIN_X + lx), round3(ORIGIN_Y + ly)]),
        },
        {
          road_id: r.id,
          road_type: r.road_type,
          width: r.width,
        }
      )
    ),
  };

  const trnd = new LCG(seed + 4);
  const trees = [];
  for (const [, , x0, y0, x1, y1] of cells) {
    const count = trnd.randint(5, 11);
    for (let k = 0; k < count; k++) {
      const tx = round3(trnd.uniform(x0 + 2, x1 - 2));
      const ty = round3(trnd.uniform(y0 + 2, y1 - 2));
      if (minRoadClearanceLocal(tx - ORIGIN_X, ty - ORIGIN_Y, roadDefs) < 2.2) continue;
      trees.push(
        feature(
          { type: 'Point', coordinates: [tx, ty] },
          {
            tree_id: `T${trees.length + 1}`,
            height: Math.round(trnd.uniform(5.5, 12.5) * 10) / 10,
          }
        )
      );
    }
  }
  layers.trees = {
    name: 'sample_trees',
    geometryType: 'Point',
    features: trees,
  };

  const [, , fx0, fy0, fx1, fy1] = cells[4];
  layers.fences = {
    name: 'sample_fences',
    geometryType: 'Polygon',
    features: [
      feature(rectangle(fx0 + 2.0, fy0 + 2.0, fx1 - 2.0, fy1 - 2.0), {
        fence_id: 'Center Fence',
      }),
    ],
  };

  layers.waterlines = {
    name: 'sample_waterlines',
    geometryType: 'LineString',
    features: [
      feature(
        {
          type: 'LineString',
          coordinates: STREAM_LOCAL_PTS.map(([px, py]) => [
            round3(ORIGIN_X + px),
            round3(ORIGIN_Y + py),
          ]),
        },
        { stream_id: 'Stream A', width: 4.5 }
      ),
    ],
  };

  return layers;
}

function layerManifestEntry(key, target, empty, source = null, crs = null, extra = null) {
  return {
    key,
    label: LABELS[key],
    target,
    required: false,
    optional: true,
    empty: Boolean(empty),
    sourceLayer: source,
    crs,
    ...(extra || {}),
  };
}

export function generateSampleData(dataDir = path.join(__dirname, 'public', 'data')) {
  const vectorDir = path.join(dataDir, 'vector');
  const demDir = path.join(dataDir, 'dem');
  const textureDir = path.join(dataDir, 'texture');

  fs.mkdirSync(vectorDir, { recursive: true });
  fs.mkdirSync(demDir, { recursive: true });
  fs.mkdirSync(textureDir, { recursive: true });

  const inputs = [];

  const demInfo = generateSampleDem(path.join(demDir, 'mydem.tif'));
  inputs.push(
    layerManifestEntry('dem', 'dem/mydem.tif', false, 'sample_dem', demInfo.crs, {
      width: demInfo.width,
      height: demInfo.height,
      source: 'sample_dem',
    })
  );

  const texInfo = generateSamplePlanTexture(path.join(textureDir, 'siteplan.tif'));
  const terrainTexture = {
    key: 'plan_texture',
    target: 'texture/siteplan.tif',
    label: LABELS.plan_texture,
    sourceLayer: 'sample_plan_texture',
    bounds: texInfo.bounds,
  };
  inputs.push(
    layerManifestEntry('plan_texture', 'texture/siteplan.tif', false, 'sample_plan_texture', texInfo.crs, {
      width: texInfo.width,
      height: texInfo.height,
    })
  );

  const sampleLayers = generateSampleLayers();
  const crsMember = {
    type: 'name',
    properties: { name: `urn:ogc:def:crs:EPSG::${SAMPLE_EPSG}` },
  };

  for (const [key, filename] of Object.entries(VECTOR_TARGETS)) {
    const outPath = path.join(vectorDir, filename);
    const layer = sampleLayers[key];
    if (!layer) {
      fs.writeFileSync(outPath, JSON.stringify({ type: 'FeatureCollection', features: [] }), 'utf-8');
      inputs.push(layerManifestEntry(key, `vector/${filename}`, true));
    } else {
      const payload = {
        type: 'FeatureCollection',
        name: layer.name,
        features: layer.features,
        crs: crsMember,
      };
      fs.writeFileSync(outPath, JSON.stringify(payload), 'utf-8');
      inputs.push(
        layerManifestEntry(key, `vector/${filename}`, layer.features.length === 0, layer.name, SAMPLE_CRS, {
          featureCount: layer.features.length,
          geometryType: layer.geometryType,
          wkbType: WKB_TYPES[layer.geometryType] || 0,
        })
      );
    }
  }

  const cx = ORIGIN_X + EXTENT_M / 2.0;
  const cy = ORIGIN_Y + EXTENT_M / 2.0;
  const controlXy = [
    [cx, cy],
    [cx + 1000.0, cy],
    [cx, cy + 1000.0],
  ];
  const controlPoints = controlXy.map(([x, y]) => {
    const [lon, lat] = utmToLonLat(x, y, 35, true);
    return {
      xy: [round3(x), round3(y)],
      lonLat: [Number(lon.toFixed(9)), Number(lat.toFixed(9))],
    };
  });
  const latitude = Number(controlPoints[0].lonLat[1].toFixed(6));

  const fieldMappings = {};
  for (const k of FIELD_MAPPING_KEYS) fieldMappings[k] = null;

  const assetPools = {
    pedestrians: { count: 4, variants: ['Commuter', 'Urban Casual', 'Office', 'Student'] },
    cars: { count: 4, variants: ['Graphite', 'Slate', 'Teal', 'White'] },
    trees: {
      count: 8,
      variants: [
        'Street Linden',
        'Plane',
        'Compact Maple',
        'Columnar',
        'Broadleaf',
        'Pine',
        'Olive',
        'Cypress',
      ],
    },
    lights: { count: 4, variants: ['Modern Arc', 'Dual Head', 'Slim Post', 'Bollard Path'] },
    benches: { count: 4, variants: ['Wood Plank', 'Concrete Slab', 'Curved Metal', 'Slim Urban'] },
    bins: { count: 4, variants: ['Square Box', 'Dual Recycle', 'Cylinder', 'Compact'] },
    busstops: { count: 4, variants: ['Glass Shelter', 'Minimal Canopy', 'Steel Canopy', 'Wood Cabin'] },
    facades: {
      count: 4,
      variants: ['ApartmentTextureA', 'ApartmentTextureB', 'ApartmentTextureC', 'ApartmentTextureD'],
    },
    roofs: { count: 4, variants: ['ClayTile', 'Slate', 'Shingle', 'MetalSeam'] },
    paving: { count: 4, variants: ['Asphalt', 'GraniteSlab', 'Cobblestone', 'ConcreteSlab'] },
  };

  const manifest = {
    schema: MANIFEST_SCHEMA,
    plugin: 'planx_3d_city',
    generator: `planx-3d-city ${VERSION}`,
    version: VERSION,
    mode: 'vector',
    flexibleInputs: true,
    exportedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    project: { title: 'PlanX 3D City Sample', fileName: '' },
    requiredInputs: [],
    optionalInputs: VECTOR_OPTIONAL_INPUTS,
    terrainTexture,
    baseMapTexture: null,
    roadAccess: null,
    fieldMappings,
    analysisDefaults: {
      roadColorMode: 'Default',
      windDirectionDeg: 315.0,
      windPlumeDistance: 180.0,
      screeningLabel: 'Planning screening / design review',
    },
    viewerDefaults: {
      atmospherePreset: 'Midday Sunlight Clean',
      buildingMode: 'Auto Smart Massing',
      terrainAnalysisMode: 'Texture',
      topoContours: 'Auto',
      showTerrainTexture: true,
      showTerrainSides: true,
      terrainSideDrop: 5.0,
      terrainSideColor: '#d9fbf5',
      demMeshQuality: 160,
      terrainEdgeFeatherMeters: 15.0,
      demZScale: 1.0,
      rasterAlphaBlending: true,
      showOutsideRoiTerrain: true,
      terrainOutsideColor: '#edf2ef',
      terrainSmoothingPasses: 2,
      terrainSmoothingStrength: 0.45,
      terrainMaxSlope: 0.75,
      facadeTextureScale: 4.85,
      showXyzTiles: false,
      assetTheme: 'Modern Urban',
      flattenIslands: true,
      islandPlateauTransition: 6.0,
      showIslands: true,
      islandTransparency: 0.55,
      latitude,
      dayOfYear: 172,
      treeRenderMode: 'Stylized',
      treeRandomize: true,
      treeVariantCount: 8,
      treeHeightRandomExpr: '',
      showRoadMarkings: true,
      showFurniture: true,
      showLights: true,
      showTrafficSignals: true,
      showStreetSigns: true,
      showBenches: true,
      showBins: true,
      showBusStops: true,
      showTrees: true,
      showCars: true,
      showPedestrians: true,
      showLedges: true,
      showStorefronts: true,
      buildingSetback: 1.2,
      ledgeProjection: 0.15,
      showZoningEnvelopes: false,
      highlightViolations: true,
      zoningSetback: 3.0,
      zoningMaxHeight: 40.0,
    },
    assetLibraryVersion: ASSET_LIBRARY_VERSION,
    assetTheme: 'Modern Urban',
    assetPools,
    pedestrianStyle: {
      model: 'procedural-low-poly',
      limbs: true,
      walkCycle: true,
      palette: assetPools.pedestrians.variants,
    },
    inputs,
    georeference: {
      crs: SAMPLE_CRS,
      controlPoints,
    },
    sceneBounds: {
      minX: ORIGIN_X,
      minY: ORIGIN_Y,
      maxX: ORIGIN_X + EXTENT_M,
      maxY: ORIGIN_Y + EXTENT_M,
    },
    summary: {
      emptyOptionalInputs: inputs.filter((i) => i.optional && i.empty).map((i) => i.key),
      crs: [SAMPLE_CRS],
    },
  };

  fs.writeFileSync(
    path.join(dataDir, 'planx_manifest.json'),
    JSON.stringify(manifest, null, 2),
    'utf-8'
  );

  return manifest;
}

export function ensureSampleData(dataDir = path.join(__dirname, 'public', 'data')) {
  const manifestPath = path.join(dataDir, 'planx_manifest.json');
  const demPath = path.join(dataDir, 'dem', 'mydem.tif');
  const texPath = path.join(dataDir, 'texture', 'siteplan.tif');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(demPath) || !fs.existsSync(texPath)) {
    generateSampleData(dataDir);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  if (process.argv.includes('--force')) {
    generateSampleData();
    console.log('Force-generated PlanX 3D City sample scene in public/data');
  } else {
    ensureSampleData();
    console.log('Verified PlanX 3D City scene data in public/data');
  }
}
