// 2D Chibi Fantasy Guild avatar metadata, sprite sheets & movement helpers for PackerDashboard
// ภาพเดี่ยว (Idle + การ์ดรายคน): 256×256 RGBA (footPad=10px, topPad≈15px เท่ากันทุกตัว)
// Sprite Sheet ท่าเดิน (รองรับ 3 รูปแบบอัตโนมัติโดยไม่ต้องแก้โค้ด):
//   - 768×256  (3 cols × 1 row): 3-frame puppet sheet [idle, stride_A, stride_B] → เล่นวน 4 จังหวะ [1,0,2,0]
//   - 2048×256 (8 cols × 1 row): 8-frame front walk sheet [0..7] → เล่น 12–16 FPS
//   - 2048×512 (8 cols × 2 rows): 2-direction 8-frame sheet (row 0 = front 0..7, row 1 = back 0..7)
import { branchLabel } from './branches.js';
import {
  effectivePicklistRunKey,
  isUrgentItem,
  packItemBranch,
  picklistRunKeysOf,
} from './units.js';

export const PACKER_COLORS = [
  '#e8692b', // EMP-01 มุก — Amber Orange
  '#2b6ce8', // EMP-02 แล็ค — Cobalt Blue
  '#4f8a3e', // EMP-03 พี — Emerald Moss
  '#c94a6a', // EMP-04 ตั๋ง — Ruby Rose
  '#7c52c7', // EMP-05 กิฟ — Amethyst
  '#1b8a99', // EMP-06 อาย — Frost Teal
  '#b88424', // Fallback 7 — Honey Gold
  '#6d5c4d', // Fallback 8 — Warm Cocoa
];

export const PACKER_SOFT_COLORS = [
  '#fde8da',
  '#e0ebfd',
  '#e2f1dd',
  '#fae2e8',
  '#ece4fa',
  '#dcf1f4',
  '#f8ecd1',
  '#ede7e1',
];

export const DEFAULT_AVATAR_SRC = '/characters/chibi/apprentice.png';
export const DEFAULT_SHEET_SRC = '/characters/chibi/sheets/apprentice.png';
export const DEFAULT_SLEEP_SRC = '/characters/chibi/sleep/apprentice.png';
export const DEFAULT_PACK_SRC = '/characters/chibi/pack/apprentice.png';
export const DESK_EMPTY_SRC = '/characters/chibi/desk/desk-empty.png';
export const DESK_WORKER_CODE = 'EMP-05';

export const PACKER_AVATARS = {
  'EMP-01': {
    src: '/characters/chibi/emp-01.png',
    sheetSrc: '/characters/chibi/sheets/emp-01.png',
    sleepSrc: '/characters/chibi/sleep/emp-01.png',
    packSrc: '/characters/chibi/pack/emp-01.png',
    color: '#e8692b',
    accentSoft: '#fde8da',
    title: 'นักปรุงยาอำพัน',
  },
  'EMP-02': {
    src: '/characters/chibi/emp-02.png',
    sheetSrc: '/characters/chibi/sheets/emp-02.png',
    sleepSrc: '/characters/chibi/sleep/emp-02.png',
    packSrc: '/characters/chibi/pack/emp-02.png',
    color: '#2b6ce8',
    accentSoft: '#e0ebfd',
    title: 'นักจดคัมภีร์',
  },
  'EMP-03': {
    src: '/characters/chibi/emp-03.png',
    sheetSrc: '/characters/chibi/sheets/emp-03.png',
    sleepSrc: '/characters/chibi/sleep/emp-03.png',
    packSrc: '/characters/chibi/pack/emp-03.png',
    color: '#4f8a3e',
    accentSoft: '#e2f1dd',
    title: 'นักสมุนไพร',
  },
  'EMP-04': {
    src: '/characters/chibi/emp-04.png',
    sheetSrc: '/characters/chibi/sheets/emp-04.png',
    sleepSrc: '/characters/chibi/sleep/emp-04.png',
    packSrc: '/characters/chibi/pack/emp-04.png',
    color: '#c94a6a',
    accentSoft: '#fae2e8',
    title: 'ผู้ดูแลหีบสินค้า',
  },
  'EMP-05': {
    src: '/characters/chibi/emp-05.png',
    sheetSrc: '/characters/chibi/sheets/emp-05.png',
    sleepSrc: '/characters/chibi/sleep/emp-05.png',
    packSrc: '/characters/chibi/pack/emp-05.png',
    deskSrc: '/characters/chibi/desk/emp-05.png',
    color: '#7c52c7',
    accentSoft: '#ece4fa',
    title: 'จอมเวทสแกน',
  },
  'EMP-06': {
    src: '/characters/chibi/emp-06.png',
    sheetSrc: '/characters/chibi/sheets/emp-06.png',
    sleepSrc: '/characters/chibi/sleep/emp-06.png',
    packSrc: '/characters/chibi/pack/emp-06.png',
    color: '#1b8a99',
    accentSoft: '#dcf1f4',
    title: 'นักสำรวจความเย็น',
  },
};

export const CHIBI_SPRITE_METRICS = {
  canvasSize: 256,
  drawSize: 110, // logical CSS px on WarehouseScene canvas (base at ~1160px; scales 95–128px responsively)
  deskDrawSize: 112, // สเกลโต๊ะคอม + กิฟ (เทียบขนาดหัว 1:1 กับท่ายืน)
  footPadRatio: 10 / 256,
  topPadRatio: 15 / 256,
  sleepTopPadRatio: 45 / 256,
  deskTopPadRatio: 20 / 256,
  deskHeadOffsetXRatio: -32 / 256, // กึ่งกลางหมวกของกิฟบนภาพโต๊ะคอม (เอียงซ้ายจากศูนย์กลางโต๊ะ)
};

/**
 * คำนวณสเกลตัวละคร Chibi และความสูงผังคลังแบบปรับตามความกว้างจอ Desktop อัตโนมัติ
 * เพื่อให้เห็นรายละเอียดใบหน้า ชุด อุปกรณ์ และโต๊ะคอมชัดเจน พร้อมคงระยะห่างเลนเดินชิดชั้นวาง ↔ โต๊ะคอมกิฟไม่ให้ทับกัน
 */
