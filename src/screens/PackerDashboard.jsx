import { useRef, useEffect, useState } from 'react';
import { branchLabel } from '../branches.js';
import { effectivePicklistRunKey, picklistRunKeysOf } from '../units.js';
import {
  ALL_CHIBI_DESK_SRCS,
  ALL_CHIBI_PACK_SRCS,
  ALL_CHIBI_SHEET_SRCS,
  ALL_CHIBI_SLEEP_SRCS,
  ALL_CHIBI_SRCS,
  CHIBI_SPRITE_METRICS,
  DEFAULT_AVATAR_SRC,
  DEFAULT_PACK_SRC,
  DEFAULT_SHEET_SRC,
  DEFAULT_SLEEP_SRC,
  DESK_EMPTY_SRC,
  PACK_ANIM_DURATION_MS,
  advanceSimulationState,
  computeChibiSpriteRect,
  computeCrateStackLayout,
  computeMainAisleHomeSlots,
  computeOutsideZoneSlotOffset,
  computeRapidPackResetT,
  computeWalkSpeed,
  computeWalkStepIntervalMs,
  computeWarehouseSceneMetrics,
  createSimulationScenario,
  getPackerAvatar,
  hasNewLiveScan,
  inspectSpriteSheetGrid,
  isFootstepContactBeat,
  isPackerAtDesk,
  isPackerComplete,
  isPackerSleeping,
  resolveDashboardBranchBanner,
  resolveNamePillLayout,
  scopeDashboardDataForBranch,
  selectDeskTypingFrame,
  selectPackFrameIndex,
  selectSpriteFrameCoord,
  summarizeDailyCompletedBoxes,
} from '../packerAvatars.js';

const extractZone = (loc) => {
  const m = String(loc || '').match(/^([A-Za-z]+)/);
  return m ? m[1].toUpperCase() : '?';
};

// ── ผังคลังจริง (ตามที่ออกแบบไว้) ──
// A ชิดผนังซ้าย (เข้าจากขวา) · คู่ B-C/D-E/F-G/H-I/J-K หลังชนกัน · ทางเดินหลักด้านล่าง · ประตูกลาง
const ZONES_ORDER = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K'];
const ZONE_AISLE = { A: 0, B: 0, C: 1, D: 1, E: 2, F: 2, G: 3, H: 3, I: 4, J: 4, K: 5 };
const LEFT_SHELF_ZONES = new Set(['A', 'C', 'E', 'G', 'I', 'K']);
// โซนนอกอาคาร (พื้นที่กว้าง) — เดินออกประตูไปถึง
const OUTSIDE_ZONES = ['L', 'M', 'N', 'S', 'COOL'];
const OUTSIDE_SET = new Set(OUTSIDE_ZONES);
const N_BAYS = { A: 6, default: 8 }; // จำนวนเชลฟ์ (ลึกเข้าผนัง) ต่อโซน — 1=ใกล้ทางเดิน, N=ด้านหลัง

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function tile(ctx, x, y, w, h, bg, gc, ts = 20) {
  ctx.fillStyle = bg;
  ctx.fillRect(x, y, w, h);
  if (!gc) return;
  ctx.strokeStyle = gc;
  ctx.lineWidth = 0.6;
  for (let gx = Math.ceil(x / ts) * ts; gx < x + w; gx += ts) {
    ctx.beginPath();
    ctx.moveTo(gx, y);
    ctx.lineTo(gx, y + h);
    ctx.stroke();
  }
  for (let gy = Math.ceil(y / ts) * ts; gy < y + h; gy += ts) {
    ctx.beginPath();
    ctx.moveTo(x, gy);
    ctx.lineTo(x + w, gy);
    ctx.stroke();
  }
}

function buildLayout(w, sceneMetrics, packers) {
  const metrics = sceneMetrics || computeWarehouseSceneMetrics(w);
  const { shelfTop, shelfH, aisleTop, roomBottom, drawSize, propScale, canvasHeight: H } = metrics;
  const pad = 16;
  const mainAisleY = aisleTop + Math.round(drawSize * 0.24); // เลนเดินหลักชิดชั้นวาง A-K
  const doorX = w / 2;

  const segs = [
    { t: 's', z: 'A' }, { t: 'a', id: 0 },
    { t: 's', z: 'B' }, { t: 's', z: 'C' }, { t: 'a', id: 1 },
    { t: 's', z: 'D' }, { t: 's', z: 'E' }, { t: 'a', id: 2 },
    { t: 's', z: 'F' }, { t: 's', z: 'G' }, { t: 'a', id: 3 },
    { t: 's', z: 'H' }, { t: 's', z: 'I' }, { t: 'a', id: 4 },
    { t: 's', z: 'J' }, { t: 's', z: 'K' }, { t: 'a', id: 5 },
  ];
  const nShelf = segs.filter(s => s.t === 's').length; // 11
  const nAisle = segs.filter(s => s.t === 'a').length; // 6
  const avail = w - pad * 2;
  // ทางเดินกว้างขึ้น (1.6x ของชั้น) เพื่อให้ตัว Chibi ขนาดใหญ่ยืนได้สบายและเห็นรายละเอียดชัด
  const SW = avail / (nShelf + nAisle * 1.6);
  const AW = SW * 1.6;

  let x = pad;
  const shelfRects = {}, aisleX = {}, aisleRects = {};
  segs.forEach(s => {
    if (s.t === 's') {
      shelfRects[s.z] = { x, y: shelfTop, w: SW - 3, h: shelfH };
      x += SW;
    } else {
      aisleX[s.id] = x + AW / 2;
      aisleRects[s.id] = { x, y: shelfTop, w: AW, h: shelfH };
      x += AW;
    }
  });

  const standPos = {};
  ZONES_ORDER.forEach(z => {
    const r = shelfRects[z];
    if (!r) return;
    const ax = aisleX[ZONE_AISLE[z]];
    // ขยับเข้าใกล้ฝั่งชั้นของโซนนั้นเล็กน้อย กันคนทำงานคนละฝั่งทางเดินเดียวกันยืนทับกัน
    const sideOffset = z === 'K' ? 0 : (LEFT_SHELF_ZONES.has(z) ? -Math.min(14, AW * 0.16) : Math.min(14, AW * 0.16));
    standPos[z] = { x: ax + sideOffset, y: shelfTop + shelfH * 0.56, face: LEFT_SHELF_ZONES.has(z) ? -1 : 1 };
  });

  // ── นอกอาคาร: โซน L, M, N, S, COOL (พื้นที่กว้าง) ──
  const areaRects = {};
  const oy = roomBottom + 20;
  const oh = H - oy - 16;
  const ogap = 12;
  const ow = (avail - ogap * (OUTSIDE_ZONES.length - 1)) / OUTSIDE_ZONES.length;
  OUTSIDE_ZONES.forEach((z, i) => {
    const ox = pad + i * (ow + ogap);
    areaRects[z] = { x: ox, y: oy, w: ow, h: oh };
    standPos[z] = { x: ox + ow / 2, y: oy + oh * 0.88, face: 1 };
  });

  // ── โต๊ะคอมพิวเตอร์ประจำหัวหน้า (กิฟ EMP-05) ชิดผนังล่างติดขอบประตู (ฝั่งซ้ายประตู) ──
  const deskX = Math.max(pad + Math.round(58 * propScale), doorX - Math.round(74 * propScale));
  const deskPos = { x: deskX, y: roomBottom - Math.round(drawSize * 0.16), face: 1 };

  const packerList = Array.isArray(packers)
    ? packers
    : Array.from({ length: Math.max(0, Number(packers) || 0) }, () => ({}));
  const sideInset = Math.round(52 * propScale);
  const homeXs = computeMainAisleHomeSlots(packerList, {
    minX: pad + sideInset,
    maxX: w - pad - sideInset,
    deskX: deskPos.x,
    deskClearance: Math.min(125, Math.max(Math.round(72 * propScale), w * 0.084)),
  });
  const home = homeXs.map((hx) => ({ x: hx, y: mainAisleY, face: 1 }));

  return { shelfRects, areaRects, aisleRects, standPos, aisleX, aisleTop, mainAisleY, shelfTop, shelfH, roomBottom, doorX, deskPos, home, metrics };
}

