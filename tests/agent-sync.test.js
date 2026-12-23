import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AGENT_SYNC_COOLDOWN_MS,
  AGENT_UNRESPONSIVE_MS,
  computeCooldownRemainingSec,
  deriveAgentSyncState,
  formatElapsedDuration,
  shouldSubscribeToAgentSync,
} from '../src/agentSyncHelpers.js';
import { parseR14102Rows } from '../src/r14QrHelpers.js';
import { collectLotSettledBoxIds as webCollectLotSettledBoxIds, computeCatalogByPacker as webComputeCatalogByPacker } from '../src/warehouseHelpers.js';
import { catalogSig } from '../src/units.js';
import {
  applyBarcodeMapToCatalog,
  collectLotSettledBoxIds as agentCollectLotSettledBoxIds,
  computeCatalogByPacker as agentComputeCatalogByPacker,
  transformR14102Rows,
} from '../agent/transforms.mjs';

test('agentSync listener subscribes only on Desktop warehouse Picklist tab (quota guard)', () => {
  assert.equal(shouldSubscribeToAgentSync({ isAndroid: false, role: 'warehouse', tab: 'list' }), true);
  assert.equal(shouldSubscribeToAgentSync({ isAndroid: false, role: 'warehouse', tab: 'flow' }), false);
  assert.equal(shouldSubscribeToAgentSync({ isAndroid: false, role: 'warehouse', tab: 'scan' }), false);
  assert.equal(shouldSubscribeToAgentSync({ isAndroid: false, role: 'warehouse', tab: 'closed' }), false);
  assert.equal(shouldSubscribeToAgentSync({ isAndroid: false, role: 'warehouse', tab: 'qr' }), false);
  assert.equal(shouldSubscribeToAgentSync({ isAndroid: false, role: 'branch', tab: 'list' }), false);
  assert.equal(shouldSubscribeToAgentSync({ isAndroid: true, role: 'warehouse', tab: 'list' }), false);
});

test('deriveAgentSyncState tracks waiting, running step, unresponsive timeout, cooldown, and errors', () => {
  const baseNow = 1_765_000_000_000;
  assert.equal(AGENT_UNRESPONSIVE_MS, 120_000);

  // 1) Waiting right after sending request
  const waiting = deriveAgentSyncState({
    syncDoc: { requestId: 'req-1', target: 'all', status: 'idle', lastHandledRequestId: 'req-0', refreshRequestedAt: baseNow - 2000 },
    pendingRequest: { requestId: 'req-1', target: 'all', sentAtMs: baseNow - 2000 },
    nowMs: baseNow,
    metas: {},
    counts: {},
  });
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.unresponsive, false);
  assert.equal(waiting.busy, true);
  assert.equal(waiting.cooldownSec, 13);

  // 1b) Still waiting at 75s (within 120s slow-4G fallback-poll window)
  const slowWaiting = deriveAgentSyncState({
    syncDoc: { requestId: 'req-1', target: 'all', status: 'idle', lastHandledRequestId: 'req-0', refreshRequestedAt: baseNow - 75_000 },
    pendingRequest: { requestId: 'req-1', target: 'all', sentAtMs: baseNow - 75_000 },
    nowMs: baseNow,
    metas: {},
    counts: {},
  });
  assert.equal(slowWaiting.waiting, true);
  assert.equal(slowWaiting.unresponsive, false);

  // 2) Unresponsive after > 120s without pickup
  const unresponsive = deriveAgentSyncState({
    syncDoc: { requestId: 'req-1', target: 'all', status: 'idle', lastHandledRequestId: 'req-0', refreshRequestedAt: baseNow - AGENT_UNRESPONSIVE_MS - 1000 },
    pendingRequest: { requestId: 'req-1', target: 'all', sentAtMs: baseNow - AGENT_UNRESPONSIVE_MS - 1000 },
    nowMs: baseNow,
    metas: {},
    counts: {},
  });
  assert.equal(unresponsive.unresponsive, true);
  assert.equal(unresponsive.busy, false);
  assert.equal(unresponsive.cooldownSec, 0);

  // 3) Running with active step and elapsed duration
  const running = deriveAgentSyncState({
    syncDoc: {
      requestId: 'req-1',
      activeRequestId: 'req-1',
      activeTarget: 'all',
      activeStep: 'r14102',
      status: 'running',
      startedAt: baseNow - 75_000,
      refreshRequestedAt: baseNow - 80_000,
    },
    pendingRequest: { requestId: 'req-1', target: 'all', sentAtMs: baseNow - 80_000 },
    nowMs: baseNow,
    metas: { r14102: { source: 'agent', fileDate: '7/12/2026', settledBoxIds: ['BX-1', 'BX-2'] } },
    counts: { r14102: 42 },
  });
  assert.equal(running.running, true);
  assert.equal(running.datasets.r14102.isActive, true);
  assert.equal(running.datasets.r14102.settledBoxCount, 2);
  assert.match(running.activeStepLabel, /R14\.102/);
  assert.equal(running.runningElapsedText, '1 นาที 15 วิ');
  assert.equal(formatElapsedDuration(45_000), '45 วิ');
  assert.equal(formatElapsedDuration(120_000), '2 นาที');

  // 4) Cooldown math
  assert.equal(computeCooldownRemainingSec(baseNow - 14_500, baseNow, AGENT_SYNC_COOLDOWN_MS), 1);
  assert.equal(computeCooldownRemainingSec(baseNow - 15_000, baseNow, AGENT_SYNC_COOLDOWN_MS), 0);
});

