import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createReadOnlyPool,
  loadAgentConfig,
  runReadOnlyQuery,
} from './mssql-readonly.mjs';
import {
  buildAllPrintSql,
  buildR05105Sql,
  buildR05106Sql,
  buildR14102Sql,
} from './sql-queries.mjs';
import {
  publicErrorMessage,
  transformR05105Rows,
  transformR05106Rows,
  transformR14102Rows,
} from './transforms.mjs';
import {
  AGENT_SYNC_COLLECTION,
  AGENT_SYNC_DOC_ID,
  initFirebaseClient,
  markSyncFinished,
  markSyncRunning,
  markSyncStep,
  readFactorMapFromFirestore,
  recordDatasetSyncResult,
  reportSyncError,
  syncR05105ToFirestore,
  syncR05106ToFirestore,
  syncR14102ToFirestore,
} from './firestore-writer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const VALID_TARGETS = Object.freeze(['all', 'r05106', 'r05105', 'r14102']);
const LOCK_NAME = 'wh-branch-sync-agent';
const LOG_ROTATE_CHECK_EVERY = 200;

export function parseCliArgs(argv = process.argv.slice(2)) {
  const flags = {
    help: false,
    printSql: false,
    dryRun: false,
    once: false,
    force: false,
    target: 'all',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '').trim();
    if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--print-sql') flags.printSql = true;
    else if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--once') flags.once = true;
    else if (arg === '--force') flags.force = true;
    else if (VALID_TARGETS.includes(arg.toLowerCase())) flags.target = arg.toLowerCase();
    else if (arg.startsWith('--target=')) {
      const val = arg.slice('--target='.length).toLowerCase();
      if (!VALID_TARGETS.includes(val)) throw new Error(`ไม่รู้จัก target: ${val}`);
      flags.target = val;
    } else if (arg) {
      throw new Error(`ไม่รู้จักอาร์กิวเมนต์: ${arg} (ใช้ --help เพื่อดูวิธีใช้)`);
    }
  }
  return flags;
}

export function formatHelpText() {
  return [
    'WH-Branch SQL Sync Agent (ProMaxx MSSQL Read-Only -> Firebase Firestore)',
    '',
    'การใช้งาน:',
    '  node wh-sync-agent.mjs [โหมด] [target]',
    '',
    'โหมด:',
    '  (ไม่ใส่ flag)     รันค้างแบบ daemon ฟังคำขอจาก config/agentSync (Realtime + poll สำรอง)',
    '  --print-sql      พิมพ์คำสั่ง SQL สำหรับนำไปทดสอบใน SSMS (ไม่ต้องมี .env)',
    '  --dry-run        ต่อ MSSQL อ่านอย่างเดียว + แปลงข้อมูล + แสดงสรุป (ไม่เขียน Firestore)',
    '  --once           ซิงค์ 1 รอบทันทีแล้วจบโปรแกรม (ใส่ --force เพื่อเขียนทับแม้ hash เดิม)',
    '  --help, -h       แสดงวิธีใช้งานนี้',
    '',
    'target (ค่าเริ่มต้น: all):',
    '  all              ดึงครบทั้ง 3 ชุดตามลำดับ R05.106 -> R05.105 -> R14.102',
    '  r05106           เฉพาะ Barcode + Factor + ชื่อสินค้า',
    '  r05105           เฉพาะราคาทุน (LEVELNO = 4)',
    '  r14102           เฉพาะ LOT + EXP + QR คลังกลาง (ดึง R05.106 ก่อนอัตโนมัติถ้ายังไม่มี factorMap)',
    '',
    'ตัวอย่าง:',
    '  node wh-sync-agent.mjs --print-sql',
    '  node wh-sync-agent.mjs --dry-run r14102',
    '  node wh-sync-agent.mjs --once all',
  ].join('\n');
}

