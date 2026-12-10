import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALL_CHIBI_SHEET_SRCS,
  ALL_CHIBI_SRCS,
  CHIBI_SPRITE_METRICS,
  DEFAULT_AVATAR_SRC,
  DEFAULT_SHEET_SRC,
  PACKER_AVATARS,
  PACKER_COLORS,
  computeChibiSpriteRect,
  computeOutsideZoneSlotOffset,
  computeWalkSpeed,
  computeWalkStepIntervalMs,
  getPackerAvatar,
  inspectSpriteSheetGrid,
  isFootstepContactBeat,
  isPackerComplete,
  resolveNamePillLayout,
  selectSpriteFrameCoord,
  selectSpriteFrameSlot,
} from '../src/packerAvatars.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

test('all 6 current packers have distinct colors, titles, portrait and walk sheet paths', () => {
  const codes = ['EMP-01', 'EMP-02', 'EMP-03', 'EMP-04', 'EMP-05', 'EMP-06'];
  const colors = new Set();
  const srcs = new Set();
  const sheets = new Set();

  codes.forEach((code, idx) => {
    const avatar = getPackerAvatar(code, idx);
    assert.equal(avatar.isFallback, false);
    assert.equal(avatar.src, `/characters/chibi/${code.toLowerCase()}.png`);
    assert.equal(avatar.sheetSrc, `/characters/chibi/sheets/${code.toLowerCase()}.png`);
    assert.match(avatar.color, /^#[0-9a-f]{6}$/i);
    assert.match(avatar.accentSoft, /^#[0-9a-f]{6}$/i);
    assert.ok(avatar.title.length > 0);
    colors.add(avatar.color);
    srcs.add(avatar.src);
    sheets.add(avatar.sheetSrc);
  });

  assert.equal(colors.size, 6, 'all 6 packers must have distinct colors');
  assert.equal(srcs.size, 6, 'all 6 packers must have distinct sprite paths');
  assert.equal(sheets.size, 6, 'all 6 packers must have distinct walk sheet paths');
  assert.equal(Object.keys(PACKER_AVATARS).length, 6);
});

test('future packers (EMP-07+) gracefully fall back to apprentice portrait & walk sheet', () => {
  const emp7 = getPackerAvatar('EMP-07', 6);
  const emp8 = getPackerAvatar('EMP-08', 7);
  const emp9 = getPackerAvatar('EMP-09', 8);
  const unknown = getPackerAvatar(null, -3);

  [emp7, emp8, emp9, unknown].forEach((avatar) => {
    assert.equal(avatar.isFallback, true);
    assert.equal(avatar.src, DEFAULT_AVATAR_SRC);
    assert.equal(avatar.sheetSrc, DEFAULT_SHEET_SRC);
    assert.match(avatar.color, /^#[0-9a-f]{6}$/i);
  });

  assert.equal(emp7.color, PACKER_COLORS[6]);
  assert.equal(emp8.color, PACKER_COLORS[7]);
  assert.equal(emp9.color, PACKER_COLORS[0]);
});

test('isPackerComplete requires positive need and got >= need', () => {
  assert.equal(isPackerComplete(0, 0), false);
  assert.equal(isPackerComplete(0, 5), false);
  assert.equal(isPackerComplete(10, 0), false);
  assert.equal(isPackerComplete(10, 9), false);
  assert.equal(isPackerComplete(10, 10), true);
  assert.equal(isPackerComplete(10, 12), true);
});

test('computeChibiSpriteRect aligns feet to anchor (x, y) and computes headTop above anchor', () => {
  const rect = computeChibiSpriteRect(100, 200, 80, CHIBI_SPRITE_METRICS);
  assert.equal(rect.drawW, 80);
  assert.equal(rect.drawH, 80);
  assert.equal(rect.drawX, 60);
  const footBaselineY = rect.drawY + rect.drawH - rect.footPad;
  assert.ok(Math.abs(footBaselineY - 200) < 1e-9, 'foot baseline must match anchor y');
  assert.ok(rect.headTop < 200 && rect.headTop > rect.drawY, 'headTop must sit inside sprite above feet');
});

test('computeWalkSpeed adapts cleanly between 140 px/s (short) and 240 px/s (cross-warehouse)', () => {
  assert.equal(computeWalkSpeed(0), 140);
  assert.equal(computeWalkSpeed(100), 140);
  assert.equal(computeWalkSpeed(140), 140);
  const mid = computeWalkSpeed(520);
  assert.ok(mid > 180 && mid < 200, `mid-distance speed should be ~190, got ${mid}`);
  assert.equal(computeWalkSpeed(900), 240);
  assert.equal(computeWalkSpeed(1500), 240);
});

test('inspectSpriteSheetGrid recognizes 3x1, 8x1, and 8x2 sprite sheet layouts', () => {
  assert.deepEqual(inspectSpriteSheetGrid(768, 256), {
    cols: 3, rows: 1, cycleLength: 4, isEightFrame: false, hasBackRow: false,
  });
  assert.deepEqual(inspectSpriteSheetGrid(2048, 256), {
    cols: 8, rows: 1, cycleLength: 8, isEightFrame: true, hasBackRow: false,
  });
  assert.deepEqual(inspectSpriteSheetGrid(2048, 512), {
    cols: 8, rows: 2, cycleLength: 8, isEightFrame: true, hasBackRow: true,
  });
});

test('computeWalkStepIntervalMs runs 12-16 FPS for 8-frame sheets and 6-9 FPS for 3-frame sheets', () => {
  assert.equal(computeWalkStepIntervalMs(140, true), 84);
  assert.equal(computeWalkStepIntervalMs(240, true), 62);
  const mid8 = computeWalkStepIntervalMs(190, true);
  assert.ok(mid8 >= 70 && mid8 <= 76, `mid 8-frame interval should be ~73ms, got ${mid8}`);
  assert.ok(computeWalkStepIntervalMs(140, false) >= 130);
  assert.ok(computeWalkStepIntervalMs(240, false) <= 115);
});

test('isFootstepContactBeat emits dust on frames 0 & 4 for 8-frame sheets and 1 & 3 for 3-frame sheets', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7].filter((i) => isFootstepContactBeat(i, true)),
    [0, 4]
  );
  assert.deepEqual(
    [0, 1, 2, 3].filter((i) => isFootstepContactBeat(i, false)),
    [1, 3]
  );
});

