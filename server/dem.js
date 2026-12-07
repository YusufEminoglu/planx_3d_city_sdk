// Real-World Digital Elevation Model (DEM) Fetcher, Pure-Node PNG Decoder,
// Float32 GeoTIFF Writer, and Architectural Hillshade Siteplan Generator.
// Uses AWS Mapzen Terrarium elevation tiles (real global DEM) with Open-Meteo Copernicus DEM fallback.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DEG_TO_RAD = Math.PI / 180;
const EARTH_RADIUS_M = 6378137;
const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const OPEN_METEO_ELEV_URL = 'https://api.open-meteo.com/v1/elevation';
const USER_AGENT = 'PlanX-3D-City/1.0 (Urban Planning Workstation)';

function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-Node PNG decoder supporting 8-bit Grayscale (0), RGB (2), GrayAlpha (4), RGBA (6)
 * and all 5 PNG scanline filters (None, Sub, Up, Average, Paeth).
 */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) {
    throw new Error('Invalid PNG buffer');
  }
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts = [];
  let offset = 8;

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buf.length) break;

    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4; // skip 4-byte CRC
  }

  if (bitDepth !== 8) {
    throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
  }
  const channels = colorType === 2 ? 3 : (colorType === 6 ? 4 : (colorType === 0 ? 1 : (colorType === 4 ? 2 : 0)));
  if (!channels || !width || !height) {
    throw new Error(`Unsupported PNG format (colorType=${colorType}, ${width}x${height})`);
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const stride = width * channels;
  const out = new Uint8Array(height * stride);

  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[src++];
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const raw = inflated[src++];
      const a = x >= channels ? out[rowOff + x - channels] : 0;
      const b = y > 0 ? out[prevOff + x] : 0;
      const c = (x >= channels && y > 0) ? out[prevOff + x - channels] : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      out[rowOff + x] = val;
    }
  }

  return { width, height, channels, data: out };
}

function lonToTileXFloat(lon, z) {
  return ((lon + 180) / 360) * Math.pow(2, z);
}

function latToTileYFloat(lat, z) {
  const rad = lat * DEG_TO_RAD;
  const n = Math.pow(2, z);
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
}

async function fetchTerrariumTile(z, tx, ty) {
  const url = `${TERRARIUM_URL}/${z}/${tx}/${ty}.png`;
  const resp = await fetchWithTimeout(url, {
    headers: { 'User-Agent': USER_AGENT }
  }, 12000);
  if (!resp.ok) {
    throw new Error(`Terrarium tile ${z}/${tx}/${ty} HTTP ${resp.status}`);
  }
  const ab = await resp.arrayBuffer();
  const decoded = decodePng(Buffer.from(ab));
  if (decoded.width !== 256 || decoded.height !== 256 || decoded.channels < 3) {
    throw new Error(`Unexpected Terrarium tile dimensions ${decoded.width}x${decoded.height}`);
  }
  const elev = new Float32Array(256 * 256);
  const { data, channels } = decoded;
  for (let i = 0; i < 256 * 256; i++) {
    const o = i * channels;
    elev[i] = (data[o] * 256 + data[o + 1] + data[o + 2] / 256) - 32768;
  }
  return { z, tx, ty, elev };
}

function localMetersToLatLon(x, y, centerLat, centerLon) {
  const cosLat = Math.max(0.15, Math.cos(centerLat * DEG_TO_RAD));
  const lat = centerLat + (y / EARTH_RADIUS_M) / DEG_TO_RAD;
  const lon = centerLon + (x / (EARTH_RADIUS_M * cosLat)) / DEG_TO_RAD;
  return [lat, lon];
}

function smoothGridInPlace(values, cols, rows, passes = 2) {
  if (passes <= 0) return;
  const tmp = new Float32Array(values.length);
  for (let p = 0; p < passes; p++) {
    // Horizontal separable pass
    for (let r = 0; r < rows; r++) {
      const rowOff = r * cols;
      for (let c = 0; c < cols; c++) {
        const l = values[rowOff + Math.max(0, c - 1)];
        const m = values[rowOff + c];
        const ri = values[rowOff + Math.min(cols - 1, c + 1)];
        tmp[rowOff + c] = l * 0.22 + m * 0.56 + ri * 0.22;
      }
    }
    // Vertical separable pass
    for (let r = 0; r < rows; r++) {
      const r0 = Math.max(0, r - 1) * cols;
      const r1 = r * cols;
      const r2 = Math.min(rows - 1, r + 1) * cols;
      for (let c = 0; c < cols; c++) {
        values[r1 + c] = tmp[r0 + c] * 0.22 + tmp[r1 + c] * 0.56 + tmp[r2 + c] * 0.22;
      }
    }
  }
}

