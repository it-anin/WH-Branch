// 2D Chibi Fantasy Guild avatar metadata, sprite sheets & movement helpers for PackerDashboard
// ภาพเดี่ยว (Idle + การ์ดรายคน): 256×256 RGBA (footPad=10px, topPad≈15px เท่ากันทุกตัว)
// Sprite Sheet ท่าเดิน (รองรับ 3 รูปแบบอัตโนมัติโดยไม่ต้องแก้โค้ด):
//   - 768×256  (3 cols × 1 row): 3-frame puppet sheet [idle, stride_A, stride_B] → เล่นวน 4 จังหวะ [1,0,2,0]
//   - 2048×256 (8 cols × 1 row): 8-frame front walk sheet [0..7] → เล่น 12–16 FPS
//   - 2048×512 (8 cols × 2 rows): 2-direction 8-frame sheet (row 0 = front 0..7, row 1 = back 0..7)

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

export const PACKER_AVATARS = {
  'EMP-01': {
    src: '/characters/chibi/emp-01.png',
    sheetSrc: '/characters/chibi/sheets/emp-01.png',
    color: '#e8692b',
    accentSoft: '#fde8da',
    title: 'นักปรุงยาอำพัน',
  },
  'EMP-02': {
    src: '/characters/chibi/emp-02.png',
    sheetSrc: '/characters/chibi/sheets/emp-02.png',
    color: '#2b6ce8',
    accentSoft: '#e0ebfd',
    title: 'นักจดคัมภีร์',
  },
  'EMP-03': {
    src: '/characters/chibi/emp-03.png',
    sheetSrc: '/characters/chibi/sheets/emp-03.png',
    color: '#4f8a3e',
    accentSoft: '#e2f1dd',
    title: 'นักสมุนไพร',
  },
  'EMP-04': {
    src: '/characters/chibi/emp-04.png',
    sheetSrc: '/characters/chibi/sheets/emp-04.png',
    color: '#c94a6a',
    accentSoft: '#fae2e8',
    title: 'ผู้ดูแลหีบสินค้า',
  },
  'EMP-05': {
    src: '/characters/chibi/emp-05.png',
    sheetSrc: '/characters/chibi/sheets/emp-05.png',
    color: '#7c52c7',
    accentSoft: '#ece4fa',
    title: 'จอมเวทสแกน',
  },
  'EMP-06': {
    src: '/characters/chibi/emp-06.png',
    sheetSrc: '/characters/chibi/sheets/emp-06.png',
    color: '#1b8a99',
    accentSoft: '#dcf1f4',
    title: 'นักสำรวจความเย็น',
  },
};

export const CHIBI_SPRITE_METRICS = {
  canvasSize: 256,
  drawSize: 76, // logical CSS px on WarehouseScene canvas
  footPadRatio: 10 / 256,
  topPadRatio: 15 / 256,
};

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

export function getPackerAvatar(code, index = 0) {
  const safeIndex = Math.max(0, Number.isFinite(index) ? Math.floor(index) : 0);
  const entry = code ? PACKER_AVATARS[code] : null;
  if (entry) {
    return {
      code,
      src: entry.src,
      sheetSrc: entry.sheetSrc,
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
 * คำนวณกรอบวาดตัวละครบน Canvas โดยยึด anchor (x, y) ที่จุดฝ่าเท้าตรงกลาง
 */
export function computeChibiSpriteRect(x, y, drawSize = CHIBI_SPRITE_METRICS.drawSize, metrics = CHIBI_SPRITE_METRICS) {
  const footPad = drawSize * metrics.footPadRatio;
  const topPad = drawSize * metrics.topPadRatio;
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
