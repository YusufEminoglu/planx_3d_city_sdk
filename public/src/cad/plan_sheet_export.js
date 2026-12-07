// 1/1000 Uygulama İmar Planı Paftası (A3 Yatay PNG + Tek Sayfa PDF) ve Türkçe GeoJSON Dışa Aktarımı.
// Saf JS yardımcıları Node birim testlerinde de doğrudan çalışır.

import { ZONING_CLASSES, ZONING_CODE_ORDER, formatBlockPlanNote } from './zoning_plan_engine.js';

const ORDER_TR = {
  attached: 'Bitişik',
  detached: 'Ayrık',
  twin: 'İkiz',
  courtyard: 'Blok',
  tower: 'Nokta'
};

export function orderLabelTr(order) {
  return ORDER_TR[String(order || 'attached').toLowerCase()] || 'Bitişik';
}

function extractRingPairs(z) {
  if (Array.isArray(z?.ring) && z.ring.length >= 3) return z.ring;
  if (Array.isArray(z?.polygonLocal) && z.polygonLocal.length >= 3) {
    return z.polygonLocal.map((p) => (Array.isArray(p) ? p : [p.x, p.z]));
  }
  return [];
}

function getResultMetrics(results, zoneId) {
  if (!results) return {};
  const entry = results instanceof Map
    ? results.get(zoneId)
    : Array.isArray(results)
      ? results.find((r) => (r?.zoneId || r?.id) === zoneId)
      : results[zoneId];
  return entry?.metrics || entry || {};
}

/**
 * Türkçe alan adlarıyla (ada_no, fonksiyon, taks, emsal, hmax, nizam) standart 1/1000 GeoJSON üretir.
 */
export function buildTurkishZoningGeoJson(zones, results, localToMeters, planName = 'İmar Planı') {
  const features = (zones || []).map((z) => {
    const cls = ZONING_CLASSES[z.code] || ZONING_CLASSES.M1;
    const m = getResultMetrics(results, z.id);
    const ring = extractRingPairs(z).map(([lx, lz]) => {
      const pt = typeof localToMeters === 'function' ? localToMeters(lx, lz) : [lx, lz];
      return [Number(pt[0].toFixed(2)), Number(pt[1].toFixed(2))];
    });
    if (ring.length >= 3) {
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) ring.push([...first]);
    }
    const planTaks = Number((z.taks ?? m.targetTaks ?? cls.defaultTaks ?? 0).toFixed(2));
    const planEmsal = Number((z.kaks ?? m.targetKaks ?? cls.defaultKaks ?? 0).toFixed(2));
    const isProtected = Boolean(z.isProtectedHeritage && z.code !== 'G1' && z.code !== 'G2');
    const rawHmax = Number(z.hmax ?? z.planHmax ?? m.planHmaxM ?? cls.defaultHmax ?? 0);
    const planHmax = isProtected
      ? (z.heritageNote || 'Tescilli yapı (koruma)')
      : Number(rawHmax.toFixed(2));
    const isCompliant = m.isCompliant !== false && m.compliant !== false;

    return {
      type: 'Feature',
      properties: {
        ada_no: z.id || z.name,
        fonksiyon: cls.short || cls.name,
        fonksiyon_kodu: z.code,
        taks: planTaks,
        emsal: planEmsal,
        hmax: planHmax,
        nizam: orderLabelTr(z.order || z.buildingOrder || cls.order),
        mevcut_taks: Number((m.actualTaks ?? 0).toFixed(2)),
        mevcut_emsal: Number((m.actualKaks ?? 0).toFixed(2)),
        alan_m2: Math.round(m.grossAreaM2 ?? m.lotAreaM2 ?? z.grossAreaM2 ?? 0),
        bina_sayisi: Number(m.buildingCount || 0),
        tescilli_koruma: isProtected,
        plan_notu: formatBlockPlanNote(z, false),
        uygunluk_durumu: isCompliant ? 'UYGUN' : 'AYKIRI'
      },
      geometry: {
        type: 'Polygon',
        coordinates: [ring]
      }
    };
  });

  return {
    type: 'FeatureCollection',
    name: planName,
    crs: {
      type: 'name',
      properties: { name: 'EPSG:32635' }
    },
    features
  };
}

