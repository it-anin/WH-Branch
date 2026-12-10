import { createHash } from 'node:crypto';

export const R14_WAREHOUSE_DEFAULT = 'Warehouse';
export const MAX_WARNING_SAMPLES = 50;
export const CATALOG_DOC_LIMIT = 950_000;
export const NAMEMAP_CHUNK_BUDGET = 700_000;
export const NAMEMAP_MAX_CHUNKS = 5;
export const LOTMAP_CHUNK_BUDGET = 700_000;
export const LOTMAP_MAX_CHUNKS = 10;
export const QR_PRODUCTS_CHUNK_BUDGET = 700_000;
export const QR_PRODUCTS_MAX_CHUNKS = 10;

export const DEFAULT_PACKER_CODES = Object.freeze([
  'EMP-01',
  'EMP-02',
  'EMP-03',
  'EMP-04',
  'EMP-05',
  'EMP-06',
]);

export const NOLOC_ZONE = '__noloc';

export const QR_VALIDATION = Object.freeze({
  VALID: 'valid',
  MISSING_LOT: 'missing_lot',
  MISSING_EXP: 'missing_exp',
  INVALID_EXP: 'invalid_exp',
  INVALID_TRANDATE: 'invalid_trandate',
  EXP_CONFLICT: 'exp_conflict',
});

export function cleanText(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

// รักษาเลข 0 นำหน้าของ Barcode/SKU (ตรงกับ toStr ใน ImportBarcodeMap.jsx)
export function toCodeStr(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number') return String(Math.round(value));
  const s = String(value).trim();
  if (/^[\d.]+[eE][+-]?\d+$/.test(s)) return String(Math.round(Number(s)));
  return s;
}

// Normalize ตัวเลขจากข้อความ SQL ให้เสถียรสำหรับ hash โดยไม่เพี้ยนจาก trailing zero
export function parseNumberStrict(value) {
  const s = cleanText(value).replace(/,/g, '');
  if (!s) return null;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

export function approxDocBytes(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

export function snapshotHash(payload) {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(payload)))
    .digest('hex');
}

// ── R05.106: Barcode + Factor + Name Map (parity กับ src/components/ImportBarcodeMap.jsx) ──
export function transformR05106Rows(rows = []) {
  const barcodeMap = {};
  const factorMap = {};
  const nameMap = {};

  for (const row of rows || []) {
    const barcode = toCodeStr(row?.CF_BARCODE ?? row?.barcode);
    const sku = toCodeStr(row?.CF_ITEMID ?? row?.sku);
    const unit = cleanText(row?.CF_UNITNAME ?? row?.unit);
    if (!sku) continue;

    const key = `${sku}__${unit}`;

    const factor = Number(row?.CF_BASEMULTIPLE ?? row?.factor);
    if (Number.isFinite(factor) && factor > 0 && !(key in factorMap)) {
      factorMap[key] = factor;
    }

    const name = cleanText(row?.CF_ITEMNAME ?? row?.name);
    if (name && !(sku in nameMap)) {
      nameMap[sku] = name;
    }

    if (barcode) {
      if (!barcodeMap[key]) barcodeMap[key] = [];
      if (!barcodeMap[key].includes(barcode)) barcodeMap[key].push(barcode);
    }
  }

  // เรียง barcode ในแต่ละ key ให้ hash เสถียรไม่ขึ้นกับลำดับของ SQL
  const sortedBarcodeForHash = {};
  for (const key of Object.keys(barcodeMap).sort()) {
    sortedBarcodeForHash[key] = [...barcodeMap[key]].sort();
  }

  const hash = snapshotHash({
    barcodeMap: sortedBarcodeForHash,
    factorMap,
    nameMap,
  });

  return {
    barcodeMap,
    factorMap,
    nameMap,
    hash,
    stats: {
      rowCount: (rows || []).length,
      barcodeKeyCount: Object.keys(barcodeMap).length,
      factorKeyCount: Object.keys(factorMap).length,
      skuCount: Object.keys(nameMap).length,
    },
  };
}

// ── R05.105: Cost Map (parity กับ src/components/ImportCostMap.jsx) ──
export function transformR05105Rows(rows = []) {
  const costMap = {};

  for (const row of rows || []) {
    const levelNo = cleanText(row?.CF_LEVELNO ?? row?.levelNo ?? '4');
    if (levelNo !== '4') continue;

    const sku = cleanText(row?.CF_ITEMID ?? row?.sku);
    const unit = cleanText(row?.CF_UNITNAME ?? row?.unit);
    const cost = parseNumberStrict(row?.CF_FMLPRICE ?? row?.cost);
    if (sku && unit && cost !== null) {
      costMap[`${sku}__${unit}`] = cost;
    }
  }

  const hash = snapshotHash({ costMap });

  return {
    costMap,
    hash,
    stats: {
      rowCount: (rows || []).length,
      costKeyCount: Object.keys(costMap).length,
    },
  };
}

// ── R14.102: LOT + EXP + QR Products (parity กับ src/r14QrHelpers.js) ──
function utcTimestamp(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  const value = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(value);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return null;
  }
  return value;
}

