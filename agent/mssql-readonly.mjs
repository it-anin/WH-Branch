import fs from 'node:fs';
import path from 'node:path';

// ด่านชั้นที่ 2 ป้องกันการส่งคำสั่งเขียน/DDL/Stored Procedure ไปยัง MSSQL
// ชั้นหลักคือสิทธิ์บัญชีฐานข้อมูลแบบ READ-ONLY (GRANT SELECT เฉพาะตารางที่ใช้)
const WRITE_KEYWORDS = /\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|EXEC|EXECUTE|INTO|GRANT|REVOKE|DENY|BACKUP|RESTORE|DBCC|SHUTDOWN|BULK|OPENROWSET|OPENDATASOURCE|OPENQUERY|WRITETEXT|UPDATETEXT|KILL|RECONFIGURE)\b/i;

export function assertReadOnlySql(text) {
  const raw = String(text ?? '');
  const code = raw
    .replace(/\/\*[\s\S]*?\*\//g, ' ') // ตัดคอมเมนต์ /* ... */
    .replace(/--[^\r\n]*/g, ' ');      // ตัดคอมเมนต์ --

  if (!/^\s*SELECT\b/i.test(code)) {
    throw new Error('ส่งได้เฉพาะคำสั่ง SELECT เท่านั้น');
  }
  if (code.includes(';')) {
    throw new Error('ห้ามมีเครื่องหมาย ; หรือหลายคำสั่งใน SQL เดียว');
  }
  const found = code.match(WRITE_KEYWORDS);
  if (found) {
    throw new Error(`พบคำสั่ง ${found[1].toUpperCase()} — ห้ามเขียนหรือแก้ไขฐานข้อมูลต้นทาง`);
  }
  return raw;
}

export function parseEnvContent(content) {
  const result = {};
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) result[key] = value;
  }
  return result;
}