export function computeWarehouseSceneMetrics(containerWidth = 1200) {
  const w = Math.max(640, Number(containerWidth) || 1200);
  const scale = Math.max(0.86, Math.min(1.16, w / 1160));
  const drawSize = Math.round(CHIBI_SPRITE_METRICS.drawSize * scale);
  const deskDrawSize = Math.round(CHIBI_SPRITE_METRICS.deskDrawSize * scale);
  const propScale = drawSize / 76;

  const shelfTop = Math.round(drawSize * 0.78);
  const shelfH = Math.round(drawSize * 2.45);
  const mainAisleBandH = Math.round(drawSize * 1.56);
  const outdoorH = Math.round(drawSize * 1.55);
  const aisleTop = shelfTop + shelfH;
  const roomBottom = aisleTop + mainAisleBandH;
  const canvasHeight = roomBottom + 20 + outdoorH + 16;

  return {
    scale,
    propScale,
    drawSize,
    deskDrawSize,
    shelfTop,
    shelfH,
    aisleTop,
    mainAisleBandH,
    roomBottom,
    outdoorH,
    canvasHeight,
  };
}

// ระยะเวลาว่างก่อนงีบหลับ (3 นาที) เมื่อมี Picklist แต่ยังไม่มีการสแกน
export const SLEEP_IDLE_MS = 180_000;

// ระยะเวลาท่าเก็บของใส่กระเป๋าสะพาย 4 เฟรม (F0 ถือกล่อง → F1 เปิดกระเป๋า → F2 หย่อนเก็บ → F3 ปิดกระเป๋ายิ้ม)
export const PACK_ANIM_DURATION_MS = 560;

// จังหวะสลับเฟรมพิมพ์งานหน้าคอมพิวเตอร์ของหัวหน้า (ms/เฟรม · 2 เฟรม: มือจับเมาส์+พิมพ์ ↔ พิมพ์สองมือยิ้ม)
export const DESK_TYPING_INTERVAL_MS = 420;

// 4-beat fallback sequence for 3-frame puppet sheets: STRIDE A → IDLE → STRIDE B → IDLE
export const WALK_FRAME_SEQUENCE = [1, 0, 2, 0];

export const ALL_CHIBI_SRCS = [
  ...Object.values(PACKER_AVATARS).map((entry) => entry.src),
  DEFAULT_AVATAR_SRC,
];

export const ALL_CHIBI_SHEET_SRCS = [
  ...Object.values(PACKER_AVATARS).map((entry) => entry.sheetSrc),
  DEFAULT_SHEET_SRC,
];

export const ALL_CHIBI_SLEEP_SRCS = [
  ...Object.values(PACKER_AVATARS).map((entry) => entry.sleepSrc),
  DEFAULT_SLEEP_SRC,
];

export const ALL_CHIBI_PACK_SRCS = [
  ...Object.values(PACKER_AVATARS).map((entry) => entry.packSrc),
  DEFAULT_PACK_SRC,
];

export const ALL_CHIBI_DESK_SRCS = [
  ...Object.values(PACKER_AVATARS)
    .map((entry) => entry.deskSrc)
    .filter(Boolean),
  DESK_EMPTY_SRC,
];

export function getPackerAvatar(code, index = 0) {
  const safeIndex = Math.max(0, Number.isFinite(index) ? Math.floor(index) : 0);
  const entry = code ? PACKER_AVATARS[code] : null;
  if (entry) {
    return {
      code,
      src: entry.src,
      sheetSrc: entry.sheetSrc,
      sleepSrc: entry.sleepSrc,
      packSrc: entry.packSrc,
      deskSrc: entry.deskSrc || null,
      color: entry.color,
      accentSoft: entry.accentSoft,
      title: entry.title,
      isFallback: false,
    };
  }
  return {
    code: code || '',
    src: DEFAULT_AVATAR_SRC,
    sheetSrc: DEFAULT_SHEET_SRC,
    sleepSrc: DEFAULT_SLEEP_SRC,
    packSrc: DEFAULT_PACK_SRC,
    deskSrc: null,
    color: PACKER_COLORS[safeIndex % PACKER_COLORS.length],
    accentSoft: PACKER_SOFT_COLORS[safeIndex % PACKER_SOFT_COLORS.length],
    title: 'สมาชิกกิลด์ฝึกหัด',
    isFallback: true,
  };
}

export function isPackerComplete(need, got) {
  return Number(need) > 0 && Number(got) >= Number(need);
}

/**
 * เลือกดัชนีเฟรม (0..cols-1) ของท่าเก็บสินค้าใส่กระเป๋าจาก packT ที่นับถอยหลัง 1 → 0
 * - F0 (0.00..0.25): ถือกล่องยา
 * - F1 (0.25..0.50): เปิดฝากระเป๋าสะพายหย่อนของ
 * - F2 (0.50..0.75): เก็บกล่องลงกระเป๋า
 * - F3 (0.75..1.00): ปิดกระเป๋ายิ้มภูมิใจ
 */
export function selectPackFrameIndex(packT, { cols = 4 } = {}) {
  const total = Math.max(1, Math.floor(Number(cols) || 4));
  const clampedT = Math.max(0, Math.min(1, Number(packT) || 0));
  const progress = 1 - clampedT;
  return Math.min(total - 1, Math.max(0, Math.floor(progress * total)));
}

/**
 * กำหนดค่า packT ใหม่เมื่อสแกนลงลัง:
 * - เริ่มเก็บครั้งแรก (currentPackT <= 0) → 1.0 (เล่นครบ F0 → F1 → F2 → F3)
 * - สแกนรัวซ้ำที่เชลฟ์เดิมขณะกำลังเก็บอยู่ (currentPackT > 0) → 0.74 (วนต่อจาก F1 เปิดกระเป๋าหย่อนของต่อเนื่อง)
 */
export function computeRapidPackResetT(currentPackT) {
  return (Number(currentPackT) || 0) > 0 ? 0.74 : 1;
}

/**
 * ตัดสินว่าตัวละครควรเข้าสู่ท่านั่งหลับ (Zzz) หรือไม่:
 * - พนักงานที่มีโต๊ะคอม (กิฟ EMP-05) ไม่หลับ — นั่งทำงานหน้าคอมแทนเสมอ
 * - โหมดจำลอง หรือกำลังเดิน หรือแพ็คครบ 100% แล้ว → ตื่นเสมอ
 * - ยังไม่มีไฟล์ Picklist → หลับทุกคนรอหน้าทางเดินหลัก
 * - มี Picklist แต่คนนี้ไม่มีงาน (need <= 0) หรือไม่มีการสแกนเกิน 3 นาที → งีบหลับ
 */
export function isPackerSleeping({
  hasDesk = false,
  hasCatalog = false,
  simActive = false,
  walking = false,
  done = false,
  need = 0,
  lastActive = 0,
  now = 0,
  idleThresholdMs = SLEEP_IDLE_MS,
} = {}) {
  if (hasDesk || simActive || walking || done) return false;
  if (!hasCatalog) return true;
  if (!(Number(need) > 0)) return true;
  if (Number.isFinite(lastActive) && Number.isFinite(now) && (now - lastActive) >= idleThresholdMs) {
    return true;
  }
  return false;
}

