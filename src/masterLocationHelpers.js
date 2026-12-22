// Pure helpers for resolving Picklist locations from AninMasterLocation.
// Keeps nearest-SKU borrowing, header detection, and API error handling deterministic and unit-tested.
import { isUrgentItem } from './units.js';

export const DEFAULT_MASTER_LOCATION_ENDPOINT = '/api/master-locations';
export const MASTER_LOCATION_BATCH_LIMIT = 1000;
export const DEFAULT_MASTER_LOCATION_TIMEOUT_MS = 15000;

export class MasterLocationUnavailableError extends Error {
  constructor(message, { code = 'UPSTREAM_UNAVAILABLE', status = 503 } = {}) {
    super(message);
    this.name = 'MasterLocationUnavailableError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Valid Master Location must start with an English letter (e.g. A31, J61, A-03, COOL, PRE, L1)
 * and must not be blank or "DELETE". Thai words (e.g. กล่อง, โหล) are treated as missing.
 */
export function isValidMasterLocation(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return false;
  if (text.toUpperCase() === 'DELETE') return false;
  return /^[A-Za-z]+/.test(text);
}

export function normalizeMasterLocation(raw) {
  const text = String(raw ?? '').trim();
  return isValidMasterLocation(text) ? text : '';
}

function absBigInt(value) {
  return value < 0n ? -value : value;
}

function parseSkuKey(rawSku) {
  const raw = String(rawSku ?? '').trim();
  if (/^\d+$/.test(raw)) {
    return { kind: 'numeric', raw, upper: raw, num: BigInt(raw), prefix: '', suffixNum: null };
  }
  const prefixed = /^([A-Za-z_-]+?)(\d+)$/.exec(raw);
  if (prefixed) {
    return {
      kind: 'prefixed',
      raw,
      upper: raw.toUpperCase(),
      num: null,
      prefix: prefixed[1].toUpperCase(),
      suffixNum: BigInt(prefixed[2]),
    };
  }
  return { kind: 'text', raw, upper: raw.toUpperCase(), num: null, prefix: raw.toUpperCase(), suffixNum: null };
}

function commonPrefixLength(a, b) {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
}

function firstDiffCodeDelta(a, b) {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    if (a[i] !== b[i]) return Math.abs(a.charCodeAt(i) - b.charCodeAt(i));
  }
  return Math.abs(a.length - b.length);
}

function scoreDonor(targetKey, donorKey, donorIndex) {
  if (targetKey.kind === 'numeric' && donorKey.kind === 'numeric') {
    return [0, absBigInt(targetKey.num - donorKey.num), 0, donorIndex];
  }
  if (targetKey.kind === 'prefixed' && donorKey.kind === 'prefixed' && targetKey.prefix === donorKey.prefix) {
    return [0, absBigInt(targetKey.suffixNum - donorKey.suffixNum), 0, donorIndex];
  }
  const cpl = commonPrefixLength(targetKey.upper, donorKey.upper);
  const diffDelta = firstDiffCodeDelta(targetKey.upper, donorKey.upper);
  return [1, BigInt(1000 - Math.min(cpl, 1000)), diffDelta, donorIndex];
}

function isBetterScore(candidate, best) {
  for (let i = 0; i < candidate.length; i += 1) {
    if (candidate[i] !== best[i]) return candidate[i] < best[i];
  }
  return false;
}

/**
 * Find the closest donor SKU with a valid location.
 * Numeric SKUs compare numeric distance (e.g. 700583 -> 700066);
 * prefixed SKUs (e.g. S00130 -> S00126) compare same prefix + numeric distance first.
 */
export function findNearestDonor(targetSku, donors = []) {
  if (!Array.isArray(donors) || donors.length === 0) return null;
  const targetKey = parseSkuKey(targetSku);
  let bestDonor = null;
  let bestScore = null;

  for (let i = 0; i < donors.length; i += 1) {
    const donor = donors[i];
    if (!donor || !isValidMasterLocation(donor.location)) continue;
    const score = scoreDonor(targetKey, parseSkuKey(donor.sku), i);
    if (!bestScore || isBetterScore(score, bestScore)) {
      bestScore = score;
      bestDonor = donor;
    }
  }
  return bestDonor;
}

function extractRawLocation(locationMap, sku) {
  if (!locationMap || !Object.hasOwn(locationMap, sku)) return null;
  const entry = locationMap[sku];
  if (entry === null || entry === undefined) return null;
  if (typeof entry === 'string') return entry;
  if (typeof entry === 'object' && typeof entry.location === 'string') return entry.location;
  return null;
}

/**
 * Resolve locations for Picklist items using a SKU -> location map.
 * Any item whose Master Location is missing/null/DELETE/non-Latin borrows the location
 * of the nearest SKU in the same Picklist that has a valid location.
 */
export function resolvePicklistLocations(items = [], locationMap = {}) {
  const donors = [];
  const seenDonorSkus = new Set();

  for (const item of items) {
    const sku = String(item?.sku ?? '').trim();
    if (!sku || seenDonorSkus.has(sku)) continue;
    const validLoc = normalizeMasterLocation(extractRawLocation(locationMap, sku));
    if (validLoc) {
      seenDonorSkus.add(sku);
      donors.push({ sku, location: validLoc });
    }
  }

  let matchedCount = 0;
  let changedCount = 0;
  const borrowed = [];
  const unresolved = [];

  const resolvedItems = items.map((item, idx) => {
    const sku = String(item?.sku ?? '').trim();
    const rawValue = extractRawLocation(locationMap, sku);
    const rawText = String(rawValue ?? '').trim();
    const validLoc = normalizeMasterLocation(rawValue);
    let nextLocation = '';

    if (validLoc) {
      nextLocation = validLoc;
      matchedCount += 1;
    } else {
      const donor = findNearestDonor(sku, donors);
      if (donor) {
        nextLocation = donor.location;
        borrowed.push({
          rowNumber: idx + 2,
          no: String(item?.no ?? '').trim(),
          sku,
          name: String(item?.name ?? '').trim(),
          rawLocation: rawText,
          borrowedFromSku: donor.sku,
          borrowedLocation: donor.location,
        });
      } else {
        nextLocation = '';
        unresolved.push({
          rowNumber: idx + 2,
          no: String(item?.no ?? '').trim(),
          sku,
          name: String(item?.name ?? '').trim(),
          rawLocation: rawText,
        });
      }
    }

    if (String(item?.location ?? '').trim() !== nextLocation) {
      changedCount += 1;
    }
    return { ...item, location: nextLocation };
  });

  return {
    items: resolvedItems,
    matchedCount,
    changedCount,
    borrowed,
    unresolved,
  };
}

/**
 * Refresh locations across an active catalog (normal + urgent) from AninMasterLocation.
 * Normal and urgent Picklists resolve nearest-SKU donors within their own group while
 * keeping original item ordering, picklistRunId, and all other fields intact.
 */
export function refreshCatalogLocations(catalog = [], locationMap = {}) {
  const normalItems = [];
  const urgentItems = [];
  for (const item of catalog) {
    if (isUrgentItem(item)) urgentItems.push(item);
    else normalItems.push(item);
  }

  const normalRes = resolvePicklistLocations(normalItems, locationMap);
  const urgentRes = resolvePicklistLocations(urgentItems, locationMap);

  let normalIdx = 0;
  let urgentIdx = 0;
  const items = catalog.map(item => (
    isUrgentItem(item)
      ? urgentRes.items[urgentIdx++]
      : normalRes.items[normalIdx++]
  ));

  return {
    items,
    matchedCount: normalRes.matchedCount + urgentRes.matchedCount,
    changedCount: normalRes.changedCount + urgentRes.changedCount,
    borrowed: [...normalRes.borrowed, ...urgentRes.borrowed],
    unresolved: [...normalRes.unresolved, ...urgentRes.unresolved],
  };
}

/**
 * Build a SKU -> location map from the Picklist file's own Col G values
 * (used only when the operator confirms outage fallback).
 */
export function buildFileLocationMap(items = []) {
  const map = Object.create(null);
  for (const item of items) {
    const sku = String(item?.sku ?? '').trim();
    if (!sku || Object.hasOwn(map, sku)) continue;
    const loc = String(item?.location ?? '').trim();
    if (loc) map[sku] = loc;
  }
  return map;
}

const DEFAULT_PICKLIST_COLUMNS = Object.freeze({
  no: 0,
  sku: 1,
  barcode: 2,
  name: 3,
  unit: 4,
  qty: 5,
  location: 6,
  abc: 7,
});

const HEADER_ALIASES = {
  no: new Set(['no', 'ลำดับ', 'ลำดับที่']),
  sku: new Set(['sku', 'itemid', 'รหัสสินค้า', 'code']),
  barcode: new Set(['barcode', 'บาร์โค้ด']),
  name: new Set(['name', 'itemname', 'productname', 'ชื่อสินค้า', 'สินค้า']),
  unit: new Set(['unit', 'หน่วย', 'หน่วยนับ']),
  qty: new Set(['qty', 'quantity', 'จำนวน', 'จำนวนเบิก']),
  location: new Set(['location', 'loc', 'ตำแหน่ง', 'ที่เก็บ']),
  abc: new Set(['abc', 'abcclass', 'class']),
};

/**
 * Detect Picklist columns from the header row so future files that remove
 * the LOCATION column (shifting ABC to Col G) still parse ABC accurately,
 * while preserving 100% compatibility with legacy positional files.
 */
export function detectPicklistColumns(headerRow) {
  if (!Array.isArray(headerRow) || headerRow.length === 0) {
    return { ...DEFAULT_PICKLIST_COLUMNS };
  }
  const found = {};
  headerRow.forEach((cell, index) => {
    const norm = String(cell ?? '').trim().toLowerCase().replace(/[().\s_-]+/g, '');
    if (!norm) return;
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (found[field] === undefined && aliases.has(norm)) {
        found[field] = index;
        break;
      }
    }
  });

