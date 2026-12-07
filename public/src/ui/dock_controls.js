// Dock controls mirror the settings: select options and current values.
import { ROOF_SHAPE_OPTIONS, BUILDING_MODE_OPTIONS, textureSets, assetThemePresets, TREE_VARIANT_CATALOG, roofTextureLabel } from '../catalog.js';
import { uniqueAssetVariants, settings, blockCategoryStylesActive } from '../core/settings.js';
import { FACADE_MODE_OPTIONS } from '../facade_dynamic.js';
import {
  TOPOGRAPHY_MODES,
  TOPOGRAPHY_MODE_LABELS,
  TOPO_CONTOUR_OPTIONS,
  TOPOGRAPHY_QUICK_PRESETS
} from '../terrain/topography.js';

export const TR_OPTION_LABELS = {
  // Building modes
  'Auto Smart Massing': 'Otomatik Akıllı Kütle',
  'Extruded + roof': 'Ekstrüzyon + Çatı',
  'Podium + tower': 'Baza + Kule',
  'Stepped tower': 'Kademeli Kule',
  'Courtyard block': 'Avlulu Blok',
  'Cantilever / pilotis': 'Konsol / Pilotis',
  'Penthouse crown': 'Çekme Katlı Çatı',
  'Extruded': 'Yalın Ekstrüzyon',
  'Footprint only': 'Yalnızca Taban İzleri',
  // Facade modes
  'Auto by function': 'Fonksiyona Göre Otomatik',
  'Function styles': 'Fonksiyon Stilleri',
  // Roof shapes
  'Flat': 'Düz / Teras Çatı',
  'Pyramid': 'Piramit Çatı',
  'Hip': 'Kırma Çatı',
  'Gable': 'Beşik Çatı',
  'Mansard': 'Mansard Çatı',
  'Shed': 'Tek Eğimli Çatı',
  'Dome': 'Kubbe',
  // Roof textures
  'ClayTile': 'Kiremit (Marsilya)',
  'Slate': 'Arduvaz Taş',
  'Shingle': 'Şıngıl',
  'MetalSeam': 'Kenet Metal',
  'Gravel': 'Çakıl / Teras',
  'Lead': 'Kurşun Kaplama',
  // Road / Junction / Traffic
  'Default': 'Varsayılan',
  'Longitudinal grade (%)': 'Boyuna Eğim (%)',
  'Amenity distance': 'Donatı Erişim Mesafesi',
  'Access / traffic': 'Erişim / Trafik Yoğunluğu',
  'Complete Street': 'Tam Cadde Profili',
  'Boulevard': 'Bulvar Profili',
  'Standard': 'Standart Yol',
  'Auto': 'Otomatik (Akıllı)',
  'Fillet': 'Dönüş Kavisli',
  'Roundabout': 'Dönel Kavşak',
  'Raised Table': 'Yükseltilmiş Kavşak',
  // Weather & Tree modes
  'Clear': 'Açık / Güneşli',
  'Rain': 'Yağmurlu',
  'Snow': 'Karlı',
  'Stylized': 'Stilize',
  'Realistic': 'Gerçekçi',
  'Model-based': '3B Model Tabanlı',
  // Themes
  'Modern Urban': 'Modern Kentsel',
  'Modern Turkish': 'İstanbul / Galata',
  'Mediterranean': 'Akdeniz',
  'Nordic': 'Kuzey Avrupa',
  'Historic': 'Tarihi Doku',
  // Contours
  'Off': 'Kapalı',
  'Always on': 'Her Zaman Açık',
  // Ground / Paving / Furniture
  'None': 'Yok',
  'Asphalt': 'Asfalt',
  'GraniteSlab': 'Granit Kaplama',
  'Cobblestone': 'Arnavut Kaldırımı',
  'ConcreteSlab': 'Beton Plak',
  'ConcretePaver': 'Kilit Taşı',
  'Grass': 'Çim Alan',
  'Modern Arc': 'Modern Yay Direk',
  'Classic Post': 'Klasik Fener Direk',
  'Dual Head': 'Çift Başlıklı Direk',
  'Slim Post': 'İnce Kent Direği',
  'Wood Plank': 'Ahşap Bank',
  'Concrete Slab': 'Beton Oturma Bloğu',
  'Curved Metal': 'Kavisli Metal Bank',
  'Square Box': 'Kare Çöp Kutusu',
  'Cylinder': 'Silindir Çöp Kutusu',
  'Dual Recycle': 'İkili Geri Dönüşüm',
  'Glass Shelter': 'Camlı Durak',
  'Minimal Canopy': 'Minimal Sundurma',
  'Wood Cabin': 'Ahşap Durak',
  // Building functions
  'Residential': 'Konut',
  'Commercial': 'Ticaret',
  'Mixed Use': 'Ticaret + Konut',
  'Office': 'Ofis / İş Merkezi',
  'Civic': 'Kamusal / Sosyal',
  'Public': 'Kamusal / Sosyal',
  'School': 'Eğitim Tesisi',
  'Education': 'Eğitim Tesisi',
  'Religious': 'Dini Tesis',
  'Park': 'Park / Yeşil Alan',
  'Recreation': 'Rekreasyon'
};