// ── Warm Apothecary Parchment: โซนนอกอาคาร (L, M, N, S, COOL) ──
function drawArea(ctx, z, r, active) {
  const cold = z === 'COOL';
  ctx.fillStyle = 'rgba(58, 42, 22, 0.11)';
  roundRect(ctx, r.x + 3, r.y + 4, r.w, r.h, 10);
  ctx.fill();

  const fill = active
    ? (cold ? '#d2eaf4' : '#d9e1c4')
    : (cold ? '#cfd9df' : '#d6cfc0');
  const stroke = active
    ? (cold ? '#6da3bc' : '#8aa268')
    : '#b5ab96';
  ctx.fillStyle = fill;
  roundRect(ctx, r.x, r.y, r.w, r.h, 10);
  ctx.fill();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2;
  roundRect(ctx, r.x, r.y, r.w, r.h, 10);
  ctx.stroke();

  ctx.save();
  roundRect(ctx, r.x + 1, r.y + 1, r.w - 2, r.h - 2, 9);
  ctx.clip();
  ctx.fillStyle = cold ? 'rgba(255,255,255,0.34)' : 'rgba(255,250,235,0.22)';
  ctx.fillRect(r.x, r.y, r.w, 6);

  const bw = 13, gap = 5;
  const cols = Math.max(1, Math.floor((r.w - 16) / (bw + gap)));
  const rows = Math.max(1, Math.floor((r.h - 28) / (bw + gap)));
  const gridW = cols * bw + (cols - 1) * gap;
  const startX = r.x + (r.w - gridW) / 2;
  for (let ri = 0; ri < rows; ri++) {
    for (let ci = 0; ci < cols; ci++) {
      const cx = startX + ci * (bw + gap);
      const cy = r.y + 24 + ri * (bw + gap);
      ctx.fillStyle = cold ? 'rgba(155, 206, 226, 0.72)' : 'rgba(196, 168, 118, 0.72)';
      roundRect(ctx, cx, cy, bw, bw, 2.5);
      ctx.fill();
      ctx.fillStyle = cold ? 'rgba(255,255,255,0.42)' : 'rgba(255,248,228,0.32)';
      ctx.fillRect(cx + 1.5, cy + 1.5, bw - 3, 2.5);
      ctx.strokeStyle = cold ? 'rgba(72, 132, 158, 0.28)' : 'rgba(110, 78, 34, 0.22)';
      ctx.lineWidth = 0.7;
      roundRect(ctx, cx, cy, bw, bw, 2.5);
      ctx.stroke();
    }
  }
  ctx.restore();

  const pillW = Math.min(r.w - 14, z.length > 2 ? 62 : 34);
  const pillX = r.x + (r.w - pillW) / 2;
  const pillY = r.y + 5;
  ctx.fillStyle = active ? (cold ? '#4a85a1' : '#6f854d') : '#8d8370';
  roundRect(ctx, pillX, pillY, pillW, 16, 6);
  ctx.fill();
  ctx.fillStyle = '#fffaf0';
  ctx.font = `bold ${z.length > 2 ? 10.5 : 12}px "JetBrains Mono", monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(z, r.x + r.w / 2, pillY + 8.5);
  ctx.textBaseline = 'alphabetic';
}

// ── Warm Apothecary Parchment: ชั้นวาง A–K (top-down มุมมน + เงาไม้โอ๊ค + แสงไฮไลต์เบย์) ──
function drawShelfTop(ctx, z, r, active, marks) {
  const nBays = N_BAYS[z] || N_BAYS.default;
  const H16 = Math.max(15, Math.min(21, r.h * 0.085));
  const bayH = (r.h - H16) / nBays;

  ctx.fillStyle = 'rgba(62, 42, 18, 0.13)';
  roundRect(ctx, r.x + 3.5, r.y + 4.5, r.w, r.h, 5);
  ctx.fill();

  ctx.save();
  roundRect(ctx, r.x, r.y, r.w, r.h, 5);
  ctx.clip();

  ctx.fillStyle = active ? '#d6ae6c' : '#c9c0ac';
  ctx.fillRect(r.x, r.y, r.w, r.h);

  ctx.fillStyle = active ? 'rgba(255, 244, 214, 0.34)' : 'rgba(255, 250, 238, 0.24)';
  ctx.fillRect(r.x, r.y, 2.5, r.h);
  ctx.fillStyle = active ? 'rgba(92, 54, 12, 0.16)' : 'rgba(72, 58, 38, 0.12)';
  ctx.fillRect(r.x + r.w - 2.5, r.y, 2.5, r.h);
  ctx.fillRect(r.x, r.y + r.h - 2.5, r.w, 2.5);

  for (let i = 0; i < nBays; i++) {
    const by0 = r.y + H16 + i * bayH;
    const shelfNum = nBays - i;
    if (i % 2 === 0) {
      ctx.fillStyle = active ? 'rgba(138, 86, 22, 0.075)' : 'rgba(84, 70, 48, 0.055)';
      ctx.fillRect(r.x + 1, by0, r.w - 2, bayH);
    }
    if (bayH >= 10) {
      const fs = Math.max(6.5, Math.min(8.5, bayH * 0.44));
      ctx.fillStyle = active ? 'rgba(82, 48, 12, 0.45)' : 'rgba(66, 54, 38, 0.38)';
      ctx.font = `600 ${fs}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'left';
      ctx.fillText(shelfNum, r.x + 3.5, by0 + bayH * 0.66);
    }
    if (i > 0) {
      ctx.strokeStyle = active ? 'rgba(105, 68, 18, 0.20)' : 'rgba(88, 72, 48, 0.14)';
      ctx.lineWidth = 0.7;
      ctx.beginPath();
      ctx.moveTo(r.x + 1, by0);
      ctx.lineTo(r.x + r.w - 1, by0);
      ctx.stroke();
    }
  }

  if (marks) {
    marks.forEach(m => {
      if (!m.shelf) return;
      const bayIdx = nBays - m.shelf;
      if (bayIdx < 0 || bayIdx >= nBays) return;
      const by0 = r.y + H16 + bayIdx * bayH;
      ctx.fillStyle = m.color + '42';
      ctx.fillRect(r.x + 1, by0 + 0.5, r.w - 2, bayH - 1);
      ctx.fillStyle = 'rgba(255, 252, 240, 0.32)';
      ctx.fillRect(r.x + 2, by0 + 1.5, r.w - 4, Math.min(4, bayH * 0.2));
      ctx.strokeStyle = m.color;
      ctx.lineWidth = 2;
      ctx.strokeRect(r.x + 1.25, by0 + 1, r.w - 2.5, bayH - 2);

      if (bayH >= 9 && r.w >= 16) {
        const fs = Math.max(7.5, Math.min(10.5, Math.min(bayH * 0.5, r.w * 0.2)));
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#2d2115';
        ctx.font = `bold ${fs}px "JetBrains Mono", monospace`;
        ctx.fillText(m.code || z, r.x + r.w / 2, by0 + bayH * (m.level ? 0.37 : 0.52));
        if (m.level && bayH >= 16) {
          ctx.fillStyle = m.color;
          ctx.font = `bold ${Math.max(6.5, fs - 1)}px "JetBrains Mono", monospace`;
          ctx.fillText(`L${m.level}`, r.x + r.w / 2, by0 + bayH * 0.74);
        }
        ctx.textBaseline = 'alphabetic';
      }
    });
  }

  ctx.fillStyle = active ? '#8f5d24' : '#857862';
  ctx.fillRect(r.x, r.y, r.w, H16);
  ctx.fillStyle = 'rgba(255, 248, 224, 0.16)';
  ctx.fillRect(r.x, r.y, r.w, 2.5);
  ctx.fillStyle = 'rgba(42, 24, 6, 0.25)';
  ctx.fillRect(r.x, r.y + H16 - 1.5, r.w, 1.5);

  const fsh = z.length > 1 ? Math.max(8.5, Math.round(H16 * 0.58)) : Math.max(9.5, Math.round(H16 * 0.68));
  ctx.fillStyle = '#fff9eb';
  ctx.font = `bold ${fsh}px "JetBrains Mono", monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(z, r.x + r.w / 2, r.y + H16 / 2 + 0.5);
  ctx.textBaseline = 'alphabetic';

  ctx.restore();

  ctx.strokeStyle = active ? 'rgba(96, 58, 16, 0.52)' : 'rgba(78, 64, 44, 0.32)';
  ctx.lineWidth = 1.25;
  roundRect(ctx, r.x, r.y, r.w, r.h, 5);
  ctx.stroke();
}

// ─── 2D Chibi Portrait + Walk Sprite Sheet + Sleep Pose + Pack-Into-Bag + Computer Desk Cache ───
const chibiImageCache = {};
const chibiSheetCache = {};
const chibiSleepCache = {};
const chibiPackCache = {};
const chibiDeskCache = {};
if (typeof Image !== 'undefined') {
  ALL_CHIBI_SRCS.forEach((src) => {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    chibiImageCache[src] = img;
  });
  ALL_CHIBI_SHEET_SRCS.forEach((src) => {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    chibiSheetCache[src] = img;
  });
  ALL_CHIBI_SLEEP_SRCS.forEach((src) => {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    chibiSleepCache[src] = img;
  });
  ALL_CHIBI_PACK_SRCS.forEach((src) => {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    chibiPackCache[src] = img;
  });
  ALL_CHIBI_DESK_SRCS.forEach((src) => {
    const img = new Image();
    img.decoding = 'async';
    img.src = src;
    chibiDeskCache[src] = img;
  });
}

function getEmptyDeskSprite() {
  const img = chibiDeskCache[DESK_EMPTY_SRC];
  return (img && img.complete && img.naturalWidth > 0) ? img : null;
}

function getChibiSpriteSource(avatarSrc, sheetSrc, sleepSrc, packSrc, deskSrc = null) {
  const frameSize = CHIBI_SPRITE_METRICS.canvasSize;
  const rawPortrait = chibiImageCache[avatarSrc] || chibiImageCache[DEFAULT_AVATAR_SRC];
  const fallbackPortrait = chibiImageCache[DEFAULT_AVATAR_SRC];
  const portraitImg = (rawPortrait && rawPortrait.complete && rawPortrait.naturalWidth > 0)
    ? rawPortrait
    : (fallbackPortrait && fallbackPortrait.complete && fallbackPortrait.naturalWidth > 0 ? fallbackPortrait : null);

  const rawSleep = chibiSleepCache[sleepSrc] || chibiSleepCache[DEFAULT_SLEEP_SRC];
  const fallbackSleep = chibiSleepCache[DEFAULT_SLEEP_SRC];
  const sleepImg = (rawSleep && rawSleep.complete && rawSleep.naturalWidth > 0)
    ? rawSleep
    : (fallbackSleep && fallbackSleep.complete && fallbackSleep.naturalWidth > 0 ? fallbackSleep : null);

  const rawPack = chibiPackCache[packSrc] || chibiPackCache[DEFAULT_PACK_SRC];
  const fallbackPack = chibiPackCache[DEFAULT_PACK_SRC];
  const packImg = (rawPack && rawPack.complete && rawPack.naturalWidth >= frameSize && rawPack.naturalHeight >= frameSize)
    ? rawPack
    : (fallbackPack && fallbackPack.complete && fallbackPack.naturalWidth >= frameSize && fallbackPack.naturalHeight >= frameSize ? fallbackPack : null);
  const packCols = packImg ? Math.max(1, Math.floor(packImg.naturalWidth / frameSize)) : 0;

  const rawDesk = deskSrc ? chibiDeskCache[deskSrc] : null;
  const deskImg = (rawDesk && rawDesk.complete && rawDesk.naturalWidth >= frameSize && rawDesk.naturalHeight >= frameSize)
    ? rawDesk
    : null;
  const deskCols = deskImg ? Math.max(1, Math.floor(deskImg.naturalWidth / frameSize)) : 0;

  const sheet = chibiSheetCache[sheetSrc] || chibiSheetCache[DEFAULT_SHEET_SRC];
  if (sheet && sheet.complete && sheet.naturalWidth >= frameSize && sheet.naturalHeight >= frameSize) {
    const grid = inspectSpriteSheetGrid(sheet.naturalWidth, sheet.naturalHeight, frameSize);
    return {
      sheetImg: sheet,
      portraitImg,
      sleepImg,
      packImg,
      packCols,
      deskImg,
      deskCols,
      frameSize,
      ...grid,
    };
  }
  if (portraitImg) {
    return {
      sheetImg: portraitImg,
      portraitImg,
      sleepImg,
      packImg,
      packCols,
      deskImg,
      deskCols,
      frameSize: portraitImg.naturalWidth,
      cols: 1,
      rows: 1,
      cycleLength: 1,
      isEightFrame: false,
      hasBackRow: false,
    };
  }
  return null;
}

// วาดดาวประกายเวท 4 แฉก
function drawFourPointStar(ctx, x, y, r, fill, alpha = 1) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = fill;
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const rad = i % 2 === 0 ? r : r * 0.36;
    const ang = (i * Math.PI) / 4;
    const px = x + Math.cos(ang) * rad;
    const py = y + Math.sin(ang) * rad;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

// วาดมงกุฎทองจิ๋วฉลองครบ 100%
function drawCompletionCrown(ctx, x, y, t, reducedMotion) {
  const bob = reducedMotion ? 0 : Math.sin(t * 0.004) * 1.8;
  const cy = y + bob;
  ctx.save();
  ctx.translate(x, cy);

  ctx.fillStyle = 'rgba(245, 200, 66, 0.32)';
  ctx.beginPath();
  ctx.ellipse(0, 0, 11, 7, 0, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(-8, 4);
  ctx.lineTo(-9, -4);
  ctx.lineTo(-4, -0.5);
  ctx.lineTo(0, -6.5);
  ctx.lineTo(4, -0.5);
  ctx.lineTo(9, -4);
  ctx.lineTo(8, 4);
  ctx.closePath();
  ctx.fillStyle = '#f8c83c';
  ctx.fill();
  ctx.strokeStyle = '#6e430c';
  ctx.lineWidth = 1.4;
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.fillStyle = '#e84d5f';
  ctx.beginPath();
  ctx.arc(0, 1, 1.8, 0, Math.PI * 2);
  ctx.fill();

  const tw = reducedMotion ? 0.85 : 0.45 + 0.55 * Math.abs(Math.sin(t * 0.005));
  drawFourPointStar(ctx, 11, -5, 3.4, '#ffdf6b', tw);
  drawFourPointStar(ctx, -11, -3, 2.5, '#fff3b0', 1 - tw * 0.4);
  ctx.restore();
}

// Soft 2D Illustrated Fallback (ใช้เฉพาะเสี้ยววินาทีระหว่างโหลดภาพ PNG)
function drawSoftFallbackChibi(ctx, ch, rect) {
  const cx = rect.drawX + rect.drawW / 2;
  const cy = rect.drawY + rect.drawH * 0.56;
  ctx.save();
  ctx.fillStyle = ch.color || '#b88424';
  ctx.strokeStyle = '#3b2416';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 12, 13, 14, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#fde6cd';
  ctx.beginPath();
  ctx.arc(cx, cy - 8, 14, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = ch.color || '#b88424';
  ctx.beginPath();
  ctx.ellipse(cx, cy - 19, 16, 8, -0.1, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#3b2416';
  ctx.beginPath();
  ctx.arc(cx - 4.5, cy - 7, 2.1, 0, Math.PI * 2);
  ctx.arc(cx + 4.5, cy - 7, 2.1, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function measureNamePillWidth(ctx, name) {
  ctx.font = 'bold 12.5px system-ui, sans-serif';
  return Math.max(38, ctx.measureText(name).width + 16);
}

// ป้ายชื่อแบบแท็กแคปซูลพาร์ชเมนต์ขอบสีประจำตัว
function drawNamePill(ctx, name, x, y, color, pillW) {
  ctx.save();
  ctx.font = 'bold 12.5px system-ui, sans-serif';
  const pillH = 20;
  const px = x - pillW / 2;
  const py = y - pillH / 2;

  ctx.fillStyle = 'rgba(48, 34, 18, 0.14)';
  roundRect(ctx, px + 1, py + 1.5, pillW, pillH, 10);
  ctx.fill();

  ctx.fillStyle = 'rgba(255, 251, 242, 0.96)';
  roundRect(ctx, px, py, pillW, pillH, 10);
  ctx.fill();
  ctx.strokeStyle = color || '#8b6f4e';
  ctx.lineWidth = 1.75;
  roundRect(ctx, px, py, pillW, pillH, 10);
  ctx.stroke();

  ctx.fillStyle = '#2d2115';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(name, x, y + 0.5);
  ctx.textBaseline = 'alphabetic';
  ctx.restore();
}

// แท็กจุดหมายระหว่างเดิน (เช่น → B85)
function drawDestinationTag(ctx, label, x, y, color) {
  ctx.save();
  const text = `→ ${label}`;
  ctx.font = 'bold 11px "JetBrains Mono", monospace';
  const tw = ctx.measureText(text).width;
  const w = tw + 12;
  const h = 17;
  const px = x - w / 2;
  const py = y - h / 2;

  ctx.fillStyle = color || '#8b6f4e';
  roundRect(ctx, px, py, w, h, 8);
  ctx.fill();
  ctx.fillStyle = '#fffdf7';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y + 0.5);
  ctx.textBaseline = 'alphabetic';
  ctx.restore();
}

// วาดฟองสะดุ้งตื่น (!) สีทองอุ่นเมื่อพนักงานตื่นจากงีบหลับ
function drawWakeBadge(ctx, x, y, wakeT) {
  const progress = 1 - wakeT;
  const popScale = progress < 0.25 ? 0.6 + (progress / 0.25) * 0.55 : 1.15 - ((progress - 0.25) / 0.75) * 0.15;
  const alpha = Math.min(1, wakeT * 2.4);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x, y - progress * 8);
  ctx.scale(popScale, popScale);
  ctx.fillStyle = '#ffe270';
  ctx.strokeStyle = '#6e430c';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(0, 0, 9.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#5c2f05';
  ctx.font = '900 13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('!', 0, 0.5);
  ctx.restore();
}

// แผ่นรองพื้นมุมโต๊ะคอมหัวหน้า (ชิดขอบประตูฝั่งซ้าย)
function drawDeskWorkstationMat(ctx, deskPos, metrics) {
  if (!deskPos) return;
  const s = metrics?.propScale || 1;
  ctx.save();
  const matW = 68 * s;
  const matH = 19 * s;
  const mx = deskPos.x - matW / 2 + 2 * s;
  const my = deskPos.y - matH / 2 - 2 * s;
  ctx.fillStyle = 'rgba(124, 82, 199, 0.11)';
  roundRect(ctx, mx, my, matW, matH, 8 * s);
  ctx.fill();
  ctx.strokeStyle = 'rgba(124, 82, 199, 0.30)';
  ctx.lineWidth = 1.25;
  roundRect(ctx, mx, my, matW, matH, 8 * s);
  ctx.stroke();
  ctx.restore();
}

// วาดโต๊ะคอมพิวเตอร์ว่าง (เมื่อกิฟลุกเดินออกไปหยิบสินค้าในรอบเบิก) — พิกัด 1:1 ตรงกับภาพตอนนั่ง
function drawEmptyDeskProp(ctx, deskPos, metrics) {
  if (!deskPos) return;
  const img = getEmptyDeskSprite();
  const { x, y } = deskPos;
  const s = metrics?.propScale || 1;
  const deskDrawSize = metrics?.deskDrawSize || CHIBI_SPRITE_METRICS.deskDrawSize;

  ctx.save();
  ctx.fillStyle = 'rgba(58, 38, 16, 0.21)';
  ctx.beginPath();
  ctx.ellipse(x + 2 * s, y + 1.5 * s, 25.5 * s, 5.2 * s, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  const localRect = computeChibiSpriteRect(0, 0, deskDrawSize, CHIBI_SPRITE_METRICS, { atDesk: true });
  ctx.save();
  ctx.translate(x, y);
  if (img) {
    ctx.drawImage(img, localRect.drawX, localRect.drawY, localRect.drawW, localRect.drawH);
  } else {
    // Fallback โต๊ะไม้โอ๊คจิ๋วระหว่างรอโหลด PNG
    ctx.fillStyle = '#c59258';
    ctx.strokeStyle = '#5c3b1a';
    ctx.lineWidth = 1.5;
    roundRect(ctx, -18 * s, -22 * s, 38 * s, 14 * s, 3 * s);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

// วาดเฉพาะร่างตัวละคร + เงา (คืนค่าหัวสำหรับวางป้ายชื่อใน pass ถัดไปเพื่อหลบซ้อนอัตโนมัติ)
function drawChibiBody(ctx, ch, t, reducedMotion, metrics) {
  const x = ch.x;
  const y = ch.y;
  const walking = ch.wp && ch.wp.length > 0;
  const sprite = getChibiSpriteSource(ch.avatarSrc, ch.sheetSrc, ch.sleepSrc, ch.packSrc, ch.deskSrc);
  const isAtDesk = Boolean(ch.atDesk && !walking && sprite?.deskImg);
  const isSleeping = Boolean(!isAtDesk && ch.sleeping && !walking);
  const isPacking = Boolean(!walking && !isSleeping && !isAtDesk && ch.packT > 0 && !reducedMotion);
  const s = metrics?.propScale || 1;
  const chibiDrawSize = metrics?.drawSize || CHIBI_SPRITE_METRICS.drawSize;
  const deskDrawSize = metrics?.deskDrawSize || CHIBI_SPRITE_METRICS.deskDrawSize;

  // คำนวณความสูงเด้ง (เดิน + เก็บใส่กระเป๋า + กระโดดดีใจครบ 100% + นั่งทำงานคอม + นั่งหลับ + สะดุ้งตื่น)
  let hop = 0;
  let tilt = 0;
  let sx = 1;
  let sy = 1;

  if (!reducedMotion && !isAtDesk) {
    if (ch.cheerT > 0) {
      // กระโดดดีใจ 2 จังหวะตอนเพิ่งแพ็คครบ 100%
      const p = 1 - ch.cheerT;
      hop = Math.abs(Math.sin(p * Math.PI * 2)) * 12 * s;
      sx = 1 - Math.sin(p * Math.PI * 2) * 0.05;
      sy = 1 + Math.sin(p * Math.PI * 2) * 0.06;
    } else if (walking) {
      if (sprite?.isEightFrame) {
        // แผ่น 8 เฟรม AI วาดจังหวะขึ้น-ลงและเอียงตัวมาในภาพแล้ว → ปิดการเด้งซ้ำซ้อนบน Canvas
        hop = 0;
        tilt = 0;
        sx = 1;
        sy = 1;
      } else {
        // แผ่น 3 เฟรม puppet → คงเด้งเบา ๆ ให้ดูนุ่มเป็นธรรมชาติ
        hop = Math.abs(Math.sin(ch.walkPhase)) * 3.0 * s;
        tilt = Math.sin(ch.walkPhase) * 0.04;
        const squash = Math.cos(ch.walkPhase * 2) * 0.024;
        sx = 1 + squash;
        sy = 1 - squash;
      }
    } else if (isPacking) {
      // ท่าเก็บสินค้าใส่กระเป๋าสะพาย 4 เฟรม — ไม่กระโดด ใช้จังหวะย่อเก็บนุ่ม ๆ ตอนกดของลงกระเป๋า (F2)
      const p = 1 - ch.packT;
      const tuck = (p >= 0.45 && p <= 0.78) ? Math.sin(((p - 0.45) / 0.33) * Math.PI) : 0;
      hop = 0;
      tilt = 0;
      sx = 1 + tuck * 0.036;
      sy = 1 - tuck * 0.042;
    } else if (isSleeping) {
      // นั่งงีบหลับ: หายใจช้า ๆ ละมุน ไม่โยกแรง
      const sleepBreath = Math.sin(t * 0.0017 + ch.idlePhase);
      sx = 1 + sleepBreath * 0.018;
      sy = 1 - sleepBreath * 0.024;
      tilt = 0;
    } else {
      const breath = Math.sin(t * 0.0024 + ch.idlePhase);
      sx = 1 - breath * 0.012;
      sy = 1 + breath * 0.02;
      tilt = Math.sin(t * 0.0014 + ch.idlePhase * 1.7) * 0.022;
    }

    // สะดุ้งตื่นเบา ๆ ตอนเพิ่งลุกจากงีบหลับหรือลุกจากโต๊ะคอม (เมื่อมีสแกนเข้าหรือเริ่มจำลอง)
    if (ch.wakeT > 0) {
      const wp = 1 - ch.wakeT;
      const arc = Math.sin(wp * Math.PI);
      hop += arc * 7.5 * s;
      sx *= 1 - arc * 0.06;
      sy *= 1 + arc * 0.08;
    }

    // Elastic Turn Pop นุ่ม ๆ (~160ms) เวลาพลิกทิศเดิน — ไม่บีบตัวผ่าน 0 จึงไม่กระพริบ
    if (ch.turnPop > 0) {
      const tp = 1 - ch.turnPop;
      const curve = Math.sin(tp * Math.PI) * (1 - tp * 0.35);
      sx *= 1 - curve * 0.12;
      sy *= 1 + curve * 0.05;
      hop += curve * 1.8 * s;
    }
  }

  // เงาใต้ฝ่าเท้า — ย่อเบา ๆ ตามจังหวะก้าว/กระโดด หรือกว้างครอบโต๊ะ+เก้าอี้ตอนนั่งหน้าคอม
  const eightFrameLift = (walking && sprite?.isEightFrame && !reducedMotion)
    ? Math.abs(Math.sin((ch.walkCycleIdx * Math.PI) / 4)) * 2.8 * s
    : 0;
  const shadowScale = isAtDesk ? 1 : Math.max(0.68, 1 - (hop + eightFrameLift) / (28 * s));
  const shadowCx = isAtDesk ? x + 2 * s : x;
  const shadowRx = (isAtDesk ? 25.5 : (isSleeping ? 18.5 : 16)) * s;
  const shadowRy = (isAtDesk ? 5.2 : (isSleeping ? 5.2 : 4.6)) * s;
  ctx.save();
  ctx.fillStyle = (isSleeping || isAtDesk) ? 'rgba(58, 38, 16, 0.23)' : 'rgba(58, 38, 16, 0.21)';
  ctx.beginPath();
  ctx.ellipse(shadowCx, y + 1.5 * s, shadowRx * shadowScale, shadowRy * shadowScale, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  const spriteDrawSize = isAtDesk ? deskDrawSize : chibiDrawSize;
  const localRect = computeChibiSpriteRect(0, 0, spriteDrawSize, CHIBI_SPRITE_METRICS, {
    sleeping: isSleeping,
    atDesk: isAtDesk,
  });
  const dirSign = (isSleeping || isAtDesk) ? 1 : (ch.facing < 0 ? -1 : 1);

  ctx.save();
  ctx.translate(x, y - hop);
  ctx.rotate(tilt);
  ctx.scale(dirSign * sx, sy);
  if (sprite) {
    if (isAtDesk && sprite.deskImg) {
      const deskCol = reducedMotion ? 0 : selectDeskTypingFrame(t, { cols: sprite.deskCols });
      ctx.drawImage(
        sprite.deskImg,
        deskCol * sprite.frameSize, 0, sprite.frameSize, sprite.frameSize,
        localRect.drawX, localRect.drawY, localRect.drawW, localRect.drawH
      );
      // แสงจอคอมพิวเตอร์สีฟ้าพาสเทลเรืองนุ่ม ๆ ขณะหัวหน้ากำลังพิมพ์งาน
      if (!reducedMotion) {
        const glowPulse = 0.08 + 0.05 * Math.sin(t * 0.005);
        const gx = localRect.drawX + localRect.drawW * 0.67;
        const gy = localRect.drawY + localRect.drawH * 0.56;
        const glowR = 12 * s;
        const grad = ctx.createRadialGradient(gx, gy, 1, gx, gy, glowR);
        grad.addColorStop(0, `rgba(126, 224, 248, ${glowPulse.toFixed(3)})`);
        grad.addColorStop(1, 'rgba(126, 224, 248, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(gx, gy, glowR, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (isSleeping && sprite.sleepImg) {
      ctx.drawImage(sprite.sleepImg, localRect.drawX, localRect.drawY, localRect.drawW, localRect.drawH);
    } else if (isPacking && sprite.packImg && !(ch.cheerT > 0)) {
      const packCol = selectPackFrameIndex(ch.packT, { cols: sprite.packCols });
      ctx.drawImage(
        sprite.packImg,
        packCol * sprite.frameSize, 0, sprite.frameSize, sprite.frameSize,
        localRect.drawX, localRect.drawY, localRect.drawW, localRect.drawH
      );
    } else {
      const coord = selectSpriteFrameCoord({
        walking: walking && !reducedMotion,
        walkCycleIdx: ch.walkCycleIdx,
        walkingNorth: ch.walkingNorth,
        cols: sprite.cols,
        rows: sprite.rows,
      });
      if (coord.useIdlePortrait && sprite.portraitImg) {
        ctx.drawImage(sprite.portraitImg, localRect.drawX, localRect.drawY, localRect.drawW, localRect.drawH);
      } else {
        ctx.drawImage(
          sprite.sheetImg,
          coord.col * sprite.frameSize, coord.row * sprite.frameSize, sprite.frameSize, sprite.frameSize,
          localRect.drawX, localRect.drawY, localRect.drawW, localRect.drawH
        );
      }
    }
  } else {
    drawSoftFallbackChibi(ctx, ch, localRect);
  }
  ctx.restore();

  const worldHeadTop = y - hop + localRect.headTop;
  const pillAnchorX = isAtDesk
    ? x + spriteDrawSize * (CHIBI_SPRITE_METRICS.deskHeadOffsetXRatio || 0)
    : x;
  return {
    code: ch.code,
    ch,
    x: pillAnchorX,
    desiredPillY: Math.max(15, worldHeadTop - 10),
    pillW: measureNamePillWidth(ctx, ch.name),
  };
}

// วาดป้ายชื่อแคปซูล + แท็ก → B85 / มงกุฎ 100% / สะดุ้งตื่น (!) / ป๊อปอัพ +N หลังจัดหลบซ้อนแล้ว
function drawChibiOverlays(ctx, bodyMeta, resolvedPillY, t, reducedMotion) {
  const { ch, x, pillW } = bodyMeta;
  const pillY = resolvedPillY;
  drawNamePill(ctx, ch.name, x, pillY, ch.color, pillW);

  const walking = ch.wp && ch.wp.length > 0;
  const nearTop = pillY < 28;
  let topAnchorY = pillY - 16;

  // แท็กจุดหมายจิ๋วระหว่างเดิน (เช่น → B85) — ถ้าอยู่ใกล้ขอบบน (เชลฟ์ 8) วางข้างขวาป้ายชื่อแทนเพื่อไม่ทับกัน
  if (walking && ch.walkingLabel) {
    if (nearTop) {
      drawDestinationTag(ctx, ch.walkingLabel, x + pillW / 2 + 26, pillY, ch.color);
    } else {
      drawDestinationTag(ctx, ch.walkingLabel, x, topAnchorY, ch.color);
      topAnchorY -= 16;
    }
  } else if (ch.done) {
    // มงกุฎทองฉลองเมื่อแพ็คครบ 100%
    drawCompletionCrown(ctx, x, Math.max(9, topAnchorY), t, reducedMotion);
    topAnchorY -= 16;
  } else if (ch.sleeping && reducedMotion) {
    // ป้าย Zzz นิ่งสำหรับผู้ใช้ที่เปิด prefers-reduced-motion
    ctx.save();
    ctx.font = 'italic bold 11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255, 251, 242, 0.95)';
    ctx.strokeText('Zzz', x + pillW / 2 + 4, pillY);
    ctx.fillStyle = '#6c583c';
    ctx.fillText('Zzz', x + pillW / 2 + 4, pillY);
    ctx.restore();
  }

  // ฟองสะดุ้งตื่น (!) สั้น ๆ ตอนเพิ่งลุกจากงีบหลับหรือลุกจากโต๊ะคอม
  if (ch.wakeT > 0 && !reducedMotion) {
    const wakeX = nearTop ? x + pillW / 2 + 16 : x + pillW / 2 + 10;
    const wakeY = nearTop ? pillY : pillY - 6;
    drawWakeBadge(ctx, wakeX, wakeY, ch.wakeT);
  }

  // ป๊อปอัพตอนหยิบสินค้าสำเร็จ (+1 / +2 / +3 ขวดยาทองเรืองแสง)
  if (ch.pop > 0) {
    const progress = 1 - ch.pop;
    const popX = nearTop ? x + pillW / 2 + 18 : x;
    const py = nearTop
      ? Math.max(11, pillY - progress * 10)
      : Math.max(12, topAnchorY - 2 - progress * 20);
    const label = `+${Math.max(1, ch.popCount || 1)}`;
    ctx.save();
    ctx.globalAlpha = Math.min(1, ch.pop * 1.7);
    ctx.fillStyle = '#f8c83c';
    ctx.strokeStyle = '#5c3812';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(popX - 11, py, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#a06a32';
    ctx.fillRect(popX - 13, py - 8, 4, 3);
    ctx.font = 'bold 14.5px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 4;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(255, 252, 242, 0.98)';
    ctx.strokeText(label, popX - 2, py);
    ctx.fillStyle = '#1b7a25';
    ctx.fillText(label, popX - 2, py);
    ctx.restore();
  }
}

function drawParticles(ctx, particles) {
  particles.forEach((pt) => {
    const ratio = Math.max(0, pt.life / pt.maxLife);
    if (pt.kind === 'dust') {
      ctx.save();
      ctx.globalAlpha = ratio * 0.45;
      ctx.fillStyle = '#e7dcc5';
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.size * (1.35 - ratio * 0.45), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    } else if (pt.kind === 'zzz') {
      // ฟอง Zzz ลอยนุ่ม ๆ ขึ้นบน-ขวา พร้อมขยายขนาดเล็กน้อยและค่อย ๆ จางหาย
      const age = 1 - ratio;
      const fadeIn = Math.min(1, age / 0.18);
      const fadeOut = Math.min(1, ratio / 0.35);
      const alpha = fadeIn * fadeOut * 0.88;
      const wobbleX = Math.sin(age * Math.PI * 2.2 + (pt.driftPhase || 0)) * 3.5;
      const fontSize = Math.round(pt.size * (0.78 + age * 0.48));
      const glyph = age < 0.35 ? 'z' : 'Z';
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.font = `italic 800 ${fontSize}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3.2;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = 'rgba(255, 251, 242, 0.95)';
      ctx.strokeText(glyph, pt.x + wobbleX, pt.y);
      ctx.fillStyle = '#6c583c';
      ctx.fillText(glyph, pt.x + wobbleX, pt.y);
      ctx.restore();
    } else {
      drawFourPointStar(ctx, pt.x, pt.y, pt.size * (0.55 + ratio * 0.55), pt.color, ratio * 0.95);
    }
  });
}

