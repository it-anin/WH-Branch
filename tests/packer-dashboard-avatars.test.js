import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALL_CHIBI_DESK_SRCS,
  ALL_CHIBI_PACK_SRCS,
  ALL_CHIBI_SHEET_SRCS,
  ALL_CHIBI_SLEEP_SRCS,
  ALL_CHIBI_SRCS,
  CHIBI_SPRITE_METRICS,
  CRATES_PER_ROW,
  DEFAULT_AVATAR_SRC,
  DEFAULT_PACK_SRC,
  DEFAULT_SHEET_SRC,
  DEFAULT_SLEEP_SRC,
  DESK_EMPTY_SRC,
  DESK_TYPING_INTERVAL_MS,
  DESK_WORKER_CODE,
  PACK_ANIM_DURATION_MS,
  PACKER_AVATARS,
  PACKER_COLORS,
  SIM_RUN_ID,
  SLEEP_IDLE_MS,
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
  formatThaiShortDate,
  formatThaiTimeLabel,
  getPackerAvatar,
  hasActivePicklistForBranch,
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
  selectSpriteFrameSlot,
  summarizeDailyCompletedBoxes,
} from '../src/packerAvatars.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

test('all 6 current packers have distinct colors, titles, portrait, walk sheet, sleep and pack paths', () => {
  const codes = ['EMP-01', 'EMP-02', 'EMP-03', 'EMP-04', 'EMP-05', 'EMP-06'];
  const colors = new Set();
  const srcs = new Set();
  const sheets = new Set();
  const sleeps = new Set();
  const packs = new Set();

  codes.forEach((code, idx) => {
    const avatar = getPackerAvatar(code, idx);
    assert.equal(avatar.isFallback, false);
    assert.equal(avatar.src, `/characters/chibi/${code.toLowerCase()}.png`);
    assert.equal(avatar.sheetSrc, `/characters/chibi/sheets/${code.toLowerCase()}.png`);
    assert.equal(avatar.sleepSrc, `/characters/chibi/sleep/${code.toLowerCase()}.png`);
    assert.equal(avatar.packSrc, `/characters/chibi/pack/${code.toLowerCase()}.png`);
    assert.match(avatar.color, /^#[0-9a-f]{6}$/i);
    assert.match(avatar.accentSoft, /^#[0-9a-f]{6}$/i);
    assert.ok(avatar.title.length > 0);
    colors.add(avatar.color);
    srcs.add(avatar.src);
    sheets.add(avatar.sheetSrc);
    sleeps.add(avatar.sleepSrc);
    packs.add(avatar.packSrc);
  });

  assert.equal(colors.size, 6, 'all 6 packers must have distinct colors');
  assert.equal(srcs.size, 6, 'all 6 packers must have distinct sprite paths');
  assert.equal(sheets.size, 6, 'all 6 packers must have distinct walk sheet paths');
  assert.equal(sleeps.size, 6, 'all 6 packers must have distinct sleep pose paths');
  assert.equal(packs.size, 6, 'all 6 packers must have distinct pack-into-bag paths');
  assert.equal(Object.keys(PACKER_AVATARS).length, 6);
});

test('future packers (EMP-07+) gracefully fall back to apprentice portrait, walk sheet, sleep & pack pose', () => {
  const emp7 = getPackerAvatar('EMP-07', 6);
  const emp8 = getPackerAvatar('EMP-08', 7);
  const emp9 = getPackerAvatar('EMP-09', 8);
  const unknown = getPackerAvatar(null, -3);

  [emp7, emp8, emp9, unknown].forEach((avatar) => {
    assert.equal(avatar.isFallback, true);
    assert.equal(avatar.src, DEFAULT_AVATAR_SRC);
    assert.equal(avatar.sheetSrc, DEFAULT_SHEET_SRC);
    assert.equal(avatar.sleepSrc, DEFAULT_SLEEP_SRC);
    assert.equal(avatar.packSrc, DEFAULT_PACK_SRC);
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

  assert.equal(ALL_CHIBI_SLEEP_SRCS.length, 7);
  for (const sleepSrc of ALL_CHIBI_SLEEP_SRCS) {
    const filePath = path.join(PUBLIC_DIR, sleepSrc.replace(/^\/+/, ''));
    assert.ok(fs.existsSync(filePath), `Missing sleeping pose asset: ${filePath}`);
    const buf = fs.readFileSync(filePath);
    assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `Invalid PNG signature: ${sleepSrc}`);
    assert.equal(buf.readUInt32BE(16), CHIBI_SPRITE_METRICS.canvasSize, `${sleepSrc} width should be 256`);
    assert.equal(buf.readUInt32BE(20), CHIBI_SPRITE_METRICS.canvasSize, `${sleepSrc} height should be 256`);
    assert.equal(buf[25], 6, `${sleepSrc} must be RGBA (colorType 6)`);
  }

  assert.equal(ALL_CHIBI_PACK_SRCS.length, 7);
  for (const packSrc of ALL_CHIBI_PACK_SRCS) {
    const filePath = path.join(PUBLIC_DIR, packSrc.replace(/^\/+/, ''));
    assert.ok(fs.existsSync(filePath), `Missing pack-into-bag sheet asset: ${filePath}`);
    const buf = fs.readFileSync(filePath);
    assert.ok(buf.subarray(0, 8).equals(PNG_SIG), `Invalid PNG signature: ${packSrc}`);
    assert.equal(buf.readUInt32BE(16), 1024, `${packSrc} width should be 1024 (4 frames)`);
    assert.equal(buf.readUInt32BE(20), CHIBI_SPRITE_METRICS.canvasSize, `${packSrc} height should be 256`);
    assert.equal(buf[25], 6, `${packSrc} must be RGBA (colorType 6)`);
  }

  for (const legacyDir of ['emp-01', 'emp-02', 'emp-03', 'lack']) {
    const legacyPath = path.join(PUBLIC_DIR, 'characters', legacyDir);
    assert.equal(fs.existsSync(legacyPath), false, `Legacy pixel folder should be deleted: ${legacyDir}`);
  }
});

test('selectPackFrameIndex and computeRapidPackResetT drive F0->F3 pack sequence and F1->F3 rapid-scan loop', () => {
  assert.ok(PACK_ANIM_DURATION_MS >= 450 && PACK_ANIM_DURATION_MS <= 700);
  // packT counts down 1 -> 0 across 4 frames (F0 Hold -> F1 Open -> F2 Tuck -> F3 Pat & Smile)
  assert.equal(selectPackFrameIndex(1.0), 0);
  assert.equal(selectPackFrameIndex(0.80), 0);
  assert.equal(selectPackFrameIndex(0.74), 1);
  assert.equal(selectPackFrameIndex(0.55), 1);
  assert.equal(selectPackFrameIndex(0.45), 2);
  assert.equal(selectPackFrameIndex(0.26), 2);
  assert.equal(selectPackFrameIndex(0.20), 3);
  assert.equal(selectPackFrameIndex(0.01), 3);

  // Fresh pack starts at F0 (1.0); rapid repeat while already packing restarts smoothly at F1 (0.74)
  assert.equal(computeRapidPackResetT(0), 1);
  assert.equal(computeRapidPackResetT(0.4), 0.74);
  assert.equal(selectPackFrameIndex(computeRapidPackResetT(0.4)), 1);
});

test('isPackerSleeping enforces empty-picklist sleep, 3-min idle nap, and stays awake while walking/simulating/100% done', () => {
  const t0 = 10_000;
  // No picklist → everyone sleeps
  assert.equal(isPackerSleeping({ hasCatalog: false, simActive: false, walking: false, done: false, need: 0, lastActive: t0, now: t0 }), true);
  // Simulation active → always awake
  assert.equal(isPackerSleeping({ hasCatalog: false, simActive: true, walking: false, done: false, need: 10, lastActive: t0, now: t0 + SLEEP_IDLE_MS * 2 }), false);
  // Walking → always awake
  assert.equal(isPackerSleeping({ hasCatalog: true, simActive: false, walking: true, done: false, need: 10, lastActive: t0, now: t0 + SLEEP_IDLE_MS * 2 }), false);
  // Completed 100% → stands proudly with golden crown, does not sleep
  assert.equal(isPackerSleeping({ hasCatalog: true, simActive: false, walking: false, done: true, need: 10, lastActive: t0, now: t0 + SLEEP_IDLE_MS * 2 }), false);
  // Picklist exists, assigned 0 items → sleeps
  assert.equal(isPackerSleeping({ hasCatalog: true, simActive: false, walking: false, done: false, need: 0, lastActive: t0, now: t0 + 1000 }), true);
  // Picklist exists, active < 3 minutes → awake; >= 3 minutes → nods off
  assert.equal(isPackerSleeping({ hasCatalog: true, simActive: false, walking: false, done: false, need: 10, lastActive: t0, now: t0 + SLEEP_IDLE_MS - 1 }), false);
  assert.equal(isPackerSleeping({ hasCatalog: true, simActive: false, walking: false, done: false, need: 10, lastActive: t0, now: t0 + SLEEP_IDLE_MS }), true);

  // Seated sleeping rect lowers headTop below standing headTop so name pill hugs sleeping hat
  const standingRect = computeChibiSpriteRect(100, 200, 76, CHIBI_SPRITE_METRICS, { sleeping: false });
  const sleepingRect = computeChibiSpriteRect(100, 200, 76, CHIBI_SPRITE_METRICS, { sleeping: true });
  assert.ok(sleepingRect.headTop > standingRect.headTop, 'sleeping headTop should sit lower than standing headTop');
});

test('hasNewLiveScan detects real scan increments and ignores unchanged or cleared progress', () => {
  const empty = {};
  const box1At1 = { 'BOX-1': [{ sku: 'SKU-A', got: 1 }] };
  const box1At2 = { 'BOX-1': [{ sku: 'SKU-A', got: 2 }] };
  const box1PlusBox2 = { 'BOX-1': [{ sku: 'SKU-A', got: 2 }], 'BOX-2': [{ sku: 'SKU-B', got: 1 }] };

  assert.equal(hasNewLiveScan(empty, empty), false);
  assert.equal(hasNewLiveScan(empty, { 'BOX-1': [{ sku: 'SKU-A', got: 0 }] }), false);
  assert.equal(hasNewLiveScan(empty, box1At1), true);
  assert.equal(hasNewLiveScan(box1At1, box1At1), false);
  assert.equal(hasNewLiveScan(box1At1, box1At2), true);
  assert.equal(hasNewLiveScan(box1At2, box1PlusBox2), true);
  assert.equal(hasNewLiveScan(box1At2, empty), false);
});

test('createSimulationScenario and advanceSimulationState progress cleanly to 100% completion across indoor and outdoor zones', () => {
  const packers = [
    { code: 'EMP-01', name: 'มุก' },
    { code: 'EMP-02', name: 'แล็ค' },
    { code: 'EMP-03', name: 'พี' },
    { code: 'EMP-04', name: 'ตั๋ง' },
    { code: 'EMP-05', name: 'กิฟ' },
    { code: 'EMP-06', name: 'อาย' },
  ];
  let sim = createSimulationScenario(packers);
  assert.equal(sim.boxes.length, 6);
  assert.equal(sim.totalNeed, 60);
  assert.equal(sim.totalGot, 0);
  assert.equal(sim.completed, false);

  const allLocations = Object.values(sim.catalogByPacker).flat().map((it) => it.location);
  assert.ok(allLocations.includes('COOL'), 'simulation should include COOL outdoor zone');
  assert.ok(allLocations.some((loc) => /^[B-K]8/.test(loc)), 'simulation should include deep Bay 8 shelves for North Back-view walking');
  assert.ok(Object.values(sim.catalogByPacker).flat().every((it) => it.picklistRunId === SIM_RUN_ID));

  let steps = 0;
  let rngTick = 0;
  const deterministicRng = () => {
    rngTick = (rngTick + 1) % 7;
    return rngTick / 7;
  };
  while (!sim.completed && steps < 100) {
    const prevGot = sim.totalGot;
    sim = advanceSimulationState(sim, { burstPackers: 2, rng: deterministicRng });
    assert.ok(sim.totalGot > prevGot, 'each active simulation step must increase totalGot');
    steps++;
  }
  assert.equal(sim.completed, true);
  assert.equal(sim.totalGot, sim.totalNeed);
  // Once completed, further advances are a clean no-op
  assert.strictEqual(advanceSimulationState(sim), sim);
});

test('resolveDashboardBranchBanner resolves normal, mixed urgent, urgent-only, 100% done, unlabeled, empty and sim states', () => {
  // 1. Empty (no Picklist)
  const empty = resolveDashboardBranchBanner({ catalogMeta: null, catalogByPacker: {}, simActive: false, totalNeed: 0, totalGot: 0 });
  assert.equal(empty.mode, 'empty');
  assert.equal(empty.branchCode, null);
  assert.equal(empty.branchName, 'รอรอบเบิก');
  assert.equal(empty.metaText, '');
  assert.equal(empty.urgent, null);

  // 2. Simulation mode overrides real metadata
  const sim = resolveDashboardBranchBanner({
    catalogMeta: { branch: 'SRC', fileName: 'Picklist_SRC', fileDate: '20/12/2026' },
    catalogByPacker: { 'EMP-01': [{ sku: 'A', qty: 2 }] },
    simActive: true,
    totalNeed: 60,
    totalGot: 30,
  });
  assert.equal(sim.mode, 'sim');
  assert.equal(sim.branchCode, 'DEMO');
  assert.equal(sim.urgent, null);

  // 3. Normal Picklist_SRC
  const normal = resolveDashboardBranchBanner({
    catalogMeta: { branch: 'SRC', fileName: 'Picklist_SRC', fileDate: '20/12/2026' },
    catalogByPacker: { 'EMP-01': [{ sku: 'A', qty: 10 }] },
    simActive: false,
    totalNeed: 10,
    totalGot: 4,
  });
  assert.equal(normal.mode, 'normal');
  assert.equal(normal.branchCode, 'SRC');
  assert.equal(normal.branchName, 'สาขาชากค้อ');
  assert.equal(normal.metaText, 'Picklist_SRC · 20/12/2026');
  assert.equal(normal.urgent, null);

  // 4. Normal SRC + Urgent KKL paired
  const mixed = resolveDashboardBranchBanner({
    catalogMeta: {
      branch: 'SRC',
      fileName: 'Picklist_SRC',
      fileDate: '20/12/2026',
      urgent: { branch: 'KKL', fileName: 'Picklist_KKL_เบิกด่วน', fileDate: '20/12/2026' },
    },
    catalogByPacker: {
      'EMP-01': [{ sku: 'A', qty: 10 }],
      'EMP-02': [{ sku: 'B', qty: 5, urgent: true, branch: 'KKL' }],
    },
    simActive: false,
    totalNeed: 15,
    totalGot: 8,
  });
  assert.equal(mixed.mode, 'normal');
  assert.equal(mixed.branchCode, 'SRC');
  assert.equal(mixed.branchName, 'สาขาชากค้อ');
  assert.deepEqual(mixed.urgent, {
    code: 'KKL',
    name: 'สาขาเก้ากิโล',
    fileName: 'Picklist_KKL_เบิกด่วน',
    fileDate: '20/12/2026',
  });

  // 5. Urgent-only KKL (normal cleared) → promoted to main crest
  const urgentOnly = resolveDashboardBranchBanner({
    catalogMeta: { urgent: { branch: 'KKL', fileName: 'Picklist_KKL_เบิกด่วน', fileDate: '20/12/2026' } },
    catalogByPacker: { 'EMP-02': [{ sku: 'B', qty: 5, urgent: true, branch: 'KKL' }] },
    simActive: false,
    totalNeed: 5,
    totalGot: 2,
  });
  assert.equal(urgentOnly.mode, 'urgent_only');
  assert.equal(urgentOnly.branchCode, 'KKL');
  assert.equal(urgentOnly.branchName, 'สาขาเก้ากิโล');
  assert.equal(urgentOnly.urgent, null);

  // 6. 100% Complete SSS
  const done = resolveDashboardBranchBanner({
    catalogMeta: { branch: 'SSS', fileName: 'Picklist_SSS', fileDate: '20/12/2026' },
    catalogByPacker: { 'EMP-01': [{ sku: 'A', qty: 10 }] },
    simActive: false,
    totalNeed: 10,
    totalGot: 10,
  });
  assert.equal(done.mode, 'done');
  assert.equal(done.branchCode, 'SSS');
  assert.equal(done.branchName, 'สาขาสวนเสือศรีราชา');

  // 7. Normal file uploaded without branch suffix
  const unlabeled = resolveDashboardBranchBanner({
    catalogMeta: { branch: null, fileName: 'Picklist', fileDate: '20/12/2026' },
    catalogByPacker: { 'EMP-01': [{ sku: 'A', qty: 5 }] },
    simActive: false,
    totalNeed: 5,
    totalGot: 1,
  });
  assert.equal(unlabeled.mode, 'unlabeled');
  assert.equal(unlabeled.branchCode, null);
  assert.equal(unlabeled.branchName, 'ไม่ระบุรหัสสาขา');
});

test('Gift (EMP-05) computer desk sprite sheet (2048x256, 8 frames) and empty desk prop (256x256) are valid RGBA PNGs', () => {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(DESK_WORKER_CODE, 'EMP-05');
  assert.equal(ALL_CHIBI_DESK_SRCS.length, 2);

  const gift = getPackerAvatar('EMP-05', 4);
  assert.equal(gift.deskSrc, '/characters/chibi/desk/emp-05.png');
  for (const code of ['EMP-01', 'EMP-02', 'EMP-03', 'EMP-04', 'EMP-06', 'EMP-07']) {
    assert.equal(getPackerAvatar(code, 0).deskSrc, null, `${code} should not have a desk sprite`);
  }

  const giftDeskPath = path.join(PUBLIC_DIR, gift.deskSrc.replace(/^\/+/, ''));
  assert.ok(fs.existsSync(giftDeskPath), `Missing Gift desk sheet: ${giftDeskPath}`);
  const giftBuf = fs.readFileSync(giftDeskPath);
  assert.ok(giftBuf.subarray(0, 8).equals(PNG_SIG));
  assert.equal(giftBuf.readUInt32BE(16), 2048, 'emp-05 desk sheet width should be 2048 (8 typing frames)');
  assert.equal(giftBuf.readUInt32BE(20), 256, 'emp-05 desk sheet height should be 256');
  assert.equal(giftBuf[25], 6, 'emp-05 desk sheet must be RGBA');

  const emptyDeskPath = path.join(PUBLIC_DIR, DESK_EMPTY_SRC.replace(/^\/+/, ''));
  assert.ok(fs.existsSync(emptyDeskPath), `Missing empty desk prop: ${emptyDeskPath}`);
  const emptyBuf = fs.readFileSync(emptyDeskPath);
  assert.ok(emptyBuf.subarray(0, 8).equals(PNG_SIG));
  assert.equal(emptyBuf.readUInt32BE(16), 256, 'desk-empty width should be 256');
  assert.equal(emptyBuf.readUInt32BE(20), 256, 'desk-empty height should be 256');
  assert.equal(emptyBuf[25], 6, 'desk-empty must be RGBA');
});

test('isPackerAtDesk keeps Gift at computer by default, walks only during active pick scans, and never sleeps', () => {
  const t0 = 10_000;
  // Desk worker NEVER sleeps even without Picklist, with need=0, or after 3-min idle
  assert.equal(isPackerSleeping({ hasDesk: true, hasCatalog: false, simActive: false, walking: false, done: false, need: 0, lastActive: t0, now: t0 }), false);
  assert.equal(isPackerSleeping({ hasDesk: true, hasCatalog: true, simActive: false, walking: false, done: false, need: 0, lastActive: t0, now: t0 }), false);
  assert.equal(isPackerSleeping({ hasDesk: true, hasCatalog: true, simActive: false, walking: false, done: false, need: 10, lastActive: t0, now: t0 + SLEEP_IDLE_MS * 2 }), false);

  // Non-desk packer is never at desk
  assert.equal(isPackerAtDesk({ hasDesk: false, hasCatalog: false, walking: false }), false);
  // Walking overrides desk pose
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: false, walking: true }), false);
  // No picklist (รอรอบเบิก) → sits at computer desk
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: false, simActive: false, walking: false, done: false, need: 0, targetZone: null, lastActive: t0, now: t0 }), true);
  // Picklist loaded, need === 0 → stays at computer desk
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: true, simActive: false, walking: false, done: false, need: 0, targetZone: null, lastActive: t0, now: t0 }), true);
  // Picklist loaded, need > 0, before first scan (targetZone === null) → stays at computer desk by default
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: true, simActive: false, walking: false, done: false, need: 10, targetZone: null, lastActive: t0, now: t0 + 1000 }), true);
  // Active picking after scan (targetZone set, < 3 min idle) → leaves desk to pick
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: true, simActive: false, walking: false, done: false, need: 10, targetZone: 'J', lastActive: t0, now: t0 + SLEEP_IDLE_MS - 1 }), false);
  // Idle >= 3 min during live round → returns to computer desk instead of sleeping
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: true, simActive: false, walking: false, done: false, need: 10, targetZone: 'J', lastActive: t0, now: t0 + SLEEP_IDLE_MS }), true);
  // Simulation mode: starts at desk until first simulated scan, then picks
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: true, simActive: true, walking: false, done: false, need: 10, targetZone: null, lastActive: t0, now: t0 }), true);
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: true, simActive: true, walking: false, done: false, need: 10, targetZone: 'J', lastActive: t0, now: t0 + SLEEP_IDLE_MS * 2 }), false);
  // 100% done: celebrates at shelf if she just finished picking (targetZone set); sits at desk with crown if already done on load (!targetZone)
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: true, simActive: false, walking: false, done: true, need: 10, targetZone: 'D', lastActive: t0, now: t0 + SLEEP_IDLE_MS * 2 }), false);
  assert.equal(isPackerAtDesk({ hasDesk: true, hasCatalog: true, simActive: false, walking: false, done: true, need: 10, targetZone: null, lastActive: t0, now: t0 }), true);

  // Typing frame alternates smoothly for default 2-frame and rapid 8-frame desk sheets
  assert.equal(selectDeskTypingFrame(0), 0);
  assert.equal(selectDeskTypingFrame(DESK_TYPING_INTERVAL_MS - 1), 0);
  assert.equal(selectDeskTypingFrame(DESK_TYPING_INTERVAL_MS), 1);
  assert.equal(selectDeskTypingFrame(DESK_TYPING_INTERVAL_MS * 2), 0);
  for (let f = 0; f < 8; f++) {
    assert.equal(selectDeskTypingFrame(DESK_TYPING_INTERVAL_MS * f, { cols: 8 }), f);
  }
  assert.equal(selectDeskTypingFrame(DESK_TYPING_INTERVAL_MS * 8, { cols: 8 }), 0);

  // Desk rect uses deskTopPadRatio
  const deskRect = computeChibiSpriteRect(320, 273, CHIBI_SPRITE_METRICS.deskDrawSize, CHIBI_SPRITE_METRICS, { atDesk: true });
  assert.ok(deskRect.headTop < 273 && deskRect.headTop > deskRect.drawY);
});