test('Agent transformR14102Rows matches web parseR14102Rows exactly on Warehouse data', () => {
  const factorMap = { '500704__ซอง': 1, '200066__หลอด': 1, '800412__ขวด': 1 };
  const sampleObjects = [
    {
      TRANDATE: '2026-12-07 13:24:51',
      CF_EXPIREDATE_TEXT: '27/02/2027',
      CF_TRANDATE: '07/12/2026',
      CF_WAREHOUSE_NAME: 'Warehouse',
      CF_ITEMID: '500704',
      CF_ITEMNAME: 'GOSHU Zinc 30 Days',
      CF_LOTNO: '28082024',
      CF_UNITNAME: 'ซอง',
      CF_QUANTITY: '12.0000',
    },
    {
      TRANDATE: '2026-12-07 10:17:39',
      CF_EXPIREDATE_TEXT: '14/02/2028',
      CF_TRANDATE: '07/12/2026',
      CF_WAREHOUSE_NAME: 'Warehouse',
      CF_ITEMID: '800412',
      CF_ITEMNAME: 'OZP Mouth Spray',
      CF_LOTNO: 'B50OC002.LP01',
      CF_UNITNAME: 'ขวด',
      CF_QUANTITY: '-24.0000',
    },
    {
      TRANDATE: '2026-12-01 09:00:00',
      CF_EXPIREDATE_TEXT: '01/01/2027',
      CF_TRANDATE: '01/12/2026',
      CF_WAREHOUSE_NAME: 'Warehouse',
      CF_ITEMID: '200066',
      CF_ITEMNAME: 'Bonjela',
      CF_LOTNO: 'AHZ028',
      CF_UNITNAME: 'หลอด',
      CF_QUANTITY: '10.0000',
    },
    {
      TRANDATE: '2026-12-07 09:40:38',
      CF_EXPIREDATE_TEXT: '31/12/9999',
      CF_TRANDATE: '07/12/2026',
      CF_WAREHOUSE_NAME: 'Warehouse',
      CF_ITEMID: '200066',
      CF_ITEMNAME: 'Bonjela 12x15 g',
      CF_LOTNO: 'AHZ028',
      CF_UNITNAME: 'หลอด',
      CF_QUANTITY: '14.0000',
    },
  ];

  const headers = [
    'TRANDATE',
    'CF_EXPIREDATE_TEXT',
    'CF_TRANDATE',
    'CF_WAREHOUSE_NAME',
    'CF_ITEMID',
    'CF_ITEMNAME',
    'CF_LOTNO',
    'CF_UNITNAME',
    'CF_QUANTITY',
  ];
  const sheetRows = [
    headers,
    ...sampleObjects.map(o => headers.map(h => o[h])),
  ];

  const webSnap = parseR14102Rows(sheetRows, factorMap);
  const agentSnap = transformR14102Rows(sampleObjects, factorMap);

  assert.deepEqual(agentSnap.lotMap, webSnap.lotMap);
  assert.deepEqual(agentSnap.qrProducts, webSnap.qrProducts);
  assert.deepEqual(agentSnap.counts, webSnap.counts);
  assert.deepEqual(agentSnap.warnings, webSnap.warnings);
});