function renderScene(ctx, L, chars, particles, zonesInData, w, H, t, reducedMotion) {
  const rb = L.roomBottom, dx = L.doorX;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  tile(ctx, 0, 0, w, H, '#ded6c3', 'rgba(98, 84, 58, 0.055)', 24);

  ctx.save();
  roundRect(ctx, 8, 8, w - 16, rb - 8, 10);
  ctx.clip();
  tile(ctx, 8, 8, w - 16, rb - 8, '#f4eee0', 'rgba(118, 96, 62, 0.06)', 20);

  Object.values(L.aisleRects || {}).forEach(ar =>
    tile(ctx, ar.x, ar.y, ar.w, ar.h, '#ebe2ce', 'rgba(105, 84, 52, 0.065)', 20)
  );

  const aisleTop = L.aisleTop ?? (L.mainAisleY - 14);
  tile(ctx, 10, aisleTop, w - 20, (rb - 10) - aisleTop, '#e4d9c0', 'rgba(102, 82, 50, 0.075)', 20);

  ctx.strokeStyle = 'rgba(148, 114, 62, 0.28)';
  ctx.lineWidth = 1.25;
  ctx.setLineDash([8, 7]);
  const laneY = L.mainAisleY;
  ctx.beginPath();
  ctx.moveTo(16, laneY);
  ctx.lineTo(w - 16, laneY);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = 'rgba(105, 82, 48, 0.68)';
  ctx.font = '600 11px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('ทางเดินหลัก', 18, rb - 16);
  ctx.restore();

  ctx.strokeStyle = '#8b6f4e';
  ctx.lineWidth = 4.5;
  roundRect(ctx, 8, 8, w - 16, rb - 8, 10);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255, 246, 224, 0.35)';
  ctx.lineWidth = 1.2;
  roundRect(ctx, 10.5, 10.5, w - 21, rb - 13, 8);
  ctx.stroke();

  const s = L.metrics?.propScale || 1;
  const doorHalf = Math.round(28 * Math.min(1.25, s));
  ctx.fillStyle = '#e4d9c0';
  ctx.fillRect(dx - doorHalf, rb - 9, doorHalf * 2, 16);
  ctx.fillStyle = '#c8aa7a';
  roundRect(ctx, dx - doorHalf, rb - 5, doorHalf * 2, 8, 3);
  ctx.fill();
  ctx.strokeStyle = '#8b6f4e';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.arc(dx - doorHalf + 2, rb + 2, doorHalf, -Math.PI / 2, 0);
  ctx.stroke();

  Object.entries(L.shelfRects).forEach(([z, r]) => {
    const marks = chars
      .filter(ch => ch.targetZone === z && ch.targetShelf)
      .map(ch => ({ shelf: ch.targetShelf, level: ch.targetLevel, color: ch.color, code: ch.targetLocation }));
    drawShelfTop(ctx, z, r, zonesInData.has(z), marks.length ? marks : null);
  });

  Object.entries(L.areaRects).forEach(([z, r]) => drawArea(ctx, z, r, zonesInData.has(z)));
  ctx.fillStyle = 'rgba(84, 72, 52, 0.62)';
  ctx.font = '600 11px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('พื้นที่นอกอาคาร', w - 16, rb + 14);

  // แผ่นรองพื้นมุมโต๊ะคอมพิวเตอร์หัวหน้า (ชิดขอบประตูฝั่งซ้าย)
  const hasDeskWorker = chars.some(c => Boolean(c.deskSrc));
  if (hasDeskWorker && L.deskPos) {
    drawDeskWorkstationMat(ctx, L.deskPos, L.metrics);
  }

  // ฝุ่นเดินด้านหลังตัวละคร
  drawParticles(ctx, particles.filter(p => p.kind === 'dust'));

  // Pass 1: วาดโต๊ะคอมว่าง (เมื่อหัวหน้าลุกไปหยิบของ) + ร่างตัวละคร เรียงตาม y เพื่อ depth sorting ที่ถูกต้อง
  const someoneSeatedAtDesk = chars.some(c => Boolean(c.atDesk && !(c.wp && c.wp.length > 0) && c.deskSrc));
  const drawItems = chars.map(ch => ({ kind: 'char', y: ch.y, ch }));
  if (hasDeskWorker && L.deskPos && !someoneSeatedAtDesk) {
    drawItems.push({ kind: 'emptyDesk', y: L.deskPos.y });
  }
  drawItems.sort((a, b) => a.y - b.y || (a.kind === 'emptyDesk' ? -1 : 1));

  const bodyMetas = [];
  drawItems.forEach(item => {
    if (item.kind === 'emptyDesk') {
      drawEmptyDeskProp(ctx, L.deskPos, L.metrics);
    } else {
      bodyMetas.push(drawChibiBody(ctx, item.ch, t, reducedMotion, L.metrics));
    }
  });

  // Pass 2: จัดหลบป้ายชื่อไม่ให้ทับกันแล้วค่อยวาดป้ายชื่อ / → B85 / มงกุฎ / +N ด้านบนสุด
  const resolvedYMap = resolveNamePillLayout(
    bodyMetas.map(m => ({ code: m.code, x: m.x, y: m.desiredPillY, width: m.pillW })),
    { pillHeight: 22, minY: 15 }
  );
  bodyMetas.forEach(m => {
    drawChibiOverlays(ctx, m, resolvedYMap.get(m.code) ?? m.desiredPillY, t, reducedMotion);
  });

  // ประกายดาวเวทมนตร์ด้านหน้าสุด
  drawParticles(ctx, particles.filter(p => p.kind !== 'dust'));
}