/**
 * ตัดสินว่าพนักงานประจำโต๊ะคอม (กิฟ EMP-05 · หัวหน้าทีม) ควรนั่งทำงานหน้าคอมที่โซน D-E หรือไม่:
 * - ไม่มีโต๊ะคอม หรือกำลังเดินอยู่ → false
 * - ยังไม่มี Picklist (รอรอบเบิก) → นั่งหน้าคอมเป็นค่าเริ่มต้นเสมอ
 * - แพ็คครบ 100% แล้ว → ถ้ากำลังฉลองที่เชลฟ์ (มี targetZone) ให้ยืนฉลองต่อ; ถ้าเปิดหน้าจอมาตอนครบแล้ว (!targetZone) ให้นั่งหน้าคอมพร้อมมงกุฎ
 * - โหมดจำลอง → นั่งหน้าคอมจนกว่าจะมีสแกนจำลองแรกเข้า (targetZone != null)
 * - มี Picklist แต่ไม่มีงาน (need <= 0) หรือยังไม่มีการสแกนรอบนี้ (!targetZone) → นั่งหน้าคอมเป็นค่าเริ่มต้น
 * - ว่างไม่มีสแกนเกิน 3 นาที (SLEEP_IDLE_MS) → เดินกลับมานั่งทำงานหน้าคอมแทนการหลับ
 */
export function isPackerAtDesk({
  hasDesk = false,
  hasCatalog = false,
  simActive = false,
  walking = false,
  done = false,
  need = 0,
  targetZone = null,
  lastActive = 0,
  now = 0,
  idleThresholdMs = SLEEP_IDLE_MS,
} = {}) {
  if (!hasDesk || walking) return false;
  if (!hasCatalog) return true;
  if (done) return !targetZone;
  if (simActive) return !targetZone;
  if (!(Number(need) > 0)) return true;
  if (!targetZone) return true;
  if (Number.isFinite(lastActive) && Number.isFinite(now) && (now - lastActive) >= idleThresholdMs) {
    return true;
  }
  return false;
}

/**
 * เลือกเฟรมพิมพ์งานหน้าคอมพิวเตอร์ (0 ↔ 1) ตามเวลาปัจจุบัน
 */
export function selectDeskTypingFrame(timeMs, { cols = 2, intervalMs = DESK_TYPING_INTERVAL_MS } = {}) {
  const total = Math.max(1, Math.floor(Number(cols) || 2));
  const step = Math.max(50, Number(intervalMs) || DESK_TYPING_INTERVAL_MS);
  const t = Math.max(0, Number(timeMs) || 0);
  return Math.floor(t / step) % total;
}

/**
 * จัดตำแหน่งจุดพัก/งีบหลับตามแนวทางเดินหลักสำหรับพนักงานที่ไม่มีโต๊ะคอม
 * โดยเว้นระยะปลอดภัยรอบโต๊ะคอม (deskX ± deskClearance) เพื่อไม่ให้นั่งซ้อนทับโต๊ะคอมโซน D-E
 * คืนอาเรย์ยาวเท่าจำนวน packers (index ตรงกับ packers; คนที่มีโต๊ะคอมจะได้ deskX)
 */
export function computeMainAisleHomeSlots(
  packers = [],
  { minX = 60, maxX = 840, deskX = null, deskClearance = 74 } = {}
) {
  const list = Array.isArray(packers) ? packers : [];
  const n = list.length;
  if (n === 0) return [];

  const safeMin = Number(minX) || 0;
  const safeMax = Math.max(safeMin, Number(maxX) || safeMin);
  const hasDeskSpot = Number.isFinite(deskX) && list.some((p) => Boolean(p?.deskSrc || p?.hasDesk));

  const spreadRange = (start, end, count) => {
    if (count <= 0) return [];
    if (count === 1) return [(start + end) / 2];
    const span = Math.max(0, end - start);
    return Array.from({ length: count }, (_, idx) => start + (idx * span) / (count - 1));
  };

  if (!hasDeskSpot) {
    return spreadRange(safeMin, safeMax, n);
  }

  const nonDeskIndices = [];
  list.forEach((p, idx) => {
    if (!(p?.deskSrc || p?.hasDesk)) nonDeskIndices.push(idx);
  });

  const leftEnd = Math.max(safeMin, deskX - deskClearance);
  const rightStart = Math.min(safeMax, deskX + deskClearance);
  const totalSpan = Math.max(1, safeMax - safeMin);
  const leftShare = Math.max(0, Math.min(1, (deskX - safeMin) / totalSpan));

  let leftCount = Math.round(nonDeskIndices.length * leftShare);
  if (leftEnd - safeMin < 36) leftCount = 0;
  if (safeMax - rightStart < 36) leftCount = nonDeskIndices.length;
  const rightCount = nonDeskIndices.length - leftCount;

  const leftMargin = leftCount >= 2 ? Math.min(20, (leftEnd - safeMin) * 0.12) : 0;
  const rightMargin = rightCount >= 2 ? Math.min(24, (safeMax - rightStart) * 0.08) : 0;
  const leftXs = spreadRange(safeMin + leftMargin, Math.max(safeMin + leftMargin, leftEnd - leftMargin), leftCount);
  const rightXs = spreadRange(rightStart + rightMargin, Math.max(rightStart + rightMargin, safeMax - rightMargin), rightCount);
  const combinedXs = [...leftXs, ...rightXs];

  const result = new Array(n).fill(deskX);
  nonDeskIndices.forEach((origIdx, slotIdx) => {
    result[origIdx] = combinedXs[slotIdx] ?? ((safeMin + safeMax) / 2);
  });
  return result;
}

/**
 * คำนวณกรอบวาดตัวละครบน Canvas โดยยึด anchor (x, y) ที่จุดฝ่าเท้าตรงกลาง
 */
export function computeChibiSpriteRect(
  x,
  y,
  drawSize = CHIBI_SPRITE_METRICS.drawSize,
  metrics = CHIBI_SPRITE_METRICS,
  { sleeping = false, atDesk = false } = {}
) {
  const footPad = drawSize * metrics.footPadRatio;
  const topPadRatio = atDesk
    ? (metrics.deskTopPadRatio ?? metrics.topPadRatio)
    : sleeping
      ? (metrics.sleepTopPadRatio ?? metrics.topPadRatio)
      : metrics.topPadRatio;
  const topPad = drawSize * topPadRatio;
  const drawX = x - drawSize / 2;
  const drawY = y - drawSize + footPad;
  const headTop = drawY + topPad;
  return { drawX, drawY, drawW: drawSize, drawH: drawSize, footPad, topPad, headTop };
}

