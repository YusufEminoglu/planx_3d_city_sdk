// @ts-check
// Single Source of Truth for PlanX 3D City urban metrics, Turkish Mekansal Planlar
// Yapim Yonetmeligi zoning terminology, OSM building classification, demography,
// outlier sanitization, and Galata landmark/plaza cleanup.
// Pure JS (zero DOM / Three.js dependencies) so every rule is unit-tested in Node.

/**
 * Explicit demographic parameters calibrated for Beyoglu / Galata, Istanbul
 * (TUIK Beyoglu average household size ~2.9 persons, gross residential floor area 95 m2/dwelling).
 */
export const DEMOGRAPHY_PARAMS = Object.freeze({
  householdSize: 2.9,
  m2PerDwelling: 95,
  vehiclesPerDwelling: 0.55,
  label: '2,9 kişi/hane · 95 m²/konut (Beyoğlu)'
});

/**
 * Turkish Mekansal Planlar Yapim Yonetmeligi 1/1000 Uygulama Imar Plani classes & colors.
 * Primary labels follow official Turkish zoning terminology; R1/M1/C1/P1/G1 remain secondary codes.
 */
export const ZONING_CLASSES = {
  R1: {
    code: 'R1',
    secondaryCode: 'R1',
    p1Family: false,
    name: 'Konut Alanı (Az Yoğun)',
    short: 'Konut (Az)',
    planLabel: 'K-1',
    color: '#F6E27F',
    roofColor: '#FAF0B5',
    padColor: '#F6E27F',
    defaultTaks: 0.25,
    defaultKaks: 0.75,
    defaultMaxFloors: 3,
    defaultHmax: 9.5,
    frontSetback: 5,
    sideSetback: 3,
    rearSetback: 3,
    order: 'detached',
    fn: 'Konut',
    resShare: 1.0,
    roofShape: 'Hip'
  },
  R2: {
    code: 'R2',
    secondaryCode: 'R2',
    p1Family: false,
    name: 'Konut Alanı (Orta Yoğun)',
    short: 'Konut',
    planLabel: 'K-2',
    color: '#F2C94C',
    roofColor: '#F7DC88',
    padColor: '#F2C94C',
    defaultTaks: 0.40,
    defaultKaks: 2.00,
    defaultMaxFloors: 5,
    defaultHmax: 15.5,
    frontSetback: 3,
    sideSetback: 0,
    rearSetback: 3,
    order: 'attached',
    fn: 'Konut',
    resShare: 1.0,
    roofShape: 'Flat'
  },
  R3: {
    code: 'R3',
    secondaryCode: 'R3',
    p1Family: false,
    name: 'Konut Alanı (Yüksek Yoğun)',
    short: 'Konut (Yüksek)',
    planLabel: 'K-3',
    color: '#E09132',
    roofColor: '#ECAE64',
    padColor: '#E09132',
    defaultTaks: 0.45,
    defaultKaks: 3.00,
    defaultMaxFloors: 7,
    defaultHmax: 21.5,
    frontSetback: 3,
    sideSetback: 0,
    rearSetback: 3,
    order: 'attached',
    fn: 'Konut',
    resShare: 1.0,
    roofShape: 'Flat'
  },
  M1: {
    code: 'M1',
    secondaryCode: 'M1',
    p1Family: false,
    name: 'Ticaret + Konut (TİCK)',
    short: 'TİCK',
    planLabel: 'TİCK',
    color: '#E36B52',
    roofColor: '#EE9582',
    padColor: '#E36B52',
    defaultTaks: 0.50,
    defaultKaks: 2.80,
    defaultMaxFloors: 6,
    defaultHmax: 18.5,
    frontSetback: 0,
    sideSetback: 0,
    rearSetback: 3,
    order: 'attached',
    fn: 'Ticaret+Konut',
    resShare: 0.65,
    roofShape: 'Flat'
  },
  C1: {
    code: 'C1',
    secondaryCode: 'C1',
    p1Family: false,
    name: 'Ticaret Alanı',
    short: 'Ticaret',
    planLabel: 'T',
    color: '#D63B32',
    roofColor: '#E56D66',
    padColor: '#D63B32',
    defaultTaks: 0.55,
    defaultKaks: 3.20,
    defaultMaxFloors: 6,
    defaultHmax: 19.5,
    frontSetback: 0,
    sideSetback: 0,
    rearSetback: 3,
    order: 'attached',
    fn: 'Ticaret',
    resShare: 0.0,
    roofShape: 'Flat'
  },
  P1: {
    code: 'P1',
    secondaryCode: 'P1',
    p1Family: true,
    name: 'Sosyal / Kültürel Tesis',
    short: 'Sosyal/Kültürel',
    planLabel: 'SKT',
    color: '#3A78C2',
    roofColor: '#6BA0DB',
    padColor: '#3A78C2',
    defaultTaks: 0.35,
    defaultKaks: 1.40,
    defaultMaxFloors: 4,
    defaultHmax: 14.5,
    frontSetback: 5,
    sideSetback: 3,
    rearSetback: 3,
    order: 'detached',
    fn: 'Sosyal/Kültürel',
    resShare: 0.0,
    roofShape: 'Flat'
  },
  E1: {
    code: 'E1',
    secondaryCode: 'P1·E',
    p1Family: true,
    name: 'Eğitim Tesisi Alanı',
    short: 'Eğitim',
    planLabel: 'EĞT',
    color: '#5B9BD5',
    roofColor: '#8AB9E4',
    padColor: '#5B9BD5',
    defaultTaks: 0.35,
    defaultKaks: 1.50,
    defaultMaxFloors: 4,
    defaultHmax: 15.5,
    frontSetback: 5,
    sideSetback: 4,
    rearSetback: 4,
    order: 'detached',
    fn: 'Eğitim',
    resShare: 0.0,
    roofShape: 'Flat'
  },
  D1: {
    code: 'D1',
    secondaryCode: 'P1·D',
    p1Family: true,
    name: 'Dini Tesis Alanı',
    short: 'Dini Tesis',
    planLabel: 'DİNİ',
    color: '#2B569A',
    roofColor: '#537AB7',
    padColor: '#2B569A',
    defaultTaks: 0.35,
    defaultKaks: 1.00,
    defaultMaxFloors: 3,
    defaultHmax: 15.0,
    frontSetback: 5,
    sideSetback: 4,
    rearSetback: 4,
    order: 'detached',
    fn: 'Dini Tesis',
    resShare: 0.0,
    roofShape: 'Dome'
  },
  G1: {
    code: 'G1',
    secondaryCode: 'G1',
    p1Family: false,
    name: 'Park ve Yeşil Alan',
    short: 'Park',
    planLabel: 'PARK',
    color: '#4CAF6A',
    roofColor: '#7ECA94',
    padColor: '#4CAF6A',
    defaultTaks: 0.03,
    defaultKaks: 0.03,
    defaultMaxFloors: 1,
    defaultHmax: 4.5,
    frontSetback: 5,
    sideSetback: 5,
    rearSetback: 5,
    order: 'detached',
    fn: 'Park',
    resShare: 0.0,
    roofShape: 'Hip'
  },
  G2: {
    code: 'G2',
    secondaryCode: 'G2',
    p1Family: false,
    name: 'Rekreasyon Alanı',
    short: 'Rekreasyon',
    planLabel: 'REK',
    color: '#82C98A',
    roofColor: '#A6DBA9',
    padColor: '#82C98A',
    defaultTaks: 0.05,
    defaultKaks: 0.05,
    defaultMaxFloors: 1,
    defaultHmax: 5.5,
    frontSetback: 5,
    sideSetback: 5,
    rearSetback: 5,
    order: 'detached',
    fn: 'Rekreasyon',
    resShare: 0.0,
    roofShape: 'Hip'
  },
  I1: {
    code: 'I1',
    secondaryCode: 'I1',
    p1Family: false,
    name: 'Küçük Sanayi / Teknoloji',
    short: 'Sanayi/Tek.',
    planLabel: 'KSA',
    color: '#8E67C8',
    roofColor: '#B194DC',
    padColor: '#8E67C8',
    defaultTaks: 0.50,
    defaultKaks: 1.50,
    defaultMaxFloors: 4,
    defaultHmax: 14.5,
    frontSetback: 5,
    sideSetback: 4,
    rearSetback: 4,
    order: 'detached',
    fn: 'Sanayi/Teknoloji',
    resShare: 0.0,
    roofShape: 'Flat'
  }
};

