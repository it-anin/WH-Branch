import { isUrgentItem, lookupFactor, picklistRunKey, resolvePackedBoxBranch, zoneOfItem } from './units.js';

export const HISTORY_RETENTION_DAYS = 30;

export function shouldSubscribeToProgress({
  isAndroid = false,
  role = null,
  tab = null,
  hasMatchingBranchCatalog = false,
} = {}) {
  if (isAndroid) return false;
  if (role === 'warehouse') return tab === 'flow' || tab === 'list';
  if (role === 'branch') return tab === 'flow' && Boolean(hasMatchingBranchCatalog);
  return false;
}

export function shouldSubscribeToHistory({ isAndroid = false, role = null, tab = null } = {}) {
  return !isAndroid && role === 'warehouse' && tab === 'list';
}

/**
 * ดึงรหัสสาขาจากชื่อไฟล์ Picklist ทั้งแบบปกติและเบิกด่วน:
 * - เบิกด่วน (รูปแบบหลัก): Picklist_เบิกด่วน_SRC, Picklist-เบิกด่วน-KKL, Picklist เบิกด่วน SSS → 'SRC' / 'KKL' / 'SSS'
 * - ปกติ หรือเบิกด่วนรูปแบบเดิม: Picklist_SRC, Picklist_KKL_เบิกด่วน → 'SRC' / 'KKL'
 * รหัสสาขาต้องขึ้นต้นด้วยตัวอักษรภาษาอังกฤษ เพื่อไม่ให้จับตัวเลขวันที่ (เช่น 20261220) เป็นรหัสสาขา
 */
export function extractPicklistBranch(filename) {
  const base = String(filename ?? '')
    .trim()
    .replace(/\.(csv|xlsx|xls)$/i, '');
  if (!base) return null;

  const afterUrgent = base.match(/picklist[\s_-]*เบิกด่วน[\s_-]+([A-Za-z][A-Za-z0-9]*)/i);
  if (afterUrgent) return afterUrgent[1].toUpperCase();

  const afterPicklist = base.match(/picklist[\s_-]+([A-Za-z][A-Za-z0-9]*)/i);
  if (afterPicklist) return afterPicklist[1].toUpperCase();

  return null;
}

export const RECEIVE_PROBLEM_TYPE_OPTIONS = [
  { value: 'damaged', label: 'ชำรุด' },
  { value: 'lot_exp_mismatch', label: 'LOT/EXP ไม่ตรง' },
  { value: 'wrong_item', label: 'สินค้าผิด' },
  { value: 'other', label: 'อื่น ๆ' },
];

export const RECEIVE_PROBLEM_STATUSES = new Set([
  'draft',
  'pending_recheck',
  'submitted',
  'resolved',
]);

const numberOrZero = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const cleanText = (value) => String(value ?? '').trim();

// Receiving always accepts a recognized barcode. Cost only controls whether the
// operator may type a quantity after the first scan; it must never force a
// high-value carton/pack to be broken down and scanned as smaller units.
export function receiveBarcodePolicy(costMap, sku, unit, threshold = 1000) {
  const cost = numberOrZero(costMap?.[`${cleanText(sku)}__${cleanText(unit)}`]);
  return {
    cost,
    scanAllowed: true,
    quantityEditable: cost <= threshold,
  };
}

// Deterministic Firestore id: one receive problem per box + SKU. Encoding each
// segment also prevents a slash in an imported box/SKU from becoming a path.
export function receiveProblemId(boxId, sku) {
  const encodeSegment = value => encodeURIComponent(cleanText(value)).replace(/_/g, '%5F');
  return `${encodeSegment(boxId)}__${encodeSegment(sku)}`;
}

export function normalizeReceiveProblem(input, now = Date.now()) {
  const boxId = cleanText(input?.boxId);
  const sku = cleanText(input?.sku);
  const status = RECEIVE_PROBLEM_STATUSES.has(input?.status) ? input.status : 'draft';
  const allowedTypes = new Set(RECEIVE_PROBLEM_TYPE_OPTIONS.map(option => option.value));
  const types = [...new Set((input?.types || []).filter(type => allowedTypes.has(type)))];
  const affected = Number(input?.affectedQty);
  const affectedQty = Number.isInteger(affected) && affected > 0 ? affected : null;
  const createdAt = Number.isFinite(Number(input?.createdAt)) ? Number(input.createdAt) : now;

  return {
    ...input,
    id: receiveProblemId(boxId, sku),
    boxId,
    sku,
    name: cleanText(input?.name),
    barcode: cleanText(input?.barcode),
    unit: cleanText(input?.unit),
    lotExpRows: (input?.lotExpRows || []).map(row => ({
      lot: cleanText(row?.lot),
      exp: cleanText(row?.exp),
    })),
    types,
    affectedQty,
    note: cleanText(input?.note),
    image: input?.image || null,
    imageName: cleanText(input?.imageName),
    reportedBy: input?.reportedBy || null,
    status,
    createdAt,
    updatedAt: now,
  };
}

export function upsertReceiveProblemList(problems, problem) {
  const next = normalizeReceiveProblem(problem, problem?.updatedAt || Date.now());
  return [...(problems || []).filter(item => item.id !== next.id), next]
    .sort((a, b) => numberOrZero(a.createdAt) - numberOrZero(b.createdAt));
}

// Some receive outcomes (pharmacist confirming a short/excess recheck with no
// per-SKU report attached) only ever write a note onto the box document itself
// — no receiveProblems doc is created. This is the same signal the index list
// uses to decide a box "has a problem"; reused by the detail dialog fallback.
export function boxHasLegacyProblemData(box) {
  return Boolean(
    box?.problemReviewed
    || box?.problemResolved
    || numberOrZero(box?.problemCount) > 0
    || (box?.problemIds || []).length > 0
    || box?.problemType === 'item'
    || box?.problemType === 'mixed'
    || cleanText(box?.problemNote)
    || box?.problemImage
  );
}

const BOX_PROBLEM_TYPE_LABELS = {
  incomplete: 'สแกน/นับไม่ครบ',
  mixed: 'ขาด/เกินหลังรีเช็ค',
  item: 'แจ้งปัญหาสินค้า (ราย SKU)',
};

export function boxProblemTypeLabel(type) {
  return BOX_PROBLEM_TYPE_LABELS[type] || type || 'ไม่ระบุประเภทปัญหา';
}

// History keeps only a box snapshot, while receive problem documents (including
// inline evidence images) remain in their own collection. Select defensively by
// Box ID and keep the original report order for the read-only history dialog.
// `box` is optional — when the receiveProblems collection has nothing for this
// box (see boxHasLegacyProblemData above) but the box snapshot itself carries a
// problem note, synthesize a single box-level entry so the detail dialog isn't
// empty while the index list (which reads the same box fields) still lists it.
export function selectHistoryReceiveProblems(problems, boxId, box = null) {
  const target = cleanText(boxId);
  if (!target) return [];
  const matched = (problems || [])
    .filter(problem => cleanText(problem?.boxId) === target)
    .sort((a, b) => numberOrZero(a?.createdAt) - numberOrZero(b?.createdAt));
  if (matched.length > 0 || !boxHasLegacyProblemData(box)) return matched;
  return [{
    id: `${target}__box-level`,
    isBoxLevel: true,
    boxId: target,
    problemType: box?.problemType || null,
    note: cleanText(box?.problemNote),
    image: box?.problemImage || null,
    reportedBy: box?.problemBy || null,
    at: box?.problemAt || null,
  }];
}