test('Agent settledBoxIds, catalogByPacker, and barcode merge maintain exact parity and never change catalogSig', () => {
  const boxes = [
    { id: 'BX-1', status: 'open' },
    { id: 'BX-2', status: 'closed', textExported: false },
    { id: 'BX-3', status: 'closed', textExported: true },
    { id: 'BX-4', status: 'exported' },
    { id: 'BX-5', status: 'received' },
  ];
  assert.deepEqual(agentCollectLotSettledBoxIds(boxes), webCollectLotSettledBoxIds(boxes));

  const catalog = [
    { sku: '100699', unit: 'กล่อง', qty: 2, location: 'A-01', barcode: '111', picklistRunId: 'N-1' },
    { sku: '500704', unit: 'ซอง', qty: 5, location: 'B-02', barcode: '', picklistRunId: 'U-1', urgent: true, branch: 'KKL' },
    { sku: '700583', unit: 'กล่อง', qty: 1, location: '', barcode: '', picklistRunId: 'N-1' },
    { sku: '700584', unit: 'กล่อง', qty: 1, location: 'DELETE', barcode: '', picklistRunId: 'N-1' },
    { sku: '700585', unit: 'กล่อง', qty: 1, location: 'กล่อง', barcode: '', picklistRunId: 'N-1' },
  ];
  const assignments = { 'EMP-01': ['A'], 'EMP-02': ['__noloc'], 'EMP-03': ['__missing_loc'] };
  const packers = [
    { code: 'EMP-01' }, { code: 'EMP-02' }, { code: 'EMP-03' },
    { code: 'EMP-04' }, { code: 'EMP-05' }, { code: 'EMP-06' },
  ];
  assert.deepEqual(
    agentComputeCatalogByPacker(catalog, assignments),
    webComputeCatalogByPacker(catalog, assignments, packers),
  );
  assert.equal(webComputeCatalogByPacker(catalog, assignments, packers)['EMP-02'].length, 1);
  assert.equal(webComputeCatalogByPacker(catalog, assignments, packers)['EMP-03'].length, 3);

  // Mid-day R05.106 sync merging barcodes into catalog MUST NOT alter catalogSig (prevents PackScanC remount on PDA)
  const sigBefore = catalogSig(catalog);
  const merged = applyBarcodeMapToCatalog(catalog, { '100699__กล่อง': ['8858022004078'], '500704__ซอง': ['885111'] });
  const sigAfter = catalogSig(merged.items);
  assert.equal(merged.changed, true);
  assert.equal(sigAfter, sigBefore);
});

test('AgentSyncPanel uses updated primary button label and omits settled box dedup suffix from ok chip', () => {
  const panelPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/components/AgentSyncPanel.jsx');
  const source = fs.readFileSync(panelPath, 'utf8');
  assert.match(source, /🔄 ดึงข้อมูลทุก Report \(ทั้งหมด\)/);
  assert.doesNotMatch(source, /ดึงข้อมูลทั้งหมดจาก SQL \(อัปเดตล่าสุด\)/);
  assert.doesNotMatch(source, /กันหักซ้ำ/);
});