/**
 * สปีดการเดินแบบปรับตามระยะทาง (px/s):
 * ระยะใกล้ (<=140px) เดินกระฉับกระเฉง 140 px/s · ระยะไกลข้ามคลัง (>=900px) เร่งสูงสุด 240 px/s (~3.5-4 วินาทีถึงเป้า)
 */
export function computeWalkSpeed(totalDistancePx) {
  const d = Math.max(0, Number(totalDistancePx) || 0);
  const minSpeed = 140;
  const maxSpeed = 240;
  if (d <= 140) return minSpeed;
  if (d >= 900) return maxSpeed;
  const ratio = (d - 140) / (900 - 140);
  return Math.round(minSpeed + ratio * (maxSpeed - minSpeed));
}

/**
 * อ่านโครงสร้างตารางของ Sprite Sheet จากขนาดภาพจริง (frameSize = 256)
 * - 2048×512 → { cols: 8, rows: 2, cycleLength: 8, isEightFrame: true, hasBackRow: true }
 * - 2048×256 → { cols: 8, rows: 1, cycleLength: 8, isEightFrame: true, hasBackRow: false }
 * - 768×256  → { cols: 3, rows: 1, cycleLength: 4, isEightFrame: false, hasBackRow: false }
 */
export function inspectSpriteSheetGrid(naturalWidth, naturalHeight, frameSize = CHIBI_SPRITE_METRICS.canvasSize) {
  const w = Math.max(0, Number(naturalWidth) || 0);
  const h = Math.max(0, Number(naturalHeight) || 0);
  if (w < frameSize || h < frameSize) {
    return { cols: 1, rows: 1, cycleLength: 1, isEightFrame: false, hasBackRow: false };
  }
  const cols = Math.max(1, Math.floor(w / frameSize));
  const rows = Math.max(1, Math.floor(h / frameSize));
  const isEightFrame = cols >= 8;
  const hasBackRow = (isEightFrame && rows >= 2) || (cols >= 6 && cols < 8);
  const cycleLength = isEightFrame ? 8 : (cols >= 3 ? WALK_FRAME_SEQUENCE.length : 1);
  return { cols, rows, cycleLength, isEightFrame, hasBackRow };
}

/**
 * คำนวณระยะเวลาต่อเฟรม (ms) ตามสปีดเดิน:
 * - แผ่น 8 เฟรม: 12–16 FPS (~62–84ms/เฟรม, 1 รอบเดิน 8 เฟรม = ~0.50–0.67 วินาที)
 * - แผ่น 3 เฟรมเดิม (4 จังหวะ): ~105–155ms/เฟรม
 */
export function computeWalkStepIntervalMs(walkSpeed, isEightFrame = false) {
  const sp = Math.max(80, Number(walkSpeed) || 160);
  if (isEightFrame) {
    const ratio = Math.max(0, Math.min(1, (sp - 140) / (240 - 140)));
    return Math.round(84 - ratio * 22); // 84ms (~12fps) at 140px/s → 62ms (~16fps) at 240px/s
  }
  return Math.max(105, Math.min(155, Math.round(19500 / sp)));
}

/**
 * ตรวจว่าจังหวะเฟรมปัจจุบันเป็นจังหวะเท้าเหยียบพื้น (Contact) สำหรับปล่อยฝุ่นเดินหรือไม่
 * - 8 เฟรม: เฟรม 0 (Contact ขวา) และเฟรม 4 (Contact ซ้าย)
 * - 3 เฟรม (4 จังหวะ): จังหวะ 1 และ 3
 */
export function isFootstepContactBeat(walkCycleIdx, isEightFrame = false) {
  if (isEightFrame) {
    const idx = ((walkCycleIdx % 8) + 8) % 8;
    return idx === 0 || idx === 4;
  }
  const idx = ((walkCycleIdx % 4) + 4) % 4;
  return idx === 1 || idx === 3;
}

/**
 * เลือกพิกัดช่อง (col, row) บน Sprite Sheet 2 มิติ (รองรับทั้ง 3 เฟรม, 6 เฟรม, 8×1 และ 8×2)
 * คืน useIdlePortrait: true เมื่อยืนนิ่งและแผ่นเดินเป็นแบบ walk-only 8 เฟรม (ให้ใช้ภาพ emp-XX.png ต้นฉบับ)
 */
export function selectSpriteFrameCoord({ walking, walkCycleIdx = 0, walkingNorth = false, cols = 3, rows = 1 }) {
  const isEightFrame = cols >= 8;
  if (!walking) {
    return { col: 0, row: 0, useIdlePortrait: isEightFrame };
  }
  if (isEightFrame) {
    const col = ((walkCycleIdx % 8) + 8) % 8;
    const row = walkingNorth && rows >= 2 ? 1 : 0;
    return { col, row, useIdlePortrait: false };
  }
  const hasBackStrip = cols >= 6;
  const baseOffset = walkingNorth && hasBackStrip ? 3 : 0;
  if (cols < 3) return { col: 0, row: 0, useIdlePortrait: false };
  const step = WALK_FRAME_SEQUENCE[((walkCycleIdx % WALK_FRAME_SEQUENCE.length) + WALK_FRAME_SEQUENCE.length) % WALK_FRAME_SEQUENCE.length];
  return { col: baseOffset + step, row: 0, useIdlePortrait: false };
}

/**
 * Legacy wrapper คืน 1D slot สำหรับความเข้ากันได้ย้อนหลังของเทสเดิม
 */
export function selectSpriteFrameSlot({ walking, walkCycleIdx = 0, walkingNorth = false, totalFrames = 3 }) {
  return selectSpriteFrameCoord({ walking, walkCycleIdx, walkingNorth, cols: totalFrames, rows: 1 }).col;
}

/**
 * กระจายพิกัดแนวนอนเมื่อพนักงานหลายคนยืนอยู่ในโซนนอกอาคารเดียวกัน (เช่น COOL)
 */
export function computeOutsideZoneSlotOffset(indexInZone, countInZone, zoneWidth) {
  if (!countInZone || countInZone <= 1) return 0;
  const usable = Math.max(24, Number(zoneWidth || 120) - 46);
  const step = Math.min(46, usable / Math.max(1, countInZone - 1));
  const totalSpan = step * (countInZone - 1);
  return -totalSpan / 2 + indexInZone * step;
}

/**
 * จัดหลบป้ายชื่อแคปซูลไม่ให้ทับกันเมื่อตัวละคร 2 คนอยู่ใกล้กันในทางเดินเดียวกัน
 * รับ [{ code, x, y, width }] → คืน Map<code, resolvedY>
 */