// ── Single-flight runner (ยุบคำขอที่เข้ามาซ้อนระหว่างรันให้เหลือรอบถัดไปรอบเดียว) ──
export function createSyncRunner(syncFn) {
  let running = null;
  let queued = null; // { target, requestId, reason }

  function mergeTargets(a, b) {
    if (!a) return b;
    if (!b || a === b) return a;
    if (a === 'all' || b === 'all') return 'all';
    return 'all';
  }

  return {
    isRunning: () => Boolean(running),
    request(job) {
      const normalized = {
        target: VALID_TARGETS.includes(job?.target) ? job.target : 'all',
        requestId: job?.requestId || null,
        reason: job?.reason || 'manual',
        force: Boolean(job?.force),
      };
      if (running) {
        queued = {
          target: mergeTargets(queued?.target, normalized.target),
          requestId: normalized.requestId || queued?.requestId || null,
          reason: normalized.reason,
          force: Boolean(queued?.force || normalized.force),
        };
        return running;
      }

      running = (async () => {
        let current = normalized;
        while (current) {
          queued = null;
          await syncFn(current);
          current = queued;
        }
      })().finally(() => {
        running = null;
      });
      return running;
    },
  };
}

// ── File Logger พร้อมหมุนไฟล์ระหว่างรัน (ป้องกัน log โตเต็มดิสก์) ──
export function createLogger(logFile, { maxBytes = 5 * 1024 * 1024 } = {}) {
  let lineCount = 0;

  function maybeRotate() {
    try {
      if (!fs.existsSync(logFile)) return;
      const stat = fs.statSync(logFile);
      if (stat.size >= maxBytes) {
        const prev = `${logFile}.1`;
        if (fs.existsSync(prev)) fs.unlinkSync(prev);
        fs.renameSync(logFile, prev);
      }
    } catch {
      // log rotate พลาดห้ามทำให้ Agent ล้ม
    }
  }

  maybeRotate();

  return function log(level, message) {
    const ts = new Date().toISOString();
    const line = `[${ts}] [${String(level || 'INFO').toUpperCase()}] ${message}`;
    if (level === 'ERROR' || level === 'WARN') console.error(line);
    else console.log(line);

    if (!logFile) return;
    lineCount += 1;
    if (lineCount % LOG_ROTATE_CHECK_EVERY === 0) maybeRotate();
    try {
      fs.appendFileSync(logFile, `${line}\n`, 'utf8');
    } catch {
      // ignore file write errors
    }
  };
}