export const ZONING_CODE_ORDER = ['R1', 'R2', 'R3', 'M1', 'C1', 'P1', 'E1', 'D1', 'G1', 'G2', 'I1'];

export const ORDER_LABELS_TR = {
  attached: 'Bitişik',
  detached: 'Ayrık',
  twin: 'İkiz',
  courtyard: 'Blok',
  tower: 'Blok (Kule)'
};

export const ORDER_SHORT_TR = {
  attached: 'B',
  detached: 'A',
  twin: 'İ',
  courtyard: 'BL',
  tower: 'BL'
};

export function isGreenCode(code) {
  return code === 'G1' || code === 'G2';
}

export function isPublicFacilityCode(code) {
  return code === 'P1' || code === 'E1' || code === 'D1';
}

/**
 * Resolve a zoning class code from any building's OSM attributes, name, building_type,
 * road frontage hierarchy, footprint area, and floor count.
 * Guarantees mosques/churches/synagogues -> D1 (P1 family), schools/universities -> E1 (P1 family),
 * civic/cultural -> P1, and authentic Beyoglu Konut / TICK / Ticaret split instead of 95% M1.
 */
export function classifyOsmBuilding(props = {}, levels = 4, opts = {}) {
  const explicit = String(props.zoning_code || props.planx_zoning_code || '').toUpperCase();
  if (ZONING_CLASSES[explicit]) return ZONING_CLASSES[explicit];

  const name = String(props.name || props['name:tr'] || props['name:en'] || '').toLowerCase();
  const bType = String(props.building_type || props.building || '').toLowerCase();
  const amenity = String(props.amenity || '').toLowerCase();
  const shop = String(props.shop || '').toLowerCase();
  const tourism = String(props.tourism || '').toLowerCase();
  const historic = String(props.historic || '').toLowerCase();
  const fn = String(props.function || props.landuse || '').toLowerCase();
  const allText = `${name} ${bType} ${amenity} ${shop} ${tourism} ${historic} ${fn}`;

  // 1. Park / Green / Recreation
  if (/park|green|garden|recreation|rekreasyon|bahçe|spor/.test(fn) || bType === 'park') {
    return /recreation|rekreasyon/.test(allText) ? ZONING_CLASSES.G2 : ZONING_CLASSES.G1;
  }

  // 2. Religious facilities (Cami, Kilise, Sinagog -> P1 family D1)
  if (
    bType === 'mosque' || bType === 'church' || bType === 'synagogue' || bType === 'chapel' ||
    amenity === 'place_of_worship' ||
    /\b(cami|camii|mescit|kilise|kilisesi|church|sinagog|sinagogu|synagogue|katedral|cathedral|şapel)\b/i.test(name)
  ) {
    return ZONING_CLASSES.D1;
  }

  // 3. Education facilities (Okul, Lise, Universite, Medrese -> P1 family E1)
  if (
    bType === 'school' || bType === 'university' || bType === 'college' || bType === 'kindergarten' ||
    amenity === 'school' || amenity === 'university' || amenity === 'college' ||
    fn === 'education' || fn === 'eğitim' ||
    /\b(ilkokul|ilkokulu|ortaokul|lise|lisesi|üniversite|universit|fakülte|kolej|okul|okulu|medrese|medresesi|institute|enstitü|bau\s|akademi)\b/i.test(name)
  ) {
    return ZONING_CLASSES.E1;
  }

  // 4. Civic / Cultural / Public facilities (P1)
  if (
    bType === 'public' || bType === 'civic' || bType === 'government' || bType === 'hospital' ||
    bType === 'museum' || bType === 'train_station' || bType === 'transportation' ||
    amenity === 'hospital' || amenity === 'clinic' || amenity === 'library' || amenity === 'theatre' ||
    amenity === 'arts_centre' || amenity === 'townhall' || amenity === 'police' || amenity === 'post_office' ||
    fn === 'civic' || fn === 'public' || fn === 'sosyal/kültürel' ||
    /\b(kulesi|tower|müze|museum|salt\b|postane|belediye|hastane|kütüphane|tiyatro|sanat\s+merkezi|kültür|saray|sarayı|konsolosluk|gar|istasyon|tünel)\b/i.test(name)
  ) {
    return ZONING_CLASSES.P1;
  }

  // 5. Industrial / Tech / Workshop (I1)
  if (/industrial|warehouse|factory|logistics|workshop|sanayi|depo|fabrika|atölye/.test(allText)) {
    return ZONING_CLASSES.I1;
  }

  // 6. Explicit Commercial / Office / Hotel / Retail (C1)
  if (
    bType === 'commercial' || bType === 'retail' || bType === 'office' || bType === 'hotel' ||
    Boolean(shop) || tourism === 'hotel' || tourism === 'hostel' ||
    fn === 'commercial' || fn === 'ticaret' ||
    /\b(hotel|otel|han\b|hanı|işhanı|iş\s*hanı|çarşı|çarşisi|bedesten|bedesteni|banka|bankası|shop|store|bazar|pazar|market|pasaj|pasajı|karaköy|plaza|galeri|avm)\b/i.test(name)
  ) {
    return ZONING_CLASSES.C1;
  }

  // 7. Explicit Residential / Apartments (R1/R2/R3)
  if (
    bType === 'apartments' || bType === 'residential' || bType === 'house' || bType === 'terrace' ||
    fn === 'residential' || fn === 'konut' ||
    /\b(apartman|apartmanı|apt\.?|konut|evleri|sitesi|rezidans)\b/i.test(name)
  ) {
    if (levels <= 2) return ZONING_CLASSES.R1;
    if (levels <= 5) return ZONING_CLASSES.R2;
    return ZONING_CLASSES.R3;
  }

  // 8. Generic OSM building=yes / MIXED — derive authentically from street frontage & morphology!
  const area = Number(opts.footprintArea ?? props.area_m2 ?? props.footprint_area ?? props.aream2 ?? 160);
  const roadClass = String(opts.nearestRoadClass || props.nearest_road_class || '').toLowerCase();
  const utmY = Number(opts.utmY ?? props.utm_y);
  const isMajorAvenue = /^(primary|primary_link|secondary|secondary_link|tertiary|arterial|collector)$/.test(roadClass);
  const isKarakoyWaterfront = Number.isFinite(utmY) && utmY < 4543385;

  if (isKarakoyWaterfront) {
    return area >= 280 ? ZONING_CLASSES.C1 : ZONING_CLASSES.M1;
  }
  if (isMajorAvenue) {
    return area >= 360 ? ZONING_CLASSES.C1 : ZONING_CLASSES.M1;
  }
  // Interior streets of Galata (Serdar-i Ekrem, Buyuk Hendek, Mueyyetzade, Sahkulu):
  // Predominantly historic Beyoglu residential apartments (R2/R3), with larger corner plots as TICK (M1)
  if (area >= 420 && levels >= 5) {
    return ZONING_CLASSES.M1;
  }
  if (levels <= 2) return ZONING_CLASSES.R1;
  if (levels <= 5) return ZONING_CLASSES.R2;
  return ZONING_CLASSES.R3;
}

