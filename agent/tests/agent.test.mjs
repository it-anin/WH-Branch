import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { assertReadOnlySql, loadAgentConfig, loadMssqlConfig, parseEnvContent, runReadOnlyQuery } from '../mssql-readonly.mjs';
import { buildAllPrintSql, buildR05105Sql, buildR05106Sql, buildR14102Sql } from '../sql-queries.mjs';
import {
  applyBarcodeMapToCatalog,
  collectLotSettledBoxIds,
  publicErrorMessage,
  snapshotHash,
  transformR05105Rows,
  transformR05106Rows,
  transformR14102Rows,
} from '../transforms.mjs';
import {
  createModularFirestoreAdapter,
  formatBangkokDate,
  syncR05105ToFirestore,
  syncR05106ToFirestore,
  syncR14102ToFirestore,
} from '../firestore-writer.mjs';
import {
  createSyncRunner,
  executeSyncTarget,
  parseCliArgs,
  resolveExecutionPlan,
  shouldHandleSyncRequest,
  watchSyncRequests,
} from '../wh-sync-agent.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AGENT_DIR = path.resolve(__dirname, '..');

// ── Lightweight In-Memory Firestore Mock สำหรับเทส sharding, transaction, hash-skip ──
function createMockFirestore(initial = {}) {
  const store = new Map();
  let writeCount = 0;

  for (const [key, value] of Object.entries(initial)) {
    store.set(key, structuredClone(value));
  }

  function deepMerge(target, patch) {
    const out = { ...(target || {}) };
    for (const [k, v] of Object.entries(patch || {})) {
      if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
        out[k] = deepMerge(out[k], v);
      } else {
        out[k] = structuredClone(v);
      }
    }
    return out;
  }

  function makeDocRef(colName, docId) {
    const fullPath = `${colName}/${docId}`;
    return {
      path: fullPath,
      id: docId,
      async get() {
        const exists = store.has(fullPath);
        return {
          exists,
          id: docId,
          data: () => (exists ? structuredClone(store.get(fullPath)) : undefined),
        };
      },
      async set(data, opts) {
        writeCount += 1;
        if (opts?.merge && store.has(fullPath)) {
          store.set(fullPath, deepMerge(store.get(fullPath), data));
        } else {
          store.set(fullPath, structuredClone(data));
        }
      },
      async delete() {
        writeCount += 1;
        store.delete(fullPath);
      },
    };
  }

  return {
    store,
    getWriteCount: () => writeCount,
    resetWriteCount: () => { writeCount = 0; },
    collection(colName) {
      return {
        doc: (docId) => makeDocRef(colName, docId),
        async get() {
          const prefix = `${colName}/`;
          const docs = [];
          for (const [key, value] of store.entries()) {
            if (key.startsWith(prefix)) {
              const id = key.slice(prefix.length);
              docs.push({ id, data: () => structuredClone(value) });
            }
          }
          return { docs };
        },
      };
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) { ops.push({ type: 'set', ref, data, opts }); },
        delete(ref) { ops.push({ type: 'delete', ref }); },
        async commit() {
          for (const op of ops) {
            if (op.type === 'set') await op.ref.set(op.data, op.opts);
            else if (op.type === 'delete') await op.ref.delete();
          }
        },
      };
    },
    async runTransaction(fn) {
      const staged = [];
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts) => staged.push({ ref, data, opts }),
      };
      await fn(tx);
      for (const item of staged) {
        await item.ref.set(item.data, item.opts);
      }
    },
  };
}

// ── 1. Read-Only SQL Guard & Config Tests ──

test('assertReadOnlySql accepts all 3 generated ProMaxx SQL queries', () => {
  const printSql = buildAllPrintSql({ warehouseName: 'Warehouse', sysBranchId: 0 });
  assert.doesNotThrow(() => assertReadOnlySql(printSql.r05106));
  assert.doesNotThrow(() => assertReadOnlySql(printSql.r05105));
  assert.doesNotThrow(() => assertReadOnlySql(printSql.r14102));
  assert.doesNotThrow(() => assertReadOnlySql(buildR05106Sql().sql));
  assert.doesNotThrow(() => assertReadOnlySql(buildR05105Sql().sql));
  assert.doesNotThrow(() => assertReadOnlySql(buildR14102Sql({ warehouseName: 'Warehouse' }).sql));
});

test('assertReadOnlySql blocks write statements, DDL, multi-statements, and comment-hidden writes', () => {
  const dangerous = [
    'INSERT INTO ITEMS VALUES (1)',
    'UPDATE ITEMS SET ITEMNAME = \'x\'',
    'DELETE FROM ITEMS',
    'DROP TABLE ITEMS',
    'EXEC sp_who',
    'SELECT 1; DROP TABLE ITEMS',
    'SELECT * INTO #tmp FROM ITEMS',
    'WITH cte AS (SELECT 1 AS a) SELECT * FROM cte',
    '/* harmless */ DELETE FROM TRANS',
    '-- comment\nUPDATE WAREHOUSE SET NAME = \'X\'',
    'SELECT 1 /* sneaky */ ; SELECT 2',
  ];
  for (const sql of dangerous) {
    assert.throws(() => assertReadOnlySql(sql), `should reject: ${sql}`);
  }
});

test('assertReadOnlySql: comment markers inside string literals cannot hide a write statement', () => {
  // '--' / '/* */' ที่อยู่ในเครื่องหมายคำพูดไม่ใช่คอมเมนต์ใน T-SQL — คำสั่งที่ตามมาถูกรันจริงบน server
  const hidden = [
    "SELECT '--' AS x; DELETE FROM ITEMS",
    "SELECT '--' AS x DELETE FROM ITEMS",
    "SELECT '/*' AS a; DELETE FROM ITEMS; SELECT '*/' AS b",
  ];
  for (const sql of hidden) {
    assert.throws(() => assertReadOnlySql(sql), `should reject: ${sql}`);
  }
});

test('assertReadOnlySql: a write keyword glued to a number cannot slip past the guard', () => {
  // SQL Server แยก "1DELETE" เป็นเลข 1 ตามด้วยคำสั่ง DELETE (ไม่ต้องมีช่องว่าง) — แต่ \b ของ regex มองว่าไม่มีขอบคำ
  const glued = [
    'SELECT 1DELETE FROM ITEMS',
    'SELECT 1 WHERE 1=1UPDATE ITEMS SET ITEMNAME = N\'x\'',
  ];
  for (const sql of glued) {
    assert.throws(() => assertReadOnlySql(sql), `should reject: ${sql}`);
  }
});

// fake การเชื่อมต่อ MSSQL (ขอบระบบ) — จดทุกข้อความ SQL ที่ไปถึงฐานข้อมูลจริง
function createRecordingMssqlConnection() {
  const sent = [];
  const pool = {
    request() {
      const inputs = {};
      return {
        input(name, type, value) { inputs[name] = { type, value }; },
        async query(text) {
          sent.push({ text, inputs });
          return { recordset: [] };
        },
      };
    },
  };
  return { conn: { pool, sql: { Int: 'Int', NVarChar: 'NVarChar' } }, sent };
}

test('runReadOnlyQuery refuses any SQL other than the ProMaxx report SELECTs, before it reaches MSSQL', async () => {
  const { conn, sent } = createRecordingMssqlConnection();
  const notAReport = [
    'SELECT ITEMID, ITEMNAME FROM ITEMS',
    buildR05105Sql().sql.replace('LEVELNO = 4', 'LEVELNO = 1'), // รายงานที่ถูกแก้ไขแม้แต่จุดเดียว
  ];
  for (const text of notAReport) {
    await assert.rejects(() => runReadOnlyQuery(conn, text), `should refuse: ${text.slice(0, 60)}`);
  }
  assert.deepEqual(sent, []);
});