export function resolveNamePillLayout(pills, { pillHeight = 19, gapY = 3, minY = 13 } = {}) {
  const placed = [];
  const result = new Map();
  const sorted = [...pills].sort((a, b) => b.y - a.y || a.x - b.x);

  for (const item of sorted) {
    let y = Math.max(minY, item.y);
    let guard = 0;
    while (guard < 6) {
      const clash = placed.find(
        (p) =>
          Math.abs(p.x - item.x) < (p.width + item.width) / 2 + 4 &&
          Math.abs(p.y - y) < pillHeight + gapY
      );
      if (!clash) break;
      const lifted = clash.y - (pillHeight + gapY);
      if (lifted < minY) {
        y = clash.y + (pillHeight + gapY);
        break;
      }
      y = lifted;
      guard++;
    }
    placed.push({ ...item, y });
    result.set(item.code, y);
  }
  return result;
}

/**
 * ตรวจจับว่ามีการสแกนจริงเพิ่มขึ้นจากหน้างานหรือไม่ (เทียบ got ต่อ boxId + sku)
 * ใช้สั่งปิดโหมดจำลองอัตโนมัติทันทีที่มีการสแกนจริงจาก PDA เข้ามา
 */
export function hasNewLiveScan(prevProgress, nextProgress) {
  if (!nextProgress || typeof nextProgress !== 'object') return false;
  const prevTotals = new Map();
  if (prevProgress && typeof prevProgress === 'object') {
    Object.entries(prevProgress).forEach(([boxId, items]) => {
      (items || []).forEach((it) => {
        if (!it || !it.sku) return;
        const key = `${boxId}::${it.sku}`;
        prevTotals.set(key, (prevTotals.get(key) || 0) + (Number(it.got) || 0));
      });
    });
  }
  const nextTotals = new Map();
  Object.entries(nextProgress).forEach(([boxId, items]) => {
    (items || []).forEach((it) => {
      if (!it || !it.sku) return;
      const key = `${boxId}::${it.sku}`;
      nextTotals.set(key, (nextTotals.get(key) || 0) + (Number(it.got) || 0));
    });
  });
  for (const [key, nextGot] of nextTotals.entries()) {
    if (nextGot > (prevTotals.get(key) || 0)) return true;
  }
  return false;
}

export const SIM_RUN_ID = 'sim-demo-run';

// เส้นทางจำลองหลากหลายโซน: เดินขึ้นเชลฟ์ 8 (หันหลัง Row 1), เดินลง/ข้ามทางเดิน (หันหน้า Row 0), และรวมโซน COOL/นอกอาคาร
const SIM_ROUTE_TEMPLATES = [
  ['B85', 'A12', 'COOL', 'D74', 'C21'],
  ['D84', 'E22', 'L', 'F83', 'B14'],
  ['F85', 'COOL', 'G23', 'H82', 'M'],
  ['H85', 'G12', 'N', 'J74', 'I21'],
  ['J85', 'S', 'I14', 'K81', 'D23'],
  ['K85', 'COOL', 'H22', 'E84', 'A52'],
];

/**
 * สร้างชุดข้อมูลจำลองครบทั้ง Picklist, ลังเปิด และ scanProgress ในหน่วยความจำ (0 Firestore)
 */
export function createSimulationScenario(packers = []) {
  const catalogByPacker = {};
  const boxes = [];
  const scanProgress = {};
  let totalNeed = 0;

  (packers || []).forEach((packer, idx) => {
    const code = packer?.code;
    if (!code) return;
    const locations = SIM_ROUTE_TEMPLATES[idx % SIM_ROUTE_TEMPLATES.length];
    const items = locations.map((location, itemIdx) => ({
      sku: `SIM-${code}-${itemIdx + 1}`,
      location,
      qty: 2,
      picklistRunId: SIM_RUN_ID,
    }));
    catalogByPacker[code] = items;
    totalNeed += items.reduce((sum, it) => sum + it.qty, 0);

    const boxId = `SIM-BOX-${code}`;
    boxes.push({
      id: boxId,
      status: 'open',
      packer: { code, name: packer.name || code },
      picklistRunId: SIM_RUN_ID,
    });
    scanProgress[boxId] = items.map((it) => ({
      sku: it.sku,
      got: 0,
      need: it.qty,
      location: it.location,
      picklistRunId: SIM_RUN_ID,
    }));
  });

  return {
    catalogByPacker,
    boxes,
    itemsByBox: {},
    scanProgress,
    completedBoxTimes: {},
    stepCount: 0,
    totalNeed,
    totalGot: 0,
    completed: totalNeed === 0,
  };
}

/**
 * ขยับการสแกนจำลองทีละรอบแบบ pure function:
 * สุ่มเลือกพนักงานที่ยังไม่ครบ 100% จำนวน 1..burstPackers คน แล้วเพิ่มยอดชิ้น +1 หรือ +2
 * เมื่อครบ 100% ทุกคนแล้วจะคืน state เดิมเพื่อค้างท่าฉลองมงกุฎทองไว้
 */
export function advanceSimulationState(simState, { burstPackers = 2, rng = Math.random, now = Date.now() } = {}) {
  if (!simState || simState.completed) return simState;

  const boxIds = Object.keys(simState.scanProgress || {});
  const incompleteBoxIds = boxIds.filter((boxId) =>
    (simState.scanProgress[boxId] || []).some((it) => (Number(it.got) || 0) < (Number(it.need) || 0))
  );
  if (incompleteBoxIds.length === 0) {
    return { ...simState, completed: true };
  }

  // สลับลำดับแบบเบา ๆ เพื่อกระจายให้ทุกคนได้เดินสลับกันอย่างเป็นธรรมชาติ
  const pool = [...incompleteBoxIds];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const pickCount = Math.min(pool.length, Math.max(1, burstPackers));
  const chosen = new Set(pool.slice(0, pickCount));

  const nextScanProgress = {};
  const nextCompletedBoxTimes = { ...(simState.completedBoxTimes || {}) };
  let nextTotalGot = 0;

  boxIds.forEach((boxId) => {
    const items = simState.scanProgress[boxId] || [];
    if (!chosen.has(boxId)) {
      nextScanProgress[boxId] = items;
      items.forEach((it) => { nextTotalGot += Number(it.got) || 0; });
      return;
    }

    // เลือก SKU แรกที่ยังไม่ครบของพนักงานคนนี้ เพื่อให้เดินไล่ทีละจุดและโชว์จังหวะ +1/+2 ชัดเจน
    let incremented = false;
    const nextItems = items.map((it) => {
      const got = Number(it.got) || 0;
      const need = Number(it.need) || 0;
      if (!incremented && got < need) {
        incremented = true;
        const remain = need - got;
        const add = remain >= 2 && rng() < 0.42 ? 2 : 1;
        const updatedGot = Math.min(need, got + add);
        nextTotalGot += updatedGot;
        return { ...it, got: updatedGot };
      }
      nextTotalGot += got;
      return it;
    });
    nextScanProgress[boxId] = nextItems;
    const boxFinished = nextItems.length > 0 && nextItems.every((it) => (Number(it.got) || 0) >= (Number(it.need) || 0));
    if (boxFinished && !nextCompletedBoxTimes[boxId]) {
      nextCompletedBoxTimes[boxId] = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    }
  });

  return {
    ...simState,
    scanProgress: nextScanProgress,
    completedBoxTimes: nextCompletedBoxTimes,
    stepCount: (simState.stepCount || 0) + 1,
    totalGot: nextTotalGot,
    completed: nextTotalGot >= simState.totalNeed,
  };
}