// ── มุมมองคลังจำลอง 2D Chibi Fantasy (ผังจริง · อ่านอย่างเดียว ไม่แตะ flow) ──
function WarehouseScene({
  packers,
  catalogByPacker,
  boxes,
  scanProgress,
  hasCatalog,
  simActive = false,
  sceneResetToken = 0,
  headerRight = null,
  banner = null,
}) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const [w, setW] = useState(900);
  const sceneMetrics = computeWarehouseSceneMetrics(w);
  const H = sceneMetrics.canvasHeight;

  const skuZone = {}, skuLocation = {};
  Object.values(catalogByPacker).forEach(items => items.forEach(it => {
    if (it.sku) {
      if (!skuZone[it.sku]) skuZone[it.sku] = extractZone(it.location);
      if (!skuLocation[it.sku]) skuLocation[it.sku] = it.location || '';
    }
  }));
  const zonesInData = new Set(Object.values(skuZone).filter(z => z !== '?'));

  const packerZones = {};
  packers.forEach(p => {
    const zs = [];
    (catalogByPacker[p.code] || []).forEach(it => {
      const z = extractZone(it.location);
      if (z !== '?' && !zs.includes(z)) zs.push(z);
    });
    packerZones[p.code] = zs;
  });

  const charsRef = useRef(null);
  const particlesRef = useRef([]);
  const layoutRef = useRef(null);
  const prevProgRef = useRef({});
  const prevHasCatalogRef = useRef(hasCatalog);
  const dataRef = useRef({});
  const activeRunKeysByPacker = Object.fromEntries(packers.map(p => [p.code, new Set(p.activeRunKeys || [])]));
  dataRef.current = {
    packers,
    boxes,
    skuZone,
    skuLocation,
    packerZones,
    zonesInData,
    activeRunKeysByPacker,
    hasCatalog,
    simActive,
  };

  const spawnSparkles = (x, y, accentColor, count = 6, goldOnly = false) => {
    const activeMetrics = layoutRef.current?.metrics || sceneMetrics;
    const scaleClamp = Math.min(1.25, activeMetrics.propScale || 1);
    const offsetY = Math.round((activeMetrics.drawSize || CHIBI_SPRITE_METRICS.drawSize) * 0.45);
    for (let s = 0; s < count; s++) {
      const ang = (Math.PI * 2 * s) / count + Math.random() * 0.45;
      const spd = 22 + Math.random() * 28;
      particlesRef.current.push({
        kind: 'sparkle',
        x: x + Math.cos(ang) * 8 * scaleClamp,
        y: y - offsetY + Math.sin(ang) * 8 * scaleClamp,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 20,
        size: (3.6 + Math.random() * 2.4) * scaleClamp,
        color: goldOnly || s % 2 === 0 ? '#ffd95a' : accentColor,
        life: goldOnly ? 820 : 660,
        maxLife: goldOnly ? 820 : 660,
      });
    }
  };

  const triggerArrivalPick = (ch, delta) => {
    const add = Math.max(1, Number(delta) || 1);
    ch.popCount = (ch.pop > 0 ? (ch.popCount || 0) : 0) + add;
    ch.pop = 1;
    ch.packT = computeRapidPackResetT(ch.packT);
    ch.walkingLabel = '';
    const propScale = layoutRef.current?.metrics?.propScale || sceneMetrics.propScale || 1;
    const bagOffsetX = ch.facing < 0 ? -7 * propScale : 7 * propScale;
    spawnSparkles(ch.x + bagOffsetX, ch.y + 8 * propScale, ch.color, 6, false);
  };

  // Sync metadata/progress (ชื่อ สี สถานะครบ 100% ยอดงาน โต๊ะคอม) เข้า charsRef แบบเรียลไทม์ + กระโดดดีใจตอนครบ 100%
  useEffect(() => {
    const prevHasCatalog = prevHasCatalogRef.current;
    prevHasCatalogRef.current = hasCatalog;
    if (!charsRef.current || !layoutRef.current) return;
    const nowTs = performance.now();
    const justLoadedCatalog = !prevHasCatalog && hasCatalog;
    const prevByCode = new Map(charsRef.current.map(c => [c.code, c]));
    charsRef.current = packers.map((p, i) => {
      const existing = prevByCode.get(p.code);
      if (existing) {
        const justCompleted = !existing.done && p.done;
        existing.name = p.name;
        existing.color = p.color;
        existing.avatarSrc = p.avatarSrc;
        existing.sheetSrc = p.sheetSrc;
        existing.sleepSrc = p.sleepSrc;
        existing.packSrc = p.packSrc;
        existing.deskSrc = p.deskSrc || null;
        existing.done = p.done;
        existing.pct = p.pct;
        existing.need = p.need;
        if (justLoadedCatalog) existing.lastActive = nowTs;
        if (justCompleted) {
          existing.cheerT = 1;
          spawnSparkles(existing.x, existing.y, existing.color, 10, true);
        }
        return existing;
      }
      const hasDesk = Boolean(p.deskSrc);
      const startAtDesk = hasDesk && isPackerAtDesk({
        hasDesk: true,
        hasCatalog,
        simActive,
        walking: false,
        done: p.done,
        need: p.need,
        targetZone: null,
        lastActive: nowTs,
        now: nowTs,
      });
      const homePt = startAtDesk && layoutRef.current.deskPos
        ? layoutRef.current.deskPos
        : (layoutRef.current.home[i] || { x: w / 2, y: layoutRef.current.mainAisleY, face: 1 });
      return {
        code: p.code, name: p.name, color: p.color,
        avatarSrc: p.avatarSrc, sheetSrc: p.sheetSrc, sleepSrc: p.sleepSrc, packSrc: p.packSrc, deskSrc: p.deskSrc || null,
        done: p.done, pct: p.pct, need: p.need,
        x: homePt.x, y: homePt.y,
        facing: 1, turnPop: 0,
        walkPhase: 0, walkStepT: 0, walkCycleIdx: 0, walkingNorth: false, walkSpeed: 150,
        idlePhase: i * 1.35,
        atDesk: startAtDesk,
        sleeping: isPackerSleeping({ hasDesk, hasCatalog, simActive, walking: false, done: p.done, need: p.need, lastActive: nowTs, now: nowTs }),
        zzzTimer: 260 + i * 240,
        wakeT: 0,
        dustT: 0, pop: 0, popCount: 0, pendingPopCount: 0, packT: 0, cheerT: 0, walkingLabel: '',
        targetZone: null, targetShelf: null, targetLevel: null, targetLocation: '',
        lastActive: nowTs, cur: startAtDesk ? 'desk' : 'home', wp: [],
      };
    });
  }, [packers, w, hasCatalog, simActive]);

  // รีเซ็ตสถานะตัวละครสะอาดเมื่อปิดโหมดจำลองหรือกดเริ่มรอบใหม่ (ไม่ให้เป้าจำลองค้างบนโหมดจริง)
  useEffect(() => {
    if (sceneResetToken <= 0 || !charsRef.current || !layoutRef.current) return;
    const nowTs = performance.now();
    const layout = layoutRef.current;
    const pzNow = dataRef.current.packerZones || {};
    const curHasCatalog = dataRef.current.hasCatalog;
    const curSimActive = dataRef.current.simActive;
    particlesRef.current = [];
    prevProgRef.current = {};

    charsRef.current.forEach((ch, i) => {
      ch.targetZone = null;
      ch.targetShelf = null;
      ch.targetLevel = null;
      ch.targetLocation = '';
      ch.wp = [];
      ch.walkingLabel = '';
      ch.pendingPopCount = 0;
      ch.pop = 0;
      ch.popCount = 0;
      ch.packT = 0;
      ch.cheerT = 0;
      ch.wakeT = 0;
      ch.walkingNorth = false;
      ch.walkCycleIdx = 0;
      ch.walkStepT = 0;
      ch.lastActive = nowTs;
      const hasDesk = Boolean(ch.deskSrc);
      const resetToDesk = hasDesk && layout.deskPos && isPackerAtDesk({
        hasDesk: true,
        hasCatalog: curHasCatalog,
        simActive: curSimActive,
        walking: false,
        done: ch.done,
        need: ch.need,
        targetZone: null,
        lastActive: nowTs,
        now: nowTs,
      });
      if (resetToDesk) {
        ch.x = layout.deskPos.x;
        ch.y = layout.deskPos.y;
        ch.cur = 'desk';
        ch.facing = 1;
        ch.atDesk = true;
      } else {
        const baseZone = (pzNow[ch.code] || [])[0];
        const want = (baseZone && layout.standPos[baseZone]) ? baseZone : 'home';
        const dest = want === 'home'
          ? { x: (layout.home[i] || { x: w / 2 }).x, y: layout.mainAisleY, face: 1 }
          : { ...layout.standPos[want] };
        ch.x = dest.x;
        ch.y = dest.y;
        ch.cur = want === 'home' ? 'home' : (OUTSIDE_SET.has(want) ? `${want}:0` : `${want}:`);
        ch.facing = dest.face < 0 ? -1 : 1;
        ch.atDesk = false;
      }
      ch.sleeping = isPackerSleeping({
        hasDesk,
        hasCatalog: curHasCatalog,
        simActive: curSimActive,
        walking: false,
        done: ch.done,
        need: ch.need,
        lastActive: nowTs,
        now: nowTs,
      });
      ch.zzzTimer = 260 + i * 240;
    });
  }, [sceneResetToken, w]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth || 900));
    setW(el.clientWidth || 900);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ตรวจจับการสแกน → ตั้งเป้าหมาย 2 จังหวะ (เดินพร้อม → B85 · ถึงแล้วค่อยเด้ง +N และประกายเวท)
  useEffect(() => {
    const { boxes, skuZone, skuLocation, activeRunKeysByPacker } = dataRef.current;
    const prev = prevProgRef.current;
    const cur = {};
    Object.entries(scanProgress).forEach(([boxId, items]) => {
      const box = boxes.find(candidate => candidate.id === boxId);
      const code = box?.packer?.code;
      const activeRuns = activeRunKeysByPacker?.[code];
      cur[boxId] = {};
      (items || []).forEach(it => {
        if (activeRuns?.has(effectivePicklistRunKey(box, it))) cur[boxId][it.sku] = it.got;
      });
    });

    const chars = charsRef.current;
    if (!chars || !layoutRef.current) {
      // ตั้ง baseline ตอน mount แม้ game loop จะยังรันถัดไป → การสแกนครั้งแรกจะอนิเมททันทีไม่ถูกกลืน
      prevProgRef.current = cur;
      return;
    }

    const standPos = layoutRef.current.standPos;
    Object.entries(cur).forEach(([boxId, m]) => {
      if (!(boxId in prev)) return; // ลังที่เพิ่งโผล่/ข้อมูลค้าง → ตั้ง baseline เฉย ๆ ไม่อนิเมท
      const code = boxes.find(b => b.id === boxId)?.packer?.code;
      if (!code) return;
      const pm = prev[boxId];
      Object.entries(m).forEach(([sku, got]) => {
        const delta = got - (pm[sku] || 0);
        if (delta > 0) {
          const zone = skuZone[sku];
          const loc = (skuLocation && skuLocation[sku]) || '';
          const lm = loc.match(/^[A-Za-z]+(\d)(\d)?/);
          const ch = chars.find(c => c.code === code);
          if (ch && zone && standPos[zone]) {
            const nextShelf = lm ? parseInt(lm[1], 10) : null;
            const nextLevel = lm && lm[2] ? parseInt(lm[2], 10) : null;
            const nextKey = `${zone}:${nextShelf || ''}`;
            const alreadyAtTarget = (!ch.wp || ch.wp.length === 0) && (
              OUTSIDE_SET.has(zone) ? ch.cur.startsWith(`${zone}:`) : ch.cur === nextKey
            );

            ch.targetZone = zone;
            ch.targetLocation = loc;
            ch.targetShelf = nextShelf;
            ch.targetLevel = nextLevel;
            ch.lastActive = performance.now();

            if (alreadyAtTarget) {
              // อยู่เชลฟ์/โซนเป้าหมายอยู่แล้ว → เก็บของใส่กระเป๋า + เด้ง +1/+2/+3 ทันที
              triggerArrivalPick(ch, delta);
            } else {
              // ต้องเดินไปเชลฟ์ใหม่ → โชว์แท็ก → B85 ระหว่างเดิน และเก็บยอดไว้เด้งตอนเดินถึง
              ch.walkingLabel = loc || zone;
              ch.pendingPopCount = (ch.pendingPopCount || 0) + delta;
            }
          }
        }
      });
    });
    prevProgRef.current = cur;
  }, [scanProgress]);

  // เกมลูป (HiDPI smooth rendering + 8-Frame 2-Dir Walk + Computer Desk + Sleeping Zzz + 2-Stage Scan + Smart Overlap)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const nextLayout = buildLayout(w, sceneMetrics, dataRef.current.packers || packers);
    layoutRef.current = nextLayout;

    const shouldHeadToDesk = (ch, nowTs) => Boolean(ch.deskSrc) && isPackerAtDesk({
      hasDesk: true,
      hasCatalog: dataRef.current.hasCatalog,
      simActive: dataRef.current.simActive,
      walking: false,
      done: ch.done,
      need: ch.need,
      targetZone: ch.targetZone,
      lastActive: ch.lastActive,
      now: nowTs,
    });

    // จัดกลุ่มผู้ที่อยู่ในโซนนอกอาคารเดียวกันเพื่อกระจายยืนเรียงข้างกันไม่ให้ทับกัน
    const buildOutsideIndexMap = (charsList, layout, nowTs) => {
      const pzNow = dataRef.current.packerZones || {};
      const byZone = new Map();
      charsList.forEach((c) => {
        if (shouldHeadToDesk(c, nowTs)) return;
        const baseZone = (pzNow[c.code] || [])[0];
        const want = (c.targetZone && layout.standPos[c.targetZone]) ? c.targetZone
          : (baseZone && layout.standPos[baseZone] ? baseZone : 'home');
        if (OUTSIDE_SET.has(want)) {
          if (!byZone.has(want)) byZone.set(want, []);
          byZone.get(want).push(c.code);
        }
      });
      const out = new Map();
      byZone.forEach((codes, zone) => {
        codes.sort();
        const zoneW = layout.areaRects?.[zone]?.w || 140;
        codes.forEach((code, idx) => {
          out.set(`${zone}:${code}`, computeOutsideZoneSlotOffset(idx, codes.length, zoneW));
        });
      });
      return out;
    };

    const resolveDest = (ch, i, layout, outsideOffsets, nowTs) => {
      if (shouldHeadToDesk(ch, nowTs) && layout.deskPos) {
        return { want: 'desk', wantKey: 'desk', dest: { ...layout.deskPos } };
      }
      const pzNow = dataRef.current.packerZones || {};
      const baseZone = (pzNow[ch.code] || [])[0];
      const want = (ch.targetZone && layout.standPos[ch.targetZone]) ? ch.targetZone
        : (baseZone && layout.standPos[baseZone] ? baseZone : 'home');
      const outsideShift = OUTSIDE_SET.has(want) ? (outsideOffsets.get(`${want}:${ch.code}`) || 0) : 0;
      const wantKey = want === 'home'
        ? 'home'
        : OUTSIDE_SET.has(want)
          ? `${want}:${Math.round(outsideShift)}`
          : `${want}:${ch.targetShelf || ''}`;
      let dest = want === 'home'
        ? { x: (layout.home[i] || { x: w / 2 }).x, y: layout.mainAisleY, face: 1 }
        : { ...layout.standPos[want] };
      if (OUTSIDE_SET.has(want)) {
        dest.x += outsideShift;
      } else if (want !== 'home' && ch.targetShelf) {
        const sr = layout.shelfRects?.[want];
        if (sr) {
          const nB = N_BAYS[want] || N_BAYS.default;
          const h16 = Math.max(15, Math.min(21, sr.h * 0.085));
          const bH = (sr.h - h16) / nB;
          const idx = nB - ch.targetShelf;
          if (idx >= 0 && idx < nB) dest.y = sr.y + h16 + idx * bH + bH / 2;
        }
      }
      return { want, wantKey, dest };
    };

    const setFacing = (ch, nextDir, animate = true) => {
      const dir = nextDir < 0 ? -1 : 1;
      if (ch.facing !== dir) {
        ch.facing = dir;
        if (animate) ch.turnPop = 1;
      }
    };

    const initNow = performance.now();
    if (!charsRef.current) {
      const initialChars = packers.map((p, i) => ({
        code: p.code, name: p.name, color: p.color,
        avatarSrc: p.avatarSrc, sheetSrc: p.sheetSrc, sleepSrc: p.sleepSrc, packSrc: p.packSrc, deskSrc: p.deskSrc || null,
        done: p.done, pct: p.pct, need: p.need,
        x: (nextLayout.home[i] || { x: w / 2 }).x, y: nextLayout.mainAisleY,
        facing: 1, turnPop: 0,
        walkPhase: 0, walkStepT: 0, walkCycleIdx: 0, walkingNorth: false, walkSpeed: 150,
        idlePhase: i * 1.35,
        atDesk: false,
        sleeping: isPackerSleeping({
          hasDesk: Boolean(p.deskSrc),
          hasCatalog: dataRef.current.hasCatalog,
          simActive: dataRef.current.simActive,
          walking: false,
          done: p.done,
          need: p.need,
          lastActive: initNow,
          now: initNow,
        }),
        zzzTimer: 260 + i * 240,
        wakeT: 0,
        dustT: 0, pop: 0, popCount: 0, pendingPopCount: 0, packT: 0, cheerT: 0, walkingLabel: '',
        targetZone: null, targetShelf: null, targetLevel: null, targetLocation: '',
        lastActive: initNow, cur: 'home', wp: [],
      }));
      const outsideOffsets = buildOutsideIndexMap(initialChars, nextLayout, initNow);
      initialChars.forEach((ch, i) => {
        const { wantKey, dest } = resolveDest(ch, i, nextLayout, outsideOffsets, initNow);
        ch.x = dest.x;
        ch.y = dest.y;
        ch.cur = wantKey;
        ch.atDesk = Boolean(ch.deskSrc && wantKey === 'desk');
        if (dest.face) setFacing(ch, dest.face, false);
      });
      charsRef.current = initialChars;
    } else {
      const outsideOffsets = buildOutsideIndexMap(charsRef.current, nextLayout, initNow);
      charsRef.current.forEach((ch, i) => {
        const { wantKey, dest } = resolveDest(ch, i, nextLayout, outsideOffsets, initNow);
        ch.x = dest.x;
        ch.y = dest.y;
        ch.cur = wantKey;
        ch.atDesk = Boolean(ch.deskSrc && wantKey === 'desk');
        ch.wp = [];
        ch.walkingLabel = '';
        if (dest.face) setFacing(ch, dest.face, false);
      });
    }

    const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

    let raf, t0 = performance.now();
    const loop = (t) => {
      const dt = Math.min(50, t - t0);
      t0 = t;
      const chars = charsRef.current;
      const particles = particlesRef.current;
      const layout = layoutRef.current;
      const { mainAisleY, roomBottom, doorX } = layout;
      const { zonesInData: liveZones, hasCatalog: curHasCatalog, simActive: curSimActive } = dataRef.current;
      const outsideOffsets = buildOutsideIndexMap(chars, layout, t);

      chars.forEach((ch, i) => {
        const wantsDesk = shouldHeadToDesk(ch, t);
        if ((!curHasCatalog || wantsDesk) && ch.targetZone) {
          // หมดรอบเบิกหรือว่างเกิน 3 นาที → ปิดไฮไลต์เชลฟ์เก่าแล้วเดินกลับจุดพัก/โต๊ะคอม
          ch.targetZone = null;
          ch.targetShelf = null;
          ch.targetLevel = null;
          ch.targetLocation = '';
          ch.walkingLabel = '';
        }

        const { want, wantKey, dest } = resolveDest(ch, i, layout, outsideOffsets, t);
        if (wantKey !== ch.cur) {
          ch.cur = wantKey;
          const curOutside = ch.y > roomBottom;
          const destOutside = want !== 'home' && want !== 'desk' && OUTSIDE_SET.has(want);
          const sameIndoorAisle = !curOutside && !destOutside && Math.abs(ch.x - dest.x) < 28;
          const sameOutsideZone = curOutside && destOutside && Math.abs(ch.y - dest.y) < 30;
          const wp = [];
          if (sameIndoorAisle || sameOutsideZone) {
            wp.push({ x: dest.x, y: dest.y });
          } else {
            if (curOutside) {
              wp.push({ x: doorX, y: ch.y }, { x: doorX, y: mainAisleY });
            } else {
              wp.push({ x: ch.x, y: mainAisleY });
            }
            if (destOutside) {
              wp.push({ x: doorX, y: mainAisleY }, { x: doorX, y: roomBottom + 20 }, { x: dest.x, y: dest.y });
            } else {
              wp.push({ x: dest.x, y: mainAisleY }, { x: dest.x, y: dest.y });
            }
          }
          // คำนวณระยะทางรวมเพื่อตั้งสปีดอัตโนมัติ (140–240 px/s)
          let pathLen = 0;
          let px = ch.x, py = ch.y;
          wp.forEach((pt) => {
            pathLen += Math.hypot(pt.x - px, pt.y - py);
            px = pt.x; py = pt.y;
          });
          ch.walkSpeed = computeWalkSpeed(pathLen);
          ch.wp = wp;
          // มีเป้าหมายเชลฟ์ใหม่ → ตัดจบท่าเก็บของทันทีเพื่อรีบเดินไปเชลฟ์ถัดไป
          ch.packT = 0;
        }

        if (ch.wp.length) {
          const tp = ch.wp[0];
          const dx = tp.x - ch.x, dy = tp.y - ch.y, dist = Math.hypot(dx, dy);
          const sp = (dt / 1000) * (ch.walkSpeed || 160);
          if (dist <= sp || dist < 1.5) {
            ch.x = tp.x;
            ch.y = tp.y;
            ch.wp.shift();
            if (!ch.wp.length) {
              ch.walkingNorth = false;
              ch.walkCycleIdx = 0;
              ch.walkStepT = 0;
              if (dest.face) setFacing(ch, dest.face, true);
              // ถึงเชลฟ์เป้าหมายแล้ว → ทำท่าเก็บสินค้าใส่กระเป๋าสะพาย 4 เฟรม + เด้ง +N และประกายเวท
              if (ch.pendingPopCount > 0) {
                const amt = ch.pendingPopCount;
                ch.pendingPopCount = 0;
                triggerArrivalPick(ch, amt);
              } else {
                ch.walkingLabel = '';
              }
            }
          } else {
            ch.x += (dx / dist) * sp;
            ch.y += (dy / dist) * sp;
            if (Math.abs(dx) > 2) setFacing(ch, dx > 0 ? 1 : -1, true);
            ch.walkingNorth = dy < 0 && Math.abs(dy) >= Math.abs(dx);

            const sprite = getChibiSpriteSource(ch.avatarSrc, ch.sheetSrc, ch.sleepSrc, ch.packSrc, ch.deskSrc);
            const isEightFrame = Boolean(sprite?.isEightFrame);
            const cycleLen = sprite?.cycleLength || 4;
            const stepInterval = computeWalkStepIntervalMs(ch.walkSpeed || 160, isEightFrame);
            ch.walkPhase += (dt / stepInterval) * (Math.PI / (isEightFrame ? 4 : 2));
            ch.walkStepT += dt;
            if (ch.walkStepT >= stepInterval) {
              ch.walkStepT -= stepInterval;
              ch.walkCycleIdx = (ch.walkCycleIdx + 1) % cycleLen;
              if (!reducedMotion && isFootstepContactBeat(ch.walkCycleIdx, isEightFrame)) {
                const dustScale = Math.min(1.25, layout.metrics?.propScale || 1);
                particles.push({
                  kind: 'dust',
                  x: ch.x - (dx / dist) * 5 * dustScale + (Math.random() - 0.5) * 4,
                  y: ch.y - 1 + (Math.random() - 0.5) * 2,
                  vx: -(dx / dist) * 10,
                  vy: -7 - Math.random() * 6,
                  size: (3 + Math.random() * 1.8) * dustScale,
                  life: 360,
                  maxLife: 360,
                });
              }
            }
          }
        } else {
          ch.walkPhase *= Math.max(0, 1 - dt * 0.015);
          ch.walkingNorth = false;
          ch.walkCycleIdx = 0;
          ch.walkStepT = 0;
          if (ch.pendingPopCount > 0) {
            const amt = ch.pendingPopCount;
            ch.pendingPopCount = 0;
            triggerArrivalPick(ch, amt);
          }
        }

        // ประเมินสถานะนั่งหน้าคอมพิวเตอร์ (กิฟ EMP-05) และจังหวะลุกออกไปช่วยหยิบรอบเบิก (!)
        const nextAtDesk = Boolean(ch.deskSrc && ch.cur === 'desk' && ch.wp.length === 0 && wantsDesk);
        if (ch.atDesk && !nextAtDesk) {
          ch.wakeT = 1;
        }
        ch.atDesk = nextAtDesk;

        // ประเมินสถานะงีบหลับ (Zzz) และจังหวะสะดุ้งตื่น (!) สำหรับพนักงานที่ไม่มีโต๊ะคอม
        const nextSleeping = isPackerSleeping({
          hasDesk: Boolean(ch.deskSrc),
          hasCatalog: curHasCatalog,
          simActive: curSimActive,
          walking: ch.wp.length > 0,
          done: ch.done,
          need: ch.need,
          lastActive: ch.lastActive,
          now: t,
        });
        if (ch.sleeping && !nextSleeping) {
          ch.wakeT = 1;
        }
        ch.sleeping = nextSleeping;
        if (ch.sleeping && !reducedMotion) {
          ch.zzzTimer = (ch.zzzTimer ?? 600) - dt;
          if (ch.zzzTimer <= 0) {
            ch.zzzTimer = 1150 + Math.random() * 550;
            const zScale = layout.metrics?.propScale || 1;
            const zDrawSize = layout.metrics?.drawSize || CHIBI_SPRITE_METRICS.drawSize;
            particles.push({
              kind: 'zzz',
              x: ch.x + Math.round(12 * zScale) + (Math.random() - 0.5) * 3,
              y: ch.y - Math.round(zDrawSize * 0.58),
              vx: 7 + Math.random() * 4,
              vy: -15 - Math.random() * 4,
              size: (10.5 + Math.random() * 3) * Math.min(1.25, zScale),
              color: ch.color,
              life: 1900,
              maxLife: 1900,
              driftPhase: Math.random() * Math.PI * 2,
            });
          }
        }

        if (ch.wakeT > 0) ch.wakeT = Math.max(0, ch.wakeT - dt / 460);
        if (ch.turnPop > 0) ch.turnPop = Math.max(0, ch.turnPop - dt / 160);
        if (ch.pop > 0) {
          ch.pop = Math.max(0, ch.pop - dt / 1150);
          if (ch.pop === 0) ch.popCount = 0;
        }
        if (ch.packT > 0) ch.packT = Math.max(0, ch.packT - dt / PACK_ANIM_DURATION_MS);
        if (ch.cheerT > 0) ch.cheerT = Math.max(0, ch.cheerT - dt / 880);
      });

      for (let i = particles.length - 1; i >= 0; i--) {
        const pt = particles[i];
        pt.life -= dt;
        if (pt.life <= 0) {
          particles.splice(i, 1);
          continue;
        }
        pt.x += (pt.vx * dt) / 1000;
        pt.y += (pt.vy * dt) / 1000;
        if (pt.kind === 'sparkle') pt.vy += (28 * dt) / 1000;
      }

      renderScene(ctx, layout, chars, particles, liveZones, w, H, t, reducedMotion);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [w, packers.length]);

  const subtitle = simActive
    ? 'โหมดจำลอง · กิลด์คลังยา Anin (ไม่บันทึกและไม่กระทบข้อมูลจริง)'
    : !hasCatalog
      ? ''
      : 'กิลด์คลังยา Anin · อัปเดตตำแหน่งตามการสแกนแบบเรียลไทม์';

  return (
    <div ref={wrapRef} style={{ marginBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ fontFamily: 'system-ui', fontSize: 24, fontWeight: 700 }}>
            👤 มุมมองพนักงาน
          </div>
          {subtitle && (
            <div style={{ fontFamily: 'system-ui', fontSize: 13, color: 'var(--mute)' }}>
              {subtitle}
            </div>
          )}
        </div>
        {headerRight}
      </div>
      {banner}
      <div style={{ border: `2px solid ${simActive ? '#c9921e' : 'var(--line)'}`, borderRadius: 14, overflow: 'hidden', boxShadow: simActive ? '3px 3px 0 #b88424' : '3px 3px 0 var(--line)', lineHeight: 0, background: '#ded6c3', transition: 'border-color 0.2s ease, box-shadow 0.2s ease' }}>
        <canvas ref={canvasRef} style={{ width: '100%', height: H, display: 'block' }} />
      </div>
    </div>
  );
}