async function sampleFromTerrarium({
  centerLat,
  centerLon,
  minX,
  maxX,
  minY,
  maxY,
  cols,
  rows,
  zoom
}) {
  const [southLat, westLon] = localMetersToLatLon(minX, minY, centerLat, centerLon);
  const [northLat, eastLon] = localMetersToLatLon(maxX, maxY, centerLat, centerLon);

  const txMin = Math.floor(lonToTileXFloat(westLon, zoom));
  const txMax = Math.floor(lonToTileXFloat(eastLon, zoom));
  const tyMin = Math.floor(latToTileYFloat(northLat, zoom));
  const tyMax = Math.floor(latToTileYFloat(southLat, zoom));

  const tileCoords = [];
  for (let ty = tyMin; ty <= tyMax; ty++) {
    for (let tx = txMin; tx <= txMax; tx++) {
      tileCoords.push([tx, ty]);
    }
  }
  if (tileCoords.length > 16) {
    throw new Error(`Too many DEM tiles (${tileCoords.length}) at zoom ${zoom}`);
  }

  const tiles = await Promise.all(tileCoords.map(([tx, ty]) => fetchTerrariumTile(zoom, tx, ty)));
  const stitchCols = (txMax - txMin + 1) * 256;
  const stitchRows = (tyMax - tyMin + 1) * 256;
  const stitched = new Float32Array(stitchCols * stitchRows);

  for (const tile of tiles) {
    const ox = (tile.tx - txMin) * 256;
    const oy = (tile.ty - tyMin) * 256;
    for (let r = 0; r < 256; r++) {
      const dstOff = (oy + r) * stitchCols + ox;
      const srcOff = r * 256;
      stitched.set(tile.elev.subarray(srcOff, srcOff + 256), dstOff);
    }
  }

  const sampleBilinear = (lat, lon) => {
    const fx = (lonToTileXFloat(lon, zoom) - txMin) * 256 - 0.5;
    const fy = (latToTileYFloat(lat, zoom) - tyMin) * 256 - 0.5;
    const x0 = Math.max(0, Math.min(stitchCols - 1, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(stitchRows - 1, Math.floor(fy)));
    const x1 = Math.min(stitchCols - 1, x0 + 1);
    const y1 = Math.min(stitchRows - 1, y0 + 1);
    const u = Math.max(0, Math.min(1, fx - x0));
    const v = Math.max(0, Math.min(1, fy - y0));

    const z00 = stitched[y0 * stitchCols + x0];
    const z10 = stitched[y0 * stitchCols + x1];
    const z01 = stitched[y1 * stitchCols + x0];
    const z11 = stitched[y1 * stitchCols + x1];
    const za = z00 * (1 - u) + z10 * u;
    const zb = z01 * (1 - u) + z11 * u;
    return za * (1 - v) + zb * v;
  };

  const resX = (maxX - minX) / cols;
  const resY = (maxY - minY) / rows;
  const values = new Float32Array(cols * rows);

  // North-up GeoTIFF row order: row 0 = maxY (North), row rows-1 = minY (South)
  for (let r = 0; r < rows; r++) {
    const wy = maxY - (r + 0.5) * resY;
    for (let c = 0; c < cols; c++) {
      const wx = minX + (c + 0.5) * resX;
      const [lat, lon] = localMetersToLatLon(wx, wy, centerLat, centerLon);
      values[r * cols + c] = sampleBilinear(lat, lon);
    }
  }

  return { values, tilesFetched: tileCoords.length };
}

async function sampleFromOpenMeteoFallback({
  centerLat,
  centerLon,
  minX,
  maxX,
  minY,
  maxY,
  cols,
  rows
}) {
  // Sample a 10x10 coarse real Copernicus DEM grid (100 points = single API call), then bilinearly upsample.
  const cCols = 10;
  const cRows = 10;
  const lats = [];
  const lons = [];
  for (let r = 0; r < cRows; r++) {
    const wy = maxY - ((r + 0.5) / cRows) * (maxY - minY);
    for (let c = 0; c < cCols; c++) {
      const wx = minX + ((c + 0.5) / cCols) * (maxX - minX);
      const [lat, lon] = localMetersToLatLon(wx, wy, centerLat, centerLon);
      lats.push(lat.toFixed(6));
      lons.push(lon.toFixed(6));
    }
  }
  const url = `${OPEN_METEO_ELEV_URL}?latitude=${lats.join(',')}&longitude=${lons.join(',')}`;
  const resp = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } }, 12000);
  if (!resp.ok) throw new Error(`Open-Meteo elevation API HTTP ${resp.status}`);
  const json = await resp.json();
  const coarse = Array.isArray(json?.elevation) ? json.elevation : null;
  if (!coarse || coarse.length !== cCols * cRows) {
    throw new Error('Unexpected Open-Meteo elevation response');
  }

  const values = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    const fy = ((r + 0.5) / rows) * (cRows - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(cRows - 1, y0 + 1);
    const v = fy - y0;
    for (let c = 0; c < cols; c++) {
      const fx = ((c + 0.5) / cols) * (cCols - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(cCols - 1, x0 + 1);
      const u = fx - x0;
      const z00 = Number(coarse[y0 * cCols + x0]) || 0;
      const z10 = Number(coarse[y0 * cCols + x1]) || 0;
      const z01 = Number(coarse[y1 * cCols + x0]) || 0;
      const z11 = Number(coarse[y1 * cCols + x1]) || 0;
      values[r * cols + c] = (z00 * (1 - u) + z10 * u) * (1 - v) + (z01 * (1 - u) + z11 * u) * v;
    }
  }
  return { values };
}

