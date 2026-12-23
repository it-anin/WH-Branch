import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveBoxBranchDisplay } from '../src/warehouseHelpers.js';

const normalMeta = {
  branch: 'SRC',
  fileDate: '22/12/2026',
  fileName: 'Picklist_SRC',
  picklistRunId: 'N-run1',
};

const bothMetaDiffBranch = {
  ...normalMeta,
  urgent: {
    branch: 'KKL',
    fileDate: '22/12/2026',
    fileName: 'Picklist_เบิกด่วน_KKL',
    picklistRunId: 'U-run2',
  },
};

const bothMetaSameBranch = {
  ...normalMeta,
  urgent: {
    branch: 'SRC',
    fileDate: '22/12/2026',
    fileName: 'Picklist_เบิกด่วน_SRC',
    picklistRunId: 'U-run2',
  },
};

const normalItem = { sku: '100001', unit: 'กล่อง', qty: 2, picklistRunId: 'N-run1' };
const urgentKklItem = { sku: '200001', unit: 'กล่อง', qty: 1, branch: 'KKL', urgent: true, picklistRunId: 'U-run2' };
const urgentSrcItem = { sku: '200002', unit: 'กล่อง', qty: 1, branch: 'SRC', urgent: true, picklistRunId: 'U-run2' };

test('closed/exported/received boxes display stored branch code and urgent badge accurately', () => {
  const normalClosed = { id: 'BX-1', status: 'closed', branch: 'src', picklistRunId: 'N-run1' };
  assert.deepEqual(
    resolveBoxBranchDisplay(normalClosed, {
      itemsByBox: { 'BX-1': [normalItem] },
      catalogMeta: bothMetaDiffBranch,
    }),
    { branch: 'SRC', urgent: false, pendingScan: false, missing: false, inferred: false },
  );

  const urgentClosed = { id: 'BX-2', status: 'exported', branch: 'KKL', picklistRunId: 'U-run2' };
  assert.deepEqual(
    resolveBoxBranchDisplay(urgentClosed, {
      itemsByBox: { 'BX-2': [urgentKklItem] },
      catalogMeta: bothMetaDiffBranch,
    }),
    { branch: 'KKL', urgent: true, pendingScan: false, missing: false, inferred: false },
  );

  // Urgent badge still renders from box.picklistRunId even before boxItems finishes loading
  assert.deepEqual(
    resolveBoxBranchDisplay(urgentClosed, { itemsByBox: {}, catalogMeta: bothMetaDiffBranch }),
    { branch: 'KKL', urgent: true, pendingScan: false, missing: false, inferred: false },
  );

  // Legacy urgent box without picklistRunId still detects urgent from itemsByBox
  const legacyUrgent = { id: 'BX-3', status: 'received', branch: 'SSS' };
  assert.deepEqual(
    resolveBoxBranchDisplay(legacyUrgent, {
      itemsByBox: { 'BX-3': [{ sku: '300001', branch: 'SSS', urgent: true }] },
    }),
    { branch: 'SSS', urgent: true, pendingScan: false, missing: false, inferred: false },
  );
});

test('open empty boxes infer branch immediately from normal or urgent Picklist assigned to packer', () => {
  const catalogByPacker = {
    'EMP-01': [normalItem],
    'EMP-02': [urgentKklItem],
  };

  const openNormal = { id: 'BX-10', status: 'open', branch: null, packer: { code: 'EMP-01' }, picklistRunId: 'N-run1' };
  assert.deepEqual(
    resolveBoxBranchDisplay(openNormal, { catalogByPacker, catalogMeta: bothMetaDiffBranch }),
    { branch: 'SRC', urgent: false, pendingScan: false, missing: false, inferred: true },
  );

  const openUrgent = { id: 'BX-11', status: 'open', branch: null, packer: { code: 'EMP-02' }, picklistRunId: 'U-run2' };
  assert.deepEqual(
    resolveBoxBranchDisplay(openUrgent, { catalogByPacker, catalogMeta: bothMetaDiffBranch }),
    { branch: 'KKL', urgent: true, pendingScan: false, missing: false, inferred: true },
  );
});

