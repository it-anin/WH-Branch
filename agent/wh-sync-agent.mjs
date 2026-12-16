import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_QUERY_RETRY_COUNT,
  DEFAULT_QUERY_RETRY_DELAY_MS,
  DEFAULT_QUERY_TIMEOUT_MS,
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

export function computeEffectiveWatchdogMs({
  watchdogMs,
  queryTimeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
  queryRetryCount = DEFAULT_QUERY_RETRY_COUNT,
  isRunning = false,
} = {}) {
  const base = Number.isFinite(watchdogMs) && watchdogMs > 0 ? watchdogMs : 300_000;
  if (!isRunning) return base;
  const attempts = Math.max(1, (Number.isInteger(queryRetryCount) && queryRetryCount > 0 ? queryRetryCount : 0) + 1);
  return Math.max(base, queryTimeoutMs * attempts + 60_000);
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
  queryTimeoutMs = DEFAULT_QUERY_TIMEOUT_MS,
  queryRetryCount = DEFAULT_QUERY_RETRY_COUNT,
  queryRetryDelayMs = DEFAULT_QUERY_RETRY_DELAY_MS,
  log = () => {},
}) {
  let factorMap = {};
  let hasExistingFactorMap = false;

  if (target === 'r14102' && !dryRun && db) {
    factorMap = await readFactorMapFromFirestore(db);
    hasExistingFactorMap = Object.keys(factorMap).length > 0;
  }

  const steps = resolveExecutionPlan(target, {
    hasExistingFactorMap: dryRun && target === 'r14102' ? false : hasExistingFactorMap,
  });

  if (!dryRun && db && FieldValue) {
    await markSyncRunning(db, FieldValue, { requestId, target, step: steps[0] });
  }

  let currentStep = null;
  let currentPhase = 'firestore';
  let anyChanged = false;
  const results = {};

  const runTimedQuery = async (stepLabel, queryObj) => {
    currentPhase = 'sql';
    const startedAt = Date.now();
    const rows = await runReadOnlyQuery(mssqlConn, queryObj.sql, {
      params: queryObj.params,
      timeoutMs: queryTimeoutMs,
      retryCount: queryRetryCount,
      retryDelayMs: queryRetryDelayMs,
      onRetry: ({ attempt, maxRetries, delayMs, error }) => {
        log('WARN', `${stepLabel}: ดึง SQL สะดุด (${error?.code || error?.message || error}) — ลองใหม่ครั้งที่ ${attempt}/${maxRetries} ใน ${Math.round(delayMs / 1000)} วินาที`);
      },
    });
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    log('INFO', `${stepLabel}: อ่านจาก SQL เสร็จใน ${elapsedSec} วินาที (${rows.length} แถว)`);
    return rows;
  };

  try {
    for (const step of steps) {
      currentStep = step;
      currentPhase = 'firestore';
      if (!dryRun && db) await markSyncStep(db, { step });

      if (step === 'r05106') {
        log('INFO', 'กำลังดึงข้อมูล R05.106 (Barcode/Factor/Name) จาก MSSQL...');
        const q = buildR05106Sql();
        const rows = await runTimedQuery('R05.106', q);
        const transformed = transformR05106Rows(rows);
        factorMap = transformed.factorMap;

        if (dryRun) {
          log('INFO', `[DRY-RUN] R05.106: ${transformed.stats.rowCount} แถว · ${transformed.stats.barcodeKeyCount} barcode keys · ${transformed.stats.factorKeyCount} factors · ${transformed.stats.skuCount} SKUs · hash=${transformed.hash.slice(0, 12)}`);
          results.r05106 = transformed.stats;
        } else {
          currentPhase = 'firestore';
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
        const rows = await runTimedQuery('R05.105', q);
        const transformed = transformR05105Rows(rows);

        if (dryRun) {
          log('INFO', `[DRY-RUN] R05.105: ${transformed.stats.rowCount} แถว · ${transformed.stats.costKeyCount} cost keys · hash=${transformed.hash.slice(0, 12)}`);
          results.r05105 = transformed.stats;
        } else {
          currentPhase = 'firestore';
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
        const rows = await runTimedQuery('R14.102', q);
        const transformed = transformR14102Rows(rows, factorMap, {
          warehouseName: r14Config.warehouseName,
        });

        if (dryRun) {
          log('INFO', `[DRY-RUN] R14.102: ${transformed.counts.inputRowCount} แถว (คลัง ${r14Config.warehouseName}: ${transformed.counts.warehouseRowCount}) · LOT ${transformed.counts.lotSkuCount} SKU (${transformed.counts.lotCount} LOT) · QR ${transformed.counts.qrSkuCount} SKU · warnings=${transformed.counts.warningCount} · hash=${transformed.hash.slice(0, 12)}`);
          results.r14102 = transformed.counts;
        } else {
          currentPhase = 'firestore';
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

    currentPhase = 'firestore';
    if (!dryRun && db && FieldValue) {
      await markSyncFinished(db, FieldValue, { requestId, target, anyChanged });
    }
    return { ok: true, anyChanged, steps, results };
  } catch (err) {
    log('ERROR', `ซิงค์ล้มเหลวที่ขั้น ${currentStep || target} (${currentPhase}): ${err?.stack || err?.message || err}`);
    if (!dryRun && db && FieldValue) {
      const publicMsg = publicErrorMessage(err, { phase: currentPhase });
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
    return { handle: false, reason: 'cooldown' };
  }
  return {
    handle: true,
    requestId: reqId,
    target,
    requestedAtMs: timestampToMs(docData.refreshRequestedAt),
  };
}

function formatTimeoutSummary(config) {
  return `query=${Math.round(config.queryTimeoutMs / 1000)}s, connect=${Math.round(config.connectTimeoutMs / 1000)}s, retry=${config.queryRetryCount} (พัก ${Math.round(config.queryRetryDelayMs / 1000)}s), watchdog=${Math.round(config.watchdogMs / 1000)}s`;
}

async function runDaemon(config, log) {
  const lock = await acquireSingleInstanceLock();
  log('INFO', `ล็อกอินสแตนซ์สำเร็จ เริ่มเชื่อมต่อ ProMaxx MSSQL และ Firebase Firestore... (${formatTimeoutSummary(config)})`);

  const [mssqlConn, fb] = await Promise.all([
    createReadOnlyPool(config.mssql, {
      onError: (err) => log('WARN', `MSSQL pool error: ${err?.code || err?.message || err}`),
    }),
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
        queryRetryCount: config.queryRetryCount,
        queryRetryDelayMs: config.queryRetryDelayMs,
        log,
      });
      if (job.requestId) lastHandledRequestId = job.requestId;
    } catch {
      // error ถูกบันทึกทั้ง log และ config/agentSync แล้ว — ไม่ให้ daemon ดับจากคำขอเดียว
      if (job.requestId) lastHandledRequestId = job.requestId;
    }
  });

  function inspectSnapshot(snap, source) {
    lastHealthyAt = Date.now();
    if (!snap?.exists) return;
    const data = snap.data() || {};
    const decision = shouldHandleSyncRequest(data, {
      lastSeenRequestId,
      lastHandledRequestId,
      lastRunAtMs,
      cooldownMs: config.syncCooldownMs,
    });
    if (!decision.handle) return;

    lastSeenRequestId = decision.requestId;
    log('INFO', `รับคำขอซิงค์ [${source}] requestId=${decision.requestId} target=${decision.target}`);
    runner.request({
      target: decision.target,
      requestId: decision.requestId,
      reason: source,
    });
  }

  // 1) ฟัง Realtime บนเอกสารสถานะเดียว (config/agentSync)
  const unsub = syncDocRef.onSnapshot(
    (snap) => inspectSnapshot(snap, 'realtime'),
    async (err) => {
      const code = String(err?.code || '');
      log('WARN', `Firestore onSnapshot ขัดข้อง: ${code || err?.message || err}`);
      if (code === 'permission-denied' || code === 'unauthenticated') {
        await fb.reauthenticate().catch(authErr => {
          log('WARN', `ล็อกอิน Firebase Auth ใหม่ไม่สำเร็จ: ${authErr?.code || authErr?.message || authErr}`);
        });
      }
    },
  );

  // 2) Fallback poll เฉพาะแถวสถานะทุก REQUEST_POLL_MS (60s ค่าเริ่มต้น) — ไม่แตะ SQL ถ้าไม่มีคำขอ
  const pollTimer = setInterval(async () => {
    if (shuttingDown) return;
    try {
      const snap = await syncDocRef.get();
      inspectSnapshot(snap, 'poll');
    } catch (err) {
      const code = String(err?.code || '');
      log('WARN', `Fallback poll อ่าน config/agentSync ไม่สำเร็จ: ${code || err?.message || err}`);
      if (code === 'permission-denied' || code === 'unauthenticated') {
        await fb.reauthenticate().catch(authErr => {
          log('WARN', `ล็อกอิน Firebase Auth ใหม่ไม่สำเร็จ: ${authErr?.code || authErr?.message || authErr}`);
        });
      }
    }
  }, config.requestPollMs);

  // 3) Watchdog: ถ้าเชื่อมต่อ Firestore ไม่ได้นานเกิน WATCHDOG_MS ให้ออกเพื่อให้ launcher .bat เปิดใหม่
  // ระหว่างกำลังรันซิงค์ SQL ช้า (เช่น เน็ต 4G) จะขยายเพดาน watchdog อัตโนมัติไม่ให้ตัดกลางทาง
  const watchdogTimer = setInterval(async () => {
    if (shuttingDown) return;
    const staleMs = Date.now() - lastHealthyAt;
    const limitMs = computeEffectiveWatchdogMs({
      watchdogMs: config.watchdogMs,
      queryTimeoutMs: config.queryTimeoutMs,
      queryRetryCount: config.queryRetryCount,
      isRunning: runner.isRunning(),
    });
    if (staleMs > limitMs) {
      log('ERROR', `Watchdog: ไม่ได้รับการตอบสนองจาก Firestore นาน ${Math.round(staleMs / 1000)} วินาที — ปิดตัวเองเพื่อให้ launcher เปิดใหม่`);
      await shutdown(1);
    }
  }, 30_000);

  async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    log('INFO', 'กำลังปิด Agent อย่างสุภาพ...');
    clearInterval(pollTimer);
    clearInterval(watchdogTimer);
    try { unsub(); } catch {}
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
    log('INFO', `เริ่มรันโหมด ${flags.dryRun ? '--dry-run' : '--once'} (${formatTimeoutSummary(config)})`);
    const mssqlConn = await createReadOnlyPool(config.mssql, {
      onError: (err) => log('WARN', `MSSQL pool error: ${err?.code || err?.message || err}`),
    });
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
        queryRetryCount: config.queryRetryCount,
        queryRetryDelayMs: config.queryRetryDelayMs,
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
