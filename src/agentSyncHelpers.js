export const AGENT_SYNC_TARGETS = Object.freeze(['all', 'r05106', 'r05105', 'r14102']);
export const AGENT_SYNC_COOLDOWN_MS = 15_000;
export const AGENT_UNRESPONSIVE_MS = 120_000;

export const AGENT_STEP_LABELS = Object.freeze({
  r05106: 'กำลังดึง R05.106 (Barcode / หน่วย / ชื่อสินค้า)…',
  r05105: 'กำลังดึง R05.105 (ราคาทุน)…',
  r14102: 'กำลังดึง R14.102 (LOT + EXP + QR)…',
});

// ประหยัดโควตา Firestore: subscribe config/agentSync เฉพาะ Desktop คลังที่เปิดหน้ารายการเบิกสินค้า
// เครื่อง Android PDA และโปรไฟล์สาขาไม่ต้องโหลดเอกสารนี้เลย
export function shouldSubscribeToAgentSync({ isAndroid = false, role = null, tab = null } = {}) {
  return !isAndroid && role === 'warehouse' && tab === 'list';
}

export function timestampToMs(value) {
  if (!value) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value.toMillis === 'function') return value.toMillis();
  if (typeof value.seconds === 'number') {
    return (value.seconds * 1000) + Math.floor((value.nanoseconds || 0) / 1e6);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function createSyncRequestId(nowMs = Date.now(), nonce = '') {
  const rand = String(
    nonce
    || globalThis.crypto?.randomUUID?.().replace(/-/g, '').slice(0, 10)
    || Math.random().toString(36).slice(2, 12),
  );
  return `req-${Number(nowMs).toString(36)}-${rand}`;
}

export function computeCooldownRemainingSec(lastRequestedAtMs, nowMs = Date.now(), cooldownMs = AGENT_SYNC_COOLDOWN_MS) {
  if (!lastRequestedAtMs || lastRequestedAtMs <= 0) return 0;
  const elapsed = nowMs - lastRequestedAtMs;
  if (elapsed >= cooldownMs) return 0;
  return Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
}

export function formatSyncDateTime(ms) {
  if (!ms || ms <= 0) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const datePart = `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
  const timePart = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${datePart} ${timePart}`;
}

export function formatElapsedDuration(elapsedMs) {
  const totalSec = Math.floor(Math.max(0, Number(elapsedMs) || 0) / 1000);
  if (totalSec < 60) return `${totalSec} วิ`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins} นาที ${secs} วิ` : `${mins} นาที`;
}

export function deriveAgentSyncState({
  syncDoc = null,
  pendingRequest = null,
  nowMs = Date.now(),
  metas = {},
  counts = {},
} = {}) {
  const docStatus = syncDoc?.status || 'idle';
  const docReqId = String(syncDoc?.requestId || '').trim();
  const docHandledId = String(syncDoc?.lastHandledRequestId || '').trim();
  const docRequestedAtMs = timestampToMs(syncDoc?.refreshRequestedAt);

  const localReqId = String(pendingRequest?.requestId || '').trim();
  const localSentAtMs = Number(pendingRequest?.sentAtMs || 0);

  // คำขอล่าสุดที่ยังรอ Agent มารับ (เทียบจาก local pending หรือเอกสารบน Firestore)
  const localWaiting = Boolean(localReqId && docHandledId !== localReqId && syncDoc?.activeRequestId !== localReqId);
  const remoteWaiting = Boolean(
    docReqId
    && docReqId !== docHandledId
    && docStatus !== 'running',
  );

  const running = docStatus === 'running';
  const waitingSinceMs = localWaiting
    ? localSentAtMs
    : remoteWaiting
      ? docRequestedAtMs
      : 0;
  const waitingAgeMs = waitingSinceMs > 0 ? Math.max(0, nowMs - waitingSinceMs) : 0;
  const unresponsive = !running && (localWaiting || remoteWaiting) && waitingAgeMs >= AGENT_UNRESPONSIVE_MS;
  const waiting = !running && (localWaiting || remoteWaiting) && !unresponsive;

  const latestRequestedAtMs = Math.max(docRequestedAtMs, localSentAtMs);
  const cooldownSec = computeCooldownRemainingSec(latestRequestedAtMs, nowMs);

  const activeStep = running ? (syncDoc?.activeStep || null) : null;
  const activeStepLabel = activeStep ? (AGENT_STEP_LABELS[activeStep] || `กำลังดึง ${activeStep}…`) : null;
  const runningStartedMs = running
    ? (timestampToMs(syncDoc?.startedAt) || localSentAtMs || docRequestedAtMs)
    : 0;
  const runningElapsedMs = running && runningStartedMs > 0 ? Math.max(0, nowMs - runningStartedMs) : 0;
  const runningElapsedText = running && runningElapsedMs >= 5_000
    ? formatElapsedDuration(runningElapsedMs)
    : null;

  const buildDatasetView = (key, meta, itemCount) => {
    const ds = syncDoc?.datasets?.[key] || null;
    const isAgentSource = meta?.source === 'agent';
    const metaTimeMs = Number(meta?.syncedAt || meta?.importedAt || 0);
    const dsSuccessMs = timestampToMs(ds?.lastSuccessAt);
    const dsCheckedMs = timestampToMs(ds?.lastCheckedAt);
    const hasData = Number(itemCount || 0) > 0;
    const isActive = running && (activeStep === key || (!activeStep && syncDoc?.activeTarget === key));

    return {
      key,
      hasData,
      itemCount: Number(itemCount || 0),
      source: isAgentSource ? 'agent' : (meta?.fileDate ? 'manual' : null),
      fileDate: meta?.fileDate || ds?.fileDate || null,
      updatedText: isAgentSource && (dsSuccessMs || metaTimeMs)
        ? formatSyncDateTime(dsSuccessMs || metaTimeMs)
        : (meta?.fileDate || (dsSuccessMs ? formatSyncDateTime(dsSuccessMs) : null)),
      checkedText: dsCheckedMs ? formatSyncDateTime(dsCheckedMs) : null,
      unchanged: Boolean(ds?.unchanged && dsCheckedMs && dsCheckedMs >= dsSuccessMs),
      lastError: ds?.lastError || null,
      settledBoxCount: key === 'r14102'
        ? (Array.isArray(meta?.settledBoxIds) ? meta.settledBoxIds.length : ds?.settledBoxCount ?? null)
        : null,
      isActive,
    };
  };

  return {
    running,
    waiting,
    unresponsive,
    busy: running || waiting,
    cooldownSec,
    activeTarget: running ? (syncDoc?.activeTarget || 'all') : (pendingRequest?.target || syncDoc?.target || null),
    activeStep,
    activeStepLabel,
    runningElapsedText,
    lastError: docStatus === 'error' ? (syncDoc?.lastError || 'เกิดข้อผิดพลาดระหว่างซิงค์ข้อมูล') : null,
    lastErrorAtText: docStatus === 'error' ? formatSyncDateTime(timestampToMs(syncDoc?.lastErrorAt)) : null,
    lastCheckedText: formatSyncDateTime(timestampToMs(syncDoc?.lastCheckedAt)),
    datasets: {
      r05106: buildDatasetView('r05106', metas.r05106, counts.r05106),
      r05105: buildDatasetView('r05105', metas.r05105, counts.r05105),
      r14102: buildDatasetView('r14102', metas.r14102, counts.r14102),
    },
  };
}
