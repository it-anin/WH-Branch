import { useEffect, useState } from 'react';
import { deriveAgentSyncState } from '../agentSyncHelpers.js';

const DATASET_DEFS = [
  {
    key: 'r05106',
    code: 'R05.106',
    title: 'Barcode · หน่วย · ชื่อสินค้า',
    unitLabel: 'รายการ',
  },
  {
    key: 'r05105',
    code: 'R05.105',
    title: 'ราคาทุน (Level 4)',
    unitLabel: 'รายการ',
  },
  {
    key: 'r14102',
    code: 'R14.102',
    title: 'LOT + EXP + QR (คลัง Warehouse)',
    unitLabel: 'SKU',
  },
];

export default function AgentSyncPanel({
  syncDoc,
  pendingRequest,
  requesting,
  onRequestSync,
  metas,
  counts,
  disabled = false,
  disabledHint = '',
  fallbackChildren = null,
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showFallback, setShowFallback] = useState(false);

  const view = deriveAgentSyncState({
    syncDoc,
    pendingRequest,
    nowMs,
    metas,
    counts,
  });

  // นับถอยหลัง cooldown และตรวจ timeout กรณี Agent ไม่ตอบ (รัน timer เฉพาะตอนที่ต้องนับจริง)
  const needsTick = view.waiting || view.running || view.cooldownSec > 0;
  useEffect(() => {
    if (!needsTick) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [needsTick]);

  const canTrigger = !disabled && !requesting && !view.busy && view.cooldownSec === 0;
  const allHaveData = view.datasets.r05106.hasData
    && view.datasets.r05105.hasData
    && view.datasets.r14102.hasData;

  const mainButtonLabel = requesting
    ? '⏳ กำลังส่งคำขอ…'
    : view.running
      ? `⚙ ${view.activeStepLabel || 'Agent กำลังดึงข้อมูลจาก SQL…'}`
      : view.waiting
        ? '⏳ รอ Agent ที่เครื่องคลังรับงาน…'
        : view.cooldownSec > 0
          ? `🔄 ดึงข้อมูลทั้งหมดจาก SQL (รอ ${view.cooldownSec} วิ)`
          : allHaveData
            ? '🔄 ดึงข้อมูลทั้งหมดจาก SQL (อัปเดตล่าสุด)'
            : '🔄 ดึงข้อมูลทั้งหมดจาก SQL (R05.106 → R05.105 → R14.102)';

  return (
    <div style={{
      border: '2px solid var(--line)',
      borderRadius: 12,
      background: 'var(--paper)',
      padding: '10px 14px',
      display: 'flex',
      flexDirection: 'column',
      gap: 8,
    }}>
      {/* แถวหัว: ปุ่มดึงทั้ง 3 ชุด + สถานะรวม + ปุ่มพับส่วนอัปโหลดไฟล์สำรอง */}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          className={`btn sm${allHaveData ? ' primary' : ' accent'}`}
          style={{ minWidth: 320, fontWeight: 700 }}
          disabled={!canTrigger}
          title={disabled ? disabledHint : 'ดึง R05.106 → R05.105 → R14.102 จาก ProMaxx SQL ผ่าน Agent'}
          onClick={() => onRequestSync('all')}
        >
          {mainButtonLabel}
        </button>

        {disabled && disabledHint && (
          <span className="chip" style={{ fontSize: 13 }}>🔒 {disabledHint}</span>
        )}
        {!disabled && view.running && (
          <span className="chip info" style={{ fontSize: 13 }}>
            ⚙ {view.activeStepLabel || 'กำลังดึงข้อมูลจาก SQL…'}
          </span>
        )}
        {!disabled && view.waiting && (
          <span className="chip warn" style={{ fontSize: 13 }}>
            ⏳ ส่งคำขอแล้ว — รอ Agent ที่เครื่องคลังตอบรับ
          </span>
        )}
        {!disabled && !view.running && !view.waiting && view.lastCheckedText && !view.lastError && !view.unresponsive && (
          <span className="chip" style={{ fontSize: 12, color: 'var(--mute)' }}>
            ตรวจล่าสุด {view.lastCheckedText}
          </span>
        )}

        <div className="spacer" />

        <button
          className="btn sm ghost"
          style={{ fontSize: 13 }}
          onClick={() => setShowFallback(prev => !prev)}
          title="อัปโหลดไฟล์ Excel/CSV ด้วยมือ กรณีเครื่อง Agent หรือ LAN ขัดข้อง"
        >
          📂 อัปโหลดไฟล์สำรอง {showFallback ? '▴' : '▾'}
        </button>
      </div>

      {/* แบนเนอร์เตือนกรณี Agent ไม่ตอบสนองเกิน 60 วินาที */}
      {view.unresponsive && (
        <div style={{
          padding: '8px 12px',
          borderRadius: 8,
          background: '#fae5b0',
          border: '1.5px solid #b87a00',
          fontSize: 13,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
        }}>
          <span>
            <b>⚠ Agent ที่เครื่องคลังยังไม่ตอบสนอง</b> — ตรวจสอบว่า Task Scheduler ของ WH-Branch Agent ทำงานอยู่ หรือใช้อัปโหลดไฟล์สำรองแทนได้ทันที
          </span>
          {!showFallback && (
            <button className="btn sm" onClick={() => setShowFallback(true)}>
              เปิดอัปโหลดไฟล์สำรอง
            </button>
          )}
        </div>
      )}

      {/* แบนเนอร์เตือนกรณี Agent รายงาน error สั้นกลับมา */}
      {view.lastError && !view.running && !view.waiting && (
        <div style={{
          padding: '8px 12px',
          borderRadius: 8,
          background: '#f5c2bb',
          border: '1.5px solid var(--red)',
          color: '#7a1c14',
          fontSize: 13,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
        }}>
          <span>
            <b>⚠ ดึงข้อมูลจาก SQL ไม่สำเร็จ:</b> {view.lastError}
            {view.lastErrorAtText ? ` (${view.lastErrorAtText})` : ''}
          </span>
          {!showFallback && (
            <button className="btn sm" onClick={() => setShowFallback(true)}>
              ใช้อัปโหลดไฟล์สำรอง
            </button>
          )}
        </div>
      )}

      {/* แถวสถานะและปุ่มดึงแยกรายชุด (R05.106 / R05.105 / R14.102) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        {DATASET_DEFS.map((def, idx) => {
          const ds = view.datasets[def.key];
          return (
            <div key={def.key} className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                className={`btn sm${ds.hasData ? ' primary' : ''}`}
                style={{ minWidth: 240, textAlign: 'left' }}
                disabled={!canTrigger}
                onClick={() => onRequestSync(def.key)}
              >
                {`${idx + 2} · `}
                {ds.isActive
                  ? `⏳ กำลังดึง ${def.code}…`
                  : ds.hasData
                    ? `🔄 ดึง ${def.code} ใหม่`
                    : `🔄 ดึง ${def.code} จาก SQL`}
              </button>

              <span style={{ fontSize: 13, color: 'var(--mute)', minWidth: 210 }}>
                {def.title}
              </span>

              {ds.hasData ? (
                <span className="chip ok" style={{ fontSize: 12 }}>
                  ✅ {ds.source === 'agent' ? 'SQL' : 'ไฟล์'}
                  {ds.updatedText ? ` · ${ds.updatedText}` : ''}
                  {` · ${ds.itemCount.toLocaleString()} ${def.unitLabel}`}
                  {def.key === 'r14102' && ds.settledBoxCount != null && ds.settledBoxCount > 0
                    ? ` · กันหักซ้ำ ${ds.settledBoxCount} ลัง`
                    : ''}
                </span>
              ) : (
                <span className="chip" style={{ fontSize: 12, color: 'var(--mute)' }}>
                  ยังไม่มีข้อมูล
                </span>
              )}

              {ds.unchanged && ds.checkedText && !ds.lastError && (
                <span className="chip info" style={{ fontSize: 11 }}>
                  ข้อมูลเหมือนเดิม ({ds.checkedText})
                </span>
              )}

              {ds.lastError && (
                <span className="chip err" style={{ fontSize: 12 }}>
                  ⚠ {ds.lastError}
                </span>
              )}
            </div>
          );
        })}
      </div>

      {/* ส่วนพับเก็บ: อัปโหลดไฟล์สำรองแบบเดิม (R05.106 / R05.105 / R14.102) */}
      {showFallback && fallbackChildren && (
        <div style={{
          marginTop: 4,
          paddingTop: 10,
          borderTop: '1.5px dashed var(--line)',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}>
          <div style={{ fontSize: 12, color: 'var(--mute)', fontWeight: 600 }}>
            📂 โหมดอัปโหลดไฟล์สำรอง (ใช้กรณีเครื่อง Agent ปิดหรือ LAN ขัดข้อง — อัปโหลดไฟล์จาก ProMaxx เหมือนเดิม)
          </div>
          {fallbackChildren}
        </div>
      )}
    </div>
  );
}