/**
 * Fetches a real-world metric DEM grid centered on (centerLat, centerLon).
 * Row 0 = North (maxY), Col 0 = West (minX), matching GeoTIFF north-up convention.
 */
export async function fetchRealDemGrid({
  centerLat,
  centerLon,
  minX,
  maxX,
  minY,
  maxY,
  cols = 64,
  rows = 64,
  smoothPasses = 2,
  preferredZoom = 15
}) {
  let values = null;
  let source = '';
  let zoomUsed = null;
  let tilesFetched = 0;

  for (const zoom of [preferredZoom, 14, 13]) {
    try {
      const res = await sampleFromTerrarium({
        centerLat,
        centerLon,
        minX,
        maxX,
        minY,
        maxY,
        cols,
        rows,
        zoom
      });
      values = res.values;
      tilesFetched = res.tilesFetched;
      zoomUsed = zoom;
      source = `AWS Mapzen Terrarium DEM (z${zoom})`;
      break;
    } catch {
      // try next lower zoom
    }
  }

  if (!values) {
    const res = await sampleFromOpenMeteoFallback({
      centerLat,
      centerLon,
      minX,
      maxX,
      minY,
      maxY,
      cols,
      rows
    });
    values = res.values;
    source = 'Copernicus GLO-90 DEM (Open-Meteo)';
    zoomUsed = 12;
  }

  if (smoothPasses > 0) {
    smoothGridInPlace(values, cols, rows, smoothPasses);
  }

  let minZ = Infinity;
  let maxZ = -Infinity;
  let sumZ = 0;
  for (let i = 0; i < values.length; i++) {
    const z = values[i];
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    sumZ += z;
  }

  return {
    width: cols,
    height: rows,
    minX,
    maxX,
    minY,
    maxY,
    originX: minX,
    originY: maxY,
    resX: (maxX - minX) / cols,
    resY: -(maxY - minY) / rows,
    minZ: Number(minZ.toFixed(2)),
    maxZ: Number(maxZ.toFixed(2)),
    avgZ: Number((sumZ / Math.max(1, values.length)).toFixed(2)),
    source,
    zoom: zoomUsed,
    tilesFetched,
    values
  };
}

// ---------- GeoTIFF Binary Writer (DEFLATE compressed, standard GeoTIFF tags) ----------

const TIFF_TYPES = {
  ASCII: [2, 1],
  SHORT: [3, 2],
  LONG: [4, 4],
  DOUBLE: [12, 8]
};

