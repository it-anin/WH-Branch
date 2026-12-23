import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { catalogPackStatus } from '../units.js';
import {
  DEFAULT_PICKLIST_PAGE_SIZE,
  PICKLIST_PAGE_SIZE_OPTIONS,
  attachPicklistStatus,
  buildPicklistSearchIndex,
  filterPicklistRows,
  paginatePicklistRows,
} from '../picklistViewHelpers.js';

// Popup 📋 ดูรายการ Picklist (desktop, tab รายการเบิกสินค้า) — ตารางตามคอลัมน์ไฟล์จริง
// A=NO / B=SKU / C=BARCODE / D=NAME / E=UNIT / F=Quantity / G=Location / H=ABC
// แถวที่ถูกแพ็คลง "ลังที่ปิดแล้ว" ครบจำนวน (รวมทุกพนักงาน — catalogPackStatus) → พื้นเขียว + ✓ ท้ายแถว
// เห็นทั้ง Picklist ปกติและเบิกด่วน ใน list เดียว — แถวเบิกด่วนมี chip 📌{สาขา}
// แบ่งหน้า (Pagination) เพื่อไม่ให้ mount DOM ทั้งหลายพันแถวรวดเดียวตอนกดเปิด/ค้นหา
// และ memoize แยกจาก App.jsx เพื่อไม่ให้ scanProgress รายชิ้นจาก PDA มากระทบ re-render ตาราง
function PicklistViewInner({ catalog, boxes, itemsByBox, factorMap, onClose }) {
  const [mode, setMode] = useState('all'); // 'all' | 'normal' | 'urgent'
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'pending' | 'done'
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PICKLIST_PAGE_SIZE);
  const deferredQ = useDeferredValue(q);
  const tableWrapRef = useRef(null);

  const indexed = useMemo(() => buildPicklistSearchIndex(catalog), [catalog]);

  // คำนวณเฉพาะเมื่อข้อมูลแพ็คหรือ catalog เปลี่ยนจริง (ไม่คำนวณซ้ำตอนพิมพ์ค้นหาหรือเปลี่ยนหน้า)
  const status = useMemo(
    () => catalogPackStatus({ catalog, boxes, itemsByBox, factorMap }),
    [catalog, boxes, itemsByBox, factorMap],
  );

  // ⚠ จับคู่ row+status "ก่อนกรอง" — catalogPackStatus คืน array index ตรงกับ catalog เป๊ะ
  //   ถ้ากรอง catalog ก่อนแล้วอ่าน status[idx] index จะเลื่อน → ติ๊กเขียวไปโผล่ผิดแถว
  const rowsWithStatus = useMemo(
    () => attachPicklistStatus(indexed.entries, status),
    [indexed.entries, status],
  );

  // ถ้าไม่มีรายการด่วนแล้ว (เช่น ล้างเบิกด่วนขณะเปิดค้าง) ให้กลับไปดูทั้งหมดอัตโนมัติ
  const effectiveMode = indexed.urgentCount === 0 ? 'all' : mode;
  useEffect(() => {
    if (indexed.urgentCount === 0 && mode !== 'all') setMode('all');
  }, [indexed.urgentCount, mode]);

  const filtered = useMemo(
    () => filterPicklistRows(rowsWithStatus, { mode: effectiveMode, statusFilter, query: deferredQ }),
    [rowsWithStatus, effectiveMode, statusFilter, deferredQ],
  );

  const pageData = useMemo(
    () => paginatePicklistRows(filtered.rows, { page, pageSize }),
    [filtered.rows, page, pageSize],
  );

  const goToPage = useCallback((nextPage) => {
    setPage(nextPage);
    if (tableWrapRef.current) tableWrapRef.current.scrollTop = 0;
  }, []);

  const handleModeChange = useCallback((nextMode) => {
    setMode(nextMode);
    setPage(1);
    if (tableWrapRef.current) tableWrapRef.current.scrollTop = 0;
  }, []);

  const handleStatusChange = useCallback((nextStatus) => {
    setStatusFilter(nextStatus);
    setPage(1);
    if (tableWrapRef.current) tableWrapRef.current.scrollTop = 0;
  }, []);

  const handleQueryChange = useCallback((nextQuery) => {
    setQ(nextQuery);
    setPage(1);
    if (tableWrapRef.current) tableWrapRef.current.scrollTop = 0;
  }, []);

  const handlePageSizeChange = useCallback((nextSize) => {
    setPageSize(nextSize);
    setPage(1);
    if (tableWrapRef.current) tableWrapRef.current.scrollTop = 0;
  }, []);

  // ถ้าการปิดลังแบบเรียลไทม์ทำให้จำนวนหน้าลดลงต่ำกว่าหน้าปัจจุบัน ให้ clamp page ให้ตรงกับที่แสดงจริง
  useEffect(() => {
    if (page !== pageData.page) setPage(pageData.page);
  }, [page, pageData.page]);

  return (
    <div className="picklist-modal-backdrop">
      <div
        className={`picklist-modal${catalog.length > 0 ? ' has-items' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="รายการ Picklist"
      >
        <div className="picklist-header">
          <b style={{ fontSize: 16 }}>📋 รายการ Picklist</b>
          {catalog.length > 0 && (
            <span className="chip ok" style={{ fontSize: 12 }}>
              ✓ แพ็คครบ {filtered.doneCount.toLocaleString()} / {filtered.totalScopedCount.toLocaleString()} รายการ
            </span>
          )}
          <div style={{ flex: 1 }} />
          <button type="button" className="btn sm" onClick={onClose}>× ปิด</button>
        </div>

        {catalog.length > 0 && (
          <div className="picklist-toolbar">
            {/* ปุ่มกรอง ปกติ/เบิกด่วน — โชว์เฉพาะเมื่อมีรายการด่วน (ไม่มีด่วน = ทุกอย่างเป็นปกติ ไม่มีอะไรให้แยก) */}
            {indexed.urgentCount > 0 && (
              <div className="picklist-filter-group">
                {[
                  { k: 'all', label: `ทั้งหมด (${catalog.length.toLocaleString()})`, color: 'var(--accent)' },
                  { k: 'normal', label: `ปกติ (${indexed.normalCount.toLocaleString()})`, color: 'var(--accent)' },
                  { k: 'urgent', label: `📌 เบิกด่วน (${indexed.urgentCount.toLocaleString()})`, color: '#e67e22' },
                ].map(f => {
                  const on = effectiveMode === f.k;
                  return (
                    <button
                      key={f.k}
                      type="button"
                      className={`picklist-pill${on ? ' is-active' : ''}`}
                      style={on ? { '--pill-color': f.color } : undefined}
                      onClick={() => handleModeChange(f.k)}
                    >
                      {f.label}
                    </button>
                  );
                })}
              </div>
            )}

            {/* ปุ่มกรองสถานะการแพ็ค (จำนวนนับตามโหมด+คำค้นก่อนกรองสถานะ) */}
            <div className="picklist-filter-group">
              {[
                { k: 'all', label: `ทุกสถานะ (${filtered.totalScopedCount.toLocaleString()})`, color: 'var(--line)' },
                { k: 'pending', label: `ยังไม่ครบ (${filtered.pendingCount.toLocaleString()})`, color: '#c87018' },
                { k: 'done', label: `✓ แพ็คครบแล้ว (${filtered.doneCount.toLocaleString()})`, color: 'var(--green)' },
              ].map(f => {
                const on = statusFilter === f.k;
                return (
                  <button
                    key={f.k}
                    type="button"
                    className={`picklist-pill${on ? ' is-active' : ''}`}
                    style={on ? { '--pill-color': f.color } : undefined}
                    onClick={() => handleStatusChange(f.k)}
                  >
                    {f.label}
                  </button>
                );
              })}
            </div>

            <div className="picklist-search-wrap">
              <input
                className={`input picklist-search-input${q ? ' has-value' : ''}`}
                placeholder="🔍 ค้นหา SKU / ชื่อสินค้า"
                value={q}
                onChange={e => handleQueryChange(e.target.value)}
              />
              {q && (
                <button
                  type="button"
                  className="picklist-search-clear"
                  onClick={() => handleQueryChange('')}
                  title="ล้างคำค้น"
                >
                  ×
                </button>
              )}
            </div>
          </div>
        )}

        {catalog.length === 0 ? (
          <p style={{ color: 'var(--mute)', textAlign: 'center', padding: '24px 0' }}>
            ยังไม่มีรายการเบิก — กรุณาอัปโหลดไฟล์ Picklist ก่อน
          </p>
        ) : (
          <>
            <div ref={tableWrapRef} className="picklist-table-wrap">
              <table className="picklist-tbl">
                <thead>
                  <tr>
                    <th className="col-no">NO</th>
                    <th>SKU</th>
                    <th>BARCODE</th>
                    <th>ชื่อสินค้า</th>
                    <th>หน่วย</th>
                    <th className="col-qty">จำนวน</th>
                    <th>Location</th>
                    <th className="col-abc">ABC</th>
                    <th className="col-done">✓</th>
                  </tr>
                </thead>
                <tbody>
                  {pageData.items.length === 0 && (
                    <tr>
                      <td colSpan={9} className="picklist-empty-cell">
                        ไม่พบรายการที่ตรงกับตัวกรอง/คำค้น
                      </td>
                    </tr>
                  )}
                  {pageData.items.map(({ item: it, done, no, index }) => (
                    <tr key={it.picklistRowId || `${index}-${it.sku}`} className={done ? 'is-done' : undefined}>
                      {/* fallback รายการที่ import ก่อนมี field ใหม่: no → เลขลำดับ, rawBarcode → barcode (merge แล้ว), abc → — */}
                      <td className="col-no">{no}</td>
                      <td className="mono col-sku">{it.sku}</td>
                      <td className="mono col-barcode">{it.rawBarcode ?? it.barcode}</td>
                      <td className="col-name">
                        {it.name}
                        {it.branch && (
                          <span className="mono picklist-branch-chip">📌{it.branch}</span>
                        )}
                      </td>
                      <td className="col-unit">{it.unit}</td>
                      <td className="col-qty">{it.qty}</td>
                      <td className="mono col-loc">{it.location || '—'}</td>
                      <td className="col-abc">{it.abc || '—'}</td>
                      <td className="col-done">
                        {done && <span className="picklist-done-badge">✓</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="picklist-pagination">
              <div>
                {pageData.totalItems > 0 ? (
                  <>
                    แสดง <b>{pageData.rangeStart.toLocaleString()}–{pageData.rangeEnd.toLocaleString()}</b> จาก{' '}
                    <b>{pageData.totalItems.toLocaleString()}</b> รายการ · หน้า {pageData.page.toLocaleString()} / {pageData.pageCount.toLocaleString()}
                  </>
                ) : (
                  <>แสดง <b>0</b> จาก <b>0</b> รายการ · หน้า 1 / 1</>
                )}
              </div>
              <div className="picklist-page-controls">
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span>ต่อหน้า</span>
                  <select
                    className="picklist-page-size"
                    value={pageSize}
                    onChange={e => handlePageSizeChange(Number(e.target.value))}
                    aria-label="จำนวนรายการต่อหน้า"
                  >
                    {PICKLIST_PAGE_SIZE_OPTIONS.map(size => (
                      <option key={size} value={size}>{size}</option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={pageData.page <= 1}
                  onClick={() => goToPage(1)}
                >
                  « หน้าแรก
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={pageData.page <= 1}
                  onClick={() => goToPage(pageData.page - 1)}
                >
                  ← ก่อนหน้า
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={pageData.page >= pageData.pageCount}
                  onClick={() => goToPage(pageData.page + 1)}
                >
                  ถัดไป →
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={pageData.page >= pageData.pageCount}
                  onClick={() => goToPage(pageData.pageCount)}
                >
                  หน้าสุดท้าย »
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const PicklistView = memo(PicklistViewInner);

// หุ้มปุ่มเปิด + createPortal ไว้ใน memo component เดียวกัน เพื่อ:
// 1. กดเปิด/ปิด popup แล้วไม่ trigger re-render ทั้ง App.jsx (BoxList / AgentSyncPanel ไม่ถูกรันซ้ำ)
// 2. เมื่อ PDA สแกนรายชิ้นแล้ว scanProgress อัปเดตใน App.jsx — props 4 ตัวนี้ไม่เปลี่ยน → memo กัน re-render ได้ 100%
// 3. createPortal ไป document.body พ้น stacking context ของ .tab-slide / overflow-x: clip
export const PicklistViewTrigger = memo(function PicklistViewTrigger({ catalog, boxes, itemsByBox, factorMap }) {
  const [open, setOpen] = useState(false);
  const handleOpen = useCallback(() => setOpen(true), []);
  const handleClose = useCallback(() => setOpen(false), []);

  return (
    <>
      <button type="button" className="btn sm" onClick={handleOpen}>
        📋 ดูรายการ Picklist
      </button>
      {open && createPortal(
        <PicklistView
          catalog={catalog}
          boxes={boxes}
          itemsByBox={itemsByBox}
          factorMap={factorMap}
          onClose={handleClose}
        />,
        document.body,
      )}
    </>
  );
});

export default PicklistView;