test('runReadOnlyQuery sends the three report SELECTs with their parameters bound', async () => {
  const { conn, sent } = createRecordingMssqlConnection();
  const reports = [
    buildR05106Sql(),
    buildR05105Sql(),
    buildR14102Sql({ warehouseName: 'Warehouse' }),
    buildR14102Sql({ warehouseName: 'Warehouse', sysBranchId: 0 }),
  ];
  for (const q of reports) {
    await runReadOnlyQuery(conn, q.sql, { params: q.params });
  }
  assert.deepEqual(sent.map(s => s.text), reports.map(q => q.sql));
  assert.deepEqual(sent[3].inputs, {
    warehouseName: { type: 'NVarChar', value: 'Warehouse' },
    sysBranchId: { type: 'Int', value: 0 },
  });
});

test('runReadOnlyQuery accepts the R14.102 SELECT for every R14_WAREHOUSE_NAME / R14_SYSBRANCHID setting', async () => {
  // allowlist เทียบข้อความ SQL ทุกตัวอักษร — ค่าที่ตั้งใน .env ต้องเป็นพารามิเตอร์เสมอ ไม่งั้น R14.102 จะถูกบล็อกบนเครื่องจริง
  const settings = [
    {},
    { R14_SYSBRANCHID: '' },
    { R14_SYSBRANCHID: '0' },
    { R14_SYSBRANCHID: '17', R14_WAREHOUSE_NAME: "คลังกลาง O'Neil" },
  ];
  for (const extra of settings) {
    const cfg = loadAgentConfig({
      agentDir: '/tmp/nonexistent-wh-agent-dir',
      baseEnv: { MSSQL_SERVER: '127.0.0.1', MSSQL_DATABASE: 'MSMAXX', MSSQL_USER: 'wh_ro', MSSQL_PASSWORD: 'pw', ...extra },
      requireFirestore: false,
      requireMssql: true,
    });
    const { conn, sent } = createRecordingMssqlConnection();
    const q = buildR14102Sql({ warehouseName: cfg.r14.warehouseName, sysBranchId: cfg.r14.sysBranchId, literalForPrint: false });
    await runReadOnlyQuery(conn, q.sql, { params: q.params });
    assert.equal(sent.length, 1, `ต้องส่งได้เมื่อตั้งค่า ${JSON.stringify(extra)}`);
    assert.equal(sent[0].inputs.warehouseName.value, cfg.r14.warehouseName);
  }
});

test('parseEnvContent and loadMssqlConfig handle quotes, comments, instance vs port, and missing vars', () => {
  const parsed = parseEnvContent(`
    # comment
    MSSQL_SERVER=192.168.1.10
    MSSQL_INSTANCE="SQLEXPRESS"
    MSSQL_DATABASE='PROMAXX'
    MSSQL_USER=wh_ro
    MSSQL_PASSWORD=secret
  `);
  const cfg = loadMssqlConfig(parsed);
  assert.equal(cfg.server, '192.168.1.10');
  assert.equal(cfg.options.instanceName, 'SQLEXPRESS');
  assert.equal(cfg.options.readOnlyIntent, true);
  assert.equal(cfg.port, undefined);

  assert.throws(() => loadMssqlConfig({ MSSQL_SERVER: '127.0.0.1' }), /ขาดค่าตั้งค่า MSSQL/);
});

// ── 2. Transform & Deterministic Hash Tests (using real R05.106, R05.105, R14.102 samples) ──

test('transformR05106Rows preserves leading zeros, builds barcode/factor/name maps, and hashes order-independently', () => {
  const rows = [
    { CF_BARCODE: '008851467011175', CF_ITEMID: '0100376', CF_ITEMNAME: 'Mymol Para 500 mg', CF_UNITNAME: 'แผง', CF_BASEMULTIPLE: '1.0000' },
    { CF_BARCODE: '8858022006393', CF_ITEMID: '100699', CF_ITEMNAME: "Rhinotapp 50x10's NL", CF_UNITNAME: 'แผง', CF_BASEMULTIPLE: '1.0000' },
    { CF_BARCODE: '10069910', CF_ITEMID: '100699', CF_ITEMNAME: "Rhinotapp 50x10's NL", CF_UNITNAME: '10แผง', CF_BASEMULTIPLE: '10.0000' },
    { CF_BARCODE: '8858022004078', CF_ITEMID: '100699', CF_ITEMNAME: "Rhinotapp 50x10's NL", CF_UNITNAME: 'กล่อง', CF_BASEMULTIPLE: '50.0000' },
    { CF_BARCODE: '8858022004079', CF_ITEMID: '100699', CF_ITEMNAME: "Rhinotapp 50x10's NL", CF_UNITNAME: 'กล่อง', CF_BASEMULTIPLE: '50.0000' },
  ];

  const a = transformR05106Rows(rows);
  const b = transformR05106Rows([...rows].reverse());

  assert.deepEqual(a.barcodeMap['0100376__แผง'], ['008851467011175']);
  assert.deepEqual(a.barcodeMap['100699__กล่อง'], ['8858022004078', '8858022004079']);
  assert.equal(a.factorMap['100699__10แผง'], 10);
  assert.equal(a.factorMap['100699__กล่อง'], 50);
  assert.equal(a.nameMap['0100376'], 'Mymol Para 500 mg');
  assert.equal(a.hash, b.hash);
});

test('transformR05105Rows reads LEVELNO=4 CF_FMLPRICE even when PRICE is 0 and ignores other levels', () => {
  const rows = [
    { CF_ITEMID: '100376', CF_UNITNAME: 'แผง', CF_LEVELNO: 0, CF_FMLPRICE: '' },
    { CF_ITEMID: '100376', CF_UNITNAME: 'แผง', CF_LEVELNO: 4, CF_FMLPRICE: '0.01' },
    { CF_ITEMID: '100699', CF_UNITNAME: 'แผง', CF_LEVELNO: 1, CF_FMLPRICE: '7.00' },
    { CF_ITEMID: '100699', CF_UNITNAME: 'แผง', CF_LEVELNO: 4, CF_FMLPRICE: '5.14' },
    { CF_ITEMID: '100699', CF_UNITNAME: '10แผง', CF_LEVELNO: 4, CF_FMLPRICE: '51.40' },
    { CF_ITEMID: '100699', CF_UNITNAME: 'กล่อง', CF_LEVELNO: 4, CF_FMLPRICE: '257.00' },
  ];

  const res = transformR05105Rows(rows);
  assert.deepEqual(res.costMap, {
    '100376__แผง': 0.01,
    '100699__แผง': 5.14,
    '100699__10แผง': 51.4,
    '100699__กล่อง': 257,
  });
  assert.equal(res.stats.costKeyCount, 4);
});

test('transformR14102Rows filters Warehouse, drops negative lots, and resolves EXP conflict by latest TRANDATE', () => {
  const rows = [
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
    // สาขาอื่น ต้องถูกกรองออก
    {
      TRANDATE: '2026-12-07 10:00:00',
      CF_EXPIREDATE_TEXT: '01/01/2028',
      CF_TRANDATE: '07/12/2026',
      CF_WAREHOUSE_NAME: 'SRC',
      CF_ITEMID: '999999',
      CF_ITEMNAME: 'Branch Item',
      CF_LOTNO: 'BR1',
      CF_UNITNAME: 'ชิ้น',
      CF_QUANTITY: '50.0000',
    },
    // LOT เดียวกันมี 2 EXP ต่าง TRANDATE → ตัวล่าสุดชนะ + ยอดรวมกัน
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
      CF_EXPIREDATE_TEXT: '01/03/2028',
      CF_TRANDATE: '07/12/2026',
      CF_WAREHOUSE_NAME: 'Warehouse',
      CF_ITEMID: '200066',
      CF_ITEMNAME: 'Bonjela 12x15 g',
      CF_LOTNO: 'AHZ028',
      CF_UNITNAME: 'หลอด',
      CF_QUANTITY: '14.0000',
    },
  ];

  const snap = transformR14102Rows(rows, { '500704__ซอง': 1, '200066__หลอด': 1 });
  assert.deepEqual(snap.lotMap['500704'], [{ lot: '28082024', qty: 12, exp: '27/02/2027' }]);
  assert.equal(snap.lotMap['800412'], undefined);
  assert.equal(snap.lotMap['999999'], undefined);
  assert.deepEqual(snap.lotMap['200066'], [{ lot: 'AHZ028', qty: 24, exp: '01/03/2028' }]);
  assert.equal(snap.qrProducts['200066'].name, 'Bonjela 12x15 g');
  assert.equal(snap.qrProducts['200066'].lots[0].exp, '01/03/2028');
  assert.equal(snap.qrProducts['200066'].lots[0].validation, 'valid');
  assert.equal(snap.counts.warehouseRowCount, 4);
});