export function selectProblemHistoryBoxes(boxes, historyEntries, problems = []) {
  const byId = new Map();
  const add = (box, historyClearedAt = null) => {
    const id = cleanText(box?.id);
    if (!id || !boxHasLegacyProblemData(box)) return;
    byId.set(id, { ...box, id, historyClearedAt });
  };

  (historyEntries || []).forEach(entry => {
    (entry?.boxes || []).forEach(box => add(box, entry?.clearedAt || null));
  });
  // Current live boxes win if the same ID is also present in a history snapshot.
  (boxes || []).forEach(box => add(box, null));

  // Problem documents outlive the active box list. Include them directly so a
  // report remains discoverable even when its box snapshot is no longer around.
  const problemsByBox = new Map();
  (problems || []).forEach(problem => {
    const boxId = cleanText(problem?.boxId);
    if (!boxId || problem?.status === 'draft') return;
    const current = problemsByBox.get(boxId) || [];
    current.push(problem);
    problemsByBox.set(boxId, current);
  });
  problemsByBox.forEach((boxProblems, boxId) => {
    const existing = byId.get(boxId) || { id: boxId };
    const problemIds = [...new Set(boxProblems.map(problem => cleanText(problem?.id)).filter(Boolean))];
    const latestProblemAt = Math.max(...boxProblems.map(problem => numberOrZero(
      problem?.resolvedAt || problem?.submittedAt || problem?.updatedAt || problem?.createdAt,
    )));
    byId.set(boxId, {
      ...existing,
      id: boxId,
      problemReviewed: true,
      problemResolved: boxProblems.every(problem => problem?.status === 'resolved'),
      problemCount: problemIds.length || boxProblems.length,
      problemIds,
      problemUpdatedAt: latestProblemAt,
    });
  });

  return [...byId.values()].sort((a, b) => {
    const bTime = numberOrZero(b?.problemUpdatedAt || b?.receivedAt || b?.closedAt || b?.createdAt);
    const aTime = numberOrZero(a?.problemUpdatedAt || a?.receivedAt || a?.closedAt || a?.createdAt);
    return bTime - aTime || String(b.id).localeCompare(String(a.id));
  });
}

export function problemTypeLabels(types) {
  const labels = Object.fromEntries(RECEIVE_PROBLEM_TYPE_OPTIONS.map(option => [option.value, option.label]));
  return (types || []).map(type => labels[type] || type);
}

// Outbound normally receives only submitted problems. Older boxes can already
// have problemReviewed=true while their documents are still pending_recheck
// because the old "แจ้งคลังสินค้า" action updated only the box. In that exact
// reviewed state, pending_recheck is safe to treat as warehouse work.
export function selectWarehouseReceiveProblems(box, problems = []) {
  const boxId = cleanText(box?.id);
  const expectedIds = [...new Set((box?.problemIds || []).map(cleanText).filter(Boolean))];
  const acceptedStatuses = box?.problemReviewed
    ? new Set(['submitted', 'pending_recheck'])
    : new Set(['submitted']);
  const acceptedById = new Map();

  (problems || []).forEach(problem => {
    const id = cleanText(problem?.id);
    if (!id || cleanText(problem?.boxId) !== boxId || !acceptedStatuses.has(problem?.status)) return;
    acceptedById.set(id, problem);
  });

  const selected = expectedIds.length > 0
    ? expectedIds.map(id => acceptedById.get(id)).filter(Boolean)
    : [...acceptedById.values()];
  const expectedCount = expectedIds.length > 0
    ? expectedIds.length
    : Math.max(0, Math.trunc(numberOrZero(box?.problemCount)));
  const missingIds = expectedIds.filter(id => !acceptedById.has(id));
  const missingCount = Math.max(0, expectedCount - selected.length);

  return {
    problems: selected,
    expectedIds,
    expectedCount,
    missingIds,
    missingCount,
    complete: missingIds.length === 0 && missingCount === 0,
  };
}

export function receiveProblemSkuFromId(problemId) {
  const value = cleanText(problemId);
  const separator = value.indexOf('__');
  if (separator < 0) return '';
  try {
    return decodeURIComponent(value.slice(separator + 2));
  } catch {
    return value.slice(separator + 2);
  }
}

// Keeps loading, validation and the atomic box/problem status transition in
// one reusable operation. Errors deliberately propagate so the UI never shows
// a false success and can leave the action enabled for a retry.
export async function notifyWarehouseReceiveProblems({
  box,
  problemNote = '',
  loadReceiveProblems,
  commitReceiveOutcome,
}) {
  if (!box?.id) {
    const error = new Error('receive-box-missing');
    error.code = 'receive-box-missing';
    throw error;
  }
  if (typeof loadReceiveProblems !== 'function' || typeof commitReceiveOutcome !== 'function') {
    const error = new Error('receive-problem-workflow-unavailable');
    error.code = 'receive-problem-workflow-unavailable';
    throw error;
  }

  const loadedProblems = await loadReceiveProblems(box.id);
  // Clicking "แจ้งคลังสินค้า" is the explicit review action, so legacy
  // pending_recheck documents are eligible to be promoted in this operation.
  const problemState = selectWarehouseReceiveProblems(
    { ...box, problemReviewed: true },
    loadedProblems,
  );
  if (!problemState.complete) {
    const error = new Error('receive-problems-incomplete');
    error.code = 'receive-problems-incomplete';
    error.problemState = problemState;
    throw error;
  }

  const patch = { problemNote, problemReviewed: true };
  const savedProblems = await commitReceiveOutcome(
    box.id,
    patch,
    problemState.problems,
    'submitted',
  );
  return { patch, savedProblems, problemState };
}

export function receiveProblemBoxAction(box) {
  if (!box?.problemReported || box?.problemResolved) return 'continue';
  // Once the branch explicitly sends the problem to the warehouse, Android
  // must not reopen the old count recheck while the warehouse is editing it.
  if (box?.problemReviewed) return 'wait_warehouse';
  if (box?.problemType === 'incomplete') return 'recheck';
  return 'wait_resolution';
}

export function isReceiveVerificationComplete({
  recheckMode = false,
  verifyItems = [],
  scanCounts = {},
} = {}) {
  // Warehouse edits can make every original count difference disappear. That
  // is a valid zero-target recheck, not a state that should remain stuck at 0/0.
  if (recheckMode && verifyItems.length === 0) return true;
  return verifyItems.length > 0 && verifyItems.every(item =>
    numberOrZero(scanCounts?.[item?.sku]) >= expectedBaseQty(item)
  );
}

export function receiveProblemRoute({ result, recheckMode = false, isPharmacist = false, hasProblems = false }) {
  if (result === 'ok') {
    return hasProblems
      ? { action: 'submit_problem', problemStatus: 'submitted', problemType: 'item' }
      : { action: 'receive_pending', problemStatus: null, problemType: null };
  }
  if (recheckMode && isPharmacist) {
    return {
      action: 'submit_problem',
      problemStatus: hasProblems ? 'submitted' : null,
      problemType: hasProblems ? 'mixed' : 'incomplete',
    };
  }
  return {
    action: 'pending_recheck',
    problemStatus: hasProblems ? 'pending_recheck' : null,
    problemType: 'incomplete',
  };
}