test('computeMainAisleHomeSlots spaces non-desk sleepers cleanly around Gift D-E desk with zero overlap', () => {
  const packers = [
    { code: 'EMP-01', deskSrc: null },
    { code: 'EMP-02', deskSrc: null },
    { code: 'EMP-03', deskSrc: null },
    { code: 'EMP-04', deskSrc: null },
    { code: 'EMP-05', deskSrc: '/characters/chibi/desk/emp-05.png' },
    { code: 'EMP-06', deskSrc: null },
  ];
  const deskX = 319;
  const clearance = 74;
  const slots = computeMainAisleHomeSlots(packers, { minX: 60, maxX: 840, deskX, deskClearance: clearance });
  assert.equal(slots.length, 6);
  assert.equal(slots[4], deskX, 'desk worker home slot should align to deskX');

  const otherSlots = slots.filter((_, idx) => idx !== 4).sort((a, b) => a - b);
  for (const sx of otherSlots) {
    assert.ok(Math.abs(sx - deskX) >= clearance, `sleeper at x=${sx} overlaps desk clearance [${deskX - clearance}, ${deskX + clearance}]`);
  }
  for (let i = 1; i < otherSlots.length; i++) {
    assert.ok(otherSlots[i] - otherSlots[i - 1] >= 80, `adjacent sleepers too close: ${otherSlots[i - 1]} and ${otherSlots[i]}`);
  }
});