// แถวรูปแบบเดียวกับผลลัพธ์ buildR14102Sql: 1 แถว = 1 กลุ่มย่อย (LOT สะกดตรงตัว, EXP)
// inLines = จำนวนบรรทัดใบรับในกลุ่ม (0 = กลุ่มที่มีแต่ใบจ่าย ไม่มีวันที่ใบรับ)
function r14SqlRow({ sku, lot, exp = null, qty, inLines = 1, firstIn = null, latestIn = null, unit = 'ขวด' }) {
  const date103 = iso => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : null);
  return {
    TRANDATE: latestIn,
    CF_EXPIREDATE_TEXT: exp,
    CF_TRANDATE: date103(latestIn),
    CF_FIRST_IN_TRANDATE: firstIn,
    CF_IN_LINE_COUNT: inLines,
    CF_SYSBRANCHID: 0,
    CF_SYSWAREHOUSEID: 0,
    CF_WAREHOUSE_NAME: 'Warehouse',
    CF_ITEMID: sku,
    CF_ITEMNAME: `Item ${sku}`,
    CF_LOTNO: lot,
    CF_UNITNAME: unit,
    CF_QUANTITY: `${qty}.0000`,
  };
}

test('transformR14102Rows counts each LOT like R01.119 and takes EXP only from receipts that carry one', () => {
  const received = (sku, lot, exp, qty, firstIn, latestIn = firstIn) => r14SqlRow({ sku, lot, exp, qty, firstIn, latestIn });
  const outflowOnly = (sku, lot, exp, qty) => r14SqlRow({ sku, lot, exp, qty, inLines: 0 });
  const rows = [
    // 800412: ตัวสะกด c เล็ก / C ใหญ่ = LOT เดียวกัน + บรรทัดไม่มี EXP นับรวม → 27 เท่าของจริง
    received('800412', 'B50OC002.LP01', '14/02/2028', -12, '2026-03-06 15:29:12', '2026-12-07 10:17:39'),
    received('800412', 'B50Oc002.LP01', '14/02/2028', -12, '2026-07-27 16:26:58'),
    received('800412', 'B50Oc002.LP01', null, 3, '2026-05-01 10:00:00'),
    received('800412', 'B50OC002.LP01', null, 48, '2026-09-01 10:00:00'),
    // 300282: กลุ่มที่มีแต่ใบจ่าย (EXP ปีเพี้ยน 9456) หักยอดได้ แต่ห้ามเป็นที่มาของ EXP
    received('300282', 'NOLOT', '01/01/2027', 2444, '2024-07-01 09:00:00'),
    outflowOnly('300282', 'NOLOT', '31/12/9456', -1963),
    // 700129: รับ-จ่ายหมดแล้ว (จ่ายไม่ใส่ EXP / จ่ายด้วย EXP ต่างจากตอนรับ) → 0 ไม่ขึ้น
    received('700129', '104273', '01/01/2027', 20, '2024-05-01 09:00:00'),
    outflowOnly('700129', '104273', null, -20),
    received('700129', '133772', '31/07/2029', 1755, '2024-03-01 09:00:00'),
    outflowOnly('700129', '133772', '01/07/2029', -1755),
    // LOT ก่อน SOP 2024 ไม่เคยรับเข้าแบบมี EXP → ไม่ขึ้น แม้ยอดเป็นบวก
    received('700129', 'OLD01', null, 40, '2023-01-01 09:00:00'),
    // EXP มาจากใบรับล่าสุดที่มี EXP แม้กลุ่มนั้นยอดสุทธิเป็น 0
    received('700129', 'Z9', '01/01/2028', 10, '2026-01-01 09:00:00'),
    received('700129', 'Z9', '01/06/2028', 0, '2026-06-01 09:00:00'),
    // ใบรับล่าสุดเวลาเดียวกันแต่ EXP ต่างกัน → หน้าแพ็คเลือก EXP ไกลสุดตามวันที่จริง (ไม่ใช่ตามตัวอักษร) หน้า QR แจ้ง exp_conflict
    received('100001', 'A1', '31/12/2027', 5, '2026-11-01 10:00:00'),
    received('100001', 'A1', '01/03/2028', 5, '2026-11-01 10:00:00'),
    // ใบรับแรกสุดเวลาเท่ากัน → ตัวสะกดที่รหัสอักขระน้อยสุด
    received('100002', 'ab1', '01/01/2028', 3, '2026-01-05 08:00:00', '2026-02-01 08:00:00'),
    received('100002', 'AB1', '01/01/2028', 4, '2026-01-05 08:00:00'),
    // ตัวสะกดที่มีแต่ใบจ่ายไม่ถูกเลือก แม้รหัสอักขระน้อยกว่า
    outflowOnly('100003', 'Q7', null, -2),
    received('100003', 'q7', '01/06/2027', 10, '2026-03-01 09:00:00'),
  ];

  const snap = transformR14102Rows(rows, {});
  assert.deepEqual(snap.lotMap, {
    '100001': [{ lot: 'A1', qty: 10, exp: '01/03/2028' }],
    '100002': [{ lot: 'AB1', qty: 7, exp: '01/01/2028' }],
    '100003': [{ lot: 'q7', qty: 8, exp: '01/06/2027' }],
    '300282': [{ lot: 'NOLOT', qty: 481, exp: '01/01/2027' }],
    '700129': [{ lot: 'Z9', qty: 10, exp: '01/06/2028' }],
    '800412': [{ lot: 'B50OC002.LP01', qty: 27, exp: '14/02/2028' }],
  });

  assert.deepEqual(snap.qrProducts['800412'].lots, [{ lot: 'B50OC002.LP01', exp: '14/02/2028', validation: 'valid' }]);
  assert.deepEqual(snap.qrProducts['300282'].lots, [{ lot: 'NOLOT', exp: '01/01/2027', validation: 'valid' }]);
  assert.deepEqual(snap.qrProducts['100001'].lots, [
    { lot: 'A1', exp: '', validation: 'exp_conflict', expCandidates: ['01/03/2028', '31/12/2027'] },
  ]);
  assert.deepEqual(snap.qrProducts['700129'].lots.map(l => l.lot), ['Z9']);
  assert.deepEqual(snap.counts.warningCounts, { exp_conflict: 1 });

  // ลำดับแถวจาก SQL ต้องไม่มีผลกับผลลัพธ์
  const reversed = transformR14102Rows([...rows].reverse(), {});
  assert.deepEqual(reversed.lotMap, snap.lotMap);
  assert.deepEqual(reversed.qrProducts, snap.qrProducts);
  assert.equal(reversed.hash, snap.hash);
});

// ── 3. Firestore Writer Tests (Hash skip, Clear invalidation, Catalog tx merge, settledBoxIds) ──