test('selectSpriteFrameCoord handles idle portrait, 3-frame fallback, 8x1 front, and 8x2 front+back', () => {
  // 8-frame idle requests the crisp portrait image
  assert.deepEqual(
    selectSpriteFrameCoord({ walking: false, walkCycleIdx: 3, walkingNorth: true, cols: 8, rows: 2 }),
    { col: 0, row: 0, useIdlePortrait: true }
  );
  // 8x2 walking South/East/West → row 0, cols 0..7
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7].map((i) => selectSpriteFrameCoord({ walking: true, walkCycleIdx: i, walkingNorth: false, cols: 8, rows: 2 })),
    [0, 1, 2, 3, 4, 5, 6, 7].map((col) => ({ col, row: 0, useIdlePortrait: false }))
  );
  // 8x2 walking North → row 1, cols 0..7
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7].map((i) => selectSpriteFrameCoord({ walking: true, walkCycleIdx: i, walkingNorth: true, cols: 8, rows: 2 })),
    [0, 1, 2, 3, 4, 5, 6, 7].map((col) => ({ col, row: 1, useIdlePortrait: false }))
  );
  // 8x1 walking North falls back cleanly to row 0
  assert.deepEqual(
    selectSpriteFrameCoord({ walking: true, walkCycleIdx: 5, walkingNorth: true, cols: 8, rows: 1 }),
    { col: 5, row: 0, useIdlePortrait: false }
  );
  // Legacy 3-frame wrapper stays backward-compatible
  assert.deepEqual(
    [0, 1, 2, 3].map((idx) => selectSpriteFrameSlot({ walking: true, walkCycleIdx: idx, walkingNorth: false, totalFrames: 3 })),
    [1, 0, 2, 0]
  );
});

