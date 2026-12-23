import test from 'node:test';
import assert from 'node:assert/strict';

import { catalogPackStatus } from '../src/units.js';
import {
  DEFAULT_PICKLIST_PAGE_SIZE,
  PICKLIST_PAGE_SIZE_OPTIONS,
  attachPicklistStatus,
  buildPicklistSearchIndex,
  filterPicklistRows,
  paginatePicklistRows,
} from '../src/picklistViewHelpers.js';

function makeItem(overrides = {}) {
  return {
    no: '',
    sku: '100001',
    barcode: '8850001',
    rawBarcode: '8850001',
    name: 'พาราเซตามอล 500mg',
    unit: 'กล่อง',
    qty: 2,
    location: 'A-01-01',
    abc: 'A',
    picklistRunId: 'N-1',
    ...overrides,
  };
}

test('buildPicklistSearchIndex counts urgent items via isUrgentItem and pre-indexes SKU and name', () => {
  const catalog = [
    makeItem({ no: '10', sku: 'ABC-01', name: 'ยาแก้ปวด Alpha' }),
    makeItem({ no: '', sku: 'URG-01', name: 'ยาด่วน 1', urgent: true, branch: null, picklistRunId: 'U-1' }),
    makeItem({ no: '12', sku: 'URG-02', name: 'ยาด่วนเก่า', branch: 'SRC', picklistRunId: 'U-1' }),
  ];

  const indexed = buildPicklistSearchIndex(catalog);
  assert.equal(indexed.entries.length, 3);
  assert.equal(indexed.urgentCount, 2);
  assert.equal(indexed.normalCount, 1);
  assert.equal(indexed.entries[0].no, '10');
  assert.equal(indexed.entries[1].no, 2);
  assert.equal(indexed.entries[0].searchSku, 'abc-01');
  assert.equal(indexed.entries[0].searchName, 'ยาแก้ปวด alpha');
});

test('attachPicklistStatus pairs status before filtering so duplicate SKUs and urgent rows keep exact done flags', () => {
  const catalog = [
    makeItem({ sku: 'DUP-1', name: 'สินค้าซ้ำแถวแรก', qty: 2, picklistRunId: 'N-1', picklistRowId: 'N-1:1' }),
    makeItem({ sku: 'DUP-1', name: 'สินค้าซ้ำแถวสอง', qty: 3, picklistRunId: 'N-1', picklistRowId: 'N-1:2' }),
    makeItem({ sku: 'URG-9', name: 'สินค้าด่วนครบแล้ว', qty: 1, urgent: true, branch: 'KKL', picklistRunId: 'U-1', picklistRowId: 'U-1:1' }),
    makeItem({ sku: 'URG-10', name: 'สินค้าด่วนยังไม่ครบ', qty: 4, urgent: true, branch: 'KKL', picklistRunId: 'U-1', picklistRowId: 'U-1:2' }),
  ];
  const boxes = [
    { id: 'BX-1', status: 'closed', picklistRunIds: ['N-1', 'U-1'] },
  ];
  const itemsByBox = {
    'BX-1': [
      // แพ็ค DUP-1 ไปแค่ 2 ชิ้น → แถวแรกครบ (done=true), แถวสองยังไม่ครบ (done=false)
      { sku: 'DUP-1', unit: 'กล่อง', qty: 2, gotBase: 2, picklistRunId: 'N-1' },
      { sku: 'URG-9', unit: 'กล่อง', qty: 1, gotBase: 1, picklistRunId: 'U-1' },
    ],
  };

  const indexed = buildPicklistSearchIndex(catalog);
  const status = catalogPackStatus({ catalog, boxes, itemsByBox, factorMap: {} });
  const attached = attachPicklistStatus(indexed.entries, status);

  // กรองเฉพาะเบิกด่วนต้องยังได้ done ตรงกับ index 2 (true) และ 3 (false) ไม่เลื่อนไปอ่าน index 0/1
  const urgentOnly = filterPicklistRows(attached, { mode: 'urgent', statusFilter: 'all', query: '' });
  assert.deepEqual(
    urgentOnly.rows.map(r => ({ sku: r.item.sku, done: r.done })),
    [
      { sku: 'URG-9', done: true },
      { sku: 'URG-10', done: false },
    ],
  );
  assert.equal(urgentOnly.totalScopedCount, 2);
  assert.equal(urgentOnly.doneCount, 1);
  assert.equal(urgentOnly.pendingCount, 1);

  // ค้นหา "แถวสอง" ต้องได้แถวที่ done=false ไม่โดน index 0 (done=true) มาสวมทับ
  const secondDup = filterPicklistRows(attached, { mode: 'all', statusFilter: 'all', query: 'แถวสอง' });
  assert.equal(secondDup.rows.length, 1);
  assert.equal(secondDup.rows[0].done, false);
});