test('Firestore writers skip writes when hash matches, and rewrite after clear or manual upload', async () => {
  const db = createMockFirestore({
    'config/catalog': {
      items: [{ sku: '100699', unit: 'กล่อง', qty: 2, barcode: 'OLD', location: 'A-01', name: 'Rhinotapp' }],
      _meta: { branch: 'SRC', fileDate: '7/12/2026', picklistRunId: 'N-abc' },
    },
    'config/zoneAssignments': {
      assignments: { 'EMP-01': ['A'] },
    },
    'boxes/BX-0712-0001': { id: 'BX-0712-0001', status: 'exported', textExported: true },
    'boxes/BX-0712-0002': { id: 'BX-0712-0002', status: 'closed', textExported: false },
    'boxes/BX-0712-0003': { id: 'BX-0712-0003', status: 'received' },
    'boxes/BX-0712-0004': { id: 'BX-0712-0004', status: 'open' },
  });

  const t106 = transformR05106Rows([
    { CF_BARCODE: '8858022004078', CF_ITEMID: '100699', CF_ITEMNAME: 'Rhinotapp', CF_UNITNAME: 'กล่อง', CF_BASEMULTIPLE: '50' },
  ]);
  const r1 = await syncR05106ToFirestore(db, t106);
  assert.equal(r1.unchanged, false);
  assert.equal(r1.catalogUpdated, true);
  // catalog._meta must be preserved intact!
  const savedCatalog = db.store.get('config/catalog');
  assert.equal(savedCatalog._meta.branch, 'SRC');
  assert.equal(savedCatalog._meta.picklistRunId, 'N-abc');
  assert.equal(savedCatalog.items[0].barcode, 'OLD,8858022004078');
  assert.equal(db.store.get('config/catalogByPacker').assignments['EMP-01'].length, 1);

  // Second run with same data -> 0 Firestore writes
  db.resetWriteCount();
  const r2 = await syncR05106ToFirestore(db, t106);
  assert.equal(r2.unchanged, true);
  assert.equal(db.getWriteCount(), 0);

  // Simulate manual fallback upload wiping _meta.sourceHash -> must rewrite on next SQL sync
  await db.collection('config').doc('barcodeMap').set({
    entries: [{ key: '100699__กล่อง', barcodes: ['8858022004078'] }],
    _meta: { fileName: 'R05.106', fileDate: '7/12/2026' },
  });
  db.resetWriteCount();
  const r3 = await syncR05106ToFirestore(db, t106);
  assert.equal(r3.unchanged, false);
  assert.ok(db.getWriteCount() > 0);

  // R05.105 hash check
  const t105 = transformR05105Rows([
    { CF_ITEMID: '100699', CF_UNITNAME: 'กล่อง', CF_LEVELNO: 4, CF_FMLPRICE: '257.00' },
  ]);
  const c1 = await syncR05105ToFirestore(db, t105);
  assert.equal(c1.unchanged, false);
  db.resetWriteCount();
  const c2 = await syncR05105ToFirestore(db, t105);
  assert.equal(c2.unchanged, true);
  assert.equal(db.getWriteCount(), 0);

  // R14.102 writes lotMap + qrProducts + settledBoxIds (only exported/textExported/received)
  const t14 = transformR14102Rows([
    {
      TRANDATE: '2026-12-07 10:00:00',
      CF_EXPIREDATE_TEXT: '31/12/2027',
      CF_TRANDATE: '07/12/2026',
      CF_WAREHOUSE_NAME: 'Warehouse',
      CF_ITEMID: '100699',
      CF_ITEMNAME: 'Rhinotapp',
      CF_LOTNO: 'L01',
      CF_UNITNAME: 'แผง',
      CF_QUANTITY: '100',
    },
  ], t106.factorMap);
  const l1 = await syncR14102ToFirestore(db, t14);
  assert.equal(l1.unchanged, false);
  assert.equal(l1.settledBoxCount, 2);
  assert.deepEqual(
    db.store.get('config/lotMap')._meta.settledBoxIds.sort(),
    ['BX-0712-0001', 'BX-0712-0003'],
  );
  assert.equal(db.store.get('config/qrProducts')._meta.sourceReport, 'R14.102');

  db.resetWriteCount();
  const l2 = await syncR14102ToFirestore(db, t14);
  assert.equal(l2.unchanged, true);
  assert.equal(db.getWriteCount(), 0);
});

// ── 4. SQL Logic Tests on Mock ProMaxx Tables (SQLite in-memory via node:sqlite) ──