test('computeOutsideZoneSlotOffset centers a lone packer and spreads multiple packers symmetrically', () => {
  assert.equal(computeOutsideZoneSlotOffset(0, 1, 180), 0);
  const left = computeOutsideZoneSlotOffset(0, 2, 180);
  const right = computeOutsideZoneSlotOffset(1, 2, 180);
  assert.ok(left < 0 && right > 0 && Math.abs(left + right) < 1e-9, '2 packers should spread symmetrically');
  assert.equal(computeOutsideZoneSlotOffset(1, 3, 180), 0, 'middle of 3 packers stays centered');
});

test('resolveNamePillLayout lifts overlapping name pills without moving non-overlapping pills', () => {
  const layout = resolveNamePillLayout([
    { code: 'EMP-01', x: 100, y: 120, width: 44 },
    { code: 'EMP-02', x: 112, y: 122, width: 44 },
    { code: 'EMP-03', x: 400, y: 120, width: 44 },
  ]);
  assert.equal(layout.get('EMP-03'), 120);
  const diff = Math.abs(layout.get('EMP-01') - layout.get('EMP-02'));
  assert.ok(diff >= 20, `overlapping pills should separate vertically by >=20px, got ${diff}`);
});

test('all chibi portrait PNGs (256x256) and walk sprite sheets (768x256, 2048x256, or 2048x512) are valid RGBA PNGs', () => {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const VALID_SHEET_DIMS = new Set(['768x256', '1536x256', '2048x256', '2048x512']);
  assert.equal(ALL_CHIBI_SRCS.length, 7);
  assert.equal(ALL_CHIBI_SHEET_SRCS.length, 7);

  for (const src of ALL_CHIBI_SRCS) {
    const filePath = path.join(PUBLIC_DIR, src.replace(/^\/+/, ''));
    assert.ok(fs.existsSync(filePath), `Missing portrait asset: ${filePath}`);
    const buf = fs.readFileSync(filePath);
    assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `Invalid PNG signature: ${src}`);
    assert.equal(buf.readUInt32BE(16), CHIBI_SPRITE_METRICS.canvasSize, `${src} width should be 256`);
    assert.equal(buf.readUInt32BE(20), CHIBI_SPRITE_METRICS.canvasSize, `${src} height should be 256`);
    assert.equal(buf[25], 6, `${src} must be RGBA (colorType 6)`);
  }

  for (const sheetSrc of ALL_CHIBI_SHEET_SRCS) {
    const filePath = path.join(PUBLIC_DIR, sheetSrc.replace(/^\/+/, ''));
    assert.ok(fs.existsSync(filePath), `Missing walk sheet asset: ${filePath}`);
    const buf = fs.readFileSync(filePath);
    assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `Invalid PNG signature: ${sheetSrc}`);
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    assert.ok(VALID_SHEET_DIMS.has(`${w}x${h}`), `${sheetSrc} has unsupported sheet dimensions: ${w}x${h}`);
    assert.equal(buf[25], 6, `${sheetSrc} must be RGBA (colorType 6)`);
  }

  for (const [code, entry] of Object.entries(PACKER_AVATARS)) {
    const filePath = path.join(PUBLIC_DIR, entry.sheetSrc.replace(/^\/+/, ''));
    const buf = fs.readFileSync(filePath);
    assert.equal(buf.readUInt32BE(16), 2048, `${code} walk sheet width should be 2048 (8 frames)`);
    assert.equal(buf.readUInt32BE(20), 512, `${code} walk sheet height should be 512 (Front + Back rows)`);
  }

  for (const legacyDir of ['emp-01', 'emp-02', 'emp-03', 'lack']) {
    const legacyPath = path.join(PUBLIC_DIR, 'characters', legacyDir);
    assert.equal(fs.existsSync(legacyPath), false, `Legacy pixel folder should be deleted: ${legacyDir}`);
  }
});