/**
 * Single Source of Truth demographic calculation from Gross Floor Area (GFA).
 * Formula:
 *   residentialGfaM2 = gfaM2 * residentialShare(zoningCode)
 *   dwellings        = residentialGfaM2 / m2PerDwelling (95 m2)
 *   population       = dwellings * householdSize (2.9)
 */
export function computeDemographicsFromGfa(gfaM2, codeOrFn, params = DEMOGRAPHY_PARAMS) {
  const safeGfa = Math.max(0, Number(gfaM2) || 0);
  let resShare = 0;
  const upper = String(codeOrFn || '').toUpperCase();
  if (ZONING_CLASSES[upper]) {
    resShare = ZONING_CLASSES[upper].resShare;
  } else {
    const low = String(codeOrFn || '').toLowerCase();
    if (/konut|residen|apart/.test(low)) resShare = 1.0;
    else if (/tick|ticaret\+konut|mixed/.test(low)) resShare = 0.65;
    else resShare = 0.0;
  }
  const residentialGfaM2 = safeGfa * resShare;
  const dwellingsExact = residentialGfaM2 > 0 ? residentialGfaM2 / params.m2PerDwelling : 0;
  const populationExact = dwellingsExact * params.householdSize;
  const estimatedOwnedVehiclesExact = dwellingsExact * params.vehiclesPerDwelling;
  return {
    gfaM2: safeGfa,
    residentialGfaM2,
    dwellings: Math.round(dwellingsExact),
    dwellingsExact,
    population: Math.round(populationExact),
    populationExact,
    estimatedOwnedVehicles: Math.round(estimatedOwnedVehiclesExact)
  };
}