test('ProMaxx R05.106 / R05.105 SQL logic skips deposit, hidden and non-level-4 rows', () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE ITEMS (SYSITEMID INT, ITEMID TEXT, ITEMNAME TEXT, ORDINARY INT, FShowOnReport INT, FUSED INT);
    CREATE TABLE ITEMBARCODE (SYSITEMID INT, BARCODE TEXT, SYSUNITID INT);
    CREATE TABLE ITEMUNIT (SYSITEMID INT, SYSUNITID INT, BASEMULTIPLE REAL, MULTIPLE REAL);
    CREATE TABLE UNITNAME (SYSUNITID INT, UNITNAME TEXT);
    CREATE TABLE ITEMPRICELEVEL (SYSITEMID INT, SYSUNITID INT, LEVELNO INT, PRICE REAL, FMLPRICE TEXT);

    INSERT INTO UNITNAME VALUES (1, 'แผง'), (2, 'กล่อง');
    INSERT INTO ITEMS VALUES
      (10, '100699', 'Rhinotapp', 1, 1, 1),
      (11, 'DEPOSIT', 'มัดจำ', 2, 1, 1),
      (12, '999001', 'Hidden Item', 3, 0, 1),
      (13, '999002', 'Inactive Item', 4, 1, 0);
    INSERT INTO ITEMUNIT VALUES (10, 1, 1, 1), (10, 2, 50, 50), (13, 1, 1, 1);
    INSERT INTO ITEMBARCODE VALUES (10, '8858022006393', 1), (10, '8858022004078', 2), (11, 'DEP', 1), (12, 'HID', 1);
    INSERT INTO ITEMPRICELEVEL VALUES
      (10, 1, 0, 45, ''),
      (10, 1, 4, 0, '5.14'),
      (10, 2, 4, 257, '257.00'),
      (12, 1, 4, 10, '10.00');
  `);

  // 1) R05.106 SQL logic
  const r106Rows = sqlite.prepare(`
    SELECT RTRIM(ITEMBARCODE.BARCODE) AS CF_BARCODE, RTRIM(ITEMS.ITEMID) AS CF_ITEMID,
           RTRIM(ITEMS.ITEMNAME) AS CF_ITEMNAME, RTRIM(UNITNAME.UNITNAME) AS CF_UNITNAME,
           ITEMUNIT.BASEMULTIPLE AS CF_BASEMULTIPLE
    FROM ITEMS
    INNER JOIN ITEMBARCODE ON ITEMS.SYSITEMID = ITEMBARCODE.SYSITEMID
    LEFT JOIN ITEMUNIT ON ITEMUNIT.SYSITEMID = ITEMS.SYSITEMID AND ITEMUNIT.SYSUNITID = ITEMBARCODE.SYSUNITID
    LEFT JOIN UNITNAME ON UNITNAME.SYSUNITID = ITEMUNIT.SYSUNITID
    WHERE ITEMS.ITEMID NOT IN ('DEPOSIT', 'DEPOSIT-NV') AND ITEMS.FShowOnReport = 1
    ORDER BY ITEMS.ORDINARY, ITEMS.ITEMID, ITEMUNIT.BASEMULTIPLE, ITEMBARCODE.BARCODE
  `).all();
  assert.equal(r106Rows.length, 2);
  assert.equal(r106Rows[0].CF_ITEMID, '100699');

  // 2) R05.105 SQL logic
  const r105Rows = sqlite.prepare(`
    SELECT RTRIM(ITEMS.ITEMID) AS CF_ITEMID, RTRIM(UNITNAME.UNITNAME) AS CF_UNITNAME,
           ITEMPRICELEVEL.LEVELNO AS CF_LEVELNO, RTRIM(ITEMPRICELEVEL.FMLPRICE) AS CF_FMLPRICE
    FROM ITEMS
    INNER JOIN ITEMPRICELEVEL ON ITEMS.SYSITEMID = ITEMPRICELEVEL.SYSITEMID
    INNER JOIN ITEMUNIT ON ITEMPRICELEVEL.SYSITEMID = ITEMUNIT.SYSITEMID AND ITEMPRICELEVEL.SYSUNITID = ITEMUNIT.SYSUNITID
    LEFT JOIN UNITNAME ON UNITNAME.SYSUNITID = ITEMUNIT.SYSUNITID
    WHERE ITEMS.ITEMID NOT IN ('DEPOSIT', 'DEPOSIT-NV') AND ITEMS.FShowOnReport = 1 AND ITEMPRICELEVEL.LEVELNO = 4
  `).all();
  const costRes = transformR05105Rows(r105Rows);
  assert.deepEqual(costRes.costMap, { '100699__แผง': 5.14, '100699__กล่อง': 257 });

  sqlite.close();
});

// รัน "ข้อความ SQL จริง" ของ buildR14102Sql บน SQLite — แปลงเฉพาะไวยากรณ์ T-SQL ที่ SQLite ไม่มี ไม่เขียนตรรกะ SQL ซ้ำเอง
// SQLite เทียบข้อความแบบตรงตัวพิมพ์ จึงเห็นตัวสะกดแต่ละแบบแยกกันเหมือน GROUP BY ด้วย varbinary บน SQL Server
function r14SqlForSqlite(sql) {
  const out = sql
    .replace(/CONVERT\(varchar\(19\), ([\w.]+), 120\)/g, "strftime('%Y-%m-%d %H:%M:%S', $1)")
    .replace(/CONVERT\(char\(10\), ([\w.]+), 103\)/g, "strftime('%d/%m/%Y', $1)")
    .replace(/CONVERT\(n?varchar\(\d+\), ([\w.]+)\)/g, 'CAST($1 AS TEXT)')
    .replace(/CONVERT\(varbinary\(\d+\), (RTRIM\(D\.LOTNO\))\)/g, 'hex($1)')
    .replace('SELECT TOP 1 ', 'SELECT ')
    .replace(/(ORDER BY IU\.SYSUNITID)\n/, '$1 LIMIT 1\n');
  assert.doesNotMatch(out, /CONVERT\(|\bTOP\b/, 'SQL มีไวยากรณ์ T-SQL ที่ตัวแปลงในเทสต์ยังไม่รู้จัก');
  return out;
}

test('R14.102 SQL sends every (LOT, EXP) group so the Agent counts each LOT like R01.119', () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE ITEMS (SYSITEMID INT, ITEMID TEXT, ITEMNAME TEXT, FUSED INT);
    CREATE TABLE ITEMUNIT (SYSITEMID INT, SYSUNITID INT, BASEMULTIPLE REAL, MULTIPLE REAL);
    CREATE TABLE UNITNAME (SYSUNITID INT, UNITNAME TEXT);
    CREATE TABLE BRANCH (SYSBRANCHID INT, NAME TEXT);
    CREATE TABLE WAREHOUSE (SYSBRANCHID INT, SYSWAREHOUSEID INT, NAME TEXT);
    CREATE TABLE VOUCHER (SYSVOUCHERID INT, FSTOCKMAIN INT);
    CREATE TABLE TRANS (SYSTRANNO INT, SYSVOUCHERID INT, SYSBRANCHID INT, SYSWAREHOUSEID INT, TRANDATE TEXT, FCANCEL INT, FAPPROVE INT, FTaxInvoiceReplacement INT, FVoidTaxInvoice INT);
    CREATE TABLE TRANDETAILITEM (SYSTRANNO INT, SYSITEMID INT, LOTNO TEXT, EXPIREDATE TEXT, BASEQUANTITY REAL, FPROCESS INT);

    INSERT INTO BRANCH VALUES (0, 'อนิน สาขาแยกชากค้อ'), (1, 'SRC');
    -- บทเรียนข้อ 5: ทั้ง 2 สาขามี SYSWAREHOUSEID = 0 แต่ชื่อคลังต่างกัน
    INSERT INTO WAREHOUSE VALUES (0, 0, 'Warehouse'), (1, 0, 'SRC');
    INSERT INTO VOUCHER VALUES (1, 1), (2, -1), (3, 0);
    INSERT INTO UNITNAME VALUES (1, 'แผง'), (2, 'กล่อง'), (3, 'ขวด');
    INSERT INTO ITEMS VALUES
      (10, '100699', 'Rhinotapp', 1),
      (20, '800412', 'OZP Mouth Spray', 1),
      (21, '700129', 'Item 700129', 1),
      (22, '300282', 'Item 300282', 1),
      (13, '999002', 'Inactive Item', 0);
    -- ส่งออกหน่วยฐาน (MULTIPLE = 1) ไม่ใช่หน่วยใหญ่
    INSERT INTO ITEMUNIT VALUES (10, 1, 1, 1), (10, 2, 50, 50), (20, 3, 1, 1), (21, 3, 1, 1), (22, 2, 1, 1), (13, 1, 1, 1);
  `);
  const RECEIPT = 1;
  const ISSUE = 2;
  let no = 0;
  const line = (date, voucher, item, lot, exp, qty, { branch = 0, cancel = 0, approve = 1, process = 1, replacement = 0, voided = 0 } = {}) => {
    no += 1;
    sqlite.prepare('INSERT INTO TRANS VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)').run(no, voucher, branch, date, cancel, approve, replacement, voided);
    sqlite.prepare('INSERT INTO TRANDETAILITEM VALUES (?, ?, ?, ?, ?, ?)').run(no, item, lot, exp, qty, process);
  };

  // 100699 L1: รับ 2 ใบ จ่าย 1 ใบ = 10 + 15 − 5 = 20 · เอกสารยกเลิก / ใบแทน / คลังสาขา SRC ไม่นับ
  line('2026-12-01 09:00:00', RECEIPT, 10, 'L1', '2027-06-30', 10);
  line('2026-12-05 14:30:00', RECEIPT, 10, 'L1', '2027-06-30', 15);
  line('2026-12-06 11:00:00', ISSUE, 10, 'L1', '2027-06-30', 5);
  line('2026-12-06 12:00:00', RECEIPT, 10, 'L1', '2027-06-30', 999, { cancel: 1 });
  line('2026-12-06 13:00:00', ISSUE, 10, 'L1', '2027-06-30', 50, { replacement: 1 });
  line('2026-12-05 15:00:00', RECEIPT, 10, 'L1', '2027-06-30', 500, { branch: 1 });
  // 100699 LZERO: รับ 10 จ่าย 10 = 0
  line('2026-12-01 10:00:00', RECEIPT, 10, 'LZERO', '2027-06-30', 10);
  line('2026-12-02 10:00:00', ISSUE, 10, 'LZERO', '2027-06-30', 10);

  // 800412: ตัวสะกด c เล็ก / C ใหญ่ + บรรทัดไม่มี EXP (R01.119 ของ ProMaxx = 27 ตรงกับของจริง)
  line('2026-03-06 15:29:12', RECEIPT, 20, 'B50OC002.LP01', '2028-02-14', 24);
  line('2026-12-07 10:17:39', RECEIPT, 20, 'B50OC002.LP01', '2028-02-14', 24);
  line('2026-07-27 16:26:58', RECEIPT, 20, 'B50Oc002.LP01', '2028-02-14', 24);
  line('2026-04-01 10:00:00', ISSUE, 20, 'B50OC002.LP01 ', '2028-02-14', 60);
  line('2026-08-01 10:00:00', ISSUE, 20, 'B50Oc002.LP01', '2028-02-14', 36);
  line('2026-05-01 10:00:00', RECEIPT, 20, 'B50Oc002.LP01', null, 26);
  line('2026-09-01 10:00:00', RECEIPT, 20, 'B50OC002.LP01', null, 70);
  line('2026-06-01 10:00:00', ISSUE, 20, 'B50Oc002.LP01', null, 23);
  line('2026-10-01 10:00:00', ISSUE, 20, 'B50OC002.LP01', null, 22);
  // บรรทัดที่ต้องไม่ถูกนับ: ยังไม่อนุมัติ / เอกสารไม่กระทบสต็อก / ยังไม่ประมวลผล / ใบกำกับถูกยกเลิก / สินค้าเลิกใช้
  line('2026-11-01 09:00:00', ISSUE, 20, 'B50OC002.LP01', '2028-02-14', 9, { approve: 0 });
  line('2026-11-02 09:00:00', 3, 20, 'B50OC002.LP01', '2028-02-14', 9);
  line('2026-11-03 09:00:00', ISSUE, 20, 'B50OC002.LP01', '2028-02-14', 9, { process: 0 });
  line('2026-11-04 09:00:00', ISSUE, 20, 'B50OC002.LP01', '2028-02-14', 9, { voided: 1 });
  line('2026-11-05 09:00:00', RECEIPT, 13, 'Z1', '2028-02-14', 9);

  // 700129: LOT เดียว 2 EXP / รับ-จ่ายหมด / จ่ายไม่ใส่ EXP / LOT ก่อน SOP ไม่มี EXP / จ่ายด้วย LOT ที่ไม่เคยรับ / จ่ายไม่ใส่ LOT
  line('2025-06-01 09:00:00', RECEIPT, 21, 'H046', '2028-08-01', 7000);
  line('2025-07-01 09:00:00', RECEIPT, 21, 'H046', '2028-08-10', 310);
  line('2024-03-01 09:00:00', RECEIPT, 21, '133772', '2029-07-31', 1755);
  line('2024-04-01 09:00:00', ISSUE, 21, '133772', '2029-07-01', 1755);
  line('2024-05-01 09:00:00', RECEIPT, 21, '104273', '2027-01-01', 20);
  line('2024-06-01 09:00:00', ISSUE, 21, '104273', null, 20);
  line('2023-01-01 09:00:00', RECEIPT, 21, 'OLD01', null, 40);
  line('2025-02-10 09:00:00', ISSUE, 21, 'D384', '2027-05-01', 3058);
  line('2023-06-01 09:00:00', ISSUE, 21, '', null, 500);
  line('2023-06-02 09:00:00', ISSUE, 21, null, null, 7);

  // 300282: จ่ายออกด้วย EXP ปีเพี้ยน 9456 = กลุ่มที่มีแต่ใบจ่าย
  line('2024-07-01 09:00:00', RECEIPT, 22, 'NOLOT', '2027-01-01', 2444);
  line('2025-01-01 09:00:00', ISSUE, 22, 'NOLOT', '9456-12-31', 1963);

  const run = q => sqlite.prepare(r14SqlForSqlite(q.sql)).all(q.params).map(r => ({ ...r }));
  const rows = run(buildR14102Sql({ warehouseName: 'Warehouse' }));
  const groupOf = (sku, lot, exp) => {
    const found = rows.filter(r => r.CF_ITEMID === sku && r.CF_LOTNO === lot && r.CF_EXPIREDATE_TEXT === exp);
    assert.equal(found.length, 1, `ต้องมี 1 แถวของ ${sku} / ${lot} / ${exp}`);
    return found[0];
  };

  // 1 แถว = 1 กลุ่ม (LOT สะกดตรงตัว, EXP) ครบทุกกลุ่ม: กลุ่มยอด 0 กลุ่มติดลบ และกลุ่มไม่มี EXP ก็ส่งมา
  assert.equal(rows.length, 16);
  assert.deepEqual(
    rows.filter(r => r.CF_ITEMID === '800412').map(r => [r.CF_LOTNO, r.CF_EXPIREDATE_TEXT, Number(r.CF_QUANTITY)]).sort(),
    [
      ['B50OC002.LP01', '14/02/2028', -12],
      ['B50OC002.LP01', null, 48],
      ['B50Oc002.LP01', '14/02/2028', -12],
      ['B50Oc002.LP01', null, 3],
    ].sort(),
  );
  const upper = groupOf('800412', 'B50OC002.LP01', '14/02/2028');
  assert.equal(upper.CF_IN_LINE_COUNT, 2);
  assert.equal(upper.CF_FIRST_IN_TRANDATE, '2026-03-06 15:29:12');
  assert.equal(upper.TRANDATE, '2026-12-07 10:17:39');
  const outflowOnly = groupOf('300282', 'NOLOT', '31/12/9456');
  assert.equal(outflowOnly.CF_IN_LINE_COUNT, 0);
  assert.equal(outflowOnly.TRANDATE, null);
  assert.equal(outflowOnly.CF_FIRST_IN_TRANDATE, null);
  assert.equal(Number(outflowOnly.CF_QUANTITY), -1963);
  assert.equal(Number(groupOf('100699', 'LZERO', '30/06/2027').CF_QUANTITY), 0);
  assert.equal(groupOf('100699', 'L1', '30/06/2027').CF_UNITNAME, 'แผง');
  assert.equal(rows.some(r => r.CF_ITEMID === '999002' || !r.CF_LOTNO), false);

  // ค่ากรองสาขา (R14_SYSBRANCHID) ผูกเป็นพารามิเตอร์กับข้อความ SQL ชุดเดียวกับที่ allowlist
  assert.deepEqual(run(buildR14102Sql({ warehouseName: 'Warehouse', sysBranchId: 0 })), rows);
  assert.deepEqual(run(buildR14102Sql({ warehouseName: 'Warehouse', sysBranchId: 1 })), []);

  const snap = transformR14102Rows(rows, {});
  assert.deepEqual(snap.lotMap, {
    '100699': [{ lot: 'L1', qty: 20, exp: '30/06/2027' }],
    '300282': [{ lot: 'NOLOT', qty: 481, exp: '01/01/2027' }],
    '700129': [{ lot: 'H046', qty: 7310, exp: '10/08/2028' }],
    '800412': [{ lot: 'B50OC002.LP01', qty: 27, exp: '14/02/2028' }],
  });
  assert.deepEqual(Object.keys(snap.qrProducts).sort(), ['100699', '300282', '700129', '800412']);
  assert.equal(snap.counts.warningCount, 0);
  sqlite.close();
});