test('open box for mixed normal+urgent packer handles different-branch pendingScan and post-scan locking', () => {
  const catalogByPacker = {
    'EMP-03': [normalItem, urgentKklItem],
    'EMP-04': [normalItem, urgentSrcItem],
  };

  // Different branches (SRC normal + KKL urgent) before 1st scan → รอสแกน
  const mixedDiffOpen = {
    id: 'BX-20',
    status: 'open',
    branch: null,
    packer: { code: 'EMP-03' },
    picklistRunIds: ['N-run1', 'U-run2'],
  };
  assert.deepEqual(
    resolveBoxBranchDisplay(mixedDiffOpen, { catalogByPacker, catalogMeta: bothMetaDiffBranch }),
    { branch: null, urgent: false, pendingScan: true, missing: false, inferred: false },
  );

  // After 1st urgent scan locks branch + updates scanProgress → KKL + 📌 เบิกด่วน
  const mixedDiffScanned = { ...mixedDiffOpen, branch: 'KKL' };
  assert.deepEqual(
    resolveBoxBranchDisplay(mixedDiffScanned, {
      catalogByPacker,
      catalogMeta: bothMetaDiffBranch,
      scanProgress: { 'BX-20': [{ sku: '200001', got: 1, picklistRunId: 'U-run2' }] },
    }),
    { branch: 'KKL', urgent: true, pendingScan: false, missing: false, inferred: false },
  );

  // Even before scanProgress arrives, locking branch to KKL (distinct from normal SRC) shows urgent
  assert.deepEqual(
    resolveBoxBranchDisplay(mixedDiffScanned, {
      catalogByPacker,
      catalogMeta: bothMetaDiffBranch,
      scanProgress: {},
    }),
    { branch: 'KKL', urgent: true, pendingScan: false, missing: false, inferred: false },
  );

  // Same branch (SRC normal + SRC urgent) before 1st scan → shows SRC, waits to mark urgent until scan
  const mixedSameOpen = {
    id: 'BX-21',
    status: 'open',
    branch: null,
    packer: { code: 'EMP-04' },
    picklistRunIds: ['N-run1', 'U-run2'],
  };
  assert.deepEqual(
    resolveBoxBranchDisplay(mixedSameOpen, { catalogByPacker, catalogMeta: bothMetaSameBranch }),
    { branch: 'SRC', urgent: false, pendingScan: false, missing: false, inferred: true },
  );

  assert.deepEqual(
    resolveBoxBranchDisplay({ ...mixedSameOpen, branch: 'SRC' }, {
      catalogByPacker,
      catalogMeta: bothMetaSameBranch,
      scanProgress: { 'BX-21': [{ sku: '200002', got: 1, picklistRunId: 'U-run2' }] },
    }),
    { branch: 'SRC', urgent: true, pendingScan: false, missing: false, inferred: false },
  );
});