export function parseTransactionTimestamp(value) {
  if (value instanceof Date) {
    const ts = value.getTime();
    return Number.isFinite(ts) ? ts : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Date.UTC(1899, 11, 30) + Math.round(value * 86_400_000);
  }

  const text = cleanText(value);
  if (!text) return null;

  const thaiStyle = text.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/,
  );
  if (thaiStyle) {
    return utcTimestamp(
      Number(thaiStyle[3]),
      Number(thaiStyle[2]),
      Number(thaiStyle[1]),
      Number(thaiStyle[4] || 0),
      Number(thaiStyle[5] || 0),
      Number(thaiStyle[6] || 0),
      Number((thaiStyle[7] || '').padEnd(3, '0') || 0),
    );
  }

  const isoStyle = text.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z)?)?$/,
  );
  if (isoStyle) {
    return utcTimestamp(
      Number(isoStyle[1]),
      Number(isoStyle[2]),
      Number(isoStyle[3]),
      Number(isoStyle[4] || 0),
      Number(isoStyle[5] || 0),
      Number(isoStyle[6] || 0),
      Number((isoStyle[7] || '').padEnd(3, '0') || 0),
    );
  }

  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const serial = Number(text);
    if (Number.isFinite(serial)) {
      return Date.UTC(1899, 11, 30) + Math.round(serial * 86_400_000);
    }
  }
  return null;
}

function expiryParts(value) {
  const text = cleanText(value);
  const match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const timestamp = utcTimestamp(year, month, day);
  return timestamp == null ? null : { day, month, year, timestamp };
}

function factorFor(factorMap, sku, unit) {
  const factor = Number(factorMap?.[`${sku}__${unit}`] ?? 1);
  return Number.isFinite(factor) ? factor : 1;
}

function createWarningCollector() {
  const samples = [];
  const byCode = {};
  let total = 0;
  return {
    add(code, details = {}) {
      total += 1;
      byCode[code] = (byCode[code] || 0) + 1;
      if (samples.length < MAX_WARNING_SAMPLES) samples.push({ code, ...details });
    },
    result() {
      return { samples, total, byCode };
    },
  };
}

function lotValidation(group, lot, candidates) {
  if (!lot) return QR_VALIDATION.MISSING_LOT;
  if (group.hasInvalidTransactionDate) return QR_VALIDATION.INVALID_TRANDATE;
  if (candidates.length > 1) return QR_VALIDATION.EXP_CONFLICT;
  const exp = candidates[0] || '';
  if (!exp) return QR_VALIDATION.MISSING_EXP;
  if (!expiryParts(exp)) return QR_VALIDATION.INVALID_EXP;
  return QR_VALIDATION.VALID;
}

function countLots(map) {
  return Object.values(map).reduce(
    (total, value) => total + (Array.isArray(value) ? value.length : value?.lots?.length || 0),
    0,
  );
}