function encodeTiffValue(typeCode, values) {
  if (typeCode === 2) {
    const str = typeof values === 'string' ? values : String(values);
    return Buffer.from(str.endsWith('\0') ? str : `${str}\0`, 'ascii');
  }
  const arr = Array.isArray(values) ? values : [values];
  if (typeCode === 3) {
    const buf = Buffer.alloc(arr.length * 2);
    arr.forEach((v, i) => buf.writeUInt16LE(v & 0xffff, i * 2));
    return buf;
  }
  if (typeCode === 4) {
    const buf = Buffer.alloc(arr.length * 4);
    arr.forEach((v, i) => buf.writeUInt32LE(v >>> 0, i * 4));
    return buf;
  }
  if (typeCode === 12) {
    const buf = Buffer.alloc(arr.length * 8);
    arr.forEach((v, i) => buf.writeDoubleLE(Number(v), i * 8));
    return buf;
  }
  throw new Error(`Unsupported TIFF tag type ${typeCode}`);
}

export function writeGeoTiff(outPath, {
  rawBytes,
  rows,
  cols,
  bands,
  bits,
  sampleFormat = 1,
  origin = [0, 0],
  pixelSize = [1, -1],
  epsg = null,
  nodata = null
}) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const rowStride = cols * bands * (bits / 8);
  const rowsPerStrip = Math.max(1, Math.min(rows, Math.floor(65536 / Math.max(1, rowStride))));
  const strips = [];
  for (let r = 0; r < rows; r += rowsPerStrip) {
    const endR = Math.min(rows, r + rowsPerStrip);
    const slice = rawBytes.subarray(r * rowStride, endR * rowStride);
    strips.push(zlib.deflateSync(slice, { level: 6 }));
  }

  let dataCursor = 8;
  const stripOffsets = [];
  const stripByteCounts = [];
  for (const s of strips) {
    stripOffsets.push(dataCursor);
    stripByteCounts.push(s.length);
    dataCursor += s.length;
  }
  const padToIfd = dataCursor % 2 !== 0 ? 1 : 0;
  const ifdOffset = dataCursor + padToIfd;

  const px = Math.abs(pixelSize[0]);
  const py = Math.abs(pixelSize[1]);
  const tags = [
    [256, TIFF_TYPES.LONG[0], [cols]],
    [257, TIFF_TYPES.LONG[0], [rows]],
    [258, TIFF_TYPES.SHORT[0], Array(bands).fill(bits)],
    [259, TIFF_TYPES.SHORT[0], [8]], // DEFLATE
    [262, TIFF_TYPES.SHORT[0], [bands >= 3 ? 2 : 1]],
    [273, TIFF_TYPES.LONG[0], stripOffsets],
    [277, TIFF_TYPES.SHORT[0], [bands]],
    [278, TIFF_TYPES.LONG[0], [rowsPerStrip]],
    [279, TIFF_TYPES.LONG[0], stripByteCounts],
    [284, TIFF_TYPES.SHORT[0], [1]],
    [339, TIFF_TYPES.SHORT[0], Array(bands).fill(sampleFormat)],
    [33550, TIFF_TYPES.DOUBLE[0], [px, py, 0.0]],
    [33922, TIFF_TYPES.DOUBLE[0], [0.0, 0.0, 0.0, origin[0], origin[1], 0.0]]
  ];

  if (epsg !== null) {
    const geoKeys = [
      1, 1, 0, 3,
      1024, 0, 1, 1, // Projected CRS
      1025, 0, 1, 1, // RasterPixelIsArea
      3072, 0, 1, epsg
    ];
    tags.push([34735, TIFF_TYPES.SHORT[0], geoKeys]);
  }
  if (nodata !== null) {
    tags.push([42113, TIFF_TYPES.ASCII[0], String(nodata)]);
  }

  tags.sort((a, b) => a[0] - b[0]);

  const ifdSize = 2 + tags.length * 12 + 4;
  let blobCursor = ifdOffset + ifdSize;
  const entryBuffers = [];
  const blobBuffers = [];

  for (const [tagId, typeCode, values] of tags) {
    const encoded = encodeTiffValue(typeCode, values);
    const count = typeCode === 2 ? encoded.length : (Array.isArray(values) ? values.length : 1);
    const entry = Buffer.alloc(12);
    entry.writeUInt16LE(tagId, 0);
    entry.writeUInt16LE(typeCode, 2);
    entry.writeUInt32LE(count, 4);
    if (encoded.length <= 4) {
      encoded.copy(entry, 8);
    } else {
      entry.writeUInt32LE(blobCursor, 8);
      blobBuffers.push(encoded);
      blobCursor += encoded.length;
      if (encoded.length % 2 !== 0) {
        blobBuffers.push(Buffer.from([0]));
        blobCursor += 1;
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
      maxY: origin[1]
    }
  };
}