// ── 5. Runner, Execution Plan, Request Dedupe, Error Sanitization, .bat CRLF ──

test('createSyncRunner runs single-flight and merges overlapping requests into one follow-up run', async () => {
  const ran = [];
  let releaseFirst;
  const firstGate = new Promise(r => { releaseFirst = r; });

  const runner = createSyncRunner(async (job) => {
    ran.push(job.target);
    if (ran.length === 1) await firstGate;
  });

  const p1 = runner.request({ target: 'r05106', requestId: '1' });
  runner.request({ target: 'r05105', requestId: '2' });
  runner.request({ target: 'r14102', requestId: '3' });
  assert.equal(runner.isRunning(), true);
  releaseFirst();
  await p1;

  assert.deepEqual(ran, ['r05106', 'all']);
  assert.equal(runner.isRunning(), false);
});

// ทำให้การอ่านเอกสารหนึ่งใน mock Firestore ล้ม (จำลองเน็ตหลุด/Firestore ไม่ตอบ ที่ขอบระบบ)
function failReadsOf(db, fullPath, error) {
  const originalCollection = db.collection.bind(db);
  db.collection = (colName) => {
    const col = originalCollection(colName);
    return {
      ...col,
      doc(docId) {
        const ref = col.doc(docId);
        if (`${colName}/${docId}` !== fullPath) return ref;
        return { ...ref, get: async () => { throw error; } };
      },
    };
  };
  return db;
}

test('executeSyncTarget reports a failure that happens before the first step back to config/agentSync', async () => {
  const db = failReadsOf(
    createMockFirestore({
      'config/agentSync': { requestId: 'req-9', target: 'r14102', status: 'idle', lastHandledRequestId: 'req-8' },
    }),
    'config/factorMap',
    Object.assign(new Error('Failed to get document because the client is offline.'), { code: 'unavailable' }),
  );
  const { conn } = createRecordingMssqlConnection();

  await assert.rejects(() => executeSyncTarget({
    target: 'r14102',
    requestId: 'req-9',
    mssqlConn: conn,
    db,
    FieldValue: { serverTimestamp: () => 'SERVER_TIME' },
  }));

  // หน้าเว็บถือว่าคำขอ "จบแล้ว" เมื่อ lastHandledRequestId ตรงกับคำขอ และแสดง error เมื่อ status = 'error'
  const { status, lastHandledRequestId } = db.store.get('config/agentSync');
  assert.deepEqual({ status, lastHandledRequestId }, { status: 'error', lastHandledRequestId: 'req-9' });
});