// แถวจาก SQL บอกจำนวนบรรทัดใบรับในกลุ่ม (CF_IN_LINE_COUNT, 0 = กลุ่มที่มีแต่ใบจ่าย)
// แถวรูปแบบไฟล์ R14.102.CSV ไม่มีคอลัมน์นี้ และไฟล์พิมพ์เฉพาะบรรทัดใบรับ จึงนับเป็นใบรับทุกแถว
function isReceiptRow(row) {
  const count = row?.CF_IN_LINE_COUNT;
  if (count === undefined || count === null || cleanText(count) === '') return true;
  return Number(count) > 0;
}

// EXP ที่ไกลกว่าตามวันที่จริง (เทียบตัวอักษรไม่ได้: "31/12/2027" มากกว่า "01/03/2028")
function laterExp(a, b) {
  const ta = expiryParts(a)?.timestamp ?? Number.NEGATIVE_INFINITY;
  const tb = expiryParts(b)?.timestamp ?? Number.NEGATIVE_INFINITY;
  if (ta !== tb) return ta > tb ? a : b;
  return a > b ? a : b;
}

function createLotGroup() {
  return {
    qty: 0,
    firstReceiptBySpelling: new Map(), // ตัวสะกดที่มีใบรับ → เวลาใบรับแรกสุดของตัวสะกดนั้น
    hasExpReceipt: false,
    latestExpReceipt: Number.NEGATIVE_INFINITY,
    expCandidates: new Set(),
    hasInvalidTransactionDate: false,
  };
}

function addReceipt(group, { lot, exp, receivedAt, firstReceivedAt }) {
  if (receivedAt == null) group.hasInvalidTransactionDate = true;
  const first = firstReceivedAt ?? Number.POSITIVE_INFINITY;
  const known = group.firstReceiptBySpelling.get(lot);
  if (known === undefined || first < known) group.firstReceiptBySpelling.set(lot, first);

  if (!exp) return;
  group.hasExpReceipt = true;
  const at = receivedAt ?? Number.NEGATIVE_INFINITY;
  if (at > group.latestExpReceipt) {
    group.latestExpReceipt = at;
    group.expCandidates = new Set([exp]);
  } else if (at === group.latestExpReceipt) {
    group.expCandidates.add(exp);
  }
}

// ตัวสะกดของใบรับแรกสุด (เวลาเท่ากัน → รหัสอักขระน้อยสุด): ใบรับใหม่ไม่ทำให้ตัวสะกดเปลี่ยน
function firstReceiptSpelling(group) {
  let best = null;
  for (const [lot, first] of group.firstReceiptBySpelling) {
    if (best === null || first < best.first || (first === best.first && lot < best.lot)) {
      best = { lot, first };
    }
  }
  return best?.lot ?? '';
}