  const matchedKeys = Object.keys(found);
  const hasSkuAndContext = found.sku !== undefined && matchedKeys.length >= 2;
  if (!hasSkuAndContext) {
    return { ...DEFAULT_PICKLIST_COLUMNS };
  }

  return {
    no: found.no ?? DEFAULT_PICKLIST_COLUMNS.no,
    sku: found.sku,
    barcode: found.barcode ?? DEFAULT_PICKLIST_COLUMNS.barcode,
    name: found.name ?? DEFAULT_PICKLIST_COLUMNS.name,
    unit: found.unit ?? DEFAULT_PICKLIST_COLUMNS.unit,
    qty: found.qty ?? DEFAULT_PICKLIST_COLUMNS.qty,
    // If header row explicitly omits LOCATION (e.g. ABC shifted to Col G), do not misread Col G as location.
    location: found.location ?? -1,
    abc: found.abc ?? (found.location === undefined ? -1 : DEFAULT_PICKLIST_COLUMNS.abc),
  };
}

export async function fetchMasterLocations(skus, {
  fetchImpl = fetch,
  endpoint = DEFAULT_MASTER_LOCATION_ENDPOINT,
  timeoutMs = DEFAULT_MASTER_LOCATION_TIMEOUT_MS,
} = {}) {
  const uniqueSkus = [];
  const seen = new Set();
  for (const raw of skus || []) {
    const sku = String(raw ?? '').trim();
    if (sku && !seen.has(sku)) {
      seen.add(sku);
      uniqueSkus.push(sku);
    }
  }
  if (uniqueSkus.length === 0) return {};

  const merged = Object.create(null);
  for (let i = 0; i < uniqueSkus.length; i += MASTER_LOCATION_BATCH_LIMIT) {
    const chunk = uniqueSkus.slice(i, i + MASTER_LOCATION_BATCH_LIMIT);
    let response;
    try {
      const init = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ skus: chunk }),
      };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0) {
        init.signal = AbortSignal.timeout(timeoutMs);
      }
      response = await fetchImpl(endpoint, init);
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw new MasterLocationUnavailableError(
        isTimeout
          ? 'เชื่อมต่อ AninMasterLocation เกินเวลาที่กำหนด'
          : 'ไม่สามารถเชื่อมต่อบริการ AninMasterLocation ได้',
        { code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR', status: 503 },
      );
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      throw new MasterLocationUnavailableError(
        'บริการ AninMasterLocation ตอบกลับข้อมูลไม่ถูกต้อง',
        { code: 'INVALID_RESPONSE', status: response.status || 503 },
      );
    }

    if (!response.ok) {
      const errCode = payload?.error?.code || 'UPSTREAM_UNAVAILABLE';
      throw new MasterLocationUnavailableError(
        errCode === 'API_NOT_CONFIGURED'
          ? 'ยังไม่ได้ตั้งค่าการเชื่อมต่อ AninMasterLocation บนเซิร์ฟเวอร์'
          : 'บริการ AninMasterLocation ไม่พร้อมใช้งานชั่วคราว',
        { code: errCode, status: response.status },
      );
    }

    const locations = payload?.data?.locations;
    if (!locations || Array.isArray(locations) || typeof locations !== 'object') {
      throw new MasterLocationUnavailableError(
        'รูปแบบข้อมูล Location จาก AninMasterLocation ไม่ถูกต้อง',
        { code: 'INVALID_RESPONSE', status: 503 },
      );
    }
    for (const sku of chunk) {
      merged[sku] = Object.hasOwn(locations, sku) ? locations[sku] : null;
    }
  }
  return merged;
}