/**
 * Tek sayfa A3 Yatay (420 × 297 mm = 1190.55 × 841.89 pt) standart PDF 1.4 belgesi üretir.
 * Harici kütüphane gerektirmez; JPEG görüntüyü doğrudan /DCTDecode XObject olarak gömer.
 */
export function buildSinglePageA3PdfFromJpeg(jpegBytes, imgWidth, imgHeight) {
  const bytes = jpegBytes instanceof Uint8Array ? jpegBytes : new Uint8Array(jpegBytes);
  const pageW = 1190.55; // A3 yatay genişlik (pt)
  const pageH = 841.89;  // A3 yatay yükseklik (pt)
  const enc = new TextEncoder();

  const chunks = [];
  let offset = 0;
  const offsets = [0];

  const pushStr = (s) => {
    const b = enc.encode(s);
    chunks.push(b);
    offset += b.length;
  };
  const pushBytes = (b) => {
    chunks.push(b);
    offset += b.length;
  };

  pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

  // 1: Catalog
  offsets.push(offset);
  pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // 2: Pages
  offsets.push(offset);
  pushStr('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');

  // 3: Page (A3 Landscape)
  offsets.push(offset);
  pushStr(
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] ` +
    `/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`
  );

  // 4: Image XObject (JPEG)
  offsets.push(offset);
  pushStr(
    `4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${Math.round(imgWidth)} /Height ${Math.round(imgHeight)} ` +
    `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${bytes.length} >>\nstream\n`
  );
  pushBytes(bytes);
  pushStr('\nendstream\nendobj\n');

  // 5: Page Content Stream (tam sayfa ortalı sığdırma)
  const scale = Math.min(pageW / Math.max(1, imgWidth), pageH / Math.max(1, imgHeight));
  const drawW = imgWidth * scale;
  const drawH = imgHeight * scale;
  const dx = (pageW - drawW) * 0.5;
  const dy = (pageH - drawH) * 0.5;
  const contentStr = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${dx.toFixed(2)} ${dy.toFixed(2)} cm\n/Im0 Do\nQ\n`;
  const contentBytes = enc.encode(contentStr);
  offsets.push(offset);
  pushStr(`5 0 obj\n<< /Length ${contentBytes.length} >>\nstream\n`);
  pushBytes(contentBytes);
  pushStr('endstream\nendobj\n');

  // XRef table
  const xrefOffset = offset;
  pushStr(`xref\n0 ${offsets.length}\n`);
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i < offsets.length; i++) {
    pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  );

  const out = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/**
 * A3 Yatay (2480 × 1754 px @ ~150 DPI) 1/1000 Uygulama İmar Planı Paftası çizer.
 * İçerik: 2B 1/1000 plan alanı, antet (proje adı, tarih, ölçek 1/1000, kuzey oku, ölçek çubuğu),
 * Türkçe lejant, ada tablosu ve plan notları (genel hükümler).
 */
