// 2D Chibi Fantasy Guild avatar metadata, sprite sheets & movement helpers for PackerDashboard
// ภาพเดี่ยว: 256×256 RGBA (ระดับฝ่าเท้า footPad=10px, topPad≈15px เท่ากันทุกตัว)
// Sprite Sheet ท่าเดิน: 768×256 RGBA (3 เฟรม: front_idle, front_w1, front_w2)
//   และรองรับอัปเกรดเป็น 1536×256 RGBA (6 เฟรม: + back_idle, back_w1, back_w2) อัตโนมัติโดยไม่ต้องแก้โค้ด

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

// 4-beat RPG walk cycle: STRIDE A → IDLE → STRIDE B → IDLE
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
 * เลือกช่องเฟรม (0-based) จาก Sprite Sheet (รองรับทั้ง 3 เฟรมหน้าอย่างเดียว และ 6 เฟรมหน้า+หลัง)
 */
export function selectSpriteFrameSlot({ walking, walkCycleIdx = 0, walkingNorth = false, totalFrames = 3 }) {
  const hasBackRow = totalFrames >= 6;
  const baseOffset = walking && walkingNorth && hasBackRow ? 3 : 0;
  if (!walking) return 0;
  if (totalFrames < 3) return 0;
  const step = WALK_FRAME_SEQUENCE[((walkCycleIdx % WALK_FRAME_SEQUENCE.length) + WALK_FRAME_SEQUENCE.length) % WALK_FRAME_SEQUENCE.length];
  return baseOffset + step;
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
  // จัดเรียงจากตัวล่างขึ้นบนเพื่อให้คนหน้าคุมตำแหน่งฐาน และคนด้านหลังขยับหลบขึ้นบนอย่างเป็นธรรมชาติ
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
        // ถ้ายกขึ้นชนขอบบนแล้ว ให้ขยับลงใต้ชนแทนเพื่อยังอ่านชัด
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