// อ่านค่าจาก process.env ก่อน แล้วค่อยเติมค่าที่ขาดจากไฟล์ .env
export function loadEnv(envFilePath, baseEnv = process.env) {
  const fileValues = envFilePath && fs.existsSync(envFilePath)
    ? parseEnvContent(fs.readFileSync(envFilePath, 'utf8'))
    : {};
  const merged = { ...fileValues };
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function parseBool(value, defaultValue) {
  if (value === undefined || value === null || String(value).trim() === '') return defaultValue;
  const norm = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(norm)) return true;
  if (['0', 'false', 'no', 'off'].includes(norm)) return false;
  return defaultValue;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
export const DEFAULT_QUERY_TIMEOUT_MS = 300_000;
export const DEFAULT_CANCEL_TIMEOUT_MS = 15_000;
export const DEFAULT_QUERY_RETRY_COUNT = 1;
export const DEFAULT_QUERY_RETRY_DELAY_MS = 5_000;
export const DEFAULT_WATCHDOG_MS = 300_000;

function parsePositiveInt(value, defaultValue) {
  const n = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : defaultValue;
}

function parseNonNegativeInt(value, defaultValue) {
  const n = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(n) && n >= 0 ? n : defaultValue;
}

export function loadMssqlConfig(env) {
  const required = ['MSSQL_SERVER', 'MSSQL_DATABASE', 'MSSQL_USER', 'MSSQL_PASSWORD'];
  const missing = required.filter(key => !String(env?.[key] ?? '').trim());
  if (missing.length > 0) {
    throw new Error(`ขาดค่าตั้งค่า MSSQL ใน .env: ${missing.join(', ')}`);
  }

  const server = String(env.MSSQL_SERVER).trim();
  const instance = String(env.MSSQL_INSTANCE ?? '').trim();
  const portRaw = String(env.MSSQL_PORT ?? '').trim();
  const port = portRaw ? Number.parseInt(portRaw, 10) : undefined;
  if (portRaw && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
    throw new Error(`MSSQL_PORT ไม่ถูกต้อง: ${portRaw}`);
  }

  const connectTimeoutMs = parsePositiveInt(env.MSSQL_CONNECT_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS);
  const queryTimeoutMs = parsePositiveInt(env.QUERY_TIMEOUT_MS, DEFAULT_QUERY_TIMEOUT_MS);
  const poolCreateTimeoutMs = Math.max(connectTimeoutMs, 30_000);
  const poolAcquireTimeoutMs = parsePositiveInt(
    env.MSSQL_POOL_ACQUIRE_TIMEOUT_MS,
    Math.max(connectTimeoutMs + 15_000, 30_000),
  );
  const options = {
    encrypt: parseBool(env.MSSQL_ENCRYPT, false),
    trustServerCertificate: parseBool(env.MSSQL_TRUST_SERVER_CERT, true),
    enableArithAbort: true,
    readOnlyIntent: true,
    cancelTimeout: DEFAULT_CANCEL_TIMEOUT_MS,
  };
  if (instance && !port) {
    options.instanceName = instance;
  }

  return {
    server,
    ...(port ? { port } : {}),
    database: String(env.MSSQL_DATABASE).trim(),
    user: String(env.MSSQL_USER).trim(),
    password: String(env.MSSQL_PASSWORD),
    connectionTimeout: connectTimeoutMs,
    requestTimeout: queryTimeoutMs,
    pool: {
      max: 2,
      min: 0,
      idleTimeoutMillis: 30_000,
      acquireTimeoutMillis: poolAcquireTimeoutMs,
      createTimeoutMillis: poolCreateTimeoutMs,
    },
    options,
  };
}

export function loadAgentConfig({ agentDir, baseEnv = process.env, requireFirestore = true, requireMssql = true } = {}) {
  const dir = agentDir || process.cwd();
  const envPath = path.join(dir, '.env');
  const env = loadEnv(envPath, baseEnv);

  const mssqlConfig = requireMssql ? loadMssqlConfig(env) : null;

  const projectId = String(env.FIREBASE_PROJECT_ID || 'warehousetobranch').trim();
  const apiKey = String(env.FIREBASE_API_KEY || '').trim();
  const authDomain = String(env.FIREBASE_AUTH_DOMAIN || `${projectId}.firebaseapp.com`).trim();
  const email = String(env.FIREBASE_AGENT_EMAIL || '').trim();
  const password = String(env.FIREBASE_AGENT_PASSWORD || '');
  const expectedUid = String(env.FIREBASE_AGENT_UID || '').trim();

  if (requireFirestore) {
    const missingFb = [];
    if (!apiKey) missingFb.push('FIREBASE_API_KEY');
    if (!projectId) missingFb.push('FIREBASE_PROJECT_ID');
    if (!email) missingFb.push('FIREBASE_AGENT_EMAIL');
    if (!password) missingFb.push('FIREBASE_AGENT_PASSWORD');
    if (missingFb.length > 0) {
      throw new Error(`ขาดค่าตั้งค่า Firebase ใน .env: ${missingFb.join(', ')}`);
    }
  }

  const warehouseName = String(env.R14_WAREHOUSE_NAME || 'Warehouse').trim() || 'Warehouse';
  const branchRaw = String(env.R14_SYSBRANCHID ?? '').trim();
  let r14SysBranchId = null;
  if (branchRaw !== '') {
    const parsedBranch = Number.parseInt(branchRaw, 10);
    if (!Number.isInteger(parsedBranch)) {
      throw new Error(`R14_SYSBRANCHID ต้องเป็นจำนวนเต็ม: ${branchRaw}`);
    }
    r14SysBranchId = parsedBranch;
  }

  return {
    agentDir: dir,
    envPath,
    mssql: mssqlConfig,
    firebase: {
      apiKey,
      authDomain,
      projectId,
      email,
      password,
      expectedUid,
    },
    r14: {
      warehouseName,
      sysBranchId: r14SysBranchId,
    },
    requestPollMs: parsePositiveInt(env.REQUEST_POLL_MS, 60_000),
    connectTimeoutMs: parsePositiveInt(env.MSSQL_CONNECT_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS),
    queryTimeoutMs: parsePositiveInt(env.QUERY_TIMEOUT_MS, DEFAULT_QUERY_TIMEOUT_MS),
    queryRetryCount: parseNonNegativeInt(env.QUERY_RETRY_COUNT, DEFAULT_QUERY_RETRY_COUNT),
    queryRetryDelayMs: parsePositiveInt(env.QUERY_RETRY_DELAY_MS, DEFAULT_QUERY_RETRY_DELAY_MS),
    syncCooldownMs: parsePositiveInt(env.SYNC_COOLDOWN_MS, 15_000),
    watchdogMs: parsePositiveInt(env.WATCHDOG_MS, DEFAULT_WATCHDOG_MS),
    logMaxBytes: parsePositiveInt(env.LOG_MAX_BYTES, 5 * 1024 * 1024),
    logFile: path.join(dir, 'wh-sync-agent.log'),
  };
}

export function isTransientSqlError(err) {
  if (!err) return false;
  const code = String(err?.code || '').toUpperCase();
  const name = String(err?.name || '');
  const msg = String(err?.message || '');

  // ห้าม retry error ถาวร (บัญชี/รหัสผ่านผิด, ไม่มีสิทธิ์ SELECT, หรือไม่ผ่าน read-only guard)
  if (
    code === 'ELOGIN'
    || /login failed|permission was denied|select permission|ส่งได้เฉพาะคำสั่ง|ห้ามมีเครื่องหมาย|ห้ามเขียนหรือแก้ไข/i.test(msg)
  ) {
    return false;
  }

  if (
    ['ETIMEOUT', 'ESOCKET', 'ECONNRESET', 'ECONNCLOSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE'].includes(code)
    || name === 'TimeoutError'
  ) {
    return true;
  }

  return /timeout|timed out|socket hang up|connection is closed|connection lost|failed to connect|econnreset|aborted/i.test(msg);
}

const defaultSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export async function createReadOnlyPool(mssqlConfig, { onError } = {}) {
  const mssqlModule = await import('mssql');
  const sql = mssqlModule.default || mssqlModule;
  const pool = new sql.ConnectionPool(mssqlConfig);
  // ติด listener error กัน Node ล้มจาก background socket drop ระหว่างใช้เน็ต 4G
  pool.on('error', (err) => {
    if (typeof onError === 'function') onError(err);
  });
  await pool.connect();
  return { pool, sql };
}

export async function runReadOnlyQuery(
  { pool, sql },
  queryText,
  {
    params = {},
    timeoutMs,
    retryCount = 0,
    retryDelayMs = DEFAULT_QUERY_RETRY_DELAY_MS,
    onRetry = null,
    sleep = defaultSleep,
  } = {},
) {
  assertReadOnlySql(queryText);
  const safeRetryCount = Number.isInteger(retryCount) && retryCount > 0 ? retryCount : 0;

  for (let attempt = 0; attempt <= safeRetryCount; attempt += 1) {
    try {
      if (attempt > 0 && pool?.connected === false && typeof pool.connect === 'function') {
        await pool.connect();
      }
      const request = pool.request();
      if (timeoutMs) request.timeout = timeoutMs;
      for (const [name, spec] of Object.entries(params)) {
        if (spec && typeof spec === 'object' && 'type' in spec && 'value' in spec) {
          request.input(name, spec.type, spec.value);
        } else if (typeof spec === 'number' && Number.isInteger(spec)) {
          request.input(name, sql.Int, spec);
        } else {
          request.input(name, sql.NVarChar, String(spec ?? ''));
        }
      }
      const result = await request.query(queryText);
      return result?.recordset || [];
    } catch (err) {
      if (attempt < safeRetryCount && isTransientSqlError(err)) {
        if (typeof onRetry === 'function') {
          onRetry({
            attempt: attempt + 1,
            maxRetries: safeRetryCount,
            delayMs: retryDelayMs,
            error: err,
          });
        }
        if (retryDelayMs > 0) await sleep(retryDelayMs);
        continue;
      }
      throw err;
    }
  }
  return [];
}