export function formatMasterLocationNotice({
  borrowed = [],
  unresolved = [],
  totalCount = 0,
  mode = 'import',
  fallbackFromFile = false,
} = {}) {
  if (borrowed.length === 0 && unresolved.length === 0) return '';

  const lines = [];
  const headerPrefix = mode === 'refresh'
    ? '🔄 อัปเดต Location เสร็จแล้ว'
    : fallbackFromFile
      ? '⚠ อัปโหลด Picklist ด้วยคอลัมน์ LOCATION สำรองจากไฟล์แล้ว'
      : '⚠ นำเข้า Picklist จาก AninMasterLocation แล้ว';
  lines.push(headerPrefix);
  lines.push('');

  if (borrowed.length > 0) {
    lines.push(`พบสินค้าไม่มี Location ที่ใช้งานได้ ${borrowed.length} จาก ${totalCount} รายการ — ระบบยืม Location จาก SKU ใกล้เคียงให้ชั่วคราว:`);
    borrowed.slice(0, 10).forEach(entry => {
      const pos = entry.no ? `ลำดับ ${entry.no}` : `แถว ${entry.rowNumber}`;
      const reason = entry.rawLocation ? ` (ค่าเดิม: ${entry.rawLocation})` : '';
      lines.push(`• ${pos} · SKU ${entry.sku}${reason} → ใช้ ${entry.borrowedLocation} (ใกล้เคียง ${entry.borrowedFromSku})`);
    });
    if (borrowed.length > 10) {
      lines.push(`• และอีก ${borrowed.length - 10} รายการ`);
    }
    lines.push('');
    lines.push('กรุณาเพิ่ม/แก้ไขตำแหน่งของ SKU ข้างต้นใน AninMasterLocation แล้วกดปุ่ม "🔄 อัปเดต Location" เมื่อพร้อม');
  }

  if (unresolved.length > 0) {
    if (borrowed.length > 0) lines.push('');
    lines.push(`พบสินค้าที่ไม่มี Location เลยทั้งไฟล์ (${unresolved.length} รายการ) — ไม่มี SKU ใกล้เคียงให้ยืม:`);
    unresolved.slice(0, 10).forEach(entry => {
      const pos = entry.no ? `ลำดับ ${entry.no}` : `แถว ${entry.rowNumber}`;
      lines.push(`• ${pos} · SKU ${entry.sku || 'ไม่ระบุ'}`);
    });
    if (unresolved.length > 10) {
      lines.push(`• และอีก ${unresolved.length - 10} รายการ`);
    }
    lines.push('');
    lines.push('รายการปกติที่ไม่มี Location จะถูกจัดไว้ในโซน "❓ ไม่มีตำแหน่ง" ในหน้ากำหนดโซน (แยกจาก 📌 เบิกด่วน)');
  }

  return lines.join('\n');
}
