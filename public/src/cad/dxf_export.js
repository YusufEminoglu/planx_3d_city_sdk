// Pure AutoCAD-Compatible Layered DXF Vector Exporter (R12/R2000 ASCII DXF)
// Exports Roads, Buildings, Blocks, Parcels, Waterlines, and Trees into clean named CAD layers.

const LAYER_COLORS = {
  ROADS: 7,       // White/Black
  BUILDINGS: 4,   // Cyan/Teal
  BLOCKS: 8,      // Slate Gray
  PARCELS: 5,     // Blue
  WATERLINES: 140,// Sky Blue
  TREES: 3        // Green
};

function dxfPair(code, value) {
  return `${code}\n${value}\n`;
}

function writeLayerTable() {
  const names = Object.keys(LAYER_COLORS);
  let out = dxfPair(0, 'SECTION') + dxfPair(2, 'TABLES');
  out += dxfPair(0, 'TABLE') + dxfPair(2, 'LAYER') + dxfPair(70, names.length);
  for (const name of names) {
    out += dxfPair(0, 'LAYER');
    out += dxfPair(2, name);
    out += dxfPair(70, 0);
    out += dxfPair(62, LAYER_COLORS[name]);
    out += dxfPair(6, 'CONTINUOUS');
  }
  out += dxfPair(0, 'ENDTAB') + dxfPair(0, 'ENDSEC');
  return out;
}

function writePolylineEntity(layer, pts, closed = false, elevation = 0) {
  if (!Array.isArray(pts) || pts.length < 2) return '';
  let out = dxfPair(0, 'POLYLINE');
  out += dxfPair(8, layer);
  out += dxfPair(66, 1);
  out += dxfPair(70, closed ? 1 : 0);
  out += dxfPair(10, 0) + dxfPair(20, 0) + dxfPair(30, Number(elevation || 0).toFixed(2));
  for (const pt of pts) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const x = Number(pt[0]);
    const y = Number(pt[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out += dxfPair(0, 'VERTEX');
    out += dxfPair(8, layer);
    out += dxfPair(10, x.toFixed(3));
    out += dxfPair(20, y.toFixed(3));
    out += dxfPair(30, Number(elevation || 0).toFixed(2));
  }
  out += dxfPair(0, 'SEQEND');
  return out;
}

function writeCircleEntity(layer, pt, radius = 2.2) {
  if (!Array.isArray(pt) || pt.length < 2) return '';
  const x = Number(pt[0]);
  const y = Number(pt[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return '';
  let out = dxfPair(0, 'CIRCLE');
  out += dxfPair(8, layer);
  out += dxfPair(10, x.toFixed(3));
  out += dxfPair(20, y.toFixed(3));
  out += dxfPair(30, '0.0');
  out += dxfPair(40, radius.toFixed(2));
  return out;
}

function ringsFromGeo(geom) {
  if (!geom) return [];
  if (geom.type === 'Polygon') return geom.coordinates || [];
  if (geom.type === 'MultiPolygon') return (geom.coordinates || []).flat();
  return [];
}

function linesFromGeo(geom) {
  if (!geom) return [];
  if (geom.type === 'LineString') return [geom.coordinates];
  if (geom.type === 'MultiLineString') return geom.coordinates || [];
  return [];
}

export function buildCityDxfString(layerData = {}) {
  let dxf = dxfPair(0, 'SECTION') + dxfPair(2, 'HEADER');
  dxf += dxfPair(9, '$ACADVER') + dxfPair(1, 'AC1009');
  dxf += dxfPair(9, '$INSUNITS') + dxfPair(70, 6); // Meters
  dxf += dxfPair(0, 'ENDSEC');
  dxf += writeLayerTable();

  dxf += dxfPair(0, 'SECTION') + dxfPair(2, 'ENTITIES');

  for (const f of layerData.roadsFc?.features || []) {
    for (const line of linesFromGeo(f.geometry)) {
      dxf += writePolylineEntity('ROADS', line, false, 0);
    }
  }
  for (const f of layerData.blocksFc?.features || []) {
    for (const ring of ringsFromGeo(f.geometry)) {
      dxf += writePolylineEntity('BLOCKS', ring, true, 0);
    }
  }
  for (const f of layerData.parcelsFc?.features || []) {
    for (const ring of ringsFromGeo(f.geometry)) {
      dxf += writePolylineEntity('PARCELS', ring, true, 0);
    }
  }
  for (const f of layerData.buildingsFc?.features || []) {
    const levels = Number(f.properties?.levels || f.properties?.floors || 3);
    const roofZ = Number(f.properties?.height || levels * 3.2);
    for (const ring of ringsFromGeo(f.geometry)) {
      dxf += writePolylineEntity('BUILDINGS', ring, true, 0);
      dxf += writePolylineEntity('BUILDINGS', ring, true, roofZ);
    }
  }
  for (const f of layerData.waterlines?.features || []) {
    for (const line of linesFromGeo(f.geometry)) {
      dxf += writePolylineEntity('WATERLINES', line, false, 0);
    }
  }
  for (const f of layerData.treesFc?.features || []) {
    if (f.geometry?.type === 'Point') {
      dxf += writeCircleEntity('TREES', f.geometry.coordinates, 2.0);
    }
  }

  dxf += dxfPair(0, 'ENDSEC') + dxfPair(0, 'EOF');
  return dxf;
}