export function isReceiveProblemExpired(problem, now, retentionDays = HISTORY_RETENTION_DAYS) {
  if (problem?.status === 'draft' || problem?.status === 'pending_recheck') return false;
  const timestamp = numberOrZero(problem?.resolvedAt || problem?.submittedAt || problem?.updatedAt);
  return timestamp > 0 && timestamp < historyCutoff(now, retentionDays).getTime();
}

export const expectedBaseQty = (item) =>
  numberOrZero(item?.gotBase ?? item?.qty ?? item?.got ?? 0);

// แปลง EXP ค.ศ. → พ.ศ. เฉพาะตอนสร้างไฟล์ Text; หน้าจอแพ็ค/รับยังแสดงค่าดิบ
// ตามสินค้าจริงเพื่อไม่ให้พนักงานสับสนระหว่างตรวจของ
export function toBuddhistExpiry(exp) {
  if (!exp) return '';
  const [day, month, year] = String(exp).split('/');
  const yearNumber = Number(year);
  if (!yearNumber) return exp;
  return yearNumber < 2400 ? `${day}/${month}/${yearNumber + 543}` : exp;
}

// แหล่งเดียวของแถว LOT/EXP ที่ใช้ทั้ง Outbound export และ Branch PDA
// - ลังใหม่: ใช้ scannedLots ตาม LOT+หน่วยที่สแกนจริง
// - ลังเก่า: fallback item.lot/item.exp
// - EXP ที่ขาด: เติมจาก lotMap ด้วย LOT เดียวกัน
export function buildLotRows(item, lotMap = {}) {
  const fallbackBarcode = item?.scannedBarcode || item?.barcode || '';
  const fallbackUnit = item?.scannedUnit || item?.unit || '';
  const fallbackLots = lotMap?.[item?.sku] || [];
  const lotExpiry = (lot) => fallbackLots.find(entry => entry.lot === lot)?.exp || '';

  if (Array.isArray(item?.scannedLots) && item.scannedLots.length > 0) {
    return item.scannedLots.map(({ lot, qty, exp, scannedBarcode, unit }) => ({
      barcode: scannedBarcode || fallbackBarcode,
      qty: numberOrZero(qty),
      lot: lot || '',
      exp: exp || lotExpiry(lot),
      unit: unit || fallbackUnit,
    }));
  }

  const fallbackLot = item?.lot || fallbackLots[0]?.lot || '';
  return [{
    barcode: fallbackBarcode,
    qty: numberOrZero(item?.qty ?? item?.got),
    lot: fallbackLot,
    exp: item?.exp || lotExpiry(fallbackLot),
    unit: fallbackUnit,
  }];
}