test('open empty boxes handle fallback metadata, stale runs, and missing-branch Picklists safely', () => {
  // Packer without assigned zone falls back to single active Picklist branch
  const unassignedOpen = { id: 'BX-30', status: 'open', branch: null, packer: { code: 'EMP-06' } };
  assert.deepEqual(
    resolveBoxBranchDisplay(unassignedOpen, { catalogByPacker: { 'EMP-06': [] }, catalogMeta: normalMeta }),
    { branch: 'SRC', urgent: false, pendingScan: false, missing: false, inferred: true },
  );

  // Urgent-only uploaded Picklist with unassigned packer infers urgent branch
  const urgentOnlyMeta = { urgent: bothMetaDiffBranch.urgent };
  assert.deepEqual(
    resolveBoxBranchDisplay(unassignedOpen, { catalogByPacker: { 'EMP-06': [] }, catalogMeta: urgentOnlyMeta }),
    { branch: 'KKL', urgent: true, pendingScan: false, missing: false, inferred: true },
  );

  // Two active branches with unassigned packer → รอสแกน
  assert.deepEqual(
    resolveBoxBranchDisplay(unassignedOpen, { catalogByPacker: { 'EMP-06': [] }, catalogMeta: bothMetaDiffBranch }),
    { branch: null, urgent: false, pendingScan: true, missing: false, inferred: false },
  );

  // Stale empty open box from an older run must NOT inherit the newly uploaded Picklist branch
  const staleOpen = { id: 'BX-31', status: 'open', branch: null, packer: { code: 'EMP-01' }, picklistRunId: 'N-old' };
  assert.deepEqual(
    resolveBoxBranchDisplay(staleOpen, {
      catalogByPacker: { 'EMP-01': [normalItem] },
      catalogMeta: normalMeta,
    }),
    { branch: null, urgent: false, pendingScan: false, missing: true, inferred: false },
  );

  // Picklist uploaded without branch code → missing (⚠ ไม่ระบุ)
  const noBranchMeta = { branch: null, fileDate: '22/12/2026', picklistRunId: 'N-nob' };
  const noBranchOpen = { id: 'BX-32', status: 'open', branch: null, packer: { code: 'EMP-01' }, picklistRunId: 'N-nob' };
  assert.deepEqual(
    resolveBoxBranchDisplay(noBranchOpen, { catalogByPacker: { 'EMP-01': [] }, catalogMeta: noBranchMeta }),
    { branch: null, urgent: false, pendingScan: false, missing: true, inferred: false },
  );
});

test('missing branch on closed/history boxes and history urgent detection work without itemsByBox', () => {
  assert.deepEqual(
    resolveBoxBranchDisplay({ id: 'BX-40', status: 'closed', branch: null }, { catalogMeta: normalMeta }),
    { branch: null, urgent: false, pendingScan: false, missing: true, inferred: false },
  );

  assert.deepEqual(
    resolveBoxBranchDisplay({ id: 'BX-41', status: 'received', branch: 'SRC', picklistRunId: 'N-run1' }, { isHistory: true }),
    { branch: 'SRC', urgent: false, pendingScan: false, missing: false, inferred: false },
  );

  assert.deepEqual(
    resolveBoxBranchDisplay({ id: 'BX-42', status: 'received', branch: 'KKL', picklistRunId: 'U-run2' }, { isHistory: true }),
    { branch: 'KKL', urgent: true, pendingScan: false, missing: false, inferred: false },
  );

  // Legacy history snapshot without picklistRunId still shows branch without false urgent badge
  assert.deepEqual(
    resolveBoxBranchDisplay({ id: 'BX-43', status: 'received', branch: 'SSS' }, { isHistory: true }),
    { branch: 'SSS', urgent: false, pendingScan: false, missing: false, inferred: false },
  );

  // History snapshot with missing branch never infers from today's Picklist
  assert.deepEqual(
    resolveBoxBranchDisplay({ id: 'BX-44', status: 'open', branch: null }, { catalogMeta: normalMeta, isHistory: true }),
    { branch: null, urgent: false, pendingScan: false, missing: true, inferred: false },
  );
});

test('BoxList renders สาขา column right after Box ID in shared BoxTable and App passes Picklist context', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const boxListSource = fs.readFileSync(path.resolve(testDir, '../src/screens/BoxList.jsx'), 'utf8');
  const appSource = fs.readFileSync(path.resolve(testDir, '../src/App.jsx'), 'utf8');

  assert.match(boxListSource, /<th>Box ID<\/th><th>สาขา<\/th><th>สถานะ<\/th>/);
  assert.match(boxListSource, /<td className="num-col">\{b\.id\}<\/td>\s*<td><BranchCell info=\{branchInfo\} \/><\/td>/);
  assert.match(boxListSource, /📌 เบิกด่วน/);
  assert.match(boxListSource, /รอสแกน/);
  assert.match(boxListSource, /⚠ ไม่ระบุ/);
  assert.match(boxListSource, /resolveBoxBranchDisplay\(b, \{ isHistory: true \}\)/);

  assert.match(appSource, /<BoxList[\s\S]*catalogByPacker=\{catalogByPacker\}[\s\S]*catalogMeta=\{catalogMeta\}[\s\S]*scanProgress=\{scanProgress\}/);
});