export function trOptionLabel(value) {
  return TR_OPTION_LABELS[value] || value;
}

export function updateBlockStyleModeUi() {
  const categoryMode = blockCategoryStylesActive();
  document.querySelectorAll('[data-setting="islandColor"], [data-setting="islandTexture"]').forEach((control) => {
    control.disabled = categoryMode;
    control.closest('label')?.classList.toggle('control-disabled', categoryMode);
    control.title = categoryMode ? 'Ada Kategorileri etkin' : '';
  });
}

export function populateTopographyPresetChips() {
  document.querySelectorAll('[data-topo-presets]').forEach((bar) => {
    bar.replaceChildren();
    for (const preset of TOPOGRAPHY_QUICK_PRESETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'topo-preset-chip';
      btn.dataset.topoPreset = preset.id;
      btn.dataset.topoMode = preset.mode;
      btn.dataset.topoContours = preset.contours;
      btn.textContent = preset.label;
      btn.title = TOPOGRAPHY_MODE_LABELS[preset.mode] || preset.mode;
      bar.appendChild(btn);
    }
  });
}

export function populateDockSelects() {
  const selectOptions = {
    islandTexture: Object.keys(textureSets.island),
    roofShape: ROOF_SHAPE_OPTIONS,
    roofTexture: Object.keys(textureSets.roof),
    pavementStyle: Object.keys(textureSets.pavement),
    terrainAnalysisMode: TOPOGRAPHY_MODES,
    topoContours: TOPO_CONTOUR_OPTIONS,
    buildingMode: BUILDING_MODE_OPTIONS,
    facadeMode: FACADE_MODE_OPTIONS,
    hardscapeStyle: Object.keys(textureSets.hardscape),
    roadStyle: Object.keys(textureSets.road),
    roadColorMode: ['Default', 'Longitudinal grade (%)', 'Amenity distance', 'Access / traffic'],
    roadPlatformProfile: ['Complete Street', 'Boulevard', 'Standard'],
    junctionStyle: ['Auto', 'Fillet', 'Roundabout', 'Raised Table'],
    assetTheme: Object.keys(assetThemePresets),
    treeRenderMode: ['Stylized', 'Realistic'],
    treeVariantCount: Array.from({ length: TREE_VARIANT_CATALOG.length }, (_item, idx) => String(idx + 1)),
    lightStyle: uniqueAssetVariants('lights', ['Modern Arc', 'Classic Post', 'Dual Head', 'Slim Post']),
    benchStyle: uniqueAssetVariants('benches', ['Wood Plank', 'Concrete Slab', 'Curved Metal']),
    binStyle: uniqueAssetVariants('bins', ['Square Box', 'Cylinder', 'Dual Recycle']),
    stopStyle: uniqueAssetVariants('busstops', ['Glass Shelter', 'Minimal Canopy', 'Wood Cabin']),
    weather: ['Clear', 'Rain', 'Snow']
  };
  const selectLabelFn = {
    roofTexture: (v) => TR_OPTION_LABELS[v] || roofTextureLabel(v),
    terrainAnalysisMode: (v) => TOPOGRAPHY_MODE_LABELS[v] || trOptionLabel(v)
  };
  document.querySelectorAll('.dock-panel select[data-setting]').forEach((select) => {
    const key = select.dataset.setting;
    if (!selectOptions[key]) return;
    const labelFn = selectLabelFn[key] || trOptionLabel;
    select.innerHTML = selectOptions[key].map((value) => `<option value="${value}">${labelFn(value)}</option>`).join('');
  });
  populateTopographyPresetChips();
}

export function updateDockControls() {
  document.querySelectorAll('.dock-panel [data-setting]').forEach((el) => {
    const key = el.dataset.setting;
    if (!(key in settings)) return;
    if (el.type === 'checkbox') el.checked = !!settings[key];
    else el.value = settings[key];
  });
  document.querySelectorAll('[data-topo-preset]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.topoMode === settings.terrainAnalysisMode);
  });
  updateBlockStyleModeUi();
}
export const reflectDockSettings = updateDockControls;