/** Polygon area in 2D coordinates (shoelace). */
export function polygonArea2D(ring) {
  if (!ring || ring.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) * 0.5;
}

export function buildingOuterRingGeo(feature) {
  const g = feature?.geometry;
  if (!g) return null;
  if (g.type === 'Polygon') return g.coordinates?.[0] || null;
  if (g.type === 'MultiPolygon') return g.coordinates?.[0]?.[0] || null;
  return null;
}

export function buildingCentroidGeo(feature) {
  const ring = buildingOuterRingGeo(feature);
  if (!ring || ring.length < 3) return null;
  const n = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
    ? ring.length - 1
    : ring.length;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += ring[i][0]; sy += ring[i][1]; }
  return [sx / Math.max(1, n), sy / Math.max(1, n)];
}

export function resolveBuildingLevels(props = {}) {
  const raw = props['building:levels'] ?? props.floors ?? props.levels ?? props.num_floors;
  const n = parseFloat(raw);
  if (Number.isFinite(n) && n >= 1) return Math.max(1, Math.min(40, Math.round(n)));
  const h = parseFloat(props.planx_height ?? props.height ?? props.building_height);
  if (Number.isFinite(h) && h > 2) return Math.max(1, Math.min(40, Math.round(h / 3.2)));
  return 4;
}