// ── R14.102: นับยอดต่อ LOT แบบรายงาน R01.119 (ผู้ใช้ยืนยัน 10 ธ.ค. 2026) ──
// รับแถวกลุ่มย่อย (LOT สะกดตรงตัว, EXP) จาก buildR14102Sql แล้วรวมเป็น 1 รายการต่อ LOT:
//   1) ยอด = ผลรวมทุกกลุ่มของ LOT รวมบรรทัดไม่มี EXP และกลุ่มที่มีแต่ใบจ่าย
//      ตัวสะกดที่ต่างกันแค่ตัวพิมพ์เล็ก/ใหญ่ = LOT เดียวกัน (ฐานข้อมูล ProMaxx ไม่สนตัวพิมพ์ จึงหักสต็อกรวมกันอยู่แล้ว)
//   2) ขึ้นหน้าแพ็ค/หน้า QR เฉพาะ LOT ที่ยอด > 0 และมีใบรับเข้าที่ระบุ EXP อย่างน้อย 1 บรรทัด (SOP รับสินค้า 2024)
//      → LOT ก่อน SOP ที่ไม่เคยรับเข้าแบบมี EXP ไม่ขึ้น
//   3) EXP = EXP ของใบรับล่าสุดที่ระบุ EXP (เวลาเท่ากันหลายค่า → หน้าแพ็คใช้ EXP ไกลสุด, หน้า QR แจ้ง exp_conflict)
//      บรรทัดไม่มี EXP และกลุ่มที่มีแต่ใบจ่ายใช้หักยอดอย่างเดียว ไม่ใช้เลือก EXP และไม่ทำให้หน้า QR ขึ้น invalid_trandate
//   4) ตัวสะกดของ LOT = ตัวสะกดของใบรับแรกสุด ใช้ตัวเดียวกันทั้ง lotMap และ qrProducts
// ผลลัพธ์ไม่ขึ้นกับลำดับแถว · ปุ่มอัปไฟล์สำรองฝั่งเว็บ (src/r14QrHelpers.js) ยังคิดแบบเดิม ไม่รวมตัวพิมพ์เล็ก/ใหญ่
export function transformR14102Rows(rows = [], factorMap = {}, { warehouseName = R14_WAREHOUSE_DEFAULT } = {}) {
  const targetWarehouse = cleanText(warehouseName) || R14_WAREHOUSE_DEFAULT;
  const safeRows = Array.isArray(rows) ? rows : [];

  const lotGroupsBySku = new Map();
  const latestNames = new Map();
  const warningCollector = createWarningCollector();
  let warehouseRowCount = 0;

  safeRows.forEach((row, index) => {
    const warehouse = cleanText(row?.CF_WAREHOUSE_NAME ?? row?.warehouse);
    if (warehouse !== targetWarehouse) return;
    warehouseRowCount += 1;

    const rowNum = index + 2;
    const sku = cleanText(row?.CF_ITEMID ?? row?.sku);
    if (!sku) {
      warningCollector.add('missing_sku', { row: rowNum });
      return;
    }
    const parsedQty = parseNumberStrict(row?.CF_QUANTITY ?? row?.qty);
    if (parsedQty === null) {
      warningCollector.add('invalid_qty', { row: rowNum, sku });
      return;
    }

    const lot = cleanText(row?.CF_LOTNO ?? row?.lot);
    const unit = cleanText(row?.CF_UNITNAME ?? row?.unit);
    if (!lotGroupsBySku.has(sku)) lotGroupsBySku.set(sku, new Map());
    const groups = lotGroupsBySku.get(sku);
    const lotKey = lot.toUpperCase();
    if (!groups.has(lotKey)) groups.set(lotKey, createLotGroup());
    const group = groups.get(lotKey);
    group.qty += parsedQty * factorFor(factorMap, sku, unit);

    if (!isReceiptRow(row)) return; // กลุ่มที่มีแต่ใบจ่าย: หักยอดอย่างเดียว

    const receivedRaw = row?.TRANDATE ?? row?.CF_TRANDATE;
    const receivedAt = parseTransactionTimestamp(receivedRaw);
    addReceipt(group, {
      lot,
      exp: cleanText(row?.CF_EXPIREDATE_TEXT ?? row?.exp),
      receivedAt,
      firstReceivedAt: parseTransactionTimestamp(row?.CF_FIRST_IN_TRANDATE ?? receivedRaw),
    });

    const name = cleanText(row?.CF_ITEMNAME ?? row?.name);
    const nameAt = receivedAt ?? Number.NEGATIVE_INFINITY;
    const currentName = latestNames.get(sku);
    if (
      !currentName
      || nameAt > currentName.timestamp
      || (nameAt === currentName.timestamp && name)
    ) {
      latestNames.set(sku, { name, timestamp: nameAt });
    }
  });

  const lotMap = {};
  const qrProducts = {};
  for (const sku of [...lotGroupsBySku.keys()].sort()) {
    const shown = [];
    for (const group of lotGroupsBySku.get(sku).values()) {
      if (group.qty > 0 && group.hasExpReceipt) shown.push({ lot: firstReceiptSpelling(group), group });
    }
    if (!shown.length) continue;
    shown.sort((a, b) => a.lot.localeCompare(b.lot, undefined, { numeric: true }));

    const lots = [];
    const qrLots = [];
    for (const { lot, group } of shown) {
      const candidates = [...group.expCandidates].sort((a, b) => a.localeCompare(b));
      if (lot) {
        const exp = candidates.reduce(laterExp, '');
        lots.push({ lot, qty: group.qty, ...(exp ? { exp } : {}) });
      }
      const validation = lotValidation(group, lot, candidates);
      qrLots.push({
        lot,
        exp: candidates.length === 1 ? candidates[0] : '',
        validation,
        ...(validation === QR_VALIDATION.EXP_CONFLICT ? { expCandidates: candidates } : {}),
      });
      if (validation !== QR_VALIDATION.VALID) {
        warningCollector.add(validation, { sku, lot, expCandidates: candidates });
      }
    }
    if (lots.length) lotMap[sku] = lots;

    const name = latestNames.get(sku)?.name || '';
    if (!name) warningCollector.add('missing_name', { sku });
    qrProducts[sku] = { sku, name, lots: qrLots };
  }

  const warningResult = warningCollector.result();
  const counts = {
    inputRowCount: safeRows.length,
    warehouseRowCount,
    lotSkuCount: Object.keys(lotMap).length,
    lotCount: countLots(lotMap),
    qrSkuCount: Object.keys(qrProducts).length,
    qrLotCount: countLots(qrProducts),
    warningCount: warningResult.total,
    warningCounts: warningResult.byCode,
  };

  const hash = snapshotHash({
    warehouse: targetWarehouse,
    lotMap,
    qrProducts,
    counts: {
      inputRowCount: counts.inputRowCount,
      warehouseRowCount: counts.warehouseRowCount,
      lotSkuCount: counts.lotSkuCount,
      lotCount: counts.lotCount,
      qrSkuCount: counts.qrSkuCount,
      qrLotCount: counts.qrLotCount,
      warningCount: counts.warningCount,
    },
  });

  return {
    lotMap,
    qrProducts,
    isR14102: true,
    warehouse: targetWarehouse,
    warnings: warningResult.samples,
    counts,
    hash,
  };
}