test('hasActivePicklistForBranch and scopeDashboardDataForBranch strictly isolate SRC, KKL, SSS across normal and Picklist_เบิกด่วน_XXX runs', () => {
  const normalRun = 'normal:100';
  const urgentRun = 'urgent:200';

  // Scenario: Warehouse is packing Picklist_KKL (normal) + Picklist_เบิกด่วน_SRC (urgent) simultaneously
  const catalogByPacker = {
    'EMP-01': [{ sku: 'K-1', location: 'B22', qty: 4, picklistRunId: normalRun }],
    'EMP-02': [{ sku: 'K-2', location: 'D41', qty: 6, picklistRunId: normalRun }],
    'EMP-06': [{ sku: 'S-URG-1', location: 'A11', qty: 3, urgent: true, branch: 'SRC', picklistRunId: urgentRun }],
  };
  const catalogMeta = {
    branch: 'KKL',
    fileName: 'Picklist_KKL',
    fileDate: '20/12/2026',
    picklistRunId: normalRun,
    urgent: {
      branch: 'SRC',
      fileName: 'Picklist_เบิกด่วน_SRC',
      fileDate: '20/12/2026',
      picklistRunId: urgentRun,
    },
  };
  const boxes = [
    { id: 'BX-KKL-1', status: 'closed', branch: 'KKL', packer: { code: 'EMP-01' }, picklistRunId: normalRun },
    { id: 'BX-KKL-OPEN', status: 'open', branch: 'KKL', packer: { code: 'EMP-02' }, picklistRunId: normalRun },
    { id: 'BX-SRC-OPEN', status: 'open', branch: 'SRC', packer: { code: 'EMP-06' }, picklistRunId: urgentRun },
  ];
  const itemsByBox = {
    'BX-KKL-1': [{ sku: 'K-1', qty: 4, picklistRunId: normalRun }],
  };
  const scanProgress = {
    'BX-KKL-OPEN': [{ sku: 'K-2', got: 2, need: 6, picklistRunId: normalRun }],
    'BX-SRC-OPEN': [{ sku: 'S-URG-1', got: 1, need: 3, picklistRunId: urgentRun }],
  };

  // Quota gate helper: KKL and SRC have active items; SSS has none (0 progress reads!)
  assert.equal(hasActivePicklistForBranch({ branchCode: 'KKL', catalogByPacker, catalogMeta }), true);
  assert.equal(hasActivePicklistForBranch({ branchCode: 'SRC', catalogByPacker, catalogMeta }), true);
  assert.equal(hasActivePicklistForBranch({ branchCode: 'SSS', catalogByPacker, catalogMeta }), false);

  // 1) SRC view: sees ONLY Picklist_เบิกด่วน_SRC, ZERO KKL items/boxes/progress
  const srcView = scopeDashboardDataForBranch({ branchCode: 'SRC', catalogByPacker, catalogMeta, boxes, itemsByBox, scanProgress });
  assert.equal(srcView.hasMatchingCatalog, true);
  assert.equal(srcView.catalogByPacker['EMP-01'].length, 0);
  assert.equal(srcView.catalogByPacker['EMP-02'].length, 0);
  assert.equal(srcView.catalogByPacker['EMP-06'].length, 1);
  assert.deepEqual(srcView.boxes.map((b) => b.id), ['BX-SRC-OPEN']);
  assert.deepEqual(Object.keys(srcView.itemsByBox), []);
  assert.deepEqual(Object.keys(srcView.scanProgress), ['BX-SRC-OPEN']);
  const srcBanner = resolveDashboardBranchBanner({
    catalogMeta: srcView.catalogMeta,
    catalogByPacker: srcView.catalogByPacker,
    totalNeed: 3,
    totalGot: 1,
  });
  assert.equal(srcBanner.mode, 'urgent_only');
  assert.equal(srcBanner.branchCode, 'SRC');
  assert.equal(srcBanner.branchName, 'สาขาชากค้อ');
  assert.equal(srcBanner.metaText, 'Picklist_เบิกด่วน_SRC · 20/12/2026');
  assert.equal(srcBanner.urgent, null);

  // 2) KKL view: sees ONLY Picklist_KKL normal, ZERO SRC urgent items/boxes/progress/badge
  const kklView = scopeDashboardDataForBranch({ branchCode: 'KKL', catalogByPacker, catalogMeta, boxes, itemsByBox, scanProgress });
  assert.equal(kklView.hasMatchingCatalog, true);
  assert.equal(kklView.catalogByPacker['EMP-01'].length, 1);
  assert.equal(kklView.catalogByPacker['EMP-02'].length, 1);
  assert.equal(kklView.catalogByPacker['EMP-06'].length, 0);
  assert.deepEqual(kklView.boxes.map((b) => b.id), ['BX-KKL-1', 'BX-KKL-OPEN']);
  assert.deepEqual(Object.keys(kklView.itemsByBox), ['BX-KKL-1']);
  assert.deepEqual(Object.keys(kklView.scanProgress), ['BX-KKL-OPEN']);
  const kklBanner = resolveDashboardBranchBanner({
    catalogMeta: kklView.catalogMeta,
    catalogByPacker: kklView.catalogByPacker,
    totalNeed: 10,
    totalGot: 6,
  });
  assert.equal(kklBanner.mode, 'normal');
  assert.equal(kklBanner.branchCode, 'KKL');
  assert.equal(kklBanner.urgent, null);

  // 3) SSS view: 100% isolated empty state (รอรอบเบิก)
  const sssView = scopeDashboardDataForBranch({ branchCode: 'SSS', catalogByPacker, catalogMeta, boxes, itemsByBox, scanProgress });
  assert.equal(sssView.hasMatchingCatalog, false);
  assert.equal(sssView.catalogMeta, null);
  assert.deepEqual(sssView.boxes, []);
  assert.deepEqual(sssView.itemsByBox, {});
  assert.deepEqual(sssView.scanProgress, {});
  const sssBanner = resolveDashboardBranchBanner({
    catalogMeta: sssView.catalogMeta,
    catalogByPacker: sssView.catalogByPacker,
    totalNeed: 0,
    totalGot: 0,
  });
  assert.equal(sssBanner.mode, 'empty');
  assert.equal(sssBanner.branchName, 'รอรอบเบิก');

  // 4) Warehouse view (branchCode: null): sees EVERYTHING unchanged
  const whView = scopeDashboardDataForBranch({ branchCode: null, catalogByPacker, catalogMeta, boxes, itemsByBox, scanProgress });
  assert.equal(whView.hasMatchingCatalog, true);
  assert.equal(whView.boxes.length, 3);
  const whBanner = resolveDashboardBranchBanner({
    catalogMeta: whView.catalogMeta,
    catalogByPacker: whView.catalogByPacker,
    totalNeed: 13,
    totalGot: 7,
  });
  assert.equal(whBanner.branchCode, 'KKL');
  assert.equal(whBanner.urgent?.code, 'SRC');

  // 5) Same branch has BOTH normal Picklist_SRC and urgent Picklist_เบิกด่วน_SRC
  const sameBranchMeta = {
    branch: 'SRC',
    fileName: 'Picklist_SRC',
    fileDate: '20/12/2026',
    picklistRunId: normalRun,
    urgent: {
      branch: 'SRC',
      fileName: 'Picklist_เบิกด่วน_SRC',
      fileDate: '20/12/2026',
      picklistRunId: urgentRun,
    },
  };
  const srcBoth = scopeDashboardDataForBranch({
    branchCode: 'SRC',
    catalogByPacker,
    catalogMeta: sameBranchMeta,
    boxes,
    itemsByBox,
    scanProgress,
  });
  const srcBothBanner = resolveDashboardBranchBanner({
    catalogMeta: srcBoth.catalogMeta,
    catalogByPacker: srcBoth.catalogByPacker,
    totalNeed: 13,
    totalGot: 1,
  });
  assert.equal(srcBothBanner.mode, 'normal');
  assert.equal(srcBothBanner.branchCode, 'SRC');
  assert.equal(srcBothBanner.urgent?.code, 'SRC');
});