/**
 * Single Source of Truth per-building metric calculation.
 */
export function computeBuildingMetrics(feature, params = DEMOGRAPHY_PARAMS) {
  const props = feature?.properties || {};
  const ring = buildingOuterRingGeo(feature);
  const footprintM2 = Number(props.area_m2 || props.footprint_area || props.aream2) || polygonArea2D(ring);
  const levels = resolveBuildingLevels(props);
  const gfaM2 = footprintM2 * levels;
  const cls = classifyOsmBuilding(props, levels, { footprintArea: footprintM2 });
  const demo = computeDemographicsFromGfa(gfaM2, cls.code, params);
  return {
    footprintM2,
    levels,
    gfaM2,
    zoningCode: cls.code,
    zoningClass: cls,
    ...demo
  };
}

/**
 * Single Source of Truth city-wide summary shared by Info Panel, Zoning Plan, AI Studio, and Analytics.
 * Sums exact dwellings/population first and rounds once so totals match to the exact integer across all views!
 */
export function computeCityTotals(buildingsFc, urbanBlocks = null, params = DEMOGRAPHY_PARAMS) {
  const feats = buildingsFc?.features || [];
  let totalFootprintM2 = 0;
  let totalGfaM2 = 0;
  let totalResGfaM2 = 0;
  let totalFloors = 0;
  let dwellingsExact = 0;
  let populationExact = 0;
  let ownedVehiclesExact = 0;
  const byCode = {};
  const byFunction = {};

  for (const f of feats) {
    const m = computeBuildingMetrics(f, params);
    totalFootprintM2 += m.footprintM2;
    totalGfaM2 += m.gfaM2;
    totalResGfaM2 += m.residentialGfaM2;
    totalFloors += m.levels;
    dwellingsExact += m.dwellingsExact;
    populationExact += m.populationExact;
    ownedVehiclesExact += m.estimatedOwnedVehicles;
    byCode[m.zoningCode] = (byCode[m.zoningCode] || 0) + 1;
    const fnLabel = m.zoningClass.short;
    byFunction[fnLabel] = (byFunction[fnLabel] || 0) + 1;
  }

  const buildingCount = feats.length;
  const blockList = Array.isArray(urbanBlocks) ? urbanBlocks : [];
  const blockCount = blockList.length;
  const greenAreaM2 = blockList
    .filter((b) => isGreenCode(b.code))
    .reduce((s, b) => s + (Number(b.grossAreaM2) || 0), 0);
  const greenBlockCount = blockList.filter((b) => isGreenCode(b.code)).length;
  const population = Math.round(populationExact);
  const dwellings = Math.round(dwellingsExact);

  return {
    buildingCount,
    blockCount,
    greenBlockCount,
    greenAreaM2: Math.round(greenAreaM2),
    greenM2PerCapita: population > 0 ? Number((greenAreaM2 / population).toFixed(2)) : 0,
    avgFloors: buildingCount > 0 ? Number((totalFloors / buildingCount).toFixed(1)) : 0,
    totalFootprintM2: Math.round(totalFootprintM2),
    totalGfaM2: Math.round(totalGfaM2),
    totalResGfaM2: Math.round(totalResGfaM2),
    dwellings,
    population,
    estimatedOwnedVehicles: Math.round(ownedVehiclesExact),
    byCode,
    byFunction,
    params
  };
}