// ── Shared WH-Branch catalog / settledBox / sharding helpers (parity กับ App.jsx & warehouseHelpers.js) ──

export function isUrgentItem(item) {
  return item?.urgent === true || Boolean(item?.branch);
}

export function zoneOf(location) {
  const m = String(location || '').match(/^([A-Za-z]+)/);
  return m ? m[1].toUpperCase() : NOLOC_ZONE;
}

export function zoneOfItem(item) {
  return isUrgentItem(item) ? NOLOC_ZONE : zoneOf(item?.location);
}

export function applyBarcodeMapToCatalog(items = [], barcodeMap = {}) {
  const skuBarcodes = {};
  for (const [key, barcodes] of Object.entries(barcodeMap || {})) {
    const sku = key.split('__')[0];
    if (!skuBarcodes[sku]) skuBarcodes[sku] = [];
    for (const barcode of barcodes || []) {
      if (barcode && !skuBarcodes[sku].includes(barcode)) skuBarcodes[sku].push(barcode);
    }
  }

  const mergeBarcodes = (...groups) => {
    const merged = [];
    for (const barcode of groups.flat()) {
      const value = cleanText(barcode);
      if (value && !merged.includes(value)) merged.push(value);
    }
    return merged;
  };

  let changed = false;
  const updated = (items || []).map(item => {
    const key = `${item.sku}__${item.unit}`;
    const barcodes = mergeBarcodes(
      item.barcode ? String(item.barcode).split(',') : [],
      barcodeMap?.[key] || [],
      skuBarcodes[item.sku] || [],
    );
    const nextBarcode = barcodes.join(',');
    if (barcodes.length > 0 && nextBarcode !== item.barcode) {
      changed = true;
      return { ...item, barcode: nextBarcode };
    }
    return item;
  });

  return { items: updated, changed };
}

export function computeCatalogByPacker(items = [], assignments = {}, packerCodes = DEFAULT_PACKER_CODES) {
  const orderedCodes = [
    ...packerCodes,
    ...Object.keys(assignments || {}).filter(code => !packerCodes.includes(code)),
  ];
  const result = Object.fromEntries(orderedCodes.map(code => [code, []]));
  for (const item of items || []) {
    const zone = zoneOfItem(item);
    const owner = orderedCodes.find(code => (assignments?.[code] || []).includes(zone));
    if (owner) result[owner].push(item);
  }
  return result;
}