test('computeWarehouseSceneMetrics scales Chibi detail smoothly across desktop widths while preserving desk/aisle clearance', () => {
  const narrow = computeWarehouseSceneMetrics(960);
  const medium = computeWarehouseSceneMetrics(1200);
  const wide = computeWarehouseSceneMetrics(1520);

  assert.ok(narrow.drawSize >= 95 && narrow.drawSize < medium.drawSize);
  assert.ok(medium.drawSize >= 110 && medium.drawSize < wide.drawSize);
  assert.equal(wide.drawSize, 128);
  assert.ok(wide.deskDrawSize > wide.drawSize);
  assert.ok(narrow.canvasHeight < medium.canvasHeight && medium.canvasHeight < wide.canvasHeight);

  // At every width, Gift's name pill top edge must sit strictly below mainAisleY (walking staff feet)
  // and Bay 8 / outdoor COOL sprites must fit comfortably inside the canvas
  [narrow, medium, wide].forEach((m) => {
    const mainAisleY = m.aisleTop + Math.round(m.drawSize * 0.24);
    const deskY = m.roomBottom - Math.round(m.drawSize * 0.16);
    const deskRect = computeChibiSpriteRect(0, deskY, m.deskDrawSize, CHIBI_SPRITE_METRICS, { atDesk: true });
    const giftPillTop = deskRect.headTop - 10 - 10; // desiredPillY = headTop - 10, half pillH = 10
    assert.ok(
      giftPillTop > mainAisleY,
      `Gift pill top (${giftPillTop.toFixed(1)}) must remain below mainAisleY (${mainAisleY}) at drawSize=${m.drawSize}`
    );

    const oy = m.roomBottom + 20;
    const outdoorStandY = oy + m.outdoorH * 0.88;
    const outdoorRect = computeChibiSpriteRect(0, outdoorStandY, m.drawSize, CHIBI_SPRITE_METRICS);
    assert.ok(
      outdoorRect.headTop - 20 > oy + 21,
      `Outdoor sprite pill top must sit below zone badge at drawSize=${m.drawSize}`
    );
  });
});