test('resolveExecutionPlan automatically fetches r05106 before r14102 when factorMap is missing', () => {
  assert.deepEqual(resolveExecutionPlan('all'), ['r05106', 'r05105', 'r14102']);
  assert.deepEqual(resolveExecutionPlan('r14102', { hasExistingFactorMap: false }), ['r05106', 'r14102']);
  assert.deepEqual(resolveExecutionPlan('r14102', { hasExistingFactorMap: true }), ['r14102']);
});

test('shouldHandleSyncRequest ignores duplicate/handled requests and enforces cooldown', () => {
  const doc = { requestId: 'req-2', target: 'r14102', lastHandledRequestId: 'req-1' };
  assert.equal(shouldHandleSyncRequest(doc, { lastSeenRequestId: null, lastHandledRequestId: 'req-1', lastRunAtMs: 0, cooldownMs: 15_000, nowMs: 50_000 }).handle, true);
  assert.equal(shouldHandleSyncRequest(doc, { lastSeenRequestId: 'req-2', lastHandledRequestId: 'req-1', lastRunAtMs: 0, cooldownMs: 15_000, nowMs: 50_000 }).handle, false);
  assert.deepEqual(
    shouldHandleSyncRequest(doc, { lastSeenRequestId: null, lastHandledRequestId: 'req-1', lastRunAtMs: 45_000, cooldownMs: 15_000, nowMs: 50_000 }),
    { handle: false, reason: 'cooldown', retryInMs: 10_000 },
  );
});

// เอกสาร config/agentSync ปลอม: จำลองพฤติกรรม onSnapshot ของ Firestore ที่เกี่ยวข้อง
// - ส่ง snapshot แรกหลัง subscribe และทุกครั้งที่เอกสารเปลี่ยน
// - หลัง error listener ถูกยกเลิกถาวร (Firestore ไม่ต่อให้เอง) — ต้อง subscribe ใหม่เท่านั้น
function createFakeSyncDoc(initialData) {
  let data = initialData;
  let brokenWith = null; // ตั้งค่าไว้ = listener ที่เปิดใหม่จะพังทันทีด้วย error นี้
  let subscribeCount = 0;
  const listeners = new Set();
  const snap = () => ({ exists: data != null, data: () => data });
  return {
    ref: {
      onSnapshot(onNext, onError) {
        subscribeCount += 1;
        const listener = { onNext, onError };
        listeners.add(listener);
        queueMicrotask(() => {
          if (!listeners.has(listener)) return;
          if (brokenWith) { listeners.delete(listener); onError(brokenWith); return; }
          onNext(snap());
        });
        return () => { listeners.delete(listener); };
      },
      async get() { return snap(); },
    },
    emit(next) {
      data = next;
      for (const l of [...listeners]) l.onNext(snap());
    },
    fail(err, { persist = false } = {}) {
      if (persist) brokenWith = err;
      for (const l of [...listeners]) { listeners.delete(l); l.onError(err); }
    },
    repair() { brokenWith = null; },
    get listenerCount() { return listeners.size; },
    get subscribeCount() { return subscribeCount; },
  };
}

const flushAsync = () => new Promise(resolve => setImmediate(resolve));

test('watchSyncRequests delivers each new request once, whether realtime or poll sees it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const doc = createFakeSyncDoc({ requestId: 'req-1', lastHandledRequestId: 'req-1', status: 'idle' });
  const seen = [];
  const watcher = watchSyncRequests({
    docRef: doc.ref,
    cooldownMs: 15_000,
    pollMs: 60_000,
    getRunState: () => ({ lastHandledRequestId: 'req-1', lastRunAtMs: 0 }),
    onRequest: job => seen.push(`${job.requestId}:${job.target}:${job.reason}`),
  });
  t.after(() => watcher.stop());
  await flushAsync();

  doc.emit({ requestId: 'req-2', target: 'r05105', lastHandledRequestId: 'req-1' });
  await flushAsync();
  t.mock.timers.tick(60_000); // poll อ่านเจอคำขอเดิมซ้ำ → ห้ามส่งซ้ำ
  await flushAsync();

  assert.deepEqual(seen, ['req-2:r05105:realtime']);
  watcher.stop();
  assert.equal(doc.listenerCount, 0, 'stop() ต้องเลิกฟังเอกสาร');
});

test('watchSyncRequests keeps receiving requests in realtime after the listener fails', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const doc = createFakeSyncDoc({ requestId: 'req-1', lastHandledRequestId: 'req-1' });
  const seen = [];
  const errors = [];
  const watcher = watchSyncRequests({
    docRef: doc.ref,
    cooldownMs: 15_000,
    pollMs: 60_000,
    resubscribeDelayMs: 10_000,
    getRunState: () => ({ lastHandledRequestId: 'req-1', lastRunAtMs: 0 }),
    onRequest: job => seen.push(job.requestId),
    onListenerError: async (err, source) => { errors.push(`${source}:${err.code}`); },
  });
  t.after(() => watcher.stop());
  await flushAsync();

  // เช่น token มีปัญหา → Firestore ยกเลิก listener ถาวร (runDaemon จะล็อกอินใหม่ใน onListenerError)
  doc.fail(Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' }));
  await flushAsync();
  t.mock.timers.tick(10_000);
  await flushAsync();

  doc.emit({ requestId: 'req-2', target: 'all', lastHandledRequestId: 'req-1' });
  await flushAsync();

  assert.deepEqual(errors, ['realtime:permission-denied']);
  assert.deepEqual(seen, ['req-2'], 'คำขอใหม่ต้องถึง Agent ทันที ไม่ใช่รอ fallback poll 60 วินาที');
});

test('watchSyncRequests starts a request that arrived during cooldown as soon as the cooldown ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const doc = createFakeSyncDoc({ requestId: 'req-1', lastHandledRequestId: 'req-1' });
  const seen = [];
  const lastRunAtMs = Date.now() - 5_000; // งานก่อนหน้าเริ่มไปเมื่อ 5 วินาทีที่แล้ว
  const watcher = watchSyncRequests({
    docRef: doc.ref,
    cooldownMs: 15_000,
    pollMs: 60_000,
    getRunState: () => ({ lastHandledRequestId: 'req-1', lastRunAtMs }),
    onRequest: job => seen.push(job.requestId),
  });
  t.after(() => watcher.stop());
  await flushAsync();

  doc.emit({ requestId: 'req-2', target: 'r14102', lastHandledRequestId: 'req-1' });
  await flushAsync();
  assert.deepEqual(seen, [], 'ยังอยู่ในช่วง cooldown — ห้ามเริ่ม');

  t.mock.timers.tick(10_000); // ครบ cooldown 15 วินาทีพอดี (ผ่านไปแล้ว 5 + รออีก 10)
  await flushAsync();
  assert.deepEqual(seen, ['req-2'], 'ต้องเริ่มทันทีที่ cooldown หมด ไม่ใช่รอ poll รอบถัดไป (สูงสุด 60 วินาที)');

  t.mock.timers.tick(60_000); // poll รอบถัดไปเห็นคำขอเดิม → ห้ามรันซ้ำ
  await flushAsync();
  assert.deepEqual(seen, ['req-2']);
});