/**
 * Writes a real DEM grid into a Float32 GeoTIFF (`mydem.tif`) with exact north-up georeferencing.
 */
export function writeDemGeoTiff(outPath, demGrid, epsg = 32635) {
  const floats = demGrid.values instanceof Float32Array
    ? demGrid.values
    : Float32Array.from(demGrid.values);
  const rawBytes = Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
  return writeGeoTiff(outPath, {
    rawBytes,
    rows: demGrid.height,
    cols: demGrid.width,
    bands: 1,
    bits: 32,
    sampleFormat: 3,
    origin: [demGrid.originX, demGrid.originY],
    pixelSize: [demGrid.resX, demGrid.resY],
    epsg,
    nodata: -9999.0
  });
}

function architecturalHypsoColor(t) {
  // Architectural museum-grade subtle warm topographic ramp (Coastal Limestone -> Sage Slope -> Sunlit Ridge)
  const stops = [
    [0.00, 198, 214, 212], // low waterfront terrace
    [0.14, 219, 226, 214], // lower urban apron
    [0.35, 228, 230, 218], // mid hillside stone/urban
    [0.62, 234, 232, 222], // upper slope warm plaster
    [0.85, 239, 235, 225], // ridge crest
    [1.00, 244, 240, 232]  // summit
  ];
  const u = Math.max(0, Math.min(1, t));
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (u <= b[0]) {
      const f = (u - a[0]) / Math.max(1e-6, b[0] - a[0]);
      return [
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
        a[3] + (b[3] - a[3]) * f
      ];
    }
  }
  return [244, 240, 232];
}

function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Generates an architectural hillshade + subtle landuse/water/contour RGB GeoTIFF (`siteplan.tif`)
 * perfectly aligned pixel-for-pixel with the real DEM bounds.
 */