function Doughnut({ pct, size = 130, stroke = 14, color }) {
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const filled = circ * Math.min(pct, 1);
  return (
    <svg width={size} height={size} style={{ display: 'block' }}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#e8e8e0" strokeWidth={stroke} />
      <circle
        cx={size / 2} cy={size / 2} r={r} fill="none"
        stroke={color} strokeWidth={stroke}
        strokeDasharray={`${filled} ${circ}`}
        strokeDashoffset={circ / 4}
        strokeLinecap="round"
        style={{ transition: 'stroke-dasharray 0.6s ease' }}
      />
    </svg>
  );
}

const CRATE_FILLS = ['#d6ae6c', '#e0ba78', '#c89b54', '#dfba7c', '#cfa45e'];

// ภาพกองลังไม้ซ้อนตามจำนวนจริง (จำกัดแถวละ 5 ลัง ซ้อนขึ้นทีละแถวครบตามจำนวนจริง)
function StackedCratesSvg({ count }) {
  const layout = computeCrateStackLayout(count);

  if (layout.total === 0) {
    return (
      <svg
        width={layout.displayW}
        height={layout.displayH}
        viewBox={`0 0 ${layout.viewBoxW} ${layout.viewBoxH}`}
        fill="none"
        role="img"
        aria-label="ยังไม่มีลังที่จัดเสร็จวันนี้"
      >
        <rect x="10" y="78" width="116" height="8" rx="4" fill="#d6cfc0" stroke="#8b6f4e" strokeWidth="1.5" />
        <rect x="38" y="34" width="60" height="40" rx="6" fill="none" stroke="#a69882" strokeWidth="2" strokeDasharray="5 4" />
        <text x="68" y="59" textAnchor="middle" fill="#888275" fontSize="12" fontWeight="700" fontFamily="system-ui, sans-serif">
          รอลังแรก
        </text>
      </svg>
    );
  }

  return (
    <svg
      width={layout.displayW}
      height={layout.displayH}
      viewBox={`0 0 ${layout.viewBoxW} ${layout.viewBoxH}`}
      preserveAspectRatio="xMidYMax meet"
      fill="none"
      role="img"
      aria-label={`จัดเสร็จแล้ว ${layout.total} ลัง (${layout.rowCount} แถว)`}
    >
      <ellipse cx={layout.viewBoxW / 2} cy={layout.viewBoxH - 4} rx="60" ry="4.5" fill="rgba(58, 38, 16, 0.14)" />
      <rect x="6" y={layout.viewBoxH - 9} width={layout.viewBoxW - 12} height="4.5" rx="2.25" fill="#c9b58e" stroke="#7a5c32" strokeWidth="1" />
      {layout.crates.map((cr) => {
        const fill = CRATE_FILLS[(cr.index * 3 + cr.row) % CRATE_FILLS.length];
        return (
          <g key={cr.index}>
            <rect x={cr.x} y={cr.y} width={cr.w} height={cr.h} rx="3" fill={fill} stroke="#4a3114" strokeWidth="1.6" />
            <line x1={cr.x + 2} y1={cr.y + 4} x2={cr.x + cr.w - 2} y2={cr.y + 4} stroke="rgba(255,248,224,0.65)" strokeWidth="1.4" />
            <rect x={cr.x + 8} y={cr.y} width="6" height="6" fill="#e8692b" stroke="#4a3114" strokeWidth="1" />
          </g>
        );
      })}
    </svg>
  );
}