// รวม LOT/EXP ต่อ SKU สำหรับหน้ารับสินค้า โดยไม่ส่งจำนวนไปให้ component
// เพื่อรักษา blind receiving และตัดค่าซ้ำจาก SKU ที่อยู่หลายแถวใน boxItems
export function buildReceiveLotExpMap(items, lotMap = {}) {
  const result = {};
  const seenBySku = new Map();

  (items || []).forEach(item => {
    const sku = String(item?.sku || '');
    if (!result[sku]) result[sku] = [];
    if (!seenBySku.has(sku)) seenBySku.set(sku, new Set());
    const seen = seenBySku.get(sku);

    buildLotRows(item, lotMap).forEach(({ lot, exp }) => {
      if (!lot && !exp) return;
      const key = `${lot || ''}\u0000${exp || ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      result[sku].push({ lot: lot || '', exp: exp || '' });
    });
  });

  return result;
}

// A barcode can be repeated on multiple Picklist rows. Walk the packing rows in
// their original order and select the first matching row that is not complete.
export function findIncompletePackTarget(catalog, items, barcode, matchesBarcode) {
  const matchingCatalog = (catalog || []).filter(item => matchesBarcode(item, barcode));
  const matchingKeys = new Set(matchingCatalog.map(item =>
    `${picklistRunKey(item.picklistRunId)}\u0000${item.sku}\u0000${item.unit || ''}`,
  ));
  if (matchingKeys.size === 0) return null;

  const itemIndex = (items || []).findIndex(item =>
    matchingKeys.has(`${picklistRunKey(item.picklistRunId)}\u0000${item.sku}\u0000${item.unit || ''}`)
    && numberOrZero(item.gotBase) < numberOrZero(item.need),
  );
  if (itemIndex < 0) return null;

  const target = items[itemIndex];
  const catalogItem = matchingCatalog.find(item =>
    item.sku === target.sku
    && (item.unit || '') === (target.unit || '')
    && picklistRunKey(item.picklistRunId) === picklistRunKey(target.picklistRunId)
    && (!item.picklistRowId || !target.picklistRowId || item.picklistRowId === target.picklistRowId),
  );
  return catalogItem ? { catalogItem, target, itemIndex } : null;
}

export const PACKING_LOT_QR_REASONS = Object.freeze({
  INVALID_QR: 'invalid_qr',
  NO_LOT_DATA: 'no_lot_data',
  LOT_NOT_FOUND: 'lot_not_found',
  EXP_MISMATCH: 'exp_mismatch',
  INSUFFICIENT_STOCK: 'insufficient_stock',
});

// Android's scanner bridge removes CR/LF from QR text before dispatching the
// wh-scan event. Accept both the printed two-line payload and that collapsed
// form, while keeping the shape strict enough that ordinary product barcodes
// cannot be mistaken for a LOT QR.
export function parsePackingLotQr(value) {
  const text = cleanText(value);
  const match = text.match(/^LOT:([\s\S]+?)(?:\r\n|\n|\r)?EXP:(\d{1,2}\/\d{1,2}\/\d{4})$/i);
  if (!match) return null;
  const lot = cleanText(match[1]);
  const exp = cleanText(match[2]);
  return lot && exp ? { lot, exp } : null;
}

// Validate a parsed QR against the operational lotMap. Quantities and usage
// are base-unit values, so carton/pack scans reserve their full factor.
export function validatePackingLotQr({ sku, qr, lotMap = {}, usage = {}, factor = 1 } = {}) {
  const normalizedSku = cleanText(sku);
  const lot = cleanText(qr?.lot);
  const exp = cleanText(qr?.exp);
  if (!normalizedSku || !lot || !exp) {
    return { ok: false, reason: PACKING_LOT_QR_REASONS.INVALID_QR };
  }

  const skuLots = Array.isArray(lotMap?.[normalizedSku]) ? lotMap[normalizedSku] : [];
  if (skuLots.length === 0) {
    return { ok: false, reason: PACKING_LOT_QR_REASONS.NO_LOT_DATA };
  }

  const lotCandidates = skuLots.filter(entry => cleanText(entry?.lot) === lot);
  if (lotCandidates.length === 0) {
    return { ok: false, reason: PACKING_LOT_QR_REASONS.LOT_NOT_FOUND };
  }

  const expCandidates = lotCandidates.filter(entry => cleanText(entry?.exp) === exp);
  if (expCandidates.length === 0) {
    return {
      ok: false,
      reason: PACKING_LOT_QR_REASONS.EXP_MISMATCH,
      expectedExp: [...new Set(lotCandidates.map(entry => cleanText(entry?.exp)).filter(Boolean))],
    };
  }

  const required = Math.max(0, numberOrZero(factor));
  const total = expCandidates.reduce((sum, entry) => sum + Math.max(0, numberOrZero(entry?.qty)), 0);
  const used = Math.max(0, numberOrZero(usage?.[`${normalizedSku}__${lot}`]));
  const remaining = Math.max(0, total - used);
  if (required <= 0 || remaining < required) {
    return {
      ok: false,
      reason: PACKING_LOT_QR_REASONS.INSUFFICIENT_STOCK,
      remaining,
      required,
    };
  }

  return { ok: true, lot, exp, remaining, required };
}

function mergeBarcodeText(...values) {
  const result = [];
  values.forEach(value => String(value || '').split(',').forEach(part => {
    const barcode = part.trim();
    if (barcode && !result.includes(barcode)) result.push(barcode);
  }));
  return result.join(',');
}

// Receiving is blind-counted per SKU, so duplicate SKU rows must have one
// expected base quantity and one result line.
export function aggregateReceiveItems(items) {
  const result = [];
  const bySku = new Map();

  (items || []).forEach(item => {
    const sku = String(item?.sku || '');
    if (!bySku.has(sku)) {
      const aggregate = {
        ...item,
        gotBase: expectedBaseQty(item),
        barcode: mergeBarcodeText(item?.barcode, item?.scannedBarcode),
        _sourceRows: 1,
      };
      bySku.set(sku, aggregate);
      result.push(aggregate);
      return;
    }

    const aggregate = bySku.get(sku);
    aggregate.gotBase += expectedBaseQty(item);
    aggregate.barcode = mergeBarcodeText(
      aggregate.barcode,
      item?.barcode,
      item?.scannedBarcode,
    );
    aggregate._sourceRows += 1;
  });

  return result;
}

export function buildReceiveDifferences(items, scanCounts = {}) {
  return aggregateReceiveItems(items)
    .map(item => {
      const needed = expectedBaseQty(item);
      const got = numberOrZero(scanCounts[item.sku]);
      const diff = needed - got;
      return diff === 0 ? null : {
        sku: item.sku,
        name: item.name,
        needed,
        got,
        diff,
      };
    })
    .filter(Boolean);
}

function lotFactor(factorMap, item, lotEntry) {
  const unit = lotEntry?.unit || item?.scannedUnit || '';
  return unit ? lookupFactor(factorMap || {}, item.sku, unit) : 1;
}

function fallbackLotEntry(item, qty) {
  return {
    lot: item.lot || '',
    qty,
    exp: item.exp || '',
    scannedBarcode: item.scannedBarcode || item.barcode || '',
    // ลังเก่าที่ไม่มี scannedUnit ใช้ factor=1 ตาม convention เดิม แม้ item.unit
    // จะเป็นหน่วย Picklist ที่มี factor มากกว่า 1
    unit: item.scannedUnit || '',
  };
}

// Outbound edit mode must edit the same per-(LOT + unit) representation that
// packing/export/receiving use. Temporary ids live only in React state and are
// stripped again by finalizePackedItemEdits before Firestore is updated.
export function preparePackedItemsForEdit(items = []) {
  return (items || []).map((item, itemIndex) => {
    const itemEditId = `${item?.picklistRowId || item?.catalogRowId || `${item?.sku || 'item'}__${item?.unit || ''}`}__${itemIndex}`;
    const currentQty = Math.max(0, numberOrZero(item?.qty ?? item?.got));
    const sourceLots = Array.isArray(item?.scannedLots) && item.scannedLots.length > 0
      ? item.scannedLots
      : [fallbackLotEntry(item || {}, currentQty)];

    const editableLots = sourceLots.map((entry, lotIndex) => {
      const lot = cleanText(entry?.lot);
      return {
        ...entry,
        lot,
        qty: Math.max(0, numberOrZero(entry?.qty)),
        exp: cleanText(entry?.exp),
        scannedBarcode: cleanText(entry?.scannedBarcode),
        // Do not fall back to item.unit here. For legacy boxes without
        // scannedUnit the established convention is factor=1.
        unit: cleanText(entry?.unit) || cleanText(item?.scannedUnit),
        __editLotId: `${itemEditId}__lot__${lotIndex}`,
      };
    });

    return {
      ...item,
      __editItemId: itemEditId,
      __editOriginal: {
        editableLots: editableLots.map(normalizeEditLot),
        scannedLots: Array.isArray(item?.scannedLots)
          ? item.scannedLots.map(entry => ({ ...entry }))
          : item?.scannedLots,
        qty: item?.qty,
        got: item?.got,
        gotBase: item?.gotBase,
        lot: item?.lot,
        exp: item?.exp,
        scannedBarcode: item?.scannedBarcode,
        scannedUnit: item?.scannedUnit,
      },
      scannedLots: editableLots,
    };
  });
}

export function resolveWarehouseScanParent(items = [], sku = '', scannedUnit = '') {
  const skuParents = (items || [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item?.sku === sku);
  if (skuParents.length === 0) return { index: -1, ambiguous: false };
  if (skuParents.length === 1) return { index: skuParents[0].index, ambiguous: false };

  const unitParents = skuParents.filter(({ item }) =>
    item?.unit === scannedUnit
    || (item?.scannedLots || []).some(entry => (entry?.unit || item?.scannedUnit || '') === scannedUnit)
  );
  return unitParents.length === 1
    ? { index: unitParents[0].index, ambiguous: false }
    : { index: -1, ambiguous: true };
}

function normalizeEditLot(entry) {
  const { __editLotId, ...persisted } = entry || {};
  return {
    ...persisted,
    lot: cleanText(entry?.lot),
    qty: Math.max(0, Math.trunc(numberOrZero(entry?.qty))),
    exp: cleanText(entry?.exp),
    scannedBarcode: cleanText(entry?.scannedBarcode),
    unit: cleanText(entry?.unit),
  };
}

// Rebuild each original boxItem from its editable LOT rows. Duplicate
// (LOT + unit) rows are merged to keep the same canonical shape as PackScanC.
export function finalizePackedItemEdits(items = [], factorMap = {}) {
  return (items || []).flatMap(item => {
    const { __editItemId, __editOriginal, ...persistedItem } = item || {};
    const normalizedRows = (item?.scannedLots || []).map(normalizeEditLot);

    // A no-op save must be byte-for-byte safe for both modern and legacy
    // items. In particular, do not turn a legacy null/absent scannedLots into
    // a new array or recalculate it with today's factor map.
    if (__editOriginal
      && JSON.stringify(normalizedRows) === JSON.stringify(__editOriginal.editableLots)) {
      return [{
        ...persistedItem,
        qty: __editOriginal.qty,
        got: __editOriginal.got,
        gotBase: __editOriginal.gotBase,
        scannedLots: __editOriginal.scannedLots,
        lot: __editOriginal.lot,
        exp: __editOriginal.exp,
        scannedBarcode: __editOriginal.scannedBarcode,
        scannedUnit: __editOriginal.scannedUnit,
      }];
    }

    const byLotUnit = new Map();

    normalizedRows
      .filter(entry => entry.qty > 0)
      .forEach(entry => {
        const key = `${entry.lot}\u0000${entry.unit}`;
        const previous = byLotUnit.get(key);
        if (previous?.exp && entry.exp && previous.exp !== entry.exp) {
          const error = new Error(`LOT ${entry.lot || 'ไม่ระบุ'} หน่วย ${entry.unit || 'ไม่ระบุ'} มี EXP ไม่ตรงกัน`);
          error.code = 'conflicting-lot-exp';
          throw error;
        }
        const merged = previous
          ? {
              ...previous,
              ...entry,
              qty: previous.qty + entry.qty,
              exp: entry.exp || previous.exp,
              scannedBarcode: entry.scannedBarcode || previous.scannedBarcode,
            }
          : entry;
        // The later duplicate row remains the LIFO entry.
        if (previous) byLotUnit.delete(key);
        byLotUnit.set(key, merged);
      });

    const scannedLots = [...byLotUnit.values()];
    if (scannedLots.length === 0) return [];

    const qty = scannedLots.reduce((sum, entry) => sum + entry.qty, 0);
    const calculatedBase = scannedLots.reduce(
      (sum, entry) => sum + entry.qty * lotFactor(factorMap, persistedItem, entry),
      0,
    );
    const unitTotals = rows => {
      const totals = new Map();
      rows.filter(entry => entry.qty > 0).forEach(entry => {
        totals.set(entry.unit, (totals.get(entry.unit) || 0) + entry.qty);
      });
      return JSON.stringify([...totals.entries()].sort(([a], [b]) => a.localeCompare(b)));
    };
    const originalGotBase = Number(__editOriginal?.gotBase);
    const hasOriginalGotBase = __editOriginal?.gotBase !== null
      && __editOriginal?.gotBase !== ''
      && Number.isFinite(originalGotBase);
    const gotBase = __editOriginal
      && hasOriginalGotBase
      && unitTotals(normalizedRows) === unitTotals(__editOriginal.editableLots || [])
      ? originalGotBase
      : calculatedBase;
    const latest = scannedLots[scannedLots.length - 1];

    return [{
      ...persistedItem,
      qty,
      got: qty,
      gotBase,
      scannedLots,
      lot: latest.lot,
      exp: latest.exp,
      scannedBarcode: latest.scannedBarcode,
      scannedUnit: latest.unit,
    }];
  });
}

// ลังที่ "ส่งเข้า POS แล้ว" ณ ตอนอัปโหลดไฟล์ LOT = กดส่งออกไฟล์ Text แล้ว / อนุมัติเอกสารแล้ว / สาขารับแล้ว
// ERP หักสต็อก LOT ตอนนำไฟล์ Text เข้า POS → ไฟล์ LOT ที่ดึงจาก ERP หลังจากนั้น "หักลังพวกนี้ไปแล้ว"
// ถ้า calculateLotUsage หักซ้ำอีกรอบ LOT ที่ยังมีของจะกลายเป็น "หมด" (เคสจริง พ.ย. 2026: SKU 500504 LOT G1323
// ไฟล์เหลือ 24 = ยอดที่ Picklist ขอพอดี แต่ลังเก่าที่ส่ง POS ไปแล้ว 24 ยังค้างในระบบ → แอปคิดเหลือ 0)
// App.jsx จดผลลัพธ์นี้ไว้ที่ config/lotMap._meta.settledBoxIds ตอน import แล้วส่งกลับมาเป็น excludeBoxIds
export function collectLotSettledBoxIds(boxes = []) {
  return (boxes || [])
    .filter(box => box?.id && (
      box.textExported === true || box.status === 'exported' || box.status === 'received'
    ))
    .map(box => box.id);
}

// Used by packing to reserve LOT stock from every closed box plus the current
// open box. Multi-LOT items must be counted entry-by-entry; using item.lot with
// the parent total assigns the whole quantity to only the latest LOT.
// excludeBoxIds = ลังที่ไฟล์ LOT หักไปแล้ว (collectLotSettledBoxIds ตอน import) → ข้าม ไม่หักซ้ำ
// ไม่ส่งมา (ไฟล์ LOT ที่ import ก่อนมี field นี้) = หักทุกลังที่ปิดแล้วเหมือนเดิมเป๊ะ
export function calculateLotUsage({ boxes = [], itemsByBox = {}, currentItems = [], factorMap = {}, excludeBoxIds = [] } = {}) {
  const usage = {};
  const excluded = new Set(excludeBoxIds || []);
  const addItem = item => {
    const qty = Math.max(0, numberOrZero(item?.qty ?? item?.got));
    const entries = Array.isArray(item?.scannedLots) && item.scannedLots.length > 0
      ? item.scannedLots
      : (item?.lot ? [fallbackLotEntry(item, qty)] : []);

    entries.forEach(entry => {
      const lot = cleanText(entry?.lot);
      const entryQty = Math.max(0, numberOrZero(entry?.qty));
      if (!lot || entryQty <= 0) return;
      const key = `${item?.sku || ''}__${lot}`;
      usage[key] = (usage[key] || 0) + entryQty * lotFactor(factorMap, item, entry);
    });
  };

  (boxes || []).forEach(box => {
    if (!['closed', 'exported', 'received'].includes(box?.status)) return;
    if (excluded.has(box.id)) return;
    (itemsByBox?.[box.id] || []).forEach(addItem);
  });
  (currentItems || []).forEach(addItem);
  return usage;
}

// Adjust only the clicked row. scannedLots is treated as a stack: the latest
// lot/unit entry is the one changed by +/- and all counters are recomputed from
// that breakdown.
export function adjustPackedItem(items, rowIndex, delta, factorMap = {}) {
  if (!Number.isInteger(rowIndex) || !items?.[rowIndex] || ![-1, 1].includes(delta)) {
    return items;
  }

  const current = items[rowIndex];
  const currentQty = Math.max(0, numberOrZero(current.qty ?? current.got));
  if (delta < 0 && currentQty === 0) return items;

  let lots = Array.isArray(current.scannedLots) && current.scannedLots.length > 0
    ? current.scannedLots.map(entry => ({ ...entry, qty: Math.max(0, numberOrZero(entry.qty)) }))
    : [fallbackLotEntry(current, currentQty)];

  if (delta > 0) {
    if (lots.length === 0) lots = [fallbackLotEntry(current, 1)];
    else lots[lots.length - 1].qty += 1;
  } else {
    const last = lots.length - 1;
    lots[last].qty -= 1;
    if (lots[last].qty <= 0) lots.splice(last, 1);
  }

  const qty = lots.reduce((sum, entry) => sum + numberOrZero(entry.qty), 0);
  const gotBase = lots.reduce(
    (sum, entry) => sum + numberOrZero(entry.qty) * lotFactor(factorMap, current, entry),
    0,
  );
  const latest = lots[lots.length - 1];
  const updated = {
    ...current,
    qty,
    got: qty,
    gotBase,
    scannedLots: lots,
    ...(latest?.lot ? { lot: latest.lot } : {}),
    ...(latest?.exp ? { exp: latest.exp } : {}),
    ...(latest?.scannedBarcode ? { scannedBarcode: latest.scannedBarcode } : {}),
    ...(latest?.unit ? { scannedUnit: latest.unit } : {}),
  };

  return items.map((item, index) => index === rowIndex ? updated : item);
}

// Persist a problem-page +/- edit before allowing any later approval action.
// The supplied writer uses the existing Firestore transaction that updates
// boxItems and the box summary together and rejects stale concurrent edits.
export async function savePackedItemAdjustment({
  boxId,
  items = [],
  rowIndex,
  delta,
  factorMap = {},
  saveWarehouseBoxItems,
}) {
  const nextItems = adjustPackedItem(items, rowIndex, delta, factorMap);
  if (nextItems === items) {
    return { changed: false, items, summaryPatch: null };
  }
  if (!boxId || typeof saveWarehouseBoxItems !== 'function') {
    const error = new Error('warehouse-qty-save-unavailable');
    error.code = 'warehouse-qty-save-unavailable';
    throw error;
  }

  const summaryPatch = {
    totalQty: nextItems.reduce((sum, item) => sum + numberOrZero(item?.qty ?? item?.got), 0),
    skuCount: nextItems.filter(item => numberOrZero(item?.qty ?? item?.got) > 0).length,
  };
  await saveWarehouseBoxItems(boxId, items, nextItems, summaryPatch);
  return { changed: true, items: nextItems, summaryPatch };
}

// A catalog row belongs to at most one packer. If legacy assignments contain
// the same zone more than once, packer order deterministically chooses the owner.
export function computeCatalogByPacker(items, assignments, packers, getZone = zoneOfItem) {
  const result = Object.fromEntries((packers || []).map(packer => [packer.code, []]));
  (items || []).forEach(item => {
    const zone = getZone(item);
    const owner = (packers || []).find(packer =>
      (assignments?.[packer.code] || []).includes(zone),
    );
    if (owner) result[owner.code].push(item);
  });
  return result;
}

// Location is mandatory for a normal Picklist because packers use it to find
// stock. Urgent Picklists use their dedicated assignment flow and are exempt.
// Keep this check pure so the importer can reject the file before any state or
// Firestore write begins.
export function validatePicklistLocationGuard(items, { urgent = false } = {}) {
  if (urgent) return { ok: true, skipped: true, missing: [] };
  const missing = (items || []).flatMap((item, index) => {
    if (cleanText(item?.location)) return [];
    return [{
      rowNumber: index + 2,
      no: cleanText(item?.no),
      sku: cleanText(item?.sku),
    }];
  });
  return {
    ok: missing.length === 0,
    skipped: false,
    missing,
  };
}

export function assignZoneExclusively(assignments, packerCode, zone, checked) {
  const next = Object.fromEntries(
    Object.entries(assignments || {}).map(([code, zones]) => [code, [...(zones || [])]]),
  );
  if (checked) {
    Object.keys(next).forEach(code => {
      next[code] = next[code].filter(value => value !== zone);
    });
    next[packerCode] = [...(next[packerCode] || []), zone].sort();
  } else {
    next[packerCode] = (next[packerCode] || []).filter(value => value !== zone);
  }
  return next;
}

export function normalizeExclusiveZoneAssignments(assignments, packers) {
  const claimed = new Set();
  const result = {};
  (packers || []).forEach(packer => {
    result[packer.code] = (assignments?.[packer.code] || []).filter(zone => {
      if (claimed.has(zone)) return false;
      claimed.add(zone);
      return true;
    });
  });
  return result;
}

// Compare only top-level fields against the client's previous snapshot. This
// prevents a stale full-document write from erasing fields changed by a second
// client. The caller supplies Firestore's deleteField() sentinel.
export function buildTopLevelFieldPatch(previous, next, deletedValue) {
  const patch = {};
  const keys = new Set([...Object.keys(previous || {}), ...Object.keys(next || {})]);
  keys.delete('id');
  keys.forEach(key => {
    if (!Object.prototype.hasOwnProperty.call(next || {}, key) || next[key] === undefined) {
      if (Object.prototype.hasOwnProperty.call(previous || {}, key)) patch[key] = deletedValue;
    } else if (!Object.is(previous?.[key], next[key])) {
      patch[key] = next[key];
    }
  });
  return patch;
}

function itemSearchText(item) {
  const lotBarcodes = (item?.scannedLots || []).map(entry => entry.scannedBarcode || '');
  return [
    item?.sku,
    item?.barcode,
    item?.scannedBarcode,
    item?.name,
    ...lotBarcodes,
  ].join(' ').toLowerCase();
}

export function filterTodayBoxes(boxes, itemsByBox, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return boxes || [];
  return (boxes || []).filter(box =>
    String(box.id || '').toLowerCase().includes(needle)
    || String(box.pos || '').toLowerCase().includes(needle)
    || (itemsByBox?.[box.id] || []).some(item => itemSearchText(item).includes(needle)),
  );
}

// Resolve a branch receiving box scan without reporting a false "not found"
// while the initial Firestore snapshots are still loading. Keeping this pure
// also makes the Android startup race independently testable.
export function resolveReceiveBoxScan(boxes, rawQuery, { ready = true, loadError = null } = {}) {
  const query = String(rawQuery || '').trim().toLowerCase();
  if (!query) return { status: 'empty', query };
  if (loadError) return { status: 'load-error', query, error: loadError };
  if (!ready) return { status: 'loading', query };

  const compactQuery = query.replace(/\s/g, '');
  const box = (boxes || []).find(candidate =>
    String(candidate?.id || '').toLowerCase().includes(query)
    || String(candidate?.pos || '').replace(/\s/g, '').toLowerCase().includes(compactQuery),
  );
  return box ? { status: 'found', query, box } : { status: 'not-found', query };
}

export function historyCutoff(now, retentionDays = HISTORY_RETENTION_DAYS) {
  return new Date(new Date(now).getTime() - retentionDays * 24 * 60 * 60 * 1000);
}

export function isHistoryExpired(clearedAt, now, retentionDays = HISTORY_RETENTION_DAYS) {
  const timestamp = new Date(clearedAt).getTime();
  return Number.isFinite(timestamp) && timestamp < historyCutoff(now, retentionDays).getTime();
}

// ── Clear · เริ่มวันถัดไป: กันลบลังที่ยังไม่จบ flow ──────────────────────────
// ทำไม: clearBoxes เก็บเข้า history แค่ "หัวลัง" ส่วน boxItems/progress/config/receive ถูกลบจริง
//   → ลังที่สาขายังไม่รับ ถูก Clear แล้วสาขาสแกนไม่เจอ ("ไม่พบลัง") และกู้รายการสินค้าจาก history ไม่ได้
// ลังที่ "จบแล้ว" คือ status 'received' (และ exported ที่เลขที่เอกสารขึ้นต้น BKK — ดู isReceiveExemptBox)
// ยกเว้นลัง open/packing ที่ว่างจริง — Desktop เปิดลังเปล่าใหม่ให้อัตโนมัติหลังปิดลังทุกครั้ง (PackScanC.doClose)
//   ถ้านับว่าค้างจะ Clear ไม่ได้ทุกวัน
// ⚠ ลัง open ดู skuCount/totalQty ไม่ได้ (เป็น 0 เสมอจนกว่า doClose) ต้องดู progress/{boxId} แทน
//   progress ยังไม่โหลด = ไม่รู้ว่าว่างไหม → ล็อกไว้ก่อน (fail-safe) ดีกว่าเสี่ยงลบงานแพ็คที่สแกนค้าง
// ลำดับในอาร์เรย์ = ลำดับความสำคัญตอนแสดงผล (ลังหนึ่งใบนับกลุ่มเดียว)
export const CLEAR_BLOCKER_KINDS = [
  { kind: 'problem', label: 'สาขาแจ้งปัญหา รอคลังแก้ไข/รีเช็ค' },
  { kind: 'pending', label: 'สาขาสแกนรับสินค้าแล้ว รอเภสัชอนุมัติ' },
  { kind: 'exported', label: 'อนุมัติเอกสารแล้ว รอสาขารับ' },
  { kind: 'closed', label: 'ปิดลังแล้ว รอคลังอนุมัติเอกสาร' },
  { kind: 'packing', label: 'กำลังแพ็ค (มีของสแกนแล้ว)' },
  { kind: 'checking', label: 'กำลังตรวจสถานะลังที่เปิดอยู่ (รอสักครู่)' },
  { kind: 'unknown', label: 'สถานะลังไม่รู้จัก' },
];

// ลังที่ไม่ต้องรอสาขารับ: เลขที่เอกสารขึ้นต้น BKK (เช่น BKK261000064) — ปลายทางนี้ไม่ได้ใช้ระบบรับสินค้า
//   ไม่มีใครสแกนรับในระบบ → ลัง exported ค้างตลอดไป ถ้านับเป็นลังค้าง Clear จะล็อกทุกวัน
// เทียบจาก box.pos ที่พนักงานพิมพ์ตอนอนุมัติเอกสาร (Outbound) — ไม่สนตัวพิมพ์เล็ก/ใหญ่และช่องว่าง
// pos ก่อนอนุมัติเป็น '—' หรือเลข 14 หลักจาก generatePOS (ตัวเลขล้วน) จึงไม่มีทางขึ้นต้น BKK
// จะเพิ่มปลายทางอื่นที่ไม่ใช้ระบบ → เติม prefix ในอาร์เรย์นี้
export const RECEIVE_EXEMPT_DOC_PREFIXES = ['BKK'];

export function isReceiveExemptBox(box) {
  const doc = String(box?.pos ?? '').replace(/\s/g, '').toUpperCase();
  return RECEIVE_EXEMPT_DOC_PREFIXES.some(prefix => doc.startsWith(prefix));
}

// จำนวนลังที่ Clear ปล่อยผ่านเพราะเลขที่เอกสาร BKK (อนุมัติแล้วแต่ไม่มีสาขารับในระบบ) — ไว้บอกในกล่องยืนยันตอน Clear
export const countReceiveExemptBoxes = (boxes) =>
  (boxes || []).filter(box => box?.status === 'exported' && isReceiveExemptBox(box)).length;

// คืน kind ของสิ่งที่ค้างอยู่ หรือ null = ลบได้
export function classifyClearBlocker(box, { itemsByBox = {}, scanProgress = {}, progressLoaded = false } = {}) {
  if (!box || box.status === 'received') return null;
  if (box.problemReported && !box.problemResolved) return 'problem';
  if (box.receivePending) return 'pending';
  // ลัง BKK… ไม่มีสาขารับในระบบ → อนุมัติเอกสารแล้วถือว่าจบ
  // (problem/pending ด้านบนยังล็อกอยู่ — แปลว่ามีคนทำงานกับลังนั้นในระบบจริงแล้ว ห้าม Clear ทิ้งเงียบ ๆ)
  if (box.status === 'exported') return isReceiveExemptBox(box) ? null : 'exported';
  if (box.status === 'closed') return 'closed';
  if (box.status === 'open' || box.status === 'packing') {
    if ((itemsByBox?.[box.id] || []).length > 0) return 'packing';
    if (!progressLoaded) return 'checking';
    return (scanProgress?.[box.id] || []).some(item => numberOrZero(item?.got ?? item?.gotBase) > 0)
      ? 'packing'
      : null;
  }
  return 'unknown';
}

// สรุปลังที่ค้างเป็นกลุ่ม { total, groups: [{ kind, label, count, ids }] } — ใช้ทั้งด่านใน clearBoxes และแถบเตือนใน BoxList
export function summarizeClearBlockers(boxes, context = {}) {
  const groups = new Map(CLEAR_BLOCKER_KINDS.map(({ kind, label }) => [kind, { kind, label, count: 0, ids: [] }]));
  (boxes || []).forEach(box => {
    const kind = classifyClearBlocker(box, context);
    if (!kind) return;
    const group = groups.get(kind);
    group.count += 1;
    group.ids.push(cleanText(box.id));
  });
  const filled = [...groups.values()].filter(group => group.count > 0);
  return { total: filled.reduce((sum, group) => sum + group.count, 0), groups: filled };
}

// "สาขาแจ้งปัญหา… เหลือ 1 ลัง/เอกสาร · อนุมัติเอกสารแล้ว รอสาขารับ เหลือ 2 ลัง/เอกสาร" — บรรทัดเดียวสำหรับแถบเตือน
export const describeClearBlockers = (summary) =>
  (summary?.groups || []).map(group => `${group.label} เหลือ ${group.count} ลัง/เอกสาร`).join(' · ');

// ข้อความ toast ตอนกด Clear ไม่ได้ (toast อยู่แค่ ~2 วินาที → สั้น + ตัวอย่างเลขลังไม่กี่ใบ)
// รายละเอียดเต็มอยู่ที่แถบเตือนถาวรใต้ปุ่ม Clear ใน BoxList
export function buildClearBlockedMessage(summary, maxIds = 3) {
  if (!summary?.total) return '';
  if (summary.groups.every(group => group.kind === 'checking')) {
    return '⚠ กำลังตรวจสถานะลังที่เปิดอยู่ รอสักครู่แล้วกด Clear ใหม่';
  }
  const ids = summary.groups.flatMap(group => group.ids);
  const shown = ids.slice(0, maxIds).join(', ');
  const more = ids.length > maxIds ? ` และอีก ${ids.length - maxIds} ลัง` : '';
  return `⚠ ล้างไม่ได้ — ยังมี ${summary.total} ลังที่ยังไม่จบขั้นตอน (${shown}${more}) · ให้สาขารับให้ครบก่อน`;
}

const normalizeBranchCode = (value) => cleanText(value).toUpperCase() || null;

const isUrgentPicklistRunId = (runId) => cleanText(runId).toUpperCase().startsWith('U-');

function boxPicklistRunIdList(box) {
  if (Array.isArray(box?.picklistRunIds) && box.picklistRunIds.length > 0) {
    return [...new Set(box.picklistRunIds.map(cleanText).filter(Boolean))];
  }
  const single = cleanText(box?.picklistRunId);
  return single ? [single] : [];
}

/**
 * คำนวณสาขาและสถานะเบิกด่วนสำหรับแสดงในคอลัมน์ "สาขา" ของ BoxList (ทั้งลังวันนี้และประวัติย้อนหลัง)
 * - ฝั่งแสดงผลอย่างเดียว ไม่แก้ข้อมูลใน Firestore และไม่แตะ Flow หลัก
 * - ลังที่มี box.branch แล้วใช้ค่าจริงเสมอ (ครอบทั้ง Picklist ปกติและเบิกด่วน)
 * - ลังกำลังแพ็คที่เพิ่งกดเปิดบน Android (ยังไม่สแกนชิ้นแรก → box.branch ยังว่าง) อ้างอิงจาก Picklist ที่พนักงานถืออยู่:
 *   • ถือสาขาเดียว (ปกติหรือเบิกด่วน) → แสดงรหัสสาขานั้นทันที
 *   • ถือทั้งปกติและเบิกด่วนคนละสาขาพร้อมกัน → pendingScan = true ("รอสแกน")
 *   • ไฟล์ Picklist ไม่มีรหัสสาขา หรือลังเก่า/ปิดแล้วที่ไม่มี branch → missing = true ("⚠ ไม่ระบุ")
 */
export function resolveBoxBranchDisplay(box, {
  itemsByBox = {},
  scanProgress = {},
  catalogByPacker = {},
  catalog = [],
  catalogMeta = null,
  isHistory = false,
} = {}) {
  const storedBranch = normalizeBranchCode(box?.branch);
  const isActiveOpen = !isHistory && (box?.status === 'open' || box?.status === 'packing');
  const runIds = boxPicklistRunIdList(box);

  const normalMetaRunId = cleanText(catalogMeta?.picklistRunId);
  const urgentMetaRunId = cleanText(catalogMeta?.urgent?.picklistRunId);
  const normalMetaBranch = normalizeBranchCode(catalogMeta?.branch);
  const urgentMetaBranch = normalizeBranchCode(catalogMeta?.urgent?.branch);

  const packerCode = cleanText(box?.packer?.code);
  const hasPackerCatalog = Boolean(
    packerCode && Object.prototype.hasOwnProperty.call(catalogByPacker || {}, packerCode),
  );
  const packCatalog = hasPackerCatalog
    ? (catalogByPacker[packerCode] || [])
    : (!packerCode ? (catalog || []) : []);

  let branch = storedBranch;
  let inferred = false;
  let pendingScan = false;

  if (!branch && isActiveOpen) {
    if (runIds.length === 1) {
      const onlyRunId = runIds[0];
      if (urgentMetaRunId && onlyRunId === urgentMetaRunId) {
        if (urgentMetaBranch) {
          branch = urgentMetaBranch;
          inferred = true;
        }
      } else if (normalMetaRunId && onlyRunId === normalMetaRunId) {
        if (normalMetaBranch) {
          branch = normalMetaBranch;
          inferred = true;
        }
      } else {
        const matchingItems = packCatalog.filter(item => cleanText(item?.picklistRunId) === onlyRunId);
        if (matchingItems.length > 0) {
          const resolved = resolvePackedBoxBranch(matchingItems, normalMetaBranch);
          if (resolved.branch) {
            branch = resolved.branch;
            inferred = true;
          } else if (resolved.mixed || resolved.branches.length > 0) {
            pendingScan = true;
          }
        }
      }
    } else if (runIds.length > 1) {
      const matchingItems = packCatalog.filter(item => runIds.includes(cleanText(item?.picklistRunId)));
      if (matchingItems.length > 0) {
        const resolved = resolvePackedBoxBranch(matchingItems, normalMetaBranch);
        if (resolved.branch) {
          branch = resolved.branch;
          inferred = true;
        } else if (resolved.mixed || resolved.branches.length > 0) {
          pendingScan = true;
        }
      } else {
        const branchesFromMeta = [];
        let hasMissingBranch = false;
        let matchedAny = false;
        if (normalMetaRunId && runIds.includes(normalMetaRunId)) {
          matchedAny = true;
          if (normalMetaBranch) branchesFromMeta.push(normalMetaBranch);
          else hasMissingBranch = true;
        }
        if (urgentMetaRunId && runIds.includes(urgentMetaRunId)) {
          matchedAny = true;
          if (urgentMetaBranch) branchesFromMeta.push(urgentMetaBranch);
          else hasMissingBranch = true;
        }
        const uniqueMetaBranches = [...new Set(branchesFromMeta)];
        if (matchedAny) {
          if (uniqueMetaBranches.length === 1 && !hasMissingBranch) {
            branch = uniqueMetaBranches[0];
            inferred = true;
          } else if (uniqueMetaBranches.length > 1 || (uniqueMetaBranches.length === 1 && hasMissingBranch)) {
            pendingScan = true;
          }
        }
      }
    } else if (packCatalog.length > 0) {
      const resolved = resolvePackedBoxBranch(packCatalog, normalMetaBranch);
      if (resolved.branch) {
        branch = resolved.branch;
        inferred = true;
      } else if (resolved.mixed || resolved.branches.length > 0) {
        pendingScan = true;
      }
    } else {
      const hasNormalPicklist = Boolean(
        normalMetaBranch || normalMetaRunId || catalogMeta?.fileDate || catalogMeta?.fileName,
      );
      const hasUrgentPicklist = Boolean(
        urgentMetaBranch || urgentMetaRunId || catalogMeta?.urgent?.fileDate || catalogMeta?.urgent?.fileName,
      );
      const metaBranches = [...new Set([normalMetaBranch, urgentMetaBranch].filter(Boolean))];
      const normalMissing = hasNormalPicklist && !normalMetaBranch;
      const urgentMissing = hasUrgentPicklist && !urgentMetaBranch;
      if (metaBranches.length === 1 && !normalMissing && !urgentMissing) {
        branch = metaBranches[0];
        inferred = true;
      } else if (metaBranches.length > 1 || (metaBranches.length === 1 && (normalMissing || urgentMissing))) {
        pendingScan = true;
      }
    }
  }

  const packedItems = !isHistory ? (itemsByBox?.[box?.id] || []) : [];
  const scannedItems = isActiveOpen
    ? (scanProgress?.[box?.id] || []).filter(item => numberOrZero(item?.got ?? item?.gotBase) > 0)
    : [];

  let urgent = false;
  if (packedItems.length > 0) {
    urgent = packedItems.some(item => isUrgentItem(item) || isUrgentPicklistRunId(item?.picklistRunId));
  } else if (isActiveOpen && scannedItems.length > 0 && scannedItems.some(item => cleanText(item?.picklistRunId))) {
    urgent = scannedItems.some(item => isUrgentPicklistRunId(item?.picklistRunId));
  } else if (runIds.length > 0) {
    if (!isActiveOpen) {
      urgent = runIds.some(isUrgentPicklistRunId);
    } else if (runIds.every(isUrgentPicklistRunId)) {
      urgent = true;
    } else if (
      storedBranch
      && runIds.some(isUrgentPicklistRunId)
      && urgentMetaBranch
      && storedBranch === urgentMetaBranch
      && storedBranch !== normalMetaBranch
    ) {
      urgent = true;
    }
  } else if (isActiveOpen) {
    if (packCatalog.length > 0) {
      urgent = packCatalog.every(isUrgentItem);
    } else if (!normalMetaBranch && !normalMetaRunId && !catalogMeta?.fileDate && urgentMetaBranch) {
      urgent = true;
    }
  }

  return {
    branch,
    urgent,
    pendingScan,
    missing: !branch && !pendingScan,
    inferred,
  };
}