export function writeCartographicSiteplanGeoTiff(outPath, demGrid, {
  texCols = 800,
  texRows = 720,
  parks = [],
  waterPolys = [],
  coreBounds = null,
  epsg = 32635
} = {}) {
  const { width: dCols, height: dRows, values: demVals, minX, maxX, minY, maxY, minZ, maxZ } = demGrid;
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const resX = spanX / texCols;
  const resY = spanY / texRows;
  const zSpan = Math.max(1, maxZ - minZ);

  const sampleDemAt = (wx, wy) => {
    const fx = ((wx - minX) / spanX) * (dCols - 1);
    const fy = ((maxY - wy) / spanY) * (dRows - 1);
    const x0 = Math.max(0, Math.min(dCols - 1, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(dRows - 1, Math.floor(fy)));
    const x1 = Math.min(dCols - 1, x0 + 1);
    const y1 = Math.min(dRows - 1, y0 + 1);
    const u = Math.max(0, Math.min(1, fx - x0));
    const v = Math.max(0, Math.min(1, fy - y0));
    const z00 = demVals[y0 * dCols + x0];
    const z10 = demVals[y0 * dCols + x1];
    const z01 = demVals[y1 * dCols + x0];
    const z11 = demVals[y1 * dCols + x1];
    return (z00 * (1 - u) + z10 * u) * (1 - v) + (z01 * (1 - u) + z11 * u) * v;
  };

  // Precompute bounding boxes for park and water polygons
  const prepPolys = (list) => list.map((ring) => {
    let bx0 = Infinity; let bx1 = -Infinity; let by0 = Infinity; let by1 = -Infinity;
    for (const pt of ring) {
      if (pt[0] < bx0) bx0 = pt[0];
      if (pt[0] > bx1) bx1 = pt[0];
      if (pt[1] < by0) by0 = pt[1];
      if (pt[1] > by1) by1 = pt[1];
    }
    return { ring, bx0, bx1, by0, by1 };
  });
  const parkBoxes = prepPolys(parks);
  const waterBoxes = prepPolys(waterPolys);

  const rawBytes = Buffer.allocUnsafe(texCols * texRows * 3);
  const step = Math.max(resX, resY);
  const minorContour = zSpan > 40 ? 2.5 : (zSpan > 15 ? 2.0 : 1.0);
  const majorContour = minorContour * 4;

  for (let r = 0; r < texRows; r++) {
    const wy = maxY - (r + 0.5) * resY;
    for (let c = 0; c < texCols; c++) {
      const wx = minX + (c + 0.5) * resX;
      const z = sampleDemAt(wx, wy);

      // Multi-directional architectural hillshade
      const zx = (sampleDemAt(wx + step, wy) - sampleDemAt(wx - step, wy)) / (2 * step);
      const zy = (sampleDemAt(wx, wy + step) - sampleDemAt(wx, wy - step)) / (2 * step);
      const inv = 1 / Math.sqrt(zx * zx + zy * zy + 1);
      const nx = -zx * inv;
      const ny = -zy * inv;
      const nz = inv;
      const shade =
        0.54 +
        0.38 * Math.max(0, nx * -0.52 + ny * 0.52 + nz * 0.68) +
        0.14 * Math.max(0, nx * 0.40 + ny * 0.42 + nz * 0.81);

      let [cr, cg, cb] = architecturalHypsoColor((z - minZ) / zSpan);

      // Subtle architectural contour lines baked cleanly onto the terrain map
      const dMajor = Math.abs((((z / majorContour) % 1) + 1.5) % 1 - 0.5) * majorContour;
      const dMinor = Math.abs((((z / minorContour) % 1) + 1.5) % 1 - 0.5) * minorContour;
      if (dMajor < 0.11) {
        cr *= 0.80; cg *= 0.79; cb *= 0.76;
      } else if (dMinor < 0.065) {
        cr *= 0.91; cg *= 0.90; cb *= 0.88;
      }

      // Subtle warm coastal stone quay apron right along the Golden Horn / Bosphorus waterline
      if (z > 0.65 && z <= 1.85) {
        const qt = 1 - (z - 0.65) / 1.2;
        cr = cr * (1 - qt * 0.35) + 216 * (qt * 0.35);
        cg = cg * (1 - qt * 0.35) + 211 * (qt * 0.35);
        cb = cb * (1 - qt * 0.35) + 198 * (qt * 0.35);
      }

      // Optional subtle dashed architectural frame around the modeled historic urban core
      if (coreBounds) {
        const inX = wx >= coreBounds.minX && wx <= coreBounds.maxX;
        const inY = wy >= coreBounds.minY && wy <= coreBounds.maxY;
        const nearV = inY && (Math.abs(wx - coreBounds.minX) < resX * 1.4 || Math.abs(wx - coreBounds.maxX) < resX * 1.4);
        const nearH = inX && (Math.abs(wy - coreBounds.minY) < resY * 1.4 || Math.abs(wy - coreBounds.maxY) < resY * 1.4);
        if ((nearV || nearH) && (((Math.floor((wx + wy) / 10)) & 1) === 0)) {
          cr = cr * 0.55 + 95 * 0.45;
          cg = cg * 0.55 + 118 * 0.45;
          cb = cb * 0.55 + 114 * 0.45;
        }
      }

      // Park tint
      for (const pb of parkBoxes) {
        if (wx >= pb.bx0 && wx <= pb.bx1 && wy >= pb.by0 && wy <= pb.by1 && pointInRing(wx, wy, pb.ring)) {
          cr = cr * 0.45 + 132 * 0.55;
          cg = cg * 0.45 + 172 * 0.55;
          cb = cb * 0.45 + 114 * 0.55;
          break;
        }
      }

      // Water / Golden Horn shoreline tint (explicit polygons or sea-level <= 0.65m)
      let isWater = z <= 0.65;
      if (!isWater) {
        for (const wb of waterBoxes) {
          if (wx >= wb.bx0 && wx <= wb.bx1 && wy >= wb.by0 && wy <= wb.by1 && pointInRing(wx, wy, wb.ring)) {
            isWater = true;
            break;
          }
        }
      }
      if (isWater) {
        const depthFade = Math.max(0, Math.min(1, (0.65 - z) / 2.2));
        cr = 92 - depthFade * 26;
        cg = 148 - depthFade * 28;
        cb = 178 - depthFade * 20;
      }

      const o = (r * texCols + c) * 3;
      const s = isWater ? 0.96 : shade;
      rawBytes[o] = Math.max(0, Math.min(255, Math.round(cr * s)));
      rawBytes[o + 1] = Math.max(0, Math.min(255, Math.round(cg * s)));
      rawBytes[o + 2] = Math.max(0, Math.min(255, Math.round(cb * s)));
    }
  }

  return writeGeoTiff(outPath, {
    rawBytes,
    rows: texRows,
    cols: texCols,
    bands: 3,
    bits: 8,
    sampleFormat: 1,
    origin: [minX, maxY],
    pixelSize: [resX, -resY],
    epsg
  });
}