/**
 * สรุปข้อมูลป้ายสาขาบนหัว Dashboard (Guild Ribbon Crest) จาก catalogMeta + catalogByPacker
 * รองรับครบทั้ง: ปกติ (Picklist_SRC), ปกติ+เบิกด่วน, เบิกด่วนล้วน, แพ็คครบ 100%, ไม่มีรหัสสาขา, ว่าง, และโหมดจำลอง
 */
export function resolveDashboardBranchBanner({
  catalogMeta = null,
  catalogByPacker = null,
  simActive = false,
  totalNeed = 0,
  totalGot = 0,
} = {}) {
  if (simActive) {
    return {
      mode: 'sim',
      prefix: '🧪 โหมดจำลอง',
      branchCode: 'DEMO',
      branchName: 'สาขาจำลอง',
      metaText: 'ข้อมูลจำลองในเครื่อง · ไม่กระทบงานจริง',
      urgent: null,
    };
  }

  const allAssigned = Object.values(catalogByPacker || {}).flat();
  const hasNormalItems = allAssigned.some((it) => it && !it.urgent);
  const urgentItems = allAssigned.filter((it) => Boolean(it?.urgent));
  const hasUrgentItems = urgentItems.length > 0;

  const normalMetaExists = Boolean(
    catalogMeta && (catalogMeta.branch || catalogMeta.fileName || catalogMeta.fileDate || catalogMeta.picklistRunId)
  );
  const urgentMeta = catalogMeta?.urgent || null;

  const hasNormal = hasNormalItems || normalMetaExists;
  const hasUrgent = hasUrgentItems || Boolean(urgentMeta);
  const isComplete = Number(totalNeed) > 0 && Number(totalGot) >= Number(totalNeed);

  if (!hasNormal && !hasUrgent) {
    return {
      mode: 'empty',
      prefix: '⏳ สถานะ',
      branchCode: null,
      branchName: 'รอรอบเบิก',
      metaText: '',
      urgent: null,
    };
  }

  let urgentInfo = null;
  if (hasUrgent) {
    const urgentItemBranches = [
      ...new Set(urgentItems.map((it) => String(it?.branch || '').trim().toUpperCase()).filter(Boolean)),
    ];
    const urgentCode = String(
      urgentMeta?.branch || (urgentItemBranches.length === 1 ? urgentItemBranches[0] : '')
    ).trim().toUpperCase() || null;
    const urgentFile = urgentMeta?.fileName || (urgentCode ? `Picklist_เบิกด่วน_${urgentCode}` : 'Picklist_เบิกด่วน');
    urgentInfo = {
      code: urgentCode,
      name: urgentCode ? branchLabel(urgentCode) : 'ไม่ระบุรหัสสาขา',
      fileName: urgentFile,
      fileDate: urgentMeta?.fileDate || '',
    };
  }

  // กรณีมีเฉพาะไฟล์เบิกด่วน (ไม่มี Picklist ปกติ) → ยกเบิกด่วนขึ้นเป็นป้ายหลักเลย
  if (!hasNormal && urgentInfo) {
    return {
      mode: isComplete ? 'done' : 'urgent_only',
      prefix: isComplete ? '👑 แพ็คครบแล้ว' : '⚡ เบิกด่วน',
      branchCode: urgentInfo.code,
      branchName: urgentInfo.name,
      metaText: [urgentInfo.fileName, urgentInfo.fileDate].filter(Boolean).join(' · '),
      urgent: null,
    };
  }

  const normalCode = String(catalogMeta?.branch || '').trim().toUpperCase() || null;
  const normalName = normalCode ? branchLabel(normalCode) : 'ไม่ระบุรหัสสาขา';
  const normalFile = catalogMeta?.fileName || (normalCode ? `Picklist_${normalCode}` : 'Picklist');
  const normalDate = catalogMeta?.fileDate || '';

  return {
    mode: isComplete ? 'done' : (normalCode ? 'normal' : 'unlabeled'),
    prefix: isComplete ? '👑 แพ็คครบแล้ว' : '🏪 กำลังแพ็ค',
    branchCode: normalCode,
    branchName: normalName,
    metaText: [normalFile, normalDate].filter(Boolean).join(' · '),
    urgent: urgentInfo,
  };
}

const normalizeBranch = (code) => String(code ?? '').trim().toUpperCase();

/**
 * ตรวจว่าใน Picklist ปัจจุบัน (ทั้งปกติและเบิกด่วน) มีรายการของสาขาที่ระบุหรือไม่
 * ใช้ทั้งคุมการแสดงผล Dashboard สาขา และคุมโควตา Firestore progress listener (0 reads เมื่อคลังทำสาขาอื่น)
 */
export function hasActivePicklistForBranch({
  branchCode = null,
  catalogByPacker = {},
  catalogMeta = null,
} = {}) {
  const target = normalizeBranch(branchCode);
  if (!target) return false;
  const normalMetaBranch = normalizeBranch(catalogMeta?.branch) || null;
  for (const items of Object.values(catalogByPacker || {})) {
    for (const item of items || []) {
      if (packItemBranch(item, normalMetaBranch) === target) return true;
    }
  }
  return false;
}

/**
 * กรองข้อมูลทั้งหมดของหน้า Dashboard ให้เหลือเฉพาะรอบเบิกของสาขานั้น ๆ แบบแยกขาด 100%:
 * - ถ้า branchCode เป็น null (ฝั่งคลัง WAREHOUSE) → คืนข้อมูลทั้งหมดตามเดิม
 * - ถ้าเป็นรหัสสาขา (SRC/KKL/SSS):
 *   · คงเฉพาะรายการใน catalogByPacker ที่ packItemBranch(item, meta.branch) === branchCode
 *   · แยก metadata ปกติ / เบิกด่วน เฉพาะส่วนที่ตรงสาขา (เช่น มี Picklist_KKL + Picklist_เบิกด่วน_SRC → SRC เห็นเฉพาะเบิกด่วน SRC)
 *   · กรอง boxes / itemsByBox / scanProgress เฉพาะลังและ run ของสาขาตัวเองเท่านั้น ไม่ให้ยอดหรือการเดินของสาขาอื่นหลุดเข้ามา
 */
