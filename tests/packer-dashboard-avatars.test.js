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
  getPackerAvatar,
  isPackerComplete,
  resolveNamePillLayout,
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

test('selectSpriteFrameSlot cycles 4-beat walk sequence and automatically unlocks back row on 6-frame sheets', () => {
  // Idle always uses front_idle (slot 0)
  assert.equal(selectSpriteFrameSlot({ walking: false, walkCycleIdx: 1, walkingNorth: true, totalFrames: 6 }), 0);
  // 3-frame front sheet: [1, 0, 2, 0]
  assert.deepEqual(
    [0, 1, 2, 3].map((idx) => selectSpriteFrameSlot({ walking: true, walkCycleIdx: idx, walkingNorth: false, totalFrames: 3 })),
    [1, 0, 2, 0]
  );
  // 3-frame sheet walking north falls back cleanly to front row
  assert.deepEqual(
    [0, 1, 2, 3].map((idx) => selectSpriteFrameSlot({ walking: true, walkCycleIdx: idx, walkingNorth: true, totalFrames: 3 })),
    [1, 0, 2, 0]
  );
  // 6-frame sheet walking north automatically uses back slots [4, 3, 5, 3]
  assert.deepEqual(
    [0, 1, 2, 3].map((idx) => selectSpriteFrameSlot({ walking: true, walkCycleIdx: idx, walkingNorth: true, totalFrames: 6 })),
    [4, 3, 5, 3]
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
    { code: 'EMP-02', x: 112, y: 122, width: 44 }, // overlaps horizontally & vertically
    { code: 'EMP-03', x: 400, y: 120, width: 44 }, // far away — untouched
  ]);
  assert.equal(layout.get('EMP-03'), 120);
  const diff = Math.abs(layout.get('EMP-01') - layout.get('EMP-02'));
  assert.ok(diff >= 20, `overlapping pills should separate vertically by >=20px, got ${diff}`);
});

test('all chibi portrait PNGs (256x256) and walk sprite sheets (768x256 or 1536x256) are valid RGBA PNGs', () => {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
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
    assert.equal(h, CHIBI_SPRITE_METRICS.canvasSize, `${sheetSrc} height should be 256`);
    assert.ok(w === 768 || w === 1536, `${sheetSrc} width should be 768 (3-frame) or 1536 (6-frame), got ${w}`);
    assert.equal(buf[25], 6, `${sheetSrc} must be RGBA (colorType 6)`);
  }

  for (const legacyDir of ['emp-01', 'emp-02', 'emp-03', 'lack']) {
    const legacyPath = path.join(PUBLIC_DIR, 'characters', legacyDir);
    assert.equal(fs.existsSync(legacyPath), false, `Legacy pixel folder should be deleted: ${legacyDir}`);
  }
});