/**
 * Build a spatial lookup of road segments in UTM meters so each building can find its
 * nearest street hierarchy (primary / secondary / tertiary vs residential / living_street).
 */
function findNearestRoadClassForPoint(px, py, roadSegs) {
  let bestD2 = Infinity;
  let bestClass = 'residential';
  for (let i = 0; i < roadSegs.length; i++) {
    const s = roadSegs[i];
    const dx = s.bx - s.ax;
    const dy = s.by - s.ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 1e-6 ? ((px - s.ax) * dx + (py - s.ay) * dy) / len2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const cx = s.ax + dx * t;
    const cy = s.ay + dy * t;
    const d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    if (d2 < bestD2) {
      bestD2 = d2;
      bestClass = s.roadClass;
    }
  }
  return bestD2 <= 42 * 42 ? bestClass : 'residential';
}

function isGalataTowerProps(props = {}) {
  const n = String(props?.name || props?.['name:en'] || '').toLowerCase();
  return n.includes('galata kulesi') || n.includes('galata tower') || props?.id === 'osm_b_23236783';
}

/**
 * Sanitize loaded OSM scene data once after fetch (non-destructive to saved user edits):
 *  - Item 3: Enrich every building with accurate Turkish zoning_code & function from OSM tags + road frontage
 *  - Item 14: Trim stray disconnected southern road loops/stubs sticking beyond the urban core
 *  - Item 15: Enforce Galata Tower true dimensions (16 m diameter, 62.6 m height), clip overlapping adjacent
 *             building vertices clear of the tower shaft, and convert Galata Plaza from green park + giant tree to stone plaza
 *  - Item 16: Detect & clamp OSM height/level outliers (e.g. east-edge slender 51 m / 18-fl prism osm_b_1204026749)
 */