test('watchSyncRequests waits longer between re-subscribes while the listener keeps failing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const doc = createFakeSyncDoc({ requestId: 'req-1', lastHandledRequestId: 'req-1' });
  const watcher = watchSyncRequests({
    docRef: doc.ref,
    cooldownMs: 15_000,
    pollMs: 600_000, // ตัด poll ออกจากช่วงเวลาที่ทดสอบ
    resubscribeDelayMs: 10_000,
    getRunState: () => ({ lastHandledRequestId: 'req-1', lastRunAtMs: 0 }),
    onRequest: () => {},
  });
  t.after(() => watcher.stop());
  await flushAsync();
  const tickAndFlush = async (ms) => { t.mock.timers.tick(ms); await flushAsync(); };

  doc.fail(Object.assign(new Error('quota'), { code: 'resource-exhausted' }), { persist: true });
  await flushAsync();
  assert.equal(doc.subscribeCount, 1);

  await tickAndFlush(10_000);
  assert.equal(doc.subscribeCount, 2, 'ครั้งแรกลองใหม่หลัง 10 วินาที');
  await tickAndFlush(10_000);
  assert.equal(doc.subscribeCount, 2, 'ยังพังต่อ → ครั้งถัดไปต้องรอนานขึ้น (20 วินาที)');
  await tickAndFlush(10_000);
  assert.equal(doc.subscribeCount, 3);

  doc.repair();
  await tickAndFlush(40_000);
  assert.equal(doc.subscribeCount, 4, 'ครั้งที่สามรอ 40 วินาที แล้วต่อติด');
  assert.equal(doc.listenerCount, 1);

  doc.fail(Object.assign(new Error('denied'), { code: 'permission-denied' }));
  await flushAsync();
  await tickAndFlush(10_000);
  assert.equal(doc.subscribeCount, 5, 'ต่อติดแล้วพังรอบใหม่ → กลับมาเริ่มที่ 10 วินาที');
});

test('publicErrorMessage hides LAN IPs/paths and truncates to <= 200 chars', () => {
  const msg1 = publicErrorMessage(new Error('Failed at 192.168.1.50:1433 reading C:\\secret\\file.env'));
  assert.doesNotMatch(msg1, /192\.168\.1\.50/);
  assert.doesNotMatch(msg1, /C:\\secret/);
  assert.ok(msg1.length <= 200);

  const loginErr = Object.assign(new Error('Login failed for user sa'), { code: 'ELOGIN' });
  assert.match(publicErrorMessage(loginErr), /read-only/);
});

test('parseCliArgs and run-wh-agent.bat follow agent-architecture.md Windows requirements', () => {
  assert.deepEqual(parseCliArgs(['--print-sql', 'r14102']), {
    help: false, printSql: true, dryRun: false, once: false, force: false, target: 'r14102',
  });
  assert.deepEqual(parseCliArgs(['--once', '--force', 'r05106']), {
    help: false, printSql: false, dryRun: false, once: true, force: true, target: 'r05106',
  });
  assert.throws(() => parseCliArgs(['--unknown']));

  const batBytes = fs.readFileSync(path.join(AGENT_DIR, 'run-wh-agent.bat'), 'utf8');
  assert.ok(batBytes.includes('\r\n'), 'run-wh-agent.bat must use CRLF line endings');
  assert.match(batBytes, /ping -n 11 127\.0\.0\.1 > nul/);
  assert.doesNotMatch(batBytes, /\btimeout\b/i, 'must not use timeout in headless Task Scheduler');
  assert.match(batBytes, /cd \/d "%~dp0"/);

  assert.match(formatBangkokDate(new Date('2026-12-07T02:00:00Z')), /^7\/12\/2026$/);
  assert.equal(snapshotHash({ b: 1, a: 2 }), snapshotHash({ a: 2, b: 1 }));
  assert.deepEqual(collectLotSettledBoxIds([{ id: 'B1', textExported: true }, { id: 'B2', status: 'closed' }]), ['B1']);
  assert.equal(applyBarcodeMapToCatalog([{ sku: '1', unit: 'u', barcode: 'A' }], { '1__u': ['B'] }).items[0].barcode, 'A,B');
});

test('loadAgentConfig validates Firebase Auth Email/Password config and firestore.rules binds Agent UID', () => {
  assert.throws(
    () => loadAgentConfig({
      agentDir: '/tmp/nonexistent-wh-agent-dir',
      baseEnv: {
        MSSQL_SERVER: '127.0.0.1',
        MSSQL_DATABASE: 'PROMAXX',
        MSSQL_USER: 'wh_ro',
        MSSQL_PASSWORD: 'pw',
        FIREBASE_PROJECT_ID: 'warehousetobranch',
      },
      requireFirestore: true,
      requireMssql: true,
    }),
    /FIREBASE_API_KEY.*FIREBASE_AGENT_EMAIL.*FIREBASE_AGENT_PASSWORD/,
  );

  const cfg = loadAgentConfig({
    agentDir: '/tmp/nonexistent-wh-agent-dir',
    baseEnv: {
      MSSQL_SERVER: '127.0.0.1',
      MSSQL_DATABASE: 'PROMAXX',
      MSSQL_USER: 'wh_ro',
      MSSQL_PASSWORD: 'pw',
      FIREBASE_API_KEY: 'test-key',
      FIREBASE_PROJECT_ID: 'warehousetobranch',
      FIREBASE_AGENT_EMAIL: 'wh-agent@anin.co.th',
      FIREBASE_AGENT_PASSWORD: 'secret-password',
      FIREBASE_AGENT_UID: 'jn9ljbvVjXT81T2LX4DPGGnRf5m2',
    },
    requireFirestore: true,
    requireMssql: true,
  });
  assert.equal(cfg.firebase.email, 'wh-agent@anin.co.th');
  assert.equal(cfg.firebase.expectedUid, 'jn9ljbvVjXT81T2LX4DPGGnRf5m2');

  const authErr = Object.assign(new Error('Firebase: Error (auth/invalid-credential).'), { code: 'auth/invalid-credential' });
  assert.match(publicErrorMessage(authErr), /Firebase/);

  const rulesPath = path.resolve(AGENT_DIR, '..', 'firestore.rules');
  if (fs.existsSync(rulesPath)) {
    const rules = fs.readFileSync(rulesPath, 'utf8');
    assert.match(rules, /jn9ljbvVjXT81T2LX4DPGGnRf5m2/);
  }
});

test('createModularFirestoreAdapter bridges Firebase Client SDK ops to uniform snapshot/batch/tx interface', async () => {
  const store = new Map();
  const fakeOps = {
    collection: (_db, col) => ({ col }),
    doc: (_db, col, id) => ({ path: `${col}/${id}`, id }),
    getDoc: async (ref) => ({
      exists: () => store.has(ref.path),
      id: ref.id,
      data: () => store.get(ref.path),
    }),
    getDocs: async ({ col }) => ({
      docs: [...store.entries()]
        .filter(([k]) => k.startsWith(`${col}/`))
        .map(([k, v]) => ({ id: k.slice(col.length + 1), data: () => v })),
    }),
    setDoc: async (ref, data, opts) => {
      store.set(ref.path, opts?.merge ? { ...(store.get(ref.path) || {}), ...data } : data);
    },
    deleteDoc: async (ref) => { store.delete(ref.path); },
    writeBatch: () => {
      const ops = [];
      return {
        set: (ref, data, opts) => ops.push(() => fakeOps.setDoc(ref, data, opts)),
        delete: (ref) => ops.push(() => fakeOps.deleteDoc(ref)),
        commit: async () => { for (const fn of ops) await fn(); },
      };
    },
    runTransaction: async (_db, fn) => fn({
      get: fakeOps.getDoc,
      set: (ref, data, opts) => { fakeOps.setDoc(ref, data, opts); },
    }),
    onSnapshot: (ref, onNext) => {
      onNext({ exists: () => store.has(ref.path), id: ref.id, data: () => store.get(ref.path) });
      return () => {};
    },
  };

  const db = createModularFirestoreAdapter({}, fakeOps);
  const ref = db.collection('config').doc('agentSync');
  assert.equal((await ref.get()).exists, false);

  await ref.set({ status: 'idle', a: 1 });
  await ref.set({ b: 2 }, { merge: true });
  const snap = await ref.get();
  assert.equal(snap.exists, true);
  assert.deepEqual(snap.data(), { status: 'idle', a: 1, b: 2 });

  const batch = db.batch();
  batch.set(db.collection('boxes').doc('BX-1'), { id: 'BX-1', status: 'exported' });
  await batch.commit();
  const boxes = await db.collection('boxes').get();
  assert.equal(boxes.docs.length, 1);

  let seenStatus = null;
  const unsub = ref.onSnapshot(s => { seenStatus = s.data()?.status; });
  assert.equal(seenStatus, 'idle');
  unsub();
});