export function scopeDashboardDataForBranch({
  branchCode = null,
  catalogByPacker = {},
  catalogMeta = null,
  boxes = [],
  itemsByBox = {},
  scanProgress = {},
} = {}) {
  const target = normalizeBranch(branchCode);
  if (!target) {
    const hasCatalog = Object.values(catalogByPacker || {}).some((items) => (items || []).length > 0);
    return {
      catalogByPacker: catalogByPacker || {},
      catalogMeta: catalogMeta || null,
      boxes: boxes || [],
      itemsByBox: itemsByBox || {},
      scanProgress: scanProgress || {},
      hasMatchingCatalog: hasCatalog,
    };
  }

  const normalMetaBranch = normalizeBranch(catalogMeta?.branch) || null;
  const urgentMetaBranch = normalizeBranch(catalogMeta?.urgent?.branch) || null;

  const scopedCatalogByPacker = {};
  const matchedItems = [];
  for (const [packerCode, items] of Object.entries(catalogByPacker || {})) {
    const kept = (items || []).filter((item) => packItemBranch(item, normalMetaBranch) === target);
    scopedCatalogByPacker[packerCode] = kept;
    if (kept.length > 0) matchedItems.push(...kept);
  }

  const hasMatchingCatalog = matchedItems.length > 0;
  if (!hasMatchingCatalog) {
    return {
      catalogByPacker: {},
      catalogMeta: null,
      boxes: [],
      itemsByBox: {},
      scanProgress: {},
      hasMatchingCatalog: false,
    };
  }

  const hasNormalMatch = matchedItems.some((item) => !isUrgentItem(item));
  const hasUrgentMatch = matchedItems.some((item) => isUrgentItem(item));
  const urgentMeta = hasUrgentMatch
    ? (urgentMetaBranch === target
        ? catalogMeta.urgent
        : { branch: target, fileName: `Picklist_เบิกด่วน_${target}` })
    : null;

  let scopedCatalogMeta = null;
  if (hasNormalMatch) {
    scopedCatalogMeta = {
      ...(catalogMeta || {}),
      branch: normalMetaBranch || target,
      urgent: urgentMeta,
    };
  } else if (urgentMeta) {
    scopedCatalogMeta = { urgent: urgentMeta };
  }

  const allowedRunKeys = new Set(picklistRunKeysOf(matchedItems));
  const scopedBoxes = [];
  const scopedItemsByBox = {};
  const scopedScanProgress = {};

  for (const box of boxes || []) {
    if (!box || !box.id) continue;
    const boxBranch = normalizeBranch(box.branch);
    if (boxBranch && boxBranch !== target) continue;

    const rawItems = itemsByBox?.[box.id] || [];
    const filteredItems = rawItems.filter((item) => allowedRunKeys.has(effectivePicklistRunKey(box, item)));

    const rawProgress = scanProgress?.[box.id] || [];
    const filteredProgress = rawProgress.filter((item) => allowedRunKeys.has(effectivePicklistRunKey(box, item)));

    const boxRunMatches = Boolean(
      box.picklistRunId && allowedRunKeys.has(effectivePicklistRunKey(box, null))
    );

    if (boxBranch === target || filteredItems.length > 0 || filteredProgress.length > 0 || boxRunMatches) {
      scopedBoxes.push(box);
      if (filteredItems.length > 0) scopedItemsByBox[box.id] = filteredItems;
      if (filteredProgress.length > 0) scopedScanProgress[box.id] = filteredProgress;
    }
  }

  return {
    catalogByPacker: scopedCatalogByPacker,
    catalogMeta: scopedCatalogMeta,
    boxes: scopedBoxes,
    itemsByBox: scopedItemsByBox,
    scanProgress: scopedScanProgress,
    hasMatchingCatalog: true,
  };
}

const THAI_SHORT_MONTHS = [
  'ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.',
  'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.',
];
const FINISHED_BOX_STATUSES = new Set(['closed', 'exported', 'received']);
const OPEN_BOX_STATUSES = new Set(['open', 'packing']);

function isSameLocalCalendarDay(timestampMs, refDate) {
  const ms = Number(timestampMs);
  if (!Number.isFinite(ms) || ms <= 0) return false;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return false;
  return (
    d.getFullYear() === refDate.getFullYear() &&
    d.getMonth() === refDate.getMonth() &&
    d.getDate() === refDate.getDate()
  );
}

function parseClockMinutes(text) {
  const m = String(text || '').match(/(\d{1,2})[:.](\d{2})/);
  if (!m) return -1;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return -1;
  return hh * 60 + mm;
}

/**
 * แปลงวันที่เป็นรูปแบบไทยสั้น เช่น "22 ธ.ค. 2569" แบบ deterministic ทุกเบราว์เซอร์/Node
 */
export function formatThaiShortDate(dateInput = Date.now()) {
  const d = dateInput instanceof Date ? dateInput : new Date(Number(dateInput) || Date.now());
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getDate()} ${THAI_SHORT_MONTHS[d.getMonth()]} ${d.getFullYear() + 543}`;
}

/**
 * แปลงเวลา epoch ms เป็น "HH:mm น." เช่น "14:32 น." (คืน '—' เมื่อไม่มีเวลา)
 */
export function formatThaiTimeLabel(timestampMs) {
  const ms = Number(timestampMs);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm} น.`;
}

/**
 * สรุปจำนวนลังที่จัดเสร็จแล้วของวันนั้น ๆ (status: closed / exported / received) และเวลาที่ลงลังสุดท้าย
 * สำหรับการ์ดคลังลังกิลด์ (Guild Crate Vault — แบบที่ 9) บนหน้า PackerDashboard
 * - ใช้ข้อมูล boxes ที่โหลดอยู่แล้ว (0 Firestore reads เพิ่มเติม)
 * - ฝั่งสาขา (branchCode = SRC/KKL/SSS) กรองเฉพาะลังของสาขานั้น ๆ ขาด 100% แม้คลังจะเปลี่ยนไปทำสาขาอื่นแล้ว
 * - โหมดจำลอง (simActive = true) นับลังจำลองที่สแกนครบทุกชิ้นแล้วพร้อมเวลาปิดจำลองล่าสุด
 */