// การ์ดคลังลังกิลด์แสดงจำนวนลังที่จัดเสร็จแล้วของวันนี้ (Guild Crate Vault — แบบที่ 9)
function DailyCrateVaultCard({ summary, isBranchView, branchCode, simActive, isCelebration }) {
  const borderColor = isCelebration ? '#c9921e' : '#8b6f4e';
  const shadowColor = isCelebration ? '#b88424' : '#8b6f4e';
  const titlePrefix = simActive
    ? 'ลังทั้งหมดที่เตรียมส่ง (จำลอง)'
    : isBranchView && branchCode
      ? `ลังทั้งหมดที่เตรียมส่ง (${branchCode})`
      : 'ลังทั้งหมดที่เตรียมส่ง';

  return (
    <div style={{
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 14,
      flexWrap: 'wrap',
      maxWidth: '100%',
      position: 'relative',
      background: 'linear-gradient(180deg, #fffdf4 0%, #f6e9cb 100%)',
      border: `2px solid ${borderColor}`,
      borderRadius: 18,
      padding: '14px 20px',
      boxShadow: `0 3px 0 ${shadowColor}, inset 0 1px 0 #ffffff`,
      transition: 'border-color 0.2s ease, box-shadow 0.2s ease',
      textAlign: 'left',
    }}>
      {isCelebration && (
        <div style={{
          position: 'absolute',
          top: -11,
          right: 14,
          background: 'linear-gradient(135deg, #ffe270 0%, #f5be2e 100%)',
          color: '#4f3006',
          border: '1.5px solid #96640c',
          borderRadius: 999,
          padding: '2px 10px',
          fontFamily: 'system-ui, sans-serif',
          fontSize: 12,
          fontWeight: 800,
          lineHeight: 1.2,
          boxShadow: '0 2px 4px rgba(105, 68, 12, 0.22)',
          whiteSpace: 'nowrap',
        }}>
          👑 ปิดครบแล้ว!
        </div>
      )}

      {/* กองลังไม้ซ้อนตามจำนวนจริง */}
      <div style={{
        background: 'rgba(255, 253, 246, 0.75)',
        border: '1.5px solid #c9b58e',
        borderRadius: 14,
        padding: '6px 8px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}>
        <StackedCratesSvg count={summary.count} />
      </div>

      {/* ตัวเลขจำนวนลังวันนี้ + เวลาลังล่าสุด */}
      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', minWidth: 175 }}>
        <div style={{
          fontFamily: 'system-ui, sans-serif',
          fontSize: 12.5,
          fontWeight: 800,
          color: '#7a5c32',
          letterSpacing: '0.2px',
          marginBottom: 2,
        }}>
          ✦ {titlePrefix} · {summary.dateText}
        </div>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
          <span style={{
            fontFamily: '"JetBrains Mono", monospace',
            fontVariantNumeric: 'tabular-nums',
            fontSize: 44,
            fontWeight: 900,
            lineHeight: 1,
            color: summary.count > 0 ? '#2b1e10' : '#888275',
          }}>
            {summary.count}
          </span>
          <span style={{
            fontFamily: 'system-ui, sans-serif',
            fontSize: 16,
            fontWeight: 800,
            color: '#8b5d24',
          }}>
            ลัง
          </span>
        </div>
        <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            background: '#ffffff',
            border: '1.5px solid #c9b58e',
            borderRadius: 999,
            padding: '3px 11px',
            fontFamily: 'system-ui, sans-serif',
            fontSize: 12.5,
            fontWeight: 700,
            color: '#5c4527',
            whiteSpace: 'nowrap',
          }}>
            <span>🕒 ลังล่าสุด</span>
            <strong style={{
              fontFamily: '"JetBrains Mono", monospace',
              fontVariantNumeric: 'tabular-nums',
              color: summary.lastClosedTimeText !== '—' ? '#e8692b' : '#888275',
              fontWeight: 800,
            }}>
              {summary.lastClosedTimeText}
            </strong>
          </span>
        </div>
      </div>
    </div>
  );
}