test('filterPicklistRows keeps header summary counts scoped to mode+query before statusFilter', () => {
  const catalog = [
    makeItem({ sku: 'S-1', name: 'วิตามินซี', rawBarcode: '999888', location: 'Z-99' }),
    makeItem({ sku: 'S-2', name: 'วิตามินดี' }),
    makeItem({ sku: 'S-3', name: 'แอลกอฮอล์' }),
    makeItem({ sku: 'S-4', name: 'วิตามินบี', urgent: true, branch: 'SRC', picklistRunId: 'U-1' }),
  ];
  const indexed = buildPicklistSearchIndex(catalog);
  const attached = attachPicklistStatus(indexed.entries, [
    { done: true },
    { done: false },
    { done: true },
    { done: false },
  ]);

  // กรองเฉพาะยังไม่ครบ: แถวในตารางเหลือ 2 แถว แต่ตัวเลขสรุปบนหัวต้องยังเป็น 2 / 4 (ไม่หลอกว่าเป็น 0 / 2)
  const pendingAll = filterPicklistRows(attached, { mode: 'all', statusFilter: 'pending', query: '' });
  assert.deepEqual(pendingAll.rows.map(r => r.item.sku), ['S-2', 'S-4']);
  assert.equal(pendingAll.totalScopedCount, 4);
  assert.equal(pendingAll.doneCount, 2);
  assert.equal(pendingAll.pendingCount, 2);

  // กรองเฉพาะแพ็คครบแล้วภายใต้คำค้น "วิตามิน" (3 รายการ: 1 done, 2 pending)
  const doneVitamin = filterPicklistRows(attached, { mode: 'all', statusFilter: 'done', query: '  วิตามิน ' });
  assert.deepEqual(doneVitamin.rows.map(r => r.item.sku), ['S-1']);
  assert.equal(doneVitamin.totalScopedCount, 3);
  assert.equal(doneVitamin.doneCount, 1);
  assert.equal(doneVitamin.pendingCount, 2);

  // ช่องค้นหาคงขอบเขต SKU / ชื่อสินค้า ตามเดิม (ไม่จับ BARCODE หรือ Location)
  assert.equal(filterPicklistRows(attached, { query: '999888' }).rows.length, 0);
  assert.equal(filterPicklistRows(attached, { query: 'Z-99' }).rows.length, 0);
});

test('paginatePicklistRows slices pages accurately, supports 50/100/200 options, and clamps out-of-range pages', () => {
  assert.equal(DEFAULT_PICKLIST_PAGE_SIZE, 100);
  assert.deepEqual(PICKLIST_PAGE_SIZE_OPTIONS, [50, 100, 200]);

  const rows = Array.from({ length: 245 }, (_, i) => ({ id: i + 1 }));

  const first = paginatePicklistRows(rows, { page: 1, pageSize: 100 });
  assert.equal(first.page, 1);
  assert.equal(first.pageCount, 3);
  assert.equal(first.totalItems, 245);
  assert.equal(first.rangeStart, 1);
  assert.equal(first.rangeEnd, 100);
  assert.equal(first.items.length, 100);
  assert.equal(first.items[0].id, 1);
  assert.equal(first.items[99].id, 100);

  const last = paginatePicklistRows(rows, { page: 3, pageSize: 100 });
  assert.equal(last.rangeStart, 201);
  assert.equal(last.rangeEnd, 245);
  assert.equal(last.items.length, 45);
  assert.equal(last.items[0].id, 201);
  assert.equal(last.items[44].id, 245);

  // กรณีปิดลังเรียลไทม์ทำให้จำนวนหน้าหดลงขณะผู้ใช้ค้างอยู่หน้า 9 → clamp เหลือหน้าสุดท้าย (3)
  const clampedHigh = paginatePicklistRows(rows, { page: 9, pageSize: 100 });
  assert.equal(clampedHigh.page, 3);
  assert.equal(clampedHigh.items.length, 45);

  const clampedLow = paginatePicklistRows(rows, { page: 0, pageSize: 50 });
  assert.equal(clampedLow.page, 1);
  assert.equal(clampedLow.pageCount, 5);
  assert.equal(clampedLow.items.length, 50);

  const size200 = paginatePicklistRows(rows, { page: 2, pageSize: 200 });
  assert.equal(size200.pageCount, 2);
  assert.equal(size200.rangeStart, 201);
  assert.equal(size200.rangeEnd, 245);

  const empty = paginatePicklistRows([], { page: 2, pageSize: 100 });
  assert.deepEqual(empty, {
    items: [],
    page: 1,
    pageSize: 100,
    pageCount: 1,
    totalItems: 0,
    rangeStart: 0,
    rangeEnd: 0,
  });
});

test('large 3,000-row Picklist pipeline renders only one page slice and completes quickly', () => {
  const catalog = Array.from({ length: 3000 }, (_, i) => makeItem({
    no: String(i + 1),
    sku: `SKU-${String(i + 1).padStart(5, '0')}`,
    name: `สินค้าคลังยา รายการที่ ${i + 1}`,
    qty: 1,
    picklistRowId: `N-1:${i + 1}`,
  }));
  const boxes = [{ id: 'BX-BIG', status: 'closed', picklistRunId: 'N-1' }];
  const itemsByBox = {
    'BX-BIG': catalog.slice(0, 1200).map(item => ({
      sku: item.sku, unit: item.unit, qty: 1, gotBase: 1, picklistRunId: 'N-1',
    })),
  };

  const indexed = buildPicklistSearchIndex(catalog);
  const status = catalogPackStatus({ catalog, boxes, itemsByBox, factorMap: {} });
  const attached = attachPicklistStatus(indexed.entries, status);
  const filtered = filterPicklistRows(attached, { mode: 'all', statusFilter: 'pending', query: '' });
  const page1 = paginatePicklistRows(filtered.rows, { page: 1, pageSize: DEFAULT_PICKLIST_PAGE_SIZE });

  assert.equal(filtered.totalScopedCount, 3000);
  assert.equal(filtered.doneCount, 1200);
  assert.equal(filtered.pendingCount, 1800);
  assert.equal(page1.items.length, 100);
  assert.equal(page1.pageCount, 18);
  assert.equal(page1.items[0].item.sku, 'SKU-01201');
});