export function summarizeDailyCompletedBoxes({
  boxes = [],
  branchCode = null,
  simActive = false,
  simScanProgress = null,
  simCompletedBoxTimes = null,
  now = Date.now(),
} = {}) {
  const refDate = now instanceof Date ? now : new Date(Number(now) || Date.now());
  const dateText = formatThaiShortDate(refDate);

  if (simActive) {
    const simList = Array.isArray(boxes) ? boxes : [];
    let count = 0;
    let openCount = 0;
    let maxClosedAt = null;

    for (const box of simList) {
      if (!box || !box.id) continue;
      const items = simScanProgress?.[box.id] || [];
      const allScanned = items.length > 0 && items.every((it) => (Number(it?.got) || 0) >= (Number(it?.need) || 0));
      if (FINISHED_BOX_STATUSES.has(box.status) || allScanned) {
        count += 1;
        const ts = Number(simCompletedBoxTimes?.[box.id] ?? box.closedAt);
        if (Number.isFinite(ts) && ts > 0 && (maxClosedAt === null || ts > maxClosedAt)) {
          maxClosedAt = ts;
        }
      } else {
        openCount += 1;
      }
    }

    return {
      count,
      openCount,
      lastClosedAt: maxClosedAt,
      lastClosedTimeText: maxClosedAt !== null ? formatThaiTimeLabel(maxClosedAt) : '—',
      dateText,
    };
  }

  const targetBranch = normalizeBranch(branchCode);
  const dd = String(refDate.getDate()).padStart(2, '0');
  const mm = String(refDate.getMonth() + 1).padStart(2, '0');
  const todayIdPrefix = `BX-${dd}${mm}-`;

  let count = 0;
  let openCount = 0;
  let maxClosedAt = null;
  let fallbackUpdatedText = '';
  let fallbackUpdatedMins = -1;

  for (const box of boxes || []) {
    if (!box || !box.id) continue;
    if (targetBranch && normalizeBranch(box.branch) !== targetBranch) continue;

    if (FINISHED_BOX_STATUSES.has(box.status)) {
      const closedTs = Number(box.closedAt);
      const createdTs = Number(box.createdAt);
      const hasClosedTs = Number.isFinite(closedTs) && closedTs > 0;
      const hasCreatedTs = Number.isFinite(createdTs) && createdTs > 0;

      let belongsToToday = false;
      if (hasClosedTs) {
        belongsToToday = isSameLocalCalendarDay(closedTs, refDate);
      } else if (hasCreatedTs) {
        belongsToToday = isSameLocalCalendarDay(createdTs, refDate);
      } else {
        belongsToToday = String(box.id).startsWith(todayIdPrefix);
      }

      if (!belongsToToday) continue;

      count += 1;
      const effectiveTs = hasClosedTs ? closedTs : (hasCreatedTs ? createdTs : null);
      if (effectiveTs !== null) {
        if (maxClosedAt === null || effectiveTs > maxClosedAt) {
          maxClosedAt = effectiveTs;
        }
      } else {
        const rawUpdated = String(box.updated || '').trim();
        if (rawUpdated && rawUpdated !== '—') {
          const mins = parseClockMinutes(rawUpdated);
          if (!fallbackUpdatedText || mins > fallbackUpdatedMins) {
            fallbackUpdatedText = rawUpdated;
            fallbackUpdatedMins = mins;
          }
        }
      }
    } else if (OPEN_BOX_STATUSES.has(box.status)) {
      const createdTs = Number(box.createdAt);
      const belongsToToday = (Number.isFinite(createdTs) && createdTs > 0)
        ? isSameLocalCalendarDay(createdTs, refDate)
        : String(box.id).startsWith(todayIdPrefix);
      if (belongsToToday) openCount += 1;
    }
  }

  let lastClosedTimeText = '—';
  if (maxClosedAt !== null) {
    lastClosedTimeText = formatThaiTimeLabel(maxClosedAt);
  } else if (fallbackUpdatedText) {
    lastClosedTimeText = fallbackUpdatedText.endsWith('น.') ? fallbackUpdatedText : `${fallbackUpdatedText} น.`;
  }

  return {
    count,
    openCount,
    lastClosedAt: maxClosedAt,
    lastClosedTimeText,
    dateText,
  };
}

export const CRATES_PER_ROW = 5;

/**
 * คำนวณพิกัดกองลังไม้ซ้อนตามจำนวนลังจริง (จำกัดแถวละ 5 ลังซ้อนขึ้นด้านบน ไม่มีเพดานตัด)
 * - 1..40 ลัง (1..8 แถว): วาดสเกล 1:1 เต็มความคมชัด
 * - >40 ลัง: ขยาย viewBox แนวตั้งและย่อสเกลพอดีกรอบ maxDisplayHeight เพื่อแสดงครบทุกลังไม่ดันหัวหน้าจอล้น
 */
export function computeCrateStackLayout(count, {
  perRow = CRATES_PER_ROW,
  crateW = 22,
  crateH = 15,
  gapX = 3,
  gapY = 2,
  canvasW = 136,
  minHeight = 94,
  maxDisplayHeight = 150,
} = {}) {
  const total = Math.max(0, Math.floor(Number(count) || 0));
  const safePerRow = Math.max(1, Math.floor(Number(perRow) || CRATES_PER_ROW));
  if (total === 0) {
    return {
      total: 0,
      perRow: safePerRow,
      rowCount: 0,
      viewBoxW: canvasW,
      viewBoxH: minHeight,
      displayW: canvasW,
      displayH: minHeight,
      crates: [],
    };
  }

  const rowCount = Math.ceil(total / safePerRow);
  const rowPitch = crateH + gapY;
  const topPad = 6;
  const bottomPad = 10;
  const neededH = topPad + rowCount * rowPitch - gapY + bottomPad;
  const viewBoxH = Math.max(minHeight, neededH);
  const displayH = Math.min(maxDisplayHeight, viewBoxH);
  const fullRowW = safePerRow * crateW + (safePerRow - 1) * gapX;
  const startX = (canvasW - fullRowW) / 2;
  const baseBottom = viewBoxH - bottomPad;
  const crates = [];

  for (let i = 0; i < total; i++) {
    const row = Math.floor(i / safePerRow);
    const col = i % safePerRow;
    const x = startX + col * (crateW + gapX);
    const y = baseBottom - (row + 1) * crateH - row * gapY;
    crates.push({ index: i, row, col, x, y, w: crateW, h: crateH });
  }

  return {
    total,
    perRow: safePerRow,
    rowCount,
    viewBoxW: canvasW,
    viewBoxH,
    displayW: canvasW,
    displayH,
    crates,
  };
}
