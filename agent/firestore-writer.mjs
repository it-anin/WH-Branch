import {
  CATALOG_DOC_LIMIT,
  LOTMAP_CHUNK_BUDGET,
  LOTMAP_MAX_CHUNKS,
  NAMEMAP_CHUNK_BUDGET,
  NAMEMAP_MAX_CHUNKS,
  QR_PRODUCTS_CHUNK_BUDGET,
  QR_PRODUCTS_MAX_CHUNKS,
  applyBarcodeMapToCatalog,
  approxDocBytes,
  collectLotSettledBoxIds,
  computeCatalogByPacker,
  splitIntoChunks,
} from './transforms.mjs';

export const AGENT_SYNC_COLLECTION = 'config';
export const AGENT_SYNC_DOC_ID = 'agentSync';

// คืนวันที่รูปแบบ D/M/YYYY ตามเวลาไทย (ตรงกับ badge วันที่ของ Import*.jsx)
export function formatBangkokDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok',
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${Number(byType.day)}/${Number(byType.month)}/${byType.year}`;
}

function wrapDocSnap(snap) {
  return {
    exists: snap.exists(),
    id: snap.id,
    data: () => snap.data(),
  };
}

// Adapter ครอบ Firebase Client SDK ให้มี interface เดียวกับ Admin/Mock DB
// ช่วยให้ไม่ต้องสร้าง Service Account JSON (ไม่ติด GCP Org Policy) และรันเทสกับ mock DB ได้ตรงกัน
export function createModularFirestoreAdapter(rawDb, fsOps) {
  const {
    collection,
    doc,
    getDoc,
    getDocs,
    setDoc,
    deleteDoc,
    writeBatch,
    runTransaction,
    onSnapshot,
  } = fsOps;

  function makeDocWrapper(colName, docId) {
    const nativeRef = doc(rawDb, colName, docId);
    return {
      _ref: nativeRef,
      id: docId,
      path: `${colName}/${docId}`,
      async get() {
        return wrapDocSnap(await getDoc(nativeRef));
      },
      async set(data, opts) {
        if (opts) await setDoc(nativeRef, data, opts);
        else await setDoc(nativeRef, data);
      },
      async delete() {
        await deleteDoc(nativeRef);
      },
      onSnapshot(onNext, onError) {
        return onSnapshot(nativeRef, snap => onNext(wrapDocSnap(snap)), onError);
      },
    };
  }

  return {
    collection(colName) {
      return {
        doc: (docId) => makeDocWrapper(colName, docId),
        async get() {
          const snap = await getDocs(collection(rawDb, colName));
          return {
            docs: snap.docs.map(d => ({
              id: d.id,
              data: () => d.data(),
            })),
          };
        },
      };
    },
    batch() {
      const nativeBatch = writeBatch(rawDb);
      return {
        set(ref, data, opts) {
          if (opts) nativeBatch.set(ref._ref, data, opts);
          else nativeBatch.set(ref._ref, data);
        },
        delete(ref) {
          nativeBatch.delete(ref._ref);
        },
        commit: () => nativeBatch.commit(),
      };
    },
    runTransaction(fn) {
      return runTransaction(rawDb, async (nativeTx) => {
        const tx = {
          async get(ref) {
            return wrapDocSnap(await nativeTx.get(ref._ref));
          },
          set(ref, data, opts) {
            if (opts) nativeTx.set(ref._ref, data, opts);
            else nativeTx.set(ref._ref, data);
          },
        };
        return fn(tx);
      });
    },
  };
}

export async function initFirebaseClient({
  apiKey,
  authDomain,
  projectId,
  email,
  password,
  expectedUid = '',
}) {
  const appMod = await import('firebase/app');
  const authMod = await import('firebase/auth');
  const fsMod = await import('firebase/firestore');

  const appName = 'wh-branch-sql-agent';
  const existing = appMod.getApps().find(a => a.name === appName);
  const app = existing || appMod.initializeApp({
    apiKey,
    authDomain: authDomain || `${projectId}.firebaseapp.com`,
    projectId,
  }, appName);

  const auth = authMod.getAuth(app);
  const credential = await authMod.signInWithEmailAndPassword(auth, email, password);
  const uid = credential.user.uid;

  if (expectedUid && uid !== expectedUid) {
    await authMod.signOut(auth).catch(() => {});
    await appMod.deleteApp(app).catch(() => {});
    throw new Error(`UID ของบัญชี Firebase ไม่ตรงกับ FIREBASE_AGENT_UID (ได้ ${uid} แต่ตั้งไว้ ${expectedUid})`);
  }

  let rawDb;
  try {
    rawDb = fsMod.initializeFirestore(app, {
      ignoreUndefinedProperties: true,
      experimentalAutoDetectLongPolling: true,
    });
  } catch {
    rawDb = fsMod.getFirestore(app);
  }

  const db = createModularFirestoreAdapter(rawDb, fsMod);
  const FieldValue = { serverTimestamp: fsMod.serverTimestamp };

  return {
    app,
    auth,
    uid,
    db,
    FieldValue,
    async reauthenticate() {
      const cred = await authMod.signInWithEmailAndPassword(auth, email, password);
      return cred.user.uid;
    },
    async close() {
      await fsMod.terminate(rawDb).catch(() => {});
      await authMod.signOut(auth).catch(() => {});
      await appMod.deleteApp(app).catch(() => {});
    },
  };
}

export async function readFactorMapFromFirestore(db) {
  const snap = await db.collection('config').doc('factorMap').get();
  if (!snap.exists) return {};
  const entries = snap.data()?.entries || [];
  return Object.fromEntries(entries.map(e => [e.key, e.factor]));
}

export async function readDatasetSourceHash(db, dataset) {
  const configCol = db.collection('config');
  if (dataset === 'r05106') {
    const [barcodeSnap, factorSnap] = await Promise.all([
      configCol.doc('barcodeMap').get(),
      configCol.doc('factorMap').get(),
    ]);
    if (!barcodeSnap.exists || !factorSnap.exists) return null;
    return barcodeSnap.data()?._meta?.sourceHash || null;
  }
  if (dataset === 'r05105') {
    const costSnap = await configCol.doc('costMap').get();
    if (!costSnap.exists) return null;
    return costSnap.data()?._meta?.sourceHash || null;
  }
  if (dataset === 'r14102') {
    const [lotSnap, qrSnap] = await Promise.all([
      configCol.doc('lotMap').get(),
      configCol.doc('qrProducts').get(),
    ]);
    if (!lotSnap.exists || !qrSnap.exists) return null;
    return lotSnap.data()?._meta?.sourceHash || null;
  }
  return null;
}

export async function syncR05106ToFirestore(db, transformed, { force = false, now = new Date() } = {}) {
  const mapEntries = Object.entries(transformed?.barcodeMap || {}).map(([key, barcodes]) => ({ key, barcodes }));
  if (mapEntries.length === 0) {
    const err = new Error('r05106-empty');
    err.code = 'r05106-empty';
    throw err;
  }

  const existingHash = force ? null : await readDatasetSourceHash(db, 'r05106');
  if (!force && existingHash && existingHash === transformed.hash) {
    return {
      dataset: 'r05106',
      unchanged: true,
      hash: transformed.hash,
      rowCount: transformed.stats.rowCount,
      skuCount: transformed.stats.skuCount,
      barcodeKeyCount: mapEntries.length,
      catalogUpdated: false,
    };
  }

  const fileDate = formatBangkokDate(now);
  const meta = {
    fileName: 'R05.106 (SQL)',
    fileDate,
    source: 'agent',
    sourceHash: transformed.hash,
    syncedAt: now.getTime(),
  };

  const factorEntries = Object.entries(transformed.factorMap || {}).map(([key, factor]) => ({ key, factor }));
  const nameEntries = Object.entries(transformed.nameMap || {}).map(([key, name]) => ({ key, name }));
  const nameChunks = nameEntries.length > 0
    ? splitIntoChunks(nameEntries, NAMEMAP_CHUNK_BUDGET, NAMEMAP_MAX_CHUNKS, 'name-map-too-large')
    : [];

  const configCol = db.collection('config');
  const batch = db.batch();
  batch.set(configCol.doc('barcodeMap'), { entries: mapEntries, _meta: meta });
  if (factorEntries.length > 0) {
    batch.set(configCol.doc('factorMap'), { entries: factorEntries });
  }
  if (nameChunks.length > 0) {
    nameChunks.forEach((chunkEntries, idx) => {
      batch.set(configCol.doc(idx === 0 ? 'nameMap' : `nameMap_${idx}`), { entries: chunkEntries });
    });
    for (let idx = Math.max(nameChunks.length, 1); idx < NAMEMAP_MAX_CHUNKS; idx += 1) {
      batch.delete(configCol.doc(`nameMap_${idx}`));
    }
  }
  await batch.commit();

  // ถ้ามี Picklist (config/catalog) ค้างอยู่แล้ว ให้ merge barcodeMap เข้า catalog แบบ transaction
  // คง _meta เดิมครบถ้วน และไม่แตะ field ที่ catalogSig ใช้ (PackScanC บน Android จะไม่ remount)
  let catalogUpdated = false;
  let catalogMatched = 0;
  await db.runTransaction(async (tx) => {
    const catalogRef = configCol.doc('catalog');
    const zoneRef = configCol.doc('zoneAssignments');
    const byPackerRef = configCol.doc('catalogByPacker');
    const [catalogSnap, zoneSnap] = await Promise.all([tx.get(catalogRef), tx.get(zoneRef)]);
    if (!catalogSnap.exists) return;

    const currentData = catalogSnap.data() || {};
    const currentItems = Array.isArray(currentData.items) ? currentData.items : [];
    if (currentItems.length === 0) return;

    const { items: updatedItems, changed } = applyBarcodeMapToCatalog(currentItems, transformed.barcodeMap);
    catalogMatched = updatedItems.filter(it => it.barcode).length;
    if (!changed) return;

    const assignments = zoneSnap.exists ? (zoneSnap.data()?.assignments || {}) : {};
    const byPacker = computeCatalogByPacker(updatedItems, assignments);
    const metaPayload = currentData._meta ? { _meta: currentData._meta } : {};
    const catalogPayload = { items: updatedItems, ...metaPayload };
    const byPackerPayload = { assignments: byPacker, ...metaPayload };

    if (approxDocBytes(catalogPayload) > CATALOG_DOC_LIMIT || approxDocBytes(byPackerPayload) > CATALOG_DOC_LIMIT) {
      return;
    }

    tx.set(catalogRef, catalogPayload);
    tx.set(byPackerRef, byPackerPayload);
    catalogUpdated = true;
  });

  return {
    dataset: 'r05106',
    unchanged: false,
    hash: transformed.hash,
    rowCount: transformed.stats.rowCount,
    skuCount: transformed.stats.skuCount,
    barcodeKeyCount: mapEntries.length,
    factorKeyCount: factorEntries.length,
    nameChunks: nameChunks.length,
    catalogUpdated,
    catalogMatched,
    fileDate,
  };
}

export async function syncR05105ToFirestore(db, transformed, { force = false, now = new Date() } = {}) {
  const entries = Object.entries(transformed?.costMap || {}).map(([key, cost]) => ({ key, cost }));
  if (entries.length === 0) {
    const err = new Error('r05105-empty');
    err.code = 'r05105-empty';
    throw err;
  }

  const existingHash = force ? null : await readDatasetSourceHash(db, 'r05105');
  if (!force && existingHash && existingHash === transformed.hash) {
    return {
      dataset: 'r05105',
      unchanged: true,
      hash: transformed.hash,
      rowCount: transformed.stats.rowCount,
      costKeyCount: entries.length,
    };
  }

  const fileDate = formatBangkokDate(now);
  const meta = {
    fileName: 'R05.105 (SQL)',
    fileDate,
    source: 'agent',
    sourceHash: transformed.hash,
    syncedAt: now.getTime(),
  };

  await db.collection('config').doc('costMap').set({ entries, _meta: meta });

  return {
    dataset: 'r05105',
    unchanged: false,
    hash: transformed.hash,
    rowCount: transformed.stats.rowCount,
    costKeyCount: entries.length,
    fileDate,
  };
}

export async function syncR14102ToFirestore(db, transformed, { force = false, now = new Date() } = {}) {
  const lotEntries = Object.entries(transformed?.lotMap || {}).map(([key, lots]) => ({ key, lots }));
  if (lotEntries.length === 0) {
    const err = new Error('lot-map-empty');
    err.code = 'lot-map-empty';
    throw err;
  }
  const qrEntries = Object.entries(transformed?.qrProducts || {}).map(([key, product]) => ({
    key,
    name: typeof product?.name === 'string' ? product.name : '',
    lots: Array.isArray(product?.lots) ? product.lots : [],
  }));
  if (qrEntries.length === 0) {
    const err = new Error('qr-products-empty');
    err.code = 'qr-products-empty';
    throw err;
  }

  const existingHash = force ? null : await readDatasetSourceHash(db, 'r14102');
  if (!force && existingHash && existingHash === transformed.hash) {
    return {
      dataset: 'r14102',
      unchanged: true,
      hash: transformed.hash,
      rowCount: transformed.counts.inputRowCount,
      lotSkuCount: transformed.counts.lotSkuCount,
      lotCount: transformed.counts.lotCount,
      qrSkuCount: transformed.counts.qrSkuCount,
      settledBoxCount: null,
    };
  }

  // อ่านลังจริงสดจาก Firestore เพื่อจด settledBoxIds กันหน้าแพ็คหักยอด LOT ซ้ำกับลังที่ส่ง POS ไปแล้ว
  const boxesSnap = await db.collection('boxes').get();
  const boxes = boxesSnap.docs.map(d => d.data());
  const settledBoxIds = collectLotSettledBoxIds(boxes);

  const lotChunks = splitIntoChunks(lotEntries, LOTMAP_CHUNK_BUDGET, LOTMAP_MAX_CHUNKS, 'lot-map-too-large');
  const qrChunks = splitIntoChunks(qrEntries, QR_PRODUCTS_CHUNK_BUDGET, QR_PRODUCTS_MAX_CHUNKS, 'qr-products-too-large');

  const fileDate = formatBangkokDate(now);
  const baseMeta = {
    fileDate,
    fileName: 'R14.102 (SQL)',
    importedAt: now.getTime(),
    source: 'agent',
    sourceReport: 'R14.102',
    warehouse: transformed.warehouse || 'Warehouse',
    sourceHash: transformed.hash,
    ...(transformed.counts ? { counts: transformed.counts } : {}),
    ...(transformed.warnings ? { warnings: transformed.warnings } : {}),
  };

  const lotMeta = {
    ...baseMeta,
    settledBoxIds,
    settledBoxCount: settledBoxIds.length,
  };

  const qrMeta = {
    ...baseMeta,
    schemaVersion: 1,
    warningCount: Number(transformed.counts?.warningCount ?? (transformed.warnings?.length || 0)),
  };

  const configCol = db.collection('config');
  const batch = db.batch();

  lotChunks.forEach((chunkEntries, idx) => {
    batch.set(
      configCol.doc(idx === 0 ? 'lotMap' : `lotMap_${idx}`),
      { entries: chunkEntries, ...(idx === 0 ? { _meta: lotMeta } : {}) },
    );
  });
  for (let idx = Math.max(lotChunks.length, 1); idx < LOTMAP_MAX_CHUNKS; idx += 1) {
    batch.delete(configCol.doc(`lotMap_${idx}`));
  }

  qrChunks.forEach((chunkEntries, idx) => {
    batch.set(
      configCol.doc(idx === 0 ? 'qrProducts' : `qrProducts_${idx}`),
      { entries: chunkEntries, ...(idx === 0 ? { _meta: qrMeta } : {}) },
    );
  });
  for (let idx = Math.max(qrChunks.length, 1); idx < QR_PRODUCTS_MAX_CHUNKS; idx += 1) {
    batch.delete(configCol.doc(`qrProducts_${idx}`));
  }

  await batch.commit();

  return {
    dataset: 'r14102',
    unchanged: false,
    hash: transformed.hash,
    rowCount: transformed.counts.inputRowCount,
    lotSkuCount: transformed.counts.lotSkuCount,
    lotCount: transformed.counts.lotCount,
    qrSkuCount: transformed.counts.qrSkuCount,
    lotChunks: lotChunks.length,
    qrChunks: qrChunks.length,
    settledBoxCount: settledBoxIds.length,
    fileDate,
  };
}

// ── สถานะกลางใน config/agentSync (ประทับเวลาด้วย serverTimestamp ของ Firestore เสมอ) ──

function syncDocRef(db) {
  return db.collection(AGENT_SYNC_COLLECTION).doc(AGENT_SYNC_DOC_ID);
}

export async function markSyncRunning(db, FieldValue, { requestId, target, step }) {
  await syncDocRef(db).set({
    status: 'running',
    activeRequestId: requestId || null,
    activeTarget: target || 'all',
    activeStep: step || null,
    startedAt: FieldValue.serverTimestamp(),
    lastError: null,
    lastErrorAt: null,
  }, { merge: true });
}

export async function markSyncStep(db, { step }) {
  await syncDocRef(db).set({
    activeStep: step || null,
  }, { merge: true });
}

export async function recordDatasetSyncResult(db, FieldValue, dataset, result) {
  const payload = {
    dataHash: result.hash,
    rowCount: result.rowCount ?? 0,
    unchanged: Boolean(result.unchanged),
    lastCheckedAt: FieldValue.serverTimestamp(),
    lastError: null,
    lastErrorAt: null,
    ...(result.unchanged ? {} : { lastSuccessAt: FieldValue.serverTimestamp() }),
    ...(result.skuCount != null ? { skuCount: result.skuCount } : {}),
    ...(result.barcodeKeyCount != null ? { barcodeKeyCount: result.barcodeKeyCount } : {}),
    ...(result.costKeyCount != null ? { costKeyCount: result.costKeyCount } : {}),
    ...(result.lotSkuCount != null ? { lotSkuCount: result.lotSkuCount } : {}),
    ...(result.lotCount != null ? { lotCount: result.lotCount } : {}),
    ...(result.qrSkuCount != null ? { qrSkuCount: result.qrSkuCount } : {}),
    ...(result.settledBoxCount != null ? { settledBoxCount: result.settledBoxCount } : {}),
    ...(result.fileDate ? { fileDate: result.fileDate } : {}),
  };

  await syncDocRef(db).set({
    datasets: { [dataset]: payload },
  }, { merge: true });
}

export async function markSyncFinished(db, FieldValue, { requestId, target, anyChanged }) {
  await syncDocRef(db).set({
    status: 'idle',
    activeRequestId: null,
    activeTarget: null,
    activeStep: null,
    lastHandledRequestId: requestId || null,
    lastHandledTarget: target || 'all',
    lastCheckedAt: FieldValue.serverTimestamp(),
    ...(anyChanged ? { lastSuccessAt: FieldValue.serverTimestamp() } : {}),
    lastError: null,
    lastErrorAt: null,
  }, { merge: true });
}

export async function reportSyncError(db, FieldValue, { requestId, dataset = null, message }) {
  const safeMsg = String(message || 'เกิดข้อผิดพลาดระหว่างซิงค์ข้อมูล').slice(0, 200);
  const patch = {
    status: 'error',
    activeRequestId: null,
    activeTarget: null,
    activeStep: null,
    ...(requestId ? { lastHandledRequestId: requestId } : {}),
    lastCheckedAt: FieldValue.serverTimestamp(),
    lastError: safeMsg,
    lastErrorAt: FieldValue.serverTimestamp(),
  };
  if (dataset) {
    patch.datasets = {
      [dataset]: {
        lastCheckedAt: FieldValue.serverTimestamp(),
        lastError: safeMsg,
        lastErrorAt: FieldValue.serverTimestamp(),
      },
    };
  }
  await syncDocRef(db).set(patch, { merge: true });
}