// ── Single-instance Lock (Windows Named Pipe / Linux Abstract Socket) ──
export function acquireSingleInstanceLock(lockName = LOCK_NAME) {
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\${lockName}`
    : `\0${lockName}`;

  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (err) => {
      if (err?.code === 'EADDRINUSE') {
        reject(new Error(`พบ Agent (${lockName}) กำลังทำงานอยู่แล้วบนเครื่องนี้ — ยกเลิกการเปิดซ้ำ`));
      } else {
        reject(err);
      }
    });
    server.listen(endpoint, () => {
      resolve({
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

// ── แผนลำดับการดึงแต่ละชุด (รับประกันว่า R14.102 มี factorMap เสมอ) ──
export function resolveExecutionPlan(target, { hasExistingFactorMap = false } = {}) {
  if (target === 'all') return ['r05106', 'r05105', 'r14102'];
  if (target === 'r05106') return ['r05106'];
  if (target === 'r05105') return ['r05105'];
  if (target === 'r14102') {
    return hasExistingFactorMap ? ['r14102'] : ['r05106', 'r14102'];
  }
  return ['r05106', 'r05105', 'r14102'];
}

export async function executeSyncTarget({
  target = 'all',
  requestId = null,
  force = false,
  dryRun = false,
  mssqlConn,
  db = null,
  FieldValue = null,
  r14Config = { warehouseName: 'Warehouse', sysBranchId: null },
  queryTimeoutMs = 60_000,
  log = () => {},
}) {
  let factorMap = {};
  let hasExistingFactorMap = false;
  let steps = [];
  let currentStep = null;
  let anyChanged = false;
  const results = {};

  // ทุกอย่างที่อาจล้ม (รวมการอ่าน factorMap และ markSyncRunning ก่อนเริ่มขั้นแรก) ต้องอยู่ใน try
  // ไม่งั้น error จะไม่ถูกเขียนกลับ config/agentSync → หน้าเว็บค้าง "รอ Agent" แล้วขึ้น "Agent ไม่ตอบสนอง" ทั้งที่ Agent ยังทำงานอยู่
  try {
    if (target === 'r14102' && !dryRun && db) {
      factorMap = await readFactorMapFromFirestore(db);
      hasExistingFactorMap = Object.keys(factorMap).length > 0;
    }

    steps = resolveExecutionPlan(target, {
      hasExistingFactorMap: dryRun && target === 'r14102' ? false : hasExistingFactorMap,
    });

    if (!dryRun && db && FieldValue) {
      await markSyncRunning(db, FieldValue, { requestId, target, step: steps[0] });
    }

    for (const step of steps) {
      currentStep = step;
      if (!dryRun && db) await markSyncStep(db, { step });

      if (step === 'r05106') {
        log('INFO', 'กำลังดึงข้อมูล R05.106 (Barcode/Factor/Name) จาก MSSQL...');
        const q = buildR05106Sql();
        const rows = await runReadOnlyQuery(mssqlConn, q.sql, { params: q.params, timeoutMs: queryTimeoutMs });
        const transformed = transformR05106Rows(rows);
        factorMap = transformed.factorMap;

        if (dryRun) {
          log('INFO', `[DRY-RUN] R05.106: ${transformed.stats.rowCount} แถว · ${transformed.stats.barcodeKeyCount} barcode keys · ${transformed.stats.factorKeyCount} factors · ${transformed.stats.skuCount} SKUs · hash=${transformed.hash.slice(0, 12)}`);
          results.r05106 = transformed.stats;
        } else {
          const res = await syncR05106ToFirestore(db, transformed, { force });
          await recordDatasetSyncResult(db, FieldValue, 'r05106', res);
          anyChanged = anyChanged || !res.unchanged;
          results.r05106 = res;
          log('INFO', res.unchanged
            ? `R05.106: ข้อมูลเหมือนเดิม (hash=${res.hash.slice(0, 12)}) — ข้ามการเขียน`
            : `R05.106: อัปเดตแล้ว (${res.barcodeKeyCount} keys, ${res.skuCount} SKUs, catalogUpdated=${res.catalogUpdated})`);
        }
      } else if (step === 'r05105') {
        log('INFO', 'กำลังดึงข้อมูล R05.105 (Cost LEVELNO=4) จาก MSSQL...');
        const q = buildR05105Sql();
        const rows = await runReadOnlyQuery(mssqlConn, q.sql, { params: q.params, timeoutMs: queryTimeoutMs });
        const transformed = transformR05105Rows(rows);

        if (dryRun) {
          log('INFO', `[DRY-RUN] R05.105: ${transformed.stats.rowCount} แถว · ${transformed.stats.costKeyCount} cost keys · hash=${transformed.hash.slice(0, 12)}`);
          results.r05105 = transformed.stats;
        } else {
          const res = await syncR05105ToFirestore(db, transformed, { force });
          await recordDatasetSyncResult(db, FieldValue, 'r05105', res);
          anyChanged = anyChanged || !res.unchanged;
          results.r05105 = res;
          log('INFO', res.unchanged
            ? `R05.105: ข้อมูลเหมือนเดิม (hash=${res.hash.slice(0, 12)}) — ข้ามการเขียน`
            : `R05.105: อัปเดตแล้ว (${res.costKeyCount} cost keys)`);
        }
      } else if (step === 'r14102') {
        log('INFO', `กำลังดึงข้อมูล R14.102 (LOT+EXP+QR คลัง "${r14Config.warehouseName}") จาก MSSQL...`);
        const q = buildR14102Sql({
          warehouseName: r14Config.warehouseName,
          sysBranchId: r14Config.sysBranchId,
          literalForPrint: false,
        });
        const rows = await runReadOnlyQuery(mssqlConn, q.sql, { params: q.params, timeoutMs: queryTimeoutMs });
        const transformed = transformR14102Rows(rows, factorMap, {
          warehouseName: r14Config.warehouseName,
        });

        if (dryRun) {
          log('INFO', `[DRY-RUN] R14.102: ${transformed.counts.inputRowCount} แถว (คลัง ${r14Config.warehouseName}: ${transformed.counts.warehouseRowCount}) · LOT ${transformed.counts.lotSkuCount} SKU (${transformed.counts.lotCount} LOT) · QR ${transformed.counts.qrSkuCount} SKU · warnings=${transformed.counts.warningCount} · hash=${transformed.hash.slice(0, 12)}`);
          results.r14102 = transformed.counts;
        } else {
          const res = await syncR14102ToFirestore(db, transformed, { force });
          await recordDatasetSyncResult(db, FieldValue, 'r14102', res);
          anyChanged = anyChanged || !res.unchanged;
          results.r14102 = res;
          log('INFO', res.unchanged
            ? `R14.102: ข้อมูลเหมือนเดิม (hash=${res.hash.slice(0, 12)}) — ข้ามการเขียน`
            : `R14.102: อัปเดตแล้ว (${res.lotSkuCount} SKU / ${res.lotCount} LOT, QR ${res.qrSkuCount} SKU, settledBox=${res.settledBoxCount})`);
        }
      }
    }

    if (!dryRun && db && FieldValue) {
      await markSyncFinished(db, FieldValue, { requestId, target, anyChanged });
    }
    return { ok: true, anyChanged, steps, results };
  } catch (err) {
    log('ERROR', `ซิงค์ล้มเหลวที่ขั้น ${currentStep || target}: ${err?.stack || err?.message || err}`);
    if (!dryRun && db && FieldValue) {
      const publicMsg = publicErrorMessage(err);
      await reportSyncError(db, FieldValue, {
        requestId,
        dataset: currentStep,
        message: publicMsg,
      }).catch(reportErr => {
        log('ERROR', `บันทึก error ลง config/agentSync ไม่สำเร็จ: ${reportErr?.message || reportErr}`);
      });
    }
    throw err;
  }
}

function timestampToMs(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  const parsed = Date.parse(String(ts));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function shouldHandleSyncRequest(docData, { lastSeenRequestId, lastHandledRequestId, lastRunAtMs, cooldownMs, nowMs = Date.now() }) {
  if (!docData) return { handle: false, reason: 'empty-doc' };
  const reqId = String(docData.requestId || '').trim();
  if (!reqId) return { handle: false, reason: 'no-request-id' };
  if (reqId === lastSeenRequestId) return { handle: false, reason: 'already-seen' };
  if (reqId === lastHandledRequestId || reqId === String(docData.lastHandledRequestId || '').trim()) {
    return { handle: false, reason: 'already-handled' };
  }
  const target = VALID_TARGETS.includes(docData.target) ? docData.target : 'all';
  if (lastRunAtMs > 0 && nowMs - lastRunAtMs < cooldownMs) {
    // retryInMs = อีกกี่ ms cooldown จะหมด — ให้ watchSyncRequests นัดตรวจใหม่ตรงเวลานั้น
    return { handle: false, reason: 'cooldown', retryInMs: cooldownMs - (nowMs - lastRunAtMs) };
  }
  return {
    handle: true,
    requestId: reqId,
    target,
    requestedAtMs: timestampToMs(docData.refreshRequestedAt),
  };
}

// ── ฟังคำขอซิงค์จาก config/agentSync (Realtime + fallback poll) แล้วส่งต่อให้ runner ──
// แยกออกจาก runDaemon เพื่อให้ทดสอบได้ด้วย docRef ปลอม (ไม่ต้องต่อ Firestore/MSSQL จริง)
// - docRef: { onSnapshot(onNext, onError) → unsubscribe, get() → snapshot }
// - getRunState(): สถานะที่ runner เป็นเจ้าของ { lastHandledRequestId, lastRunAtMs }
export function watchSyncRequests({
  docRef,
  onRequest,
  getRunState,
  initialSeenRequestId = null,
  cooldownMs,
  pollMs,
  resubscribeDelayMs = 10_000,
  maxResubscribeDelayMs = 300_000,
  onListenerError = async () => {},
  onActivity = () => {},
}) {
  let lastSeenRequestId = initialSeenRequestId;
  let stopped = false;
  let unsubscribe = () => {};
  let resubscribePending = false;
  let resubscribeTimer = null;
  let failedInARow = 0;

  let latestSnap = null;
  let cooldownTimer = null;

  // snapshot ใหม่จาก Firestore (realtime/poll) — นับเป็นสัญญาณว่ายังเชื่อมต่ออยู่ (watchdog)
  function inspect(snap, source) {
    if (stopped) return;
    onActivity();
    latestSnap = snap;
    evaluate(source);
  }

  function evaluate(source) {
    if (stopped || !latestSnap?.exists) return;
    const { lastHandledRequestId, lastRunAtMs } = getRunState();
    const decision = shouldHandleSyncRequest(latestSnap.data() || {}, {
      lastSeenRequestId,
      lastHandledRequestId,
      lastRunAtMs,
      cooldownMs,
    });
    if (decision.reason === 'cooldown') {
      // คำขอมาระหว่าง cooldown → นัดตรวจใหม่ตอน cooldown หมด (นัดเดียวพอ เพราะตอนนั้นอ่าน snapshot ล่าสุด)
      // เดิมทิ้งไว้ให้ poll รอบถัดไป (สูงสุด 60 วิ) ทั้งที่เว็บ/Rules ปล่อยให้ส่งได้ตั้งแต่วินาทีที่ 15
      // → เว็บรอครบ 60 วิแล้วขึ้น "Agent ไม่ตอบ" ทั้งที่ Agent ปกติดี
      if (!cooldownTimer) {
        cooldownTimer = setTimeout(() => {
          cooldownTimer = null;
          evaluate(`${source}+cooldown`);
        }, decision.retryInMs);
      }
      return;
    }
    if (!decision.handle) return;
    lastSeenRequestId = decision.requestId;
    onRequest({ target: decision.target, requestId: decision.requestId, reason: source });
  }

  // 1) ฟัง Realtime บนเอกสารสถานะเดียว (config/agentSync)
  //    Firestore "ยกเลิก listener ถาวร" เมื่อเกิด error (เช่น permission-denied ตอน token มีปัญหา,
  //    resource-exhausted ตอนโควตาหมด) และไม่ต่อให้เอง → ถ้าไม่เปิดใหม่ Agent จะเหลือแค่ poll ทุก 60 วิ
  //    ซึ่งเท่ากับเวลาที่เว็บรอพอดี → ผู้ใช้เห็น "Agent ไม่ตอบ" แทบทุกครั้งที่กด
  function subscribe() {
    if (stopped) return;
    try {
      unsubscribe = docRef.onSnapshot(
        snap => { failedInARow = 0; inspect(snap, 'realtime'); },
        err => handleListenerFailure(err),
      );
    } catch (err) {
      handleListenerFailure(err);
    }
  }

  async function handleListenerFailure(err) {
    if (stopped || resubscribePending) return;
    resubscribePending = true;
    // พังต่อเนื่อง → รอห่างขึ้นเรื่อย ๆ (10 → 20 → 40 วิ … สูงสุด 5 นาที) กัน log ท่วมและล็อกอินถี่เกิน
    const retryInMs = Math.min(resubscribeDelayMs * 2 ** failedInARow, maxResubscribeDelayMs);
    failedInARow += 1;
    // ให้ onListenerError (ล็อกอินใหม่) ทำเสร็จก่อนค่อยนับเวลาเปิดใหม่ — เปิดก่อนล็อกอินเสร็จจะพังซ้ำ
    try { await onListenerError(err, 'realtime', { retryInMs }); } catch {}
    if (stopped) return;
    resubscribeTimer = setTimeout(() => {
      resubscribeTimer = null;
      resubscribePending = false;
      subscribe();
    }, retryInMs);
  }

  subscribe();

  // 2) Fallback poll เฉพาะแถวสถานะทุก REQUEST_POLL_MS (60s ค่าเริ่มต้น) — ไม่แตะ SQL ถ้าไม่มีคำขอ
  const pollTimer = setInterval(async () => {
    if (stopped) return;
    try {
      inspect(await docRef.get(), 'poll');
    } catch (err) {
      // callback ของ setInterval ห้าม reject — unhandled rejection ทำให้ Node.js ปิด process ทันที
      try { await onListenerError(err, 'poll'); } catch {}
    }
  }, pollMs);

  return {
    stop() {
      stopped = true;
      clearInterval(pollTimer);
      clearTimeout(resubscribeTimer);
      clearTimeout(cooldownTimer);
      try { unsubscribe(); } catch {}
    },
  };
}

async function runDaemon(config, log) {
  const lock = await acquireSingleInstanceLock();
  log('INFO', 'ล็อกอินสแตนซ์สำเร็จ เริ่มเชื่อมต่อ ProMaxx MSSQL และ Firebase Firestore...');

  const [mssqlConn, fb] = await Promise.all([
    createReadOnlyPool(config.mssql),
    initFirebaseClient(config.firebase),
  ]);
  const { db, FieldValue } = fb;
  log('INFO', `เชื่อมต่อครบแล้ว (project=${config.firebase.projectId}, uid=${fb.uid}, warehouse="${config.r14.warehouseName}")`);

  const syncDocRef = db.collection(AGENT_SYNC_COLLECTION).doc(AGENT_SYNC_DOC_ID);
  let lastSeenRequestId = null;
  let lastHandledRequestId = null;
  let lastRunAtMs = 0;
  let lastHealthyAt = Date.now();
  let shuttingDown = false;

  // อ่านสถานะเริ่มต้นเพื่อจำ lastHandledRequestId เดิม (ไม่รันซ้ำคำขอเก่าหลังรีสตาร์ท)
  const initialSnap = await syncDocRef.get();
  if (initialSnap.exists) {
    const data = initialSnap.data() || {};
    lastHandledRequestId = String(data.lastHandledRequestId || '').trim() || null;
    if (data.requestId && data.requestId === lastHandledRequestId) {
      lastSeenRequestId = data.requestId;
    }
    log('INFO', `สถานะเดิม: status=${data.status || 'none'}, lastHandled=${lastHandledRequestId || '-'}`);
  }

  const runner = createSyncRunner(async (job) => {
    lastRunAtMs = Date.now();
    try {
      await executeSyncTarget({
        target: job.target,
        requestId: job.requestId,
        force: job.force,
        dryRun: false,
        mssqlConn,
        db,
        FieldValue,
        r14Config: config.r14,
        queryTimeoutMs: config.queryTimeoutMs,
        log,
      });
      if (job.requestId) lastHandledRequestId = job.requestId;
    } catch {
      // error ถูกบันทึกทั้ง log และ config/agentSync แล้ว — ไม่ให้ daemon ดับจากคำขอเดียว
      if (job.requestId) lastHandledRequestId = job.requestId;
    }
  });

  const watcher = watchSyncRequests({
    docRef: syncDocRef,
    initialSeenRequestId: lastSeenRequestId,
    cooldownMs: config.syncCooldownMs,
    pollMs: config.requestPollMs,
    getRunState: () => ({ lastHandledRequestId, lastRunAtMs }),
    onActivity: () => { lastHealthyAt = Date.now(); },
    onRequest: (job) => {
      log('INFO', `รับคำขอซิงค์ [${job.reason}] requestId=${job.requestId} target=${job.target}`);
      runner.request(job);
    },
    onListenerError: async (err, source, { retryInMs } = {}) => {
      const code = String(err?.code || '');
      const retryNote = retryInMs ? ` — จะเปิด Realtime ใหม่ใน ${Math.round(retryInMs / 1000)} วินาที` : '';
      log('WARN', `อ่าน config/agentSync ไม่สำเร็จ [${source}]: ${code || err?.message || err}${retryNote}`);
      if (code === 'permission-denied' || code === 'unauthenticated') {
        await fb.reauthenticate().catch(authErr => {
          log('WARN', `ล็อกอิน Firebase Auth ใหม่ไม่สำเร็จ: ${authErr?.code || authErr?.message || authErr}`);
        });
      }
    },
  });

  // 3) Watchdog: ถ้าเชื่อมต่อ Firestore ไม่ได้นานเกิน WATCHDOG_MS ให้ออกเพื่อให้ launcher .bat เปิดใหม่
  const watchdogTimer = setInterval(async () => {
    if (shuttingDown) return;
    const staleMs = Date.now() - lastHealthyAt;
    if (staleMs > config.watchdogMs) {
      log('ERROR', `Watchdog: ไม่ได้รับการตอบสนองจาก Firestore นาน ${Math.round(staleMs / 1000)} วินาที — ปิดตัวเองเพื่อให้ launcher เปิดใหม่`);
      await shutdown(1);
    }
  }, 30_000);

  async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    log('INFO', 'กำลังปิด Agent อย่างสุภาพ...');
    watcher.stop();
    clearInterval(watchdogTimer);
    try { await fb.close(); } catch {}
    try { await mssqlConn.pool.close(); } catch {}
    try { await lock.close(); } catch {}
    process.exit(exitCode);
  }

  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));

  log('INFO', `พร้อมรับคำขอจากหน้าเว็บแล้ว (Realtime + poll ทุก ${Math.round(config.requestPollMs / 1000)} วินาที · 0 SQL query จนกว่าจะมีคำขอ)`);
}

export async function main(argv = process.argv.slice(2)) {
  const flags = parseCliArgs(argv);

  if (flags.help) {
    console.log(formatHelpText());
    return;
  }

  // --print-sql ทำงานได้โดยไม่ต้องมี .env
  if (flags.printSql) {
    const env = loadAgentConfig({
      agentDir: __dirname,
      requireFirestore: false,
      requireMssql: false,
    });
    const allSql = buildAllPrintSql(env.r14);
    const list = flags.target === 'all' ? ['r05106', 'r05105', 'r14102'] : [flags.target];
    for (const key of list) {
      console.log(`-- ==================== ${key.toUpperCase()} ====================`);
      console.log(allSql[key]);
      console.log('');
    }
    return;
  }

  const config = loadAgentConfig({
    agentDir: __dirname,
    requireFirestore: !flags.dryRun,
    requireMssql: true,
  });
  const log = createLogger(config.logFile, { maxBytes: config.logMaxBytes });

  if (flags.dryRun || flags.once) {
    const mssqlConn = await createReadOnlyPool(config.mssql);
    let fb = null;
    try {
      if (flags.once) {
        fb = await initFirebaseClient(config.firebase);
        log('INFO', `ล็อกอิน Firebase Auth สำเร็จ (uid=${fb.uid})`);
      }
      await executeSyncTarget({
        target: flags.target,
        requestId: flags.once ? `cli-once-${Date.now()}` : null,
        force: flags.force,
        dryRun: flags.dryRun,
        mssqlConn,
        db: fb?.db || null,
        FieldValue: fb?.FieldValue || null,
        r14Config: config.r14,
        queryTimeoutMs: config.queryTimeoutMs,
        log,
      });
    } finally {
      if (fb) await fb.close().catch(() => {});
      await mssqlConn.pool.close().catch(() => {});
    }
    return;
  }

  await runDaemon(config, log);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  main().catch((err) => {
    console.error('[FATAL]', err?.message || err);
    process.exit(1);
  });
}