const SIM_BTN_BASE = {
  fontFamily: 'system-ui, sans-serif',
  fontSize: 12.5,
  fontWeight: 700,
  borderRadius: 9,
  padding: '5px 11px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  lineHeight: 1.2,
  transition: 'transform 0.1s ease, opacity 0.15s ease',
};

export default function PackerDashboard({
  catalogByPacker,
  catalogMeta = null,
  boxes,
  itemsByBox,
  PACKERS,
  scanProgress = {},
  branchCode = null,
}) {
  const isBranchView = Boolean(branchCode);
  const [simState, setSimState] = useState(null);
  const [simPaused, setSimPaused] = useState(false);
  const [simRunSeq, setSimRunSeq] = useState(0);
  const [sceneResetToken, setSceneResetToken] = useState(0);
  const [autoExitNotice, setAutoExitNotice] = useState('');
  const [clockTick, setClockTick] = useState(() => Date.now());
  const prevRealScanRef = useRef(scanProgress);

  // อัปเดตตัวจับเวลาทุก 1 นาที เพื่อให้วันที่และยอดลังของวันนี้พลิกข้ามเที่ยงคืนอัตโนมัติ (0 Firestore reads)
  useEffect(() => {
    const id = setInterval(() => setClockTick(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const simActive = !isBranchView && Boolean(simState);

  // กรองข้อมูลขาด 100% เฉพาะรอบเบิกของสาขาตัวเองเมื่อล็อกอินด้วยรหัสสาขา (SRC/KKL/SSS)
  const scoped = scopeDashboardDataForBranch({
    branchCode,
    catalogByPacker,
    catalogMeta,
    boxes,
    itemsByBox,
    scanProgress,
  });

  // ปิดโหมดจำลองอัตโนมัติทันทีที่มีการสแกนจริงจาก PDA หน้างานเข้ามา (กันเผลอเปิดค้างทับงานจริง)
  useEffect(() => {
    const prev = prevRealScanRef.current;
    prevRealScanRef.current = scanProgress;
    if (simActive && hasNewLiveScan(prev, scanProgress)) {
      setSimState(null);
      setSimPaused(false);
      setSceneResetToken((n) => n + 1);
      setAutoExitNotice('พบการสแกนจริงจากหน้างาน — กลับสู่โหมดข้อมูลจริงอัตโนมัติแล้ว');
    }
  }, [scanProgress, simActive]);

  useEffect(() => {
    if (!autoExitNotice) return undefined;
    const timer = setTimeout(() => setAutoExitNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [autoExitNotice]);

  // ลูปสุ่มสแกนในโหมดจำลอง (100% ฝั่ง Client ในหน่วยความจำ · 0 Firestore)
  useEffect(() => {
    if (!simActive || simPaused || simState?.completed) return undefined;
    let intervalId = null;
    const initialBurstDelay = simState.stepCount === 0 ? 240 : 0;
    const startTimer = setTimeout(() => {
      if (simState.stepCount === 0) {
        setSimState((prev) => (prev ? advanceSimulationState(prev, { burstPackers: 4 }) : prev));
      }
      intervalId = setInterval(() => {
        setSimState((prev) => (prev ? advanceSimulationState(prev, { burstPackers: 2 }) : prev));
      }, 1650);
    }, initialBurstDelay);

    return () => {
      clearTimeout(startTimer);
      if (intervalId) clearInterval(intervalId);
    };
  }, [simActive, simPaused, simState?.completed, simRunSeq]);

  const handleStartSim = () => {
    if (isBranchView) return;
    setAutoExitNotice('');
    setSimPaused(false);
    setSimState(createSimulationScenario(PACKERS));
    setSimRunSeq((n) => n + 1);
  };

  const handleStopSim = () => {
    setSimState(null);
    setSimPaused(false);
    setSceneResetToken((n) => n + 1);
  };

  const handleRestartSim = () => {
    if (isBranchView) return;
    setSimPaused(false);
    setSimState(createSimulationScenario(PACKERS));
    setSimRunSeq((n) => n + 1);
    setSceneResetToken((n) => n + 1);
  };

  const handleStepSimNow = () => {
    if (isBranchView) return;
    setSimState((prev) => (prev ? advanceSimulationState(prev, { burstPackers: 3 }) : prev));
  };

  const effCatalogByPacker = simActive ? simState.catalogByPacker : scoped.catalogByPacker;
  const effBoxes = simActive ? simState.boxes : scoped.boxes;
  const effItemsByBox = simActive ? simState.itemsByBox : scoped.itemsByBox;
  const effScanProgress = simActive ? simState.scanProgress : scoped.scanProgress;

  const hasCatalog = simActive || scoped.hasMatchingCatalog;
  const activeRunsByPacker = Object.fromEntries(PACKERS.map(p => [p.code, new Set(picklistRunKeysOf(effCatalogByPacker[p.code] || []))]));

  const packerStats = PACKERS.map((p, i) => {
    const assigned = effCatalogByPacker[p.code] || [];
    const activeRuns = activeRunsByPacker[p.code];
    const need = assigned.reduce((s, it) => s + (it.qty || 0), 0);

    const myBoxes = effBoxes.filter(b =>
      b.packer?.code === p.code &&
      (b.status === 'closed' || b.status === 'exported' || b.status === 'received') &&
      (effItemsByBox[b.id] || []).some(item => activeRuns.has(effectivePicklistRunKey(b, item)))
    );
    const gotClosed = myBoxes.reduce((s, b) => {
      const items = (effItemsByBox[b.id] || []).filter(item => activeRuns.has(effectivePicklistRunKey(b, item)));
      return s + items.reduce((ss, it) => ss + (it.qty || it.got || 0), 0);
    }, 0);
    const gotInProgress = Object.entries(effScanProgress)
      .filter(([boxId]) => effBoxes.find(b => b.id === boxId)?.packer?.code === p.code)
      .flatMap(([boxId, items]) => {
        const box = effBoxes.find(candidate => candidate.id === boxId);
        return (items || []).filter(item => activeRuns.has(effectivePicklistRunKey(box, item)));
      })
      .reduce((s, it) => s + it.got, 0);
    const got = gotClosed + gotInProgress;

    const pct = need > 0 ? got / need : 0;
    const avatar = getPackerAvatar(p.code, i);
    const done = isPackerComplete(need, got);

    return {
      ...p,
      need,
      got,
      pct,
      done,
      color: avatar.color,
      accentSoft: avatar.accentSoft,
      avatarSrc: avatar.src,
      sheetSrc: avatar.sheetSrc,
      sleepSrc: avatar.sleepSrc,
      packSrc: avatar.packSrc,
      deskSrc: avatar.deskSrc,
      guildTitle: avatar.title,
      closedBoxes: myBoxes.length,
      skuCount: assigned.length,
      activeRunKeys: [...activeRuns],
    };
  });

  const totalNeed = packerStats.reduce((s, p) => s + p.need, 0);
  const totalGot = packerStats.reduce((s, p) => s + p.got, 0);
  const totalPct = totalNeed > 0 ? totalGot / totalNeed : 0;
  const currentClosedCount = effBoxes.filter(box => {
    if (!(box.status === 'closed' || box.status === 'exported')) return false;
    const activeRuns = activeRunsByPacker[box.packer?.code];
    return activeRuns && (effItemsByBox[box.id] || []).some(item => activeRuns.has(effectivePicklistRunKey(box, item)));
  }).length;

  const simHeaderTrigger = (!isBranchView && !simActive) ? (
    <button
      type="button"
      onClick={handleStartSim}
      style={{
        ...SIM_BTN_BASE,
        background: 'linear-gradient(180deg, #fffaf0 0%, #f8ebd2 100%)',
        color: '#5c3b10',
        border: '1.5px solid #b88424',
        boxShadow: '2px 2px 0 rgba(139, 100, 34, 0.25)',
      }}
    >
      🧪 ทดลองจำลอง
    </button>
  ) : null;

  const simBanner = simActive ? (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 10,
      padding: '9px 14px',
      marginBottom: 10,
      borderRadius: 12,
      background: 'linear-gradient(180deg, #fff9e6 0%, #fef0c7 100%)',
      border: '1.5px solid #c9921e',
      boxShadow: '2px 2px 0 rgba(184, 132, 36, 0.22)',
      fontFamily: 'system-ui, sans-serif',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{
          background: '#c9921e',
          color: '#fffdf7',
          fontSize: 11.5,
          fontWeight: 700,
          padding: '2px 8px',
          borderRadius: 999,
        }}>
          🧪 โหมดจำลอง
        </span>
        <span style={{ fontSize: 13, fontWeight: 600, color: '#5c3b10' }}>
          {simState?.completed
            ? '👑 จำลองครบ 100% ทุกคนแล้ว! กดเริ่มรอบใหม่เพื่อดูอีกครั้ง'
            : simPaused
              ? 'พักชั่วคราว · ข้อมูลทั้งหมดเป็นการจำลอง ไม่กระทบข้อมูลจริง'
              : 'กำลังจำลองการสแกนและเดิน 8 เฟรม · ไม่กระทบข้อมูลจริง (หากมีสแกนจริงเข้าจะปิดอัตโนมัติ)'}
        </span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {!simState?.completed && (
          <button
            type="button"
            onClick={() => setSimPaused((p) => !p)}
            style={{
              ...SIM_BTN_BASE,
              background: '#ffffff',
              color: '#4a3210',
              border: '1.5px solid #b88424',
            }}
          >
            {simPaused ? '▶ เล่นต่อ' : '⏸ พัก'}
          </button>
        )}
        <button
          type="button"
          onClick={handleStepSimNow}
          disabled={Boolean(simState?.completed)}
          style={{
            ...SIM_BTN_BASE,
            background: simState?.completed ? '#efe6cf' : '#fff3cd',
            color: simState?.completed ? '#9b8662' : '#6e430c',
            border: '1.5px solid #c9921e',
            cursor: simState?.completed ? 'not-allowed' : 'pointer',
            opacity: simState?.completed ? 0.65 : 1,
          }}
        >
          ⚡ สแกนทันที
        </button>
        <button
          type="button"
          onClick={handleRestartSim}
          style={{
            ...SIM_BTN_BASE,
            background: '#ffffff',
            color: '#4a3210',
            border: '1.5px solid #b88424',
          }}
        >
          🔁 เริ่มรอบใหม่
        </button>
        <button
          type="button"
          onClick={handleStopSim}
          style={{
            ...SIM_BTN_BASE,
            background: '#5c3b10',
            color: '#fffdf7',
            border: '1.5px solid #442b0a',
          }}
        >
          ✕ ปิดจำลอง
        </button>
      </div>
    </div>
  ) : autoExitNotice ? (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      padding: '8px 14px',
      marginBottom: 10,
      borderRadius: 10,
      background: '#ebf7ec',
      border: '1.5px solid #4f8a3e',
      color: '#1f4f1c',
      fontFamily: 'system-ui, sans-serif',
      fontSize: 13,
      fontWeight: 600,
    }}>
      <span>✓ {autoExitNotice}</span>
      <button
        type="button"
        onClick={() => setAutoExitNotice('')}
        style={{ background: 'transparent', border: 'none', color: '#1f4f1c', cursor: 'pointer', fontWeight: 700, fontSize: 13 }}
      >
        ✕
      </button>
    </div>
  ) : null;

  const branchBanner = resolveDashboardBranchBanner({
    catalogMeta: scoped.catalogMeta,
    catalogByPacker: effCatalogByPacker,
    simActive,
    totalNeed,
    totalGot,
  });

  const dailyBoxes = summarizeDailyCompletedBoxes({
    boxes: simActive ? simState.boxes : boxes,
    branchCode: simActive ? null : branchCode,
    simActive,
    simScanProgress: simActive ? simState.scanProgress : null,
    simCompletedBoxTimes: simActive ? simState.completedBoxTimes : null,
    now: Math.max(clockTick, Date.now()),
  });
  const isVaultCelebration = dailyBoxes.count > 0 && dailyBoxes.openCount === 0 && totalNeed > 0 && totalGot >= totalNeed;

  const CREST_TONES = {
    empty: { accent: '#888275', soft: '#ece7db', badgeBg: '#787166', badgeText: '#ffffff', frameBorder: '#8b6f4e', ribbonText: '#7a5c32' },
    sim: { accent: '#c9921e', soft: '#fef3d1', badgeBg: '#c9921e', badgeText: '#fffdf7', frameBorder: '#c9921e', ribbonText: '#8a5d0e' },
    urgent_only: { accent: '#c94a3a', soft: '#fde6e2', badgeBg: '#c94a3a', badgeText: '#ffffff', frameBorder: '#c94a3a', ribbonText: '#9b2517' },
    done: { accent: '#5c8a3a', soft: '#e7f4dd', badgeBg: '#5c8a3a', badgeText: '#ffffff', frameBorder: '#b88424', ribbonText: '#7a5410' },
    unlabeled: { accent: '#b88424', soft: '#fef3d1', badgeBg: '#b88424', badgeText: '#ffffff', frameBorder: '#b88424', ribbonText: '#7a5c32' },
    normal: { accent: '#e8692b', soft: '#fde8da', badgeBg: '#e8692b', badgeText: '#ffffff', frameBorder: '#8b6f4e', ribbonText: '#7a5c32' },
  };
  const crestTone = CREST_TONES[branchBanner.mode] || CREST_TONES.normal;

  return (
    <div className="frame" style={{ padding: 24 }}>
      {/* แถวหัว Dashboard: ป้ายตราเกียรติยศกิลด์ (แบบที่ 2) คู่กับ การ์ดคลังลังกิลด์ยอดจัดเสร็จวันนี้ (แบบที่ 9) */}
      <div style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'stretch',
        justifyContent: 'center',
        gap: 16,
        marginBottom: 24,
        padding: '6px 0 20px',
        borderBottom: '2px dashed var(--line)',
      }}>
        <div style={{
          display: 'inline-flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          maxWidth: '100%',
          background: 'linear-gradient(180deg, #fffdf6 0%, #f7eed8 100%)',
          border: `2px solid ${crestTone.frameBorder}`,
          borderRadius: 18,
          padding: '14px 28px',
          boxShadow: `0 3px 0 ${crestTone.frameBorder}, inset 0 1px 0 #ffffff`,
          transition: 'border-color 0.2s ease, box-shadow 0.2s ease',
          textAlign: 'center',
        }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
            <span style={{
              fontFamily: 'system-ui',
              fontSize: 13,
              fontWeight: 700,
              color: crestTone.ribbonText,
              letterSpacing: '0.3px',
            }}>
              ✦ {branchBanner.prefix} ✦
            </span>
            {branchBanner.urgent && (
              <span style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                background: '#fde6e2',
                color: '#9b2517',
                border: '1.5px solid #c94a3a',
                borderRadius: 999,
                padding: '2px 10px',
                fontFamily: 'system-ui',
                fontSize: 12,
                fontWeight: 700,
                whiteSpace: 'nowrap',
              }}>
                <span>⚡ เบิกด่วน :</span>
                {branchBanner.urgent.code && (
                  <span style={{
                    fontFamily: '"JetBrains Mono", monospace',
                    background: '#c94a3a',
                    color: '#ffffff',
                    padding: '1px 6px',
                    borderRadius: 5,
                    fontSize: 12,
                    fontWeight: 800,
                  }}>
                    {branchBanner.urgent.code}
                  </span>
                )}
                <span>{branchBanner.urgent.name}</span>
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
            {branchBanner.branchCode && (
              <span style={{
                fontFamily: '"JetBrains Mono", monospace',
                background: crestTone.badgeBg,
                color: crestTone.badgeText,
                fontSize: 20,
                fontWeight: 800,
                padding: '3px 12px',
                borderRadius: 10,
                border: '1.5px solid var(--line)',
                boxShadow: '2px 2px 0 var(--line)',
                letterSpacing: '0.5px',
              }}>
                {branchBanner.branchCode}
              </span>
            )}
            <span style={{ fontFamily: 'system-ui', fontSize: 26, fontWeight: 800, color: '#2b1e10', lineHeight: 1.15 }}>
              {branchBanner.branchName}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12, flexWrap: 'wrap', marginTop: 2 }}>
            <span style={{
              background: crestTone.soft,
              border: `1.5px solid ${crestTone.accent}`,
              borderRadius: 999,
              padding: '4px 14px',
              fontFamily: 'system-ui',
              fontSize: 14,
              fontWeight: 800,
              color: crestTone.accent,
            }}>
              ✨ สำเร็จแล้ว {Math.round(totalPct * 100)}%
            </span>
            <span style={{
              background: '#ffffff',
              border: '1.5px solid #8b6f4e',
              borderRadius: 999,
              padding: '4px 14px',
              fontFamily: 'system-ui',
              fontSize: 14,
              fontWeight: 700,
              color: '#3d2b14',
            }}>
              ลงลังแล้ว <strong>{currentClosedCount}</strong> ลัง เตรียมส่ง
            </span>
            {branchBanner.metaText && (
              <span style={{ fontFamily: 'system-ui', fontSize: 12, color: 'var(--mute)' }}>
                {branchBanner.metaText}
              </span>
            )}
          </div>
        </div>

        <DailyCrateVaultCard
          summary={dailyBoxes}
          isBranchView={isBranchView}
          branchCode={branchCode}
          simActive={simActive}
          isCelebration={isVaultCelebration}
        />
      </div>

      {/* มุมมองคลังจำลอง 2D Chibi Fantasy (แสดงตลอดเวลา — ถ้ายังไม่มี Picklist ตัวละครจะนั่งหลับ Zzz รออยู่) */}
      <WarehouseScene
        packers={packerStats}
        catalogByPacker={effCatalogByPacker}
        boxes={effBoxes}
        scanProgress={effScanProgress}
        hasCatalog={hasCatalog}
        simActive={simActive}
        sceneResetToken={sceneResetToken}
        headerRight={simHeaderTrigger}
        banner={simBanner}
      />

      {/* summary row */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20, flexWrap: 'wrap' }}>
        <div style={{ fontFamily: 'system-ui', fontSize: 26, fontWeight: 700 }}>📦 ภาพรวมรายคน</div>
        {simActive && (
          <span style={{
            fontFamily: 'system-ui',
            fontSize: 12,
            fontWeight: 700,
            color: '#6e430c',
            background: '#fef0c7',
            border: '1px solid #d49b2a',
            borderRadius: 999,
            padding: '2px 10px',
          }}>
            ข้อมูลจำลอง
          </span>
        )}
      </div>

      {!hasCatalog ? (
        <div style={{ textAlign: 'center', padding: '28px 0 36px', fontFamily: 'system-ui', fontSize: 16, color: 'var(--mute)' }}>
          <div>
            {isBranchView
              ? `ยังไม่มีรอบเบิกของ${branchLabel(branchCode)} (${branchCode}) ในขณะนี้`
              : 'ยังไม่มีข้อมูลใบเบิกสินค้า · กรุณานำเข้ารายการเบิกสินค้าและกด 🔀 สุ่มใหม่ก่อน'}
          </div>
          {!isBranchView && (
            <div style={{ marginTop: 14 }}>
              <button
                type="button"
                onClick={handleStartSim}
                style={{
                  ...SIM_BTN_BASE,
                  fontSize: 14,
                  padding: '8px 16px',
                  background: 'linear-gradient(180deg, #fffaf0 0%, #f8ebd2 100%)',
                  color: '#5c3b10',
                  border: '1.5px solid #b88424',
                  boxShadow: '2px 2px 0 rgba(139, 100, 34, 0.25)',
                }}
              >
                🧪 กดปลุกและทดลองจำลองการเดิน
              </button>
            </div>
          )}
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 16 }}>
          {packerStats.map(p => (
            <div key={p.code} style={{
              border: `2px solid ${p.done ? '#c9921e' : 'var(--line)'}`,
              borderRadius: 16,
              padding: '18px 16px 20px',
              background: p.done ? 'linear-gradient(180deg, #fffdf4 0%, #ffffff 42%)' : 'white',
              boxShadow: p.done
                ? '3px 3px 0 #b88424, 0 0 0 3px rgba(245, 213, 71, 0.28)'
                : '3px 3px 0 var(--line)',
              display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8,
              transition: 'box-shadow 0.25s ease, border-color 0.25s ease',
            }}>
              {/* เหรียญพาร์ชเมนต์ Chibi + แบดจ์ฉลองครบ 100% */}
              <div style={{ position: 'relative', marginBottom: 2 }}>
                <div style={{
                  width: 104, height: 104,
                  borderRadius: '50%',
                  background: `radial-gradient(circle at 50% 38%, #fffdf8 0%, ${p.accentSoft} 100%)`,
                  border: `2.5px solid ${p.done ? '#d49b2a' : p.color}`,
                  boxShadow: `inset 0 2px 6px rgba(92, 62, 24, 0.10), 0 2px 0 rgba(42, 42, 42, 0.10)`,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  overflow: 'hidden',
                }}>
                  <img
                    src={p.avatarSrc}
                    alt={`${p.name} (${p.guildTitle})`}
                    width={96}
                    height={96}
                    onError={(e) => {
                      if (!e.currentTarget.src.endsWith(DEFAULT_AVATAR_SRC)) {
                        e.currentTarget.src = DEFAULT_AVATAR_SRC;
                      }
                    }}
                    style={{ width: 96, height: 96, objectFit: 'contain', display: 'block', userSelect: 'none' }}
                  />
                </div>
                {p.done && (
                  <div style={{
                    position: 'absolute',
                    top: -6,
                    right: -18,
                    background: 'linear-gradient(135deg, #ffe270 0%, #f5be2e 100%)',
                    color: '#4f3006',
                    border: '1.5px solid #96640c',
                    borderRadius: 999,
                    padding: '2px 8px',
                    fontFamily: 'system-ui',
                    fontSize: 11,
                    fontWeight: 700,
                    lineHeight: 1.2,
                    boxShadow: '0 2px 4px rgba(105, 68, 12, 0.22)',
                    whiteSpace: 'nowrap',
                  }}>
                    👑 ครบแล้ว!
                  </div>
                )}
              </div>

              <div style={{ textAlign: 'center', lineHeight: 1.2 }}>
                <div style={{ fontFamily: 'system-ui', fontSize: 22, fontWeight: 700, color: p.color }}>{p.name}</div>
                <div style={{ fontFamily: 'JetBrains Mono', fontSize: 11, color: 'var(--mute)', marginTop: 2 }}>{p.code}</div>
              </div>

              {/* doughnut + center text */}
              <div style={{ position: 'relative', width: 130, height: 130, marginTop: 2 }}>
                <Doughnut pct={p.pct} color={p.color} />
                <div style={{
                  position: 'absolute', inset: 0,
                  display: 'flex', flexDirection: 'column',
                  alignItems: 'center', justifyContent: 'center',
                }}>
                  <div style={{ fontFamily: 'system-ui', fontSize: 30, fontWeight: 700, color: p.color, lineHeight: 1 }}>
                    {Math.round(p.pct * 100)}%
                  </div>
                  <div style={{ fontFamily: 'system-ui', fontSize: 12, color: 'var(--mute)' }}>เสร็จแล้ว</div>
                </div>
              </div>

              <div style={{ textAlign: 'center' }}>
                <div style={{ fontFamily: 'system-ui', fontSize: 20, fontWeight: 700 }}>
                  <span style={{ color: p.color }}>{p.got}</span>
                  <span style={{ color: 'var(--mute)', fontSize: 16 }}> / {p.need} ชิ้น</span>
                </div>
                <div style={{ fontFamily: 'system-ui', fontSize: 13, color: 'var(--mute)', marginTop: 4 }}>
                  {p.skuCount} SKU · {p.closedBoxes} ลังปิดแล้ว
                </div>
              </div>

              {/* mini progress bar */}
              <div style={{ width: '100%', height: 6, background: '#e8e8e0', borderRadius: 99, overflow: 'hidden' }}>
                <div style={{
                  height: '100%', borderRadius: 99,
                  background: p.done ? 'linear-gradient(90deg, #e8a725 0%, #f5d547 100%)' : p.color,
                  width: `${Math.round(Math.min(p.pct, 1) * 100)}%`,
                  transition: 'width 0.5s ease',
                }} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