export function sanitizeSceneUrbanData(layerData) {
  if (!layerData || layerData._planxSanitized) return layerData?._sanitizationReport || null;

  const buildingsFc = layerData.buildingsFc;
  const roadsFc = layerData.roadsFc;
  const blocksFc = layerData.blocksFc;
  const treesFc = layerData.treesFc;
  const hardscapeFc = layerData.hardscape || (layerData.hardscape = { type: 'FeatureCollection', features: [] });

  const report = {
    outliersFixed: [],
    galataClippedBuildings: [],
    galataPlazaConverted: false,
    galataTreesRemoved: 0,
    strayRoadsRemoved: 0,
    classifiedCounts: {}
  };

  // Build road segment index for frontage classification
  const roadSegs = [];
  for (const rf of roadsFc?.features || []) {
    const g = rf?.geometry;
    if (!g) continue;
    const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    const roadClass = String(rf.properties?.highway || rf.properties?.road_type || rf.properties?.hierarchy || 'residential').toLowerCase();
    for (const coords of lines) {
      for (let i = 1; i < (coords?.length || 0); i++) {
        roadSegs.push({
          ax: coords[i - 1][0], ay: coords[i - 1][1],
          bx: coords[i][0], by: coords[i][1],
          roadClass
        });
      }
    }
  }

  // Locate Galata Tower center for Item 15
  let galataCenter = null;
  for (const bf of buildingsFc?.features || []) {
    if (isGalataTowerProps(bf.properties)) {
      galataCenter = buildingCentroidGeo(bf);
      bf.properties = {
        ...bf.properties,
        height: 62.6,
        planx_height: 62.6,
        levels: 9,
        floors: 9,
        'building:levels': 9,
        zoning_code: 'P1',
        function: ZONING_CLASSES.P1.fn,
        landmark: true
      };
      break;
    }
  }

  // Item 15: Clip any adjacent building overlapping Galata Tower cylinder (outer radius 8.0 m + 0.8 m clearance)
  const GALATA_CLEAR_R = 8.8;
  // Item 16: Sanitize OSM height outliers & Item 3: Classify OSM building functions
  let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity;
  for (const bf of buildingsFc?.features || []) {
    const props = bf.properties || {};
    const ring = buildingOuterRingGeo(bf);
    if (!ring || ring.length < 3) continue;

    for (const pt of ring) {
      if (pt[0] < bMinX) bMinX = pt[0];
      if (pt[0] > bMaxX) bMaxX = pt[0];
      if (pt[1] < bMinY) bMinY = pt[1];
      if (pt[1] > bMaxY) bMaxY = pt[1];
    }

    const isGalata = isGalataTowerProps(props);

    // Clip overlapping vertices around Galata Tower
    if (galataCenter && !isGalata) {
      let clipped = false;
      for (let i = 0; i < ring.length; i++) {
        const dx = ring[i][0] - galataCenter[0];
        const dy = ring[i][1] - galataCenter[1];
        const dist = Math.hypot(dx, dy);
        if (dist < GALATA_CLEAR_R && dist > 1e-4) {
          ring[i][0] = galataCenter[0] + (dx / dist) * GALATA_CLEAR_R;
          ring[i][1] = galataCenter[1] + (dy / dist) * GALATA_CLEAR_R;
          clipped = true;
        }
      }
      if (clipped) {
        if (ring.length >= 2) {
          ring[ring.length - 1][0] = ring[0][0];
          ring[ring.length - 1][1] = ring[0][1];
        }
        report.galataClippedBuildings.push(props.id || props.name || 'unnamed');
      }
    }

    const fpArea = polygonArea2D(ring);
    const levels = resolveBuildingLevels(props);
    const height = Number(props.planx_height ?? props.height ?? levels * 3.2);

    // Item 16: Detect unrealistic OSM height/level outliers in historic Galata/Karakoy
    if (!isGalata) {
      const isSlenderTowerBug = fpArea < 140 && (levels > 7 || height > 24);
      const isExtremeHeightBug = levels > 10 || height > 34;
      if (isSlenderTowerBug || isExtremeHeightBug) {
        const clampedLevels = fpArea < 100 ? 4 : Math.min(7, Math.max(4, Math.round(fpArea / 45)));
        const clampedHeight = Number((clampedLevels * 3.2).toFixed(1));
        report.outliersFixed.push({
          id: props.id || String(props.osm_id || ''),
          name: props.name || '',
          area_m2: Number(fpArea.toFixed(1)),
          oldLevels: levels,
          oldHeight: Number(height.toFixed(1)),
          newLevels: clampedLevels,
          newHeight: clampedHeight
        });
        props.levels = clampedLevels;
        props.floors = clampedLevels;
        props['building:levels'] = clampedLevels;
        props.height = clampedHeight;
        props.planx_height = clampedHeight;
        props.floor_area = Number((fpArea * clampedLevels).toFixed(1));
        if (props.roof_shape === 'Pyramid' && Number(props.roof_height || 0) > 4) {
          props.roof_shape = 'Flat';
          props.roof_height = 0;
        }
      }
    }

    // Item 3: Accurate OSM function & Turkish zoning class derivation
    const centroid = buildingCentroidGeo(bf);
    const nearestRoadClass = centroid && roadSegs.length
      ? findNearestRoadClassForPoint(centroid[0], centroid[1], roadSegs)
      : 'residential';
    const finalLevels = resolveBuildingLevels(props);
    const cls = classifyOsmBuilding(props, finalLevels, {
      footprintArea: fpArea,
      nearestRoadClass,
      utmY: centroid?.[1]
    });
    props.area_m2 = Number(fpArea.toFixed(1));
    props.floor_area = Number((fpArea * finalLevels).toFixed(1));
    props.nearest_road_class = nearestRoadClass;
    props.zoning_code = cls.code;
    props.function = cls.fn;
    props.landuse = cls.fn;
    bf.properties = props;
    report.classifiedCounts[cls.code] = (report.classifiedCounts[cls.code] || 0) + 1;
  }

  // Item 15 & A11: Convert Galata Tower Plaza from green Park block to clean stone-paved Hardscape Plaza
  // and cover the surrounding 28 m plaza apron so zero pale-green siteplan.tif pixels show around the tower.
  if (galataCenter) {
    if (blocksFc?.features?.length) {
      const keptBlocks = [];
      for (const bl of blocksFc.features) {
        const c = buildingCentroidGeo(bl);
        const dist = c ? Math.hypot(c[0] - galataCenter[0], c[1] - galataCenter[1]) : Infinity;
        if (dist < 44) {
          report.galataPlazaConverted = true;
          hardscapeFc.features.push({
            ...bl,
            properties: {
              ...(bl.properties || {}),
              name: 'Galata Kulesi Meydanı',
              planx_category: 'Plaza',
              planx_plaza_stone: true,
              function: 'Meydan'
            }
          });
        } else {
          keptBlocks.push(bl);
        }
      }
      blocksFc.features = keptBlocks;
    }
    // Add clean polygonal stone plaza pad centered on Galata Tower square (covers all raster green blotches)
    const plazaRing = [];
    const sides = 16;
    const rx = 27.5;
    const ry = 25.5;
    for (let k = 0; k <= sides; k++) {
      const a = (k / sides) * Math.PI * 2;
      plazaRing.push([galataCenter[0] + Math.cos(a) * rx, galataCenter[1] + Math.sin(a) * ry]);
    }
    hardscapeFc.features.push({
      type: 'Feature',
      properties: {
        name: 'Galata Kulesi Taş Meydanı',
        planx_category: 'Plaza',
        planx_plaza_stone: true,
        function: 'Meydan'
      },
      geometry: { type: 'Polygon', coordinates: [plazaRing] }
    });
    report.galataPlazaConverted = true;
  }

  if (galataCenter && treesFc?.features?.length) {
    const before = treesFc.features.length;
    treesFc.features = treesFc.features.filter((tf) => {
      const c = tf.geometry?.coordinates;
      if (!Array.isArray(c) || c.length < 2) return true;
      return Math.hypot(c[0] - galataCenter[0], c[1] - galataCenter[1]) >= 34;
    });
    report.galataTreesRemoved = before - treesFc.features.length;
  }

  // Item 14: Clean stray disconnected road stubs / loops at the outer south edge beyond the building fabric
  if (roadsFc?.features?.length && Number.isFinite(bMinY)) {
    const pad = 18;
    const beforeRoads = roadsFc.features.length;
    roadsFc.features = roadsFc.features.filter((rf) => {
      const coords = rf.geometry?.type === 'LineString' ? rf.geometry.coordinates : null;
      if (!coords || coords.length < 2) return false;
      // Measure segment length and how much lies inside the building fabric envelope
      let len = 0;
      let anyInside = false;
      for (let i = 0; i < coords.length; i++) {
        const [x, y] = coords[i];
        if (x >= bMinX - pad && x <= bMaxX + pad && y >= bMinY - pad && y <= bMaxY + pad) {
          anyInside = true;
        }
        if (i > 0) len += Math.hypot(x - coords[i - 1][0], y - coords[i - 1][1]);
      }
      // Remove tiny clipped edge stubs (< 8 m) sitting right on the ROI south/north cut border
      const isTinyEdgeStub = len < 8.5 && coords.every(([, y]) => y <= bMinY + 14 || y >= bMaxY - 14);
      return anyInside && !isTinyEdgeStub;
    });
    report.strayRoadsRemoved = beforeRoads - roadsFc.features.length;
  }

  layerData._planxSanitized = true;
  layerData._sanitizationReport = report;
  return report;
}
