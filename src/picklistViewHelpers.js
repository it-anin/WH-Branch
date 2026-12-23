import { isUrgentItem } from './units.js';

export const PICKLIST_PAGE_SIZE_OPTIONS = [50, 100, 200];
export const DEFAULT_PICKLIST_PAGE_SIZE = 100;

// Pre-index fields ที่ผูกกับ catalog เพียงอย่างเดียวครั้งเดียวต่อรอบ import
// เพื่อไม่ให้ต้องแปลง toLowerCase() หรือเช็ก isUrgentItem ซ้ำทุกครั้งที่พิมพ์ค้นหาหรือปิดลัง
export function buildPicklistSearchIndex(catalog = []) {
  const list = Array.isArray(catalog) ? catalog : [];
  let urgentCount = 0;
  const entries = list.map((item, index) => {
    const urgent = isUrgentItem(item);
    if (urgent) urgentCount += 1;
    return {
      item,
      index,
      no: item?.no || index + 1,
      urgent,
      searchSku: String(item?.sku ?? '').toLowerCase(),
      searchName: String(item?.name ?? '').toLowerCase(),
    };
  });
  return {
    entries,
    urgentCount,
    normalCount: entries.length - urgentCount,
  };
}

// ⚠ จับคู่ row+status "ก่อนกรอง" เสมอ — catalogPackStatus คืน array index ตรงกับ catalog เป๊ะ
//   ถ้ากรองก่อนแล้วอ่าน status[idx] index จะเลื่อน → ติ๊กเขียว ✓ ไปโผล่ผิดแถว
export function attachPicklistStatus(indexedEntries = [], statusList = []) {
  const list = Array.isArray(indexedEntries) ? indexedEntries : [];
  const statuses = Array.isArray(statusList) ? statusList : [];
  return list.map(entry => ({
    ...entry,
    done: Boolean(statuses[entry.index]?.done),
  }));
}

// กรองตามโหมด (ทั้งหมด/ปกติ/เบิกด่วน) + คำค้นหา (SKU/ชื่อสินค้า) ก่อน เพื่อคำนวณยอดสรุปบนหัว popup
// และจำนวนแต่ละสถานะให้ตรงกัน จากนั้นค่อยกรองตามสถานะ (ทั้งหมด/ยังไม่ครบ/แพ็คครบแล้ว)
export function filterPicklistRows(rowsWithStatus = [], { mode = 'all', statusFilter = 'all', query = '' } = {}) {
  const list = Array.isArray(rowsWithStatus) ? rowsWithStatus : [];
  const norm = String(query ?? '').trim().toLowerCase();

  const scopedRows = [];
  let doneCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const row = list[i];
    if (mode === 'urgent' && !row.urgent) continue;
    if (mode === 'normal' && row.urgent) continue;
    if (norm && !(row.searchSku.includes(norm) || row.searchName.includes(norm))) continue;
    scopedRows.push(row);
    if (row.done) doneCount += 1;
  }

  const totalScopedCount = scopedRows.length;
  const pendingCount = totalScopedCount - doneCount;

  let rows = scopedRows;
  if (statusFilter === 'pending') {
    rows = scopedRows.filter(row => !row.done);
  } else if (statusFilter === 'done') {
    rows = scopedRows.filter(row => row.done);
  }

  return {
    rows,
    totalScopedCount,
    doneCount,
    pendingCount,
  };
}

export function paginatePicklistRows(rows = [], { page = 1, pageSize = DEFAULT_PICKLIST_PAGE_SIZE } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const parsedSize = Number(pageSize);
  const safePageSize = Number.isFinite(parsedSize) && parsedSize > 0
    ? Math.floor(parsedSize)
    : DEFAULT_PICKLIST_PAGE_SIZE;
  const totalItems = list.length;
  const pageCount = Math.max(1, Math.ceil(totalItems / safePageSize));
  const parsedPage = Number(page);
  const rawPage = Number.isFinite(parsedPage) ? Math.floor(parsedPage) : 1;
  const currentPage = Math.min(Math.max(1, rawPage), pageCount);
  const startIndex = (currentPage - 1) * safePageSize;
  const items = list.slice(startIndex, startIndex + safePageSize);
  const rangeStart = totalItems === 0 ? 0 : startIndex + 1;
  const rangeEnd = Math.min(startIndex + items.length, totalItems);

  return {
    items,
    page: currentPage,
    pageSize: safePageSize,
    pageCount,
    totalItems,
    rangeStart,
    rangeEnd,
  };
}