export function collectLotSettledBoxIds(boxes = []) {
  return (boxes || [])
    .filter(box => box?.id && (
      box.textExported === true || box.status === 'exported' || box.status === 'received'
    ))
    .map(box => box.id);
}

export function splitIntoChunks(entries, budget, maxChunks, code) {
  const chunks = [];
  let current = [];
  let currentSize = 0;

  for (const entry of entries) {
    const size = approxDocBytes(entry) + 1;
    if (size > budget) {
      const error = new Error(`${code}-entry`);
      error.code = `${code}-entry`;
      throw error;
    }
    if (currentSize + size > budget && current.length > 0) {
      chunks.push(current);
      current = [];
      currentSize = 0;
    }
    current.push(entry);
    currentSize += size;
  }
  if (current.length > 0) chunks.push(current);

  if (chunks.length > maxChunks) {
    const error = new Error(code);
    error.code = code;
    throw error;
  }
  return chunks;
}

// ข้อความ error สาธารณะที่ส่งขึ้น Firestore (config/agentSync) — สั้น ≤ 200 ตัวอักษร
// ตัดรายละเอียดเครื่อง/IP/รหัสผ่านออก (ตามกฎความปลอดภัยข้อ 5 ใน agent-architecture.md)
export function publicErrorMessage(err) {
  const raw = String(err?.message || err?.code || 'เกิดข้อผิดพลาดไม่ทราบสาเหตุ');
  const code = String(err?.code || '').toUpperCase();

  if (code === 'ELOGIN' || /login failed/i.test(raw)) {
    return 'เข้าสู่ระบบ SQL Server ไม่สำเร็จ (ตรวจสอบบัญชี read-only ใน .env)';
  }
  if (code === 'ETIMEOUT' || /timeout/i.test(raw)) {
    return 'ดึงข้อมูลจาก SQL Server เกินเวลาที่กำหนด กรุณาลองใหม่';
  }
  if (code === 'ESOCKET' || code === 'ECONNREFUSED' || code === 'ENOTFOUND' || /failed to connect/i.test(raw)) {
    return 'เชื่อมต่อ SQL Server ไม่ได้ (ตรวจสอบบริการ SQL ในเครื่องคลัง)';
  }
  if (/permission was denied|select permission/i.test(raw)) {
    return 'บัญชี SQL ไม่มีสิทธิ์อ่านตารางที่ต้องใช้ (ตรวจสอบ GRANT SELECT)';
  }
  if (/^AUTH\/|invalid-credential|wrong-password|user-not-found/i.test(code) || /auth\/invalid-credential/i.test(raw)) {
    return 'ล็อกอินบัญชี Firebase ของ Agent ไม่สำเร็จ (ตรวจสอบอีเมล/รหัสผ่านใน .env)';
  }
  if (/lot-map-too-large|qr-products-too-large|name-map-too-large/i.test(raw)) {
    return 'ข้อมูลมีขนาดใหญ่เกินเพดานเอกสาร Firestore กรุณาแจ้งผู้ดูแลระบบ';
  }
  if (/lot-map-empty|qr-products-empty|r05106-empty|r05105-empty/i.test(raw)) {
    return 'ไม่พบข้อมูลจาก SQL กรุณาตรวจสอบเงื่อนไขคลังและสถานะสินค้าในระบบ';
  }

  // Fallback: ตัด IP, path Windows/Unix และช่องว่างซ้ำออก
  const sanitized = raw
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[host]')
    .replace(/[A-Za-z]:\\[^\s]+/g, '[path]')
    .replace(/\/(?:home|Users|var|etc|opt|tmp)\/[^\s]+/g, '[path]')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitized.slice(0, 200) || 'เกิดข้อผิดพลาดระหว่างดึงข้อมูลจาก SQL';
}