test('summarizeDailyCompletedBoxes counts today finished boxes across statuses, computes last closed time, isolates branches, and supports simulation', () => {
  const todayRef = new Date(2026, 11, 22, 15, 0, 0).getTime(); // 22 Dec 2026 15:00 local
  const today0915 = new Date(2026, 11, 22, 9, 15, 0).getTime();
  const today1140 = new Date(2026, 11, 22, 11, 40, 0).getTime();
  const today1432 = new Date(2026, 11, 22, 14, 32, 0).getTime();
  const yesterday2350 = new Date(2026, 11, 21, 23, 50, 0).getTime();
  const today0005 = new Date(2026, 11, 22, 0, 5, 0).getTime();

  assert.equal(formatThaiShortDate(todayRef), '22 ธ.ค. 2569');
  assert.equal(formatThaiTimeLabel(today1432), '14:32 น.');
  assert.equal(formatThaiTimeLabel(null), '—');

  const boxes = [
    // Today finished across 3 statuses & 3 branches
    { id: 'BX-2212-0001', status: 'received', branch: 'SRC', createdAt: today0915 - 600_000, closedAt: today0915 },
    { id: 'BX-2212-0002', status: 'exported', branch: 'KKL', createdAt: today1140 - 600_000, closedAt: today1140 },
    { id: 'BX-2212-0003', status: 'closed', branch: 'SRC', createdAt: today1432 - 600_000, closedAt: today1432 },
    // Created yesterday night, closed past midnight today -> belongs to today!
    { id: 'BX-2112-0099', status: 'closed', branch: 'SSS', createdAt: yesterday2350, closedAt: today0005 },
    // Closed yesterday -> excluded from today's tally
    { id: 'BX-2112-0088', status: 'received', branch: 'SRC', createdAt: yesterday2350 - 3_600_000, closedAt: yesterday2350 },
    // Still open/packing today -> not counted as finished, tracked in openCount
    { id: 'BX-2212-0004', status: 'open', branch: 'SRC', createdAt: today1432 + 120_000 },
    { id: 'BX-2212-0005', status: 'packing', branch: 'KKL', createdAt: today1432 + 180_000 },
    // Unlabeled branch box (warehouse sees it, branch view excludes it)
    { id: 'BX-2212-0006', status: 'closed', branch: null, createdAt: today0915, closedAt: today0915 + 60_000 },
  ];

  // 1) Warehouse view: sees all 5 finished boxes today (SRC x2 + KKL + SSS + unlabeled) & latest close time 14:32
  const wh = summarizeDailyCompletedBoxes({ boxes, branchCode: null, now: todayRef });
  assert.equal(wh.count, 5);
  assert.equal(wh.openCount, 2);
  assert.equal(wh.lastClosedAt, today1432);
  assert.equal(wh.lastClosedTimeText, '14:32 น.');
  assert.equal(wh.dateText, '22 ธ.ค. 2569');

  // 2) Branch SRC view: strictly isolated to SRC only (2 finished today, 1 open, latest 14:32)
  const src = summarizeDailyCompletedBoxes({ boxes, branchCode: 'SRC', now: todayRef });
  assert.equal(src.count, 2);
  assert.equal(src.openCount, 1);
  assert.equal(src.lastClosedAt, today1432);
  assert.equal(src.lastClosedTimeText, '14:32 น.');

  // 3) Branch KKL view: strictly isolated to KKL (1 finished at 11:40, 1 open)
  const kkl = summarizeDailyCompletedBoxes({ boxes, branchCode: 'KKL', now: todayRef });
  assert.equal(kkl.count, 1);
  assert.equal(kkl.openCount, 1);
  assert.equal(kkl.lastClosedAt, today1140);
  assert.equal(kkl.lastClosedTimeText, '11:40 น.');

  // 4) Legacy fallback without closedAt/createdAt (matched by BX-DDMM- prefix + highest HH:mm updated string)
  const legacyBoxes = [
    { id: 'BX-2212-0001', status: 'closed', branch: 'SRC', updated: '09:10' },
    { id: 'BX-2212-0002', status: 'exported', branch: 'SRC', updated: '13:45' },
    { id: 'BX-2112-0001', status: 'closed', branch: 'SRC', updated: '18:00' }, // yesterday prefix -> ignored
  ];
  const legacy = summarizeDailyCompletedBoxes({ boxes: legacyBoxes, branchCode: null, now: todayRef });
  assert.equal(legacy.count, 2);
  assert.equal(legacy.lastClosedAt, null);
  assert.equal(legacy.lastClosedTimeText, '13:45 น.');

  // 5) Empty day
  const empty = summarizeDailyCompletedBoxes({ boxes: [], branchCode: null, now: todayRef });
  assert.equal(empty.count, 0);
  assert.equal(empty.openCount, 0);
  assert.equal(empty.lastClosedAt, null);
  assert.equal(empty.lastClosedTimeText, '—');

  // 6) Simulation mode tracks simulated finished boxes & latest completion timestamp
  const packers = [
    { code: 'EMP-01', name: 'มุก' },
    { code: 'EMP-02', name: 'แล็ค' },
  ];
  let sim = createSimulationScenario(packers);
  const simStart = summarizeDailyCompletedBoxes({
    boxes: sim.boxes,
    simActive: true,
    simScanProgress: sim.scanProgress,
    simCompletedBoxTimes: sim.completedBoxTimes,
    now: todayRef,
  });
  assert.equal(simStart.count, 0);
  assert.equal(simStart.openCount, 2);
  assert.equal(simStart.lastClosedTimeText, '—');

  let stepNow = today1432;
  while (!sim.completed) {
    stepNow += 60_000;
    sim = advanceSimulationState(sim, { burstPackers: 2, rng: () => 0.1, now: stepNow });
  }
  const simDone = summarizeDailyCompletedBoxes({
    boxes: sim.boxes,
    simActive: true,
    simScanProgress: sim.scanProgress,
    simCompletedBoxTimes: sim.completedBoxTimes,
    now: todayRef,
  });
  assert.equal(simDone.count, 2);
  assert.equal(simDone.openCount, 0);
  assert.equal(simDone.lastClosedAt, stepNow);
  assert.equal(simDone.lastClosedTimeText, formatThaiTimeLabel(stepNow));
});