export function renderA3PlanSheetCanvas({
  mapImage,
  zones = [],
  results = [],
  summary = {},
  planName = 'Baz Plan — Mevcut Kentsel Adalar',
  projectName = 'PlanX 3D Kent — Beyoğlu / Galata–Karaköy',
  dateStr = null,
  silhouetteViolations = 0,
  heritageCount = 0,
  metersPerPixel = 0.45,
  leftCropRatio = 0
}) {
  const W = 2480;
  const H = 1754;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const fmt = (n) => Math.round(Number(n) || 0).toLocaleString('tr-TR');
  const today = dateStr || new Date().toLocaleDateString('tr-TR', { year: 'numeric', month: '2-digit', day: '2-digit' });

  // 1. Pafta kağıdı ve teknik çerçeveler
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  const outerM = 30;
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 4;
  ctx.strokeRect(outerM, outerM, W - outerM * 2, H - outerM * 2);

  const innerM = 44;
  ctx.lineWidth = 1.6;
  ctx.strokeRect(innerM, innerM, W - innerM * 2, H - innerM * 2);

  const contentX = innerM + 14;
  const contentY = innerM + 14;
  const contentW = W - (innerM + 14) * 2;
  const contentH = H - (innerM + 14) * 2;

  const sidebarW = 870;
  const gap = 18;
  const mapX = contentX;
  const mapY = contentY + 62;
  const mapW = contentW - sidebarW - gap;
  const mapH = contentH - 62;

  // 2. Üst pafta başlık bandı (harita sütunu üstü)
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(mapX, contentY, mapW, 52);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 22px "Plus Jakarta Sans", "Public Sans", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('GALATA–KARAKÖY 1/1000 ÖLÇEKLİ UYGULAMA İMAR PLANI PAFTASI', mapX + 18, contentY + 26);

  ctx.fillStyle = '#cbd5e1';
  ctx.font = '600 15px "IBM Plex Mono", monospace';
  ctx.textAlign = 'right';
  ctx.fillText('ÖLÇEK: 1/1000  ·  EPSG:32635 (UTM 35N)', mapX + mapW - 18, contentY + 26);

  // 3. Harita (2B 1/1000 Plan) çizimi
  ctx.save();
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(mapX, mapY, mapW, mapH);
  ctx.beginPath();
  ctx.rect(mapX, mapY, mapW, mapH);
  ctx.clip();

  if (mapImage && mapImage.width > 0 && mapImage.height > 0) {
    const cropX = Math.max(0, Math.min(0.45, Number(leftCropRatio) || 0)) * mapImage.width;
    const availW = Math.max(1, mapImage.width - cropX);
    const srcRatio = availW / mapImage.height;
    const dstRatio = mapW / mapH;
    let sx = cropX; let sy = 0; let sw = availW; let sh = mapImage.height;
    if (srcRatio > dstRatio) {
      sw = mapImage.height * dstRatio;
      sx = cropX + (availW - sw) * 0.5;
    } else {
      sh = availW / dstRatio;
      sy = (mapImage.height - sh) * 0.5;
    }
    ctx.drawImage(mapImage, sx, sy, sw, sh, mapX, mapY, mapW, mapH);
  }

  // Harita koordinat graticule çerçeve tırnakları
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.25)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const gx = mapX + (mapW * i) / 4;
    const gy = mapY + (mapH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(gx, mapY); ctx.lineTo(gx, mapY + 14);
    ctx.moveTo(gx, mapY + mapH - 14); ctx.lineTo(gx, mapY + mapH);
    ctx.moveTo(mapX, gy); ctx.lineTo(mapX + 14, gy);
    ctx.moveTo(mapX + mapW - 14, gy); ctx.lineTo(mapX + mapW, gy);
    ctx.stroke();
  }
  ctx.restore();

  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 2;
  ctx.strokeRect(mapX, mapY, mapW, mapH);

  // 3a. Kuzey Oku (harita sağ üst köşe)
  const naX = mapX + mapW - 58;
  const naY = mapY + 62;
  ctx.save();
  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(naX, naY, 36, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  // Sol yarı koyu, sağ yarı beyaz klasik kartografik kuzey oku
  ctx.fillStyle = '#0f172a';
  ctx.beginPath();
  ctx.moveTo(naX, naY - 26);
  ctx.lineTo(naX - 11, naY + 12);
  ctx.lineTo(naX, naY + 4);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(naX, naY - 26);
  ctx.lineTo(naX + 11, naY + 12);
  ctx.lineTo(naX, naY + 4);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#0f172a';
  ctx.font = '800 15px "Plus Jakarta Sans", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('K', naX, naY + 23);
  ctx.restore();

  // 3b. Grafik Ölçek Çubuğu (harita sol alt köşe)
  const sbX = mapX + 20;
  const sbY = mapY + mapH - 68;
  const sbW = 310;
  const sbH = 48;
  ctx.save();
  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.fillRect(sbX, sbY, sbW, sbH);
  ctx.strokeRect(sbX, sbY, sbW, sbH);

  // 1/1000 grafik ölçek: 0 - 50 - 100 - 200 m
  const barX = sbX + 18;
  const barY = sbY + 28;
  const totalBarW = 240;
  const segs = [0, 0.25, 0.5, 1.0];
  for (let i = 0; i < segs.length - 1; i++) {
    const x0 = barX + totalBarW * segs[i];
    const w0 = totalBarW * (segs[i + 1] - segs[i]);
    ctx.fillStyle = i % 2 === 0 ? '#0f172a' : '#ffffff';
    ctx.fillRect(x0, barY, w0, 10);
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(x0, barY, w0, 10);
  }
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 12px "IBM Plex Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText('0', barX, barY - 3);
  ctx.fillText('50', barX + totalBarW * 0.25, barY - 3);
  ctx.fillText('100', barX + totalBarW * 0.5, barY - 3);
  ctx.fillText('200 m', barX + totalBarW, barY - 3);
  ctx.textAlign = 'right';
  ctx.fillText('1/1000', sbX + sbW - 10, barY + 9);
  ctx.restore();

  // 4. SAĞ SÜTUN (ANTET + LEJANT + ADA TABLOSU + PLAN NOTLARI)
  const sideX = mapX + mapW + gap;
  let curY = contentY;

  const drawBoxHeader = (x, y, w, title) => {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(x, y, w, 30);
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 14px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, x + 12, y + 15);
    return y + 30;
  };

  // --- 4A. ANTET ---
  const antetH = 212;
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.8;
  ctx.strokeRect(sideX, curY, sidebarW, antetH);
  let y = drawBoxHeader(sideX, curY, sidebarW, 'PAFTA ANTETİ · 1/1000 UYGULAMA İMAR PLANI');

  ctx.fillStyle = '#0f172a';
  ctx.font = '700 17px "Plus Jakarta Sans", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(projectName, sideX + 14, y + 10);

  ctx.fillStyle = '#334155';
  ctx.font = '600 14px "Public Sans", sans-serif';
  ctx.fillText(`Aktif Plan: ${planName}`, sideX + 14, y + 35);

  // Meta satırı
  const metaY = y + 62;
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(sideX, metaY); ctx.lineTo(sideX + sidebarW, metaY);
  ctx.stroke();

  const metaCols = [
    ['ÖLÇEK', '1/1000'],
    ['TARİH', today],
    ['PAFTA NO', 'F21-c-25-d-1-b'],
    ['KOORDİNAT', 'UTM 35N']
  ];
  const mcW = sidebarW / metaCols.length;
  metaCols.forEach(([lbl, val], idx) => {
    const cx0 = sideX + idx * mcW;
    if (idx > 0) {
      ctx.beginPath();
      ctx.moveTo(cx0, metaY); ctx.lineTo(cx0, metaY + 48);
      ctx.stroke();
    }
    ctx.fillStyle = '#64748b';
    ctx.font = '700 11px "Public Sans", sans-serif';
    ctx.fillText(lbl, cx0 + 10, metaY + 7);
    ctx.fillStyle = '#0f172a';
    ctx.font = '700 14px "IBM Plex Mono", monospace';
    ctx.fillText(val, cx0 + 10, metaY + 24);
  });

  // Özet bilanço şeridi
  const kpiY = metaY + 48;
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(sideX + 1, kpiY, sidebarW - 2, 71);
  ctx.beginPath();
  ctx.moveTo(sideX, kpiY); ctx.lineTo(sideX + sidebarW, kpiY);
  ctx.stroke();

  const nonCompCount = summary.nonCompliantBlockCount ?? summary.nonCompliantCount ?? 0;
  const kpis = [
    ['ADA', `${fmt(summary.zoneCount ?? zones.length)}`],
    ['KONUT', `${fmt(summary.totalDwellings ?? summary.dwellings)}`],
    ['NÜFUS', `${fmt(summary.totalPopulation ?? summary.population)}`],
    ['İNŞAAT', `${(Number(summary.totalGfaM2 || 0) / 1000).toFixed(0)} bin m²`],
    ['TESCİLLİ', `${fmt(heritageCount)}`],
    ['AYKIRI / SİLUET', `${nonCompCount} / ${silhouetteViolations}`]
  ];
  const kw = sidebarW / kpis.length;
  kpis.forEach(([lbl, val], idx) => {
    const kx = sideX + idx * kw;
    ctx.fillStyle = '#475569';
    ctx.font = '700 10.5px "Public Sans", sans-serif';
    ctx.fillText(lbl, kx + 10, kpiY + 12);
    ctx.fillStyle = idx === 5 && (nonCompCount > 0 || silhouetteViolations > 0) ? '#b91c1c' : '#0f172a';
    ctx.font = '700 15px "IBM Plex Mono", monospace';
    ctx.fillText(val, kx + 10, kpiY + 33);
  });

  curY += antetH + 12;

  // --- 4B. TÜRKÇE İMAR LEJANTI ---
  const legH = 236;
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.strokeRect(sideX, curY, sidebarW, legH);
  y = drawBoxHeader(sideX, curY, sidebarW, 'LEJANT (MEKÂNSAL PLANLAR YAPIM YÖNETMELİĞİ)');

  const legCols = 2;
  const legColW = (sidebarW - 24) / legCols;
  const rowH = 22;
  ZONING_CODE_ORDER.forEach((code, idx) => {
    const cls = ZONING_CLASSES[code];
    const col = idx % legCols;
    const row = Math.floor(idx / legCols);
    const lx = sideX + 14 + col * legColW;
    const ly = y + 8 + row * rowH;

    ctx.fillStyle = cls.color;
    ctx.fillRect(lx, ly, 22, 15);
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(lx, ly, 22, 15);

    ctx.fillStyle = '#0f172a';
    ctx.font = '700 12px "Public Sans", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${cls.short} (${cls.planLabel})`, lx + 30, ly + 7.5);
  });

  // Özel gösterimler + Nizam kısaltmaları
  const abbrY = curY + legH - 48;
  ctx.strokeStyle = '#e2e8f0';
  ctx.beginPath();
  ctx.moveTo(sideX + 10, abbrY - 4); ctx.lineTo(sideX + sidebarW - 10, abbrY - 4);
  ctx.stroke();

  // Tescilli & Aykırı semboller
  ctx.fillStyle = '#f59e0b';
  ctx.fillRect(sideX + 14, abbrY + 3, 18, 12);
  ctx.strokeStyle = '#92400e';
  ctx.strokeRect(sideX + 14, abbrY + 3, 18, 12);
  ctx.fillStyle = '#0f172a';
  ctx.font = '600 12px "Public Sans", sans-serif';
  ctx.fillText('Tescilli Yapı (Koruma)', sideX + 38, abbrY + 9);

  ctx.fillStyle = '#fee2e2';
  ctx.fillRect(sideX + 215, abbrY + 3, 18, 12);
  ctx.strokeStyle = '#dc2626';
  ctx.lineWidth = 1.8;
  ctx.strokeRect(sideX + 215, abbrY + 3, 18, 12);
  ctx.fillStyle = '#0f172a';
  ctx.fillText('Plana Aykırı / Siluet İhlali', sideX + 239, abbrY + 9);

  ctx.fillStyle = '#475569';
  ctx.font = '600 11.5px "IBM Plex Mono", monospace';
  ctx.fillText('Kısaltmalar: B:Bitişik · A:Ayrık · İ:İkiz · BL:Blok · E:Emsal(KAKS) · Hmax:Yençok', sideX + 14, abbrY + 30);

  curY += legH + 12;

  // --- 4C. ADA TABLOSU ---
  const notesH = 268;
  const tableH = Math.max(420, (contentY + contentH) - curY - notesH - 12);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.strokeRect(sideX, curY, sidebarW, tableH);
  y = drawBoxHeader(sideX, curY, sidebarW, `ADA TABLOSU (TOPLAM ${zones.length} İMAR ADASI — ÖNCELİKLİ ADALAR VE ÖZET)`);

  // Tablo başlık satırı
  const cols = [
    { label: 'Ada No', w: 72, align: 'left' },
    { label: 'Fonksiyon', w: 208, align: 'left' },
    { label: 'P.TAKS', w: 70, align: 'right' },
    { label: 'P.Emsal', w: 76, align: 'right' },
    { label: 'Hmax / Koruma', w: 204, align: 'left' },
    { label: 'Nizam', w: 94, align: 'left' },
    { label: 'Alan (m²)', w: 118, align: 'right' }
  ];
  const tPadX = sideX + 12;
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(sideX + 1, y, sidebarW - 2, 28);
  ctx.fillStyle = '#0f172a';
  ctx.font = '700 12px "Public Sans", sans-serif';
  ctx.textBaseline = 'middle';
  let cx = tPadX;
  for (const c of cols) {
    ctx.textAlign = c.align;
    ctx.fillText(c.label, c.align === 'right' ? cx + c.w - 4 : cx + 4, y + 14);
    cx += c.w;
  }
  y += 28;

  // Satır sıralaması: önce Galata tescilli + değiştirilmiş + aykırı, sonra alana göre en büyük adalar
  const sortedZones = [...zones].sort((a, b) => {
    const ma = getResultMetrics(results, a.id);
    const mb = getResultMetrics(results, b.id);
    const score = (z, m) =>
      (z.isProtectedHeritage ? 100000 : 0) +
      (m.isCompliant === false ? 50000 : 0) +
      (z.originalCode && z.code !== z.originalCode ? 25000 : 0) +
      (m.grossAreaM2 || z.grossAreaM2 || 0);
    return score(b, mb) - score(a, ma);
  });

  const footerRowH = 32;
  const maxRows = Math.max(8, Math.floor((curY + tableH - y - footerRowH - 6) / 25));
  const shown = sortedZones.slice(0, maxRows);

  shown.forEach((z, idx) => {
    const m = getResultMetrics(results, z.id);
    const cls = ZONING_CLASSES[z.code] || ZONING_CLASSES.M1;
    const isWarn = m.isCompliant === false || m.compliant === false;
    const isProtected = Boolean(z.isProtectedHeritage && z.code !== 'G1' && z.code !== 'G2');
    const ry = y + idx * 25;
    if (idx % 2 === 1) {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(sideX + 1, ry, sidebarW - 2, 25);
    }
    if (isWarn) {
      ctx.fillStyle = 'rgba(254, 226, 226, 0.72)';
      ctx.fillRect(sideX + 1, ry, sidebarW - 2, 25);
    } else if (isProtected) {
      ctx.fillStyle = 'rgba(254, 243, 199, 0.72)';
      ctx.fillRect(sideX + 1, ry, sidebarW - 2, 25);
    }

    const planTaks = Number(z.taks ?? m.targetTaks ?? cls.defaultTaks ?? 0).toFixed(2);
    const planKaks = Number(z.kaks ?? m.targetKaks ?? cls.defaultKaks ?? 0).toFixed(2);
    const rawHmax = Number(z.hmax ?? z.planHmax ?? m.planHmaxM ?? cls.defaultHmax ?? 0);
    const hmaxTxt = isProtected
      ? 'Tescilli yapı (koruma)'
      : (rawHmax > 0 ? `${rawHmax.toFixed(2)} m` : 'Yapılaşmasız');

    const cells = [
      z.id || z.name,
      cls.short || cls.name,
      planTaks,
      planKaks,
      hmaxTxt,
      orderLabelTr(z.order || z.buildingOrder || cls.order),
      fmt(m.grossAreaM2 ?? m.lotAreaM2 ?? z.grossAreaM2 ?? 0)
    ];

    let cellX = tPadX;
    cells.forEach((val, ci) => {
      const c = cols[ci];
      ctx.fillStyle = (ci === 0 && isWarn) ? '#b91c1c' : (isProtected && ci === 4 ? '#92400e' : '#0f172a');
      ctx.font = (ci === 0 || ci === 2 || ci === 3 || ci === 6)
        ? '600 12px "IBM Plex Mono", monospace'
        : '500 12px "Public Sans", sans-serif';
      ctx.textAlign = c.align;
      ctx.fillText(String(val), c.align === 'right' ? cellX + c.w - 4 : cellX + 4, ry + 13);
      cellX += c.w;
    });
  });

  // Tablo alt toplam satırı
  const footY = curY + tableH - footerRowH;
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(sideX + 1, footY, sidebarW - 2, footerRowH - 1);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 12px "IBM Plex Mono", monospace';
  ctx.textAlign = 'left';
  ctx.fillText(
    `TOPLAM (${zones.length} ADA) · Ort. TAKS: ${(summary.avgTaks || 0).toFixed(2)} · Ort. Emsal: ${(summary.avgKaks || 0).toFixed(2)}`,
    tPadX + 4,
    footY + 16
  );
  ctx.textAlign = 'right';
  ctx.fillText(`${fmt(summary.totalParcelM2 ?? summary.totalLotM2 ?? 0)} m²`, sideX + sidebarW - 14, footY + 16);

  curY += tableH + 12;

  // --- 4D. PLAN NOTLARI (GENEL HÜKÜMLER) ---
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.6;
  ctx.strokeRect(sideX, curY, sidebarW, notesH);
  y = drawBoxHeader(sideX, curY, sidebarW, 'PLAN NOTLARI (GENEL HÜKÜMLER)');

  const notes = [
    '1. Bu 1/1000 ölçekli Uygulama İmar Planı, 3194 sayılı İmar Kanunu ve Mekânsal Planlar Yapım Yönetmeliği (MPYY) hükümlerine göre hazırlanmıştır.',
    '2. Tescilli kültür varlıkları (Galata Kulesi, cami, kilise, sinagog ve sivil mimarlık örnekleri) için Koruma Bölge Kurulu kararları esastır; kütle ve gabarisi değiştirilemez.',
    '3. Galata Kulesi Siluet Koruma Kararı: Karaköy Rıhtımı ve Şişhane bakış konileri içinde kalan adalarda öneri yapı yüksekliği (Hmax) kulenin gözlem katı görüş hattını kesemez.',
    '4. Ada içi yapılaşmalarda planda belirtilen TAKS, Emsal (KAKS), Yençok (Hmax) ve yapı nizamı koşulları aşılamaz; plana aykırı mevcut yapılar kentsel dönüşümde plana uyarlanır.',
    '5. Sosyal ve teknik altyapı alanları (Park, Eğitim, Dini Tesis, Sosyal/Kültürel) kamu eline geçmeden uygulama yapılamaz; otopark ihtiyacı Otopark Yönetmeliği gereğince parsel içinde karşılanır.'
  ];

  ctx.fillStyle = '#1e293b';
  ctx.font = '500 12.2px "Public Sans", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  let ny = y + 10;
  const maxLineW = sidebarW - 28;
  for (const para of notes) {
    const words = para.split(' ');
    let line = '';
    for (const w of words) {
      const test = line ? `${line} ${w}` : w;
      if (ctx.measureText(test).width > maxLineW && line) {
        ctx.fillText(line, sideX + 14, ny);
        ny += 17;
        line = w;
      } else {
        line = test;
      }
    }
    if (line) {
      ctx.fillText(line, sideX + 14, ny);
      ny += 21;
    }
  }

  return canvas;
}