test('computeCrateStackLayout renders exact real box count stacked 5 per row without clipping or capping', () => {
  assert.equal(CRATES_PER_ROW, 5);

  const zero = computeCrateStackLayout(0);
  assert.equal(zero.total, 0);
  assert.equal(zero.rowCount, 0);
  assert.deepEqual(zero.crates, []);

  // 1..5 crates stay on row 0, 6th crate starts row 1 col 0 above crate 0
  const six = computeCrateStackLayout(6);
  assert.equal(six.total, 6);
  assert.equal(six.rowCount, 2);
  assert.equal(six.crates.length, 6);
  assert.deepEqual(six.crates.map((c) => [c.row, c.col]), [
    [0, 0], [0, 1], [0, 2], [0, 3], [0, 4],
    [1, 0],
  ]);
  assert.equal(six.crates[5].x, six.crates[0].x, 'row 1 col 0 must align squarely over row 0 col 0');
  assert.ok(six.crates[5].y + six.crates[5].h < six.crates[0].y, 'row 1 must sit above row 0 without overlap');

  // 24 crates = 4 full rows of 5 + top row of 4 (all 24 rendered, no 15-box cap)
  const twentyFour = computeCrateStackLayout(24);
  assert.equal(twentyFour.crates.length, 24);
  assert.equal(twentyFour.rowCount, 5);
  assert.equal(twentyFour.crates.filter((c) => c.row === 4).length, 4);
  assert.ok(twentyFour.crates.every((c) => c.y >= 0 && c.x >= 0 && c.x + c.w <= twentyFour.viewBoxW));

  // 42 crates = 9 rows (8 full + 2 on top); viewBox expands vertically while displayH stays bounded cleanly
  const fortyTwo = computeCrateStackLayout(42);
  assert.equal(fortyTwo.crates.length, 42);
  assert.equal(fortyTwo.rowCount, 9);
  assert.equal(fortyTwo.crates.filter((c) => c.row === 8).length, 2);
  assert.ok(fortyTwo.viewBoxH > fortyTwo.displayH);
  assert.equal(fortyTwo.displayH, 150);
  assert.ok(fortyTwo.crates.every((c) => c.y >= 0 && c.y + c.h <= fortyTwo.viewBoxH));
});
