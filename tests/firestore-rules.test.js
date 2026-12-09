// ทดสอบ firestore.rules บน Firestore Emulator — ข้ามอัตโนมัติถ้าไม่ได้ตั้ง FIRESTORE_EMULATOR_HOST
// วิธีรัน: เปิด emulator (เช่น firebase emulators:start --only firestore) แล้ว
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm run test:emulator
// เทสนี้โหลด firestore.rules ของ repo เข้า project แยก (wh-rules-test) จึงไม่กระทบเทส emulator อื่น
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeApp, deleteApp } from 'firebase/app';
import * as fsMod from 'firebase/firestore';

import {
  createModularFirestoreAdapter,
  markSyncFinished,
  markSyncRunning,
  markSyncStep,
  recordDatasetSyncResult,
  reportSyncError,
} from '../agent/firestore-writer.mjs';

const {
  addDoc,
  collection,
  connectFirestoreEmulator,
  deleteDoc,
  doc,
  documentId,
  getDoc,
  getDocs,
  initializeFirestore,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  setLogLevel,
  terminate,
  Timestamp,
  where,
  writeBatch,
} = fsMod;

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
const run = Boolean(emulatorHost);
const projectId = 'wh-rules-test';
const AGENT_UID = 'jn9ljbvVjXT81T2LX4DPGGnRf5m2'; // ต้องตรงกับ isAgent() ใน firestore.rules
const FieldValue = { serverTimestamp };

const clients = [];
let web;     // เว็บ/PDA (Anonymous Auth)
let agent;   // บัญชี Firebase ของ SQL Sync Agent
let signedOut;

function makeClient(mockUserToken) {
  const name = `rules-${clients.length + 1}-${Date.now()}`;
  const app = initializeApp({ projectId, apiKey: 'demo-key', appId: name }, name);
  const db = initializeFirestore(app, { ignoreUndefinedProperties: true });
  const [host, port] = emulatorHost.split(':');
  connectFirestoreEmulator(db, host, Number(port), mockUserToken ? { mockUserToken } : {});
  clients.push({ app, db });
  return db;
}

// ฟิลด์ต้องเหมือน handleRequestAgentSync ใน src/App.jsx ทุกตัว — แก้ที่หนึ่งต้องแก้อีกที่
function sendWebRequest(db, requestId, target = 'all') {
  return setDoc(doc(db, 'config', 'agentSync'), {
    requestId,
    target,
    requestedBy: 'WAREHOUSE',
    refreshRequestedAt: serverTimestamp(),
  }, { merge: true });
}

const isDenied = err => err?.code === 'permission-denied';
const agentSyncOf = db => doc(db, 'config', 'agentSync');

before(async () => {
  if (!run) return;
  setLogLevel('silent'); // เงียบ log PERMISSION_DENIED ที่ตั้งใจให้เกิด
  const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
  const res = await fetch(`http://${emulatorHost}/emulator/v1/projects/${projectId}:securityRules`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content: rules }] } }),
  });
  assert.ok(res.ok, `โหลด firestore.rules เข้า emulator ไม่สำเร็จ: ${res.status} ${await res.text()}`);
  web = makeClient({ user_id: 'web-anon-1', firebase: { sign_in_provider: 'anonymous' } });
  agent = makeClient({ user_id: AGENT_UID, firebase: { sign_in_provider: 'password' } });
  signedOut = makeClient(null);
});

beforeEach(async () => {
  if (!run) return;
  // ล้างข้อมูลทั้ง project (endpoint ของ emulator ไม่ผ่าน rules)
  await fetch(`http://${emulatorHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' });
});

after(async () => {
  for (const c of clients) {
    await terminate(c.db).catch(() => {});
    await deleteApp(c.app).catch(() => {});
  }
});

test('rules: the web app can send a sync request (first time, and again after the 15 s cooldown)', { skip: !run }, async () => {
  await sendWebRequest(web, 'req-1', 'r05106');
  assert.equal((await getDoc(agentSyncOf(web))).data().requestId, 'req-1');

  // Agent ทำงานเสร็จ + คำขอเดิมผ่านไปแล้ว 20 วินาที → ส่งคำขอใหม่ได้
  await setDoc(agentSyncOf(agent), {
    status: 'idle',
    lastHandledRequestId: 'req-1',
    refreshRequestedAt: Timestamp.fromMillis(Date.now() - 20_000),
  }, { merge: true });
  await sendWebRequest(web, 'req-2', 'all');
  assert.equal((await getDoc(agentSyncOf(web))).data().requestId, 'req-2');
});

test('rules: the web app cannot send a second request within 15 seconds', { skip: !run }, async () => {
  await sendWebRequest(web, 'req-1');
  await assert.rejects(sendWebRequest(web, 'req-2'), isDenied, 'ส่งคำขอซ้ำภายใน 15 วินาทีต้องถูกปฏิเสธที่ฝั่งเซิร์ฟเวอร์');
});

test('rules: the web app cannot write the Agent status fields', { skip: !run }, async () => {
  await setDoc(agentSyncOf(agent), {
    status: 'running',
    activeRequestId: 'req-1',
    refreshRequestedAt: Timestamp.fromMillis(Date.now() - 60_000),
  });

  await assert.rejects(
    setDoc(agentSyncOf(web), { status: 'idle', lastHandledRequestId: 'req-1' }, { merge: true }),
    isDenied,
    'เว็บต้องปลอมสถานะว่า Agent ทำเสร็จแล้วไม่ได้',
  );
  await assert.rejects(
    setDoc(agentSyncOf(web), {
      requestId: 'req-2', target: 'all', requestedBy: 'WAREHOUSE', refreshRequestedAt: serverTimestamp(), lastError: null,
    }, { merge: true }),
    isDenied,
    'คำขอที่แนบฟิลด์อื่นมาด้วยต้องถูกปฏิเสธ',
  );
  await sendWebRequest(web, 'req-2'); // ตัวเทียบ: คำขอปกติในเวลาเดียวกันผ่าน (ที่ถูกปฏิเสธเพราะฟิลด์เกิน ไม่ใช่ cooldown)
});

test('rules: nobody can delete config/agentSync', { skip: !run }, async () => {
  await setDoc(agentSyncOf(agent), { status: 'idle' });
  await assert.rejects(deleteDoc(agentSyncOf(web)), isDenied, 'เว็บลบเอกสารควบคุม Agent ไม่ได้');
  await assert.rejects(deleteDoc(agentSyncOf(agent)), isDenied, 'Agent เองก็ลบไม่ได้ (เขียนสถานะแบบ merge เท่านั้น)');
  assert.equal((await getDoc(agentSyncOf(web))).exists(), true);
});

test('rules: signed-out clients cannot read or write config/agentSync', { skip: !run }, async () => {
  await assert.rejects(getDoc(agentSyncOf(signedOut)), isDenied);
  await assert.rejects(sendWebRequest(signedOut, 'req-1'), isDenied);
});

test('rules: the Agent can write its status with the real agent writers', { skip: !run }, async () => {
  const db = createModularFirestoreAdapter(agent, fsMod);
  await sendWebRequest(web, 'req-1', 'r05105');

  await markSyncRunning(db, FieldValue, { requestId: 'req-1', target: 'r05105', step: 'r05105' });
  await markSyncStep(db, { step: 'r05105' });
  await recordDatasetSyncResult(db, FieldValue, 'r05105', { hash: 'abc', rowCount: 3, unchanged: false, costKeyCount: 3 });
  await markSyncFinished(db, FieldValue, { requestId: 'req-1', target: 'r05105', anyChanged: true });
  await reportSyncError(db, FieldValue, { requestId: 'req-1', dataset: 'r05105', message: 'ทดสอบ' });

  const data = (await getDoc(agentSyncOf(web))).data();
  assert.equal(data.status, 'error');
  assert.equal(data.lastHandledRequestId, 'req-1');
  assert.equal(data.datasets.r05105.rowCount, 3);
});

test('rules: the Agent can still write its datasets and read boxes', { skip: !run }, async () => {
  const db = createModularFirestoreAdapter(agent, fsMod);
  await setDoc(doc(web, 'boxes', 'BX-0912-0001'), { id: 'BX-0912-0001', status: 'exported' });

  await db.collection('config').doc('costMap').set({ entries: [{ key: '100001__กล่อง', cost: 10 }] });
  const batch = db.batch();
  batch.set(db.collection('config').doc('lotMap'), { entries: [], _meta: { settledBoxIds: ['BX-0912-0001'] } });
  batch.delete(db.collection('config').doc('lotMap_1'));
  await batch.commit();
  const boxes = await db.collection('boxes').get();
  assert.deepEqual(boxes.docs.map(d => d.id), ['BX-0912-0001']);
});

test('rules: packing → outbound → branch receive data stays writable for signed-in clients', { skip: !run }, async () => {
  const box = { id: 'BX-0912-0002', status: 'exported', branch: 'SRC', pos: 'IV001', packer: { code: 'EMP-01', name: 'มุก' } };

  // แพ็ค: เปิดลัง (counter transaction) → สแกนค้าง → ปิดลัง
  await runTransaction(web, async tx => {
    const ref = doc(web, 'config', 'boxCounter');
    const snap = await tx.get(ref);
    tx.set(ref, { ...(snap.exists() ? snap.data() : {}), '0912': 2 });
  });
  await setDoc(doc(web, 'progress', box.id), { items: [{ sku: '100001', got: 2 }] });
  const close = writeBatch(web);
  close.set(doc(web, 'boxes', box.id), box);
  close.set(doc(web, 'boxItems', box.id), { items: [{ sku: '100001', qty: 2, unit: 'กล่อง', gotBase: 2 }] });
  close.delete(doc(web, 'progress', box.id));
  await close.commit();

  // รับสินค้าเข้าสาขา: ล็อกลัง → แจ้งปัญหา → ยืนยันรับ
  await setDoc(doc(web, 'boxes', box.id), { receivingBy: { code: 'SRC-01', name: 'ก้า' } }, { merge: true });
  await addDoc(collection(web, 'receiveProblems'), { boxId: box.id, sku: '100001', note: 'กล่องบุบ' });
  await setDoc(doc(web, 'config', 'receive'), { ids: [box.id] });
  await setDoc(doc(web, 'boxes', box.id), {
    status: 'received', receivingBy: null, receivedBy: { code: 'SRC-01', name: 'ก้า' },
  }, { merge: true });
  assert.equal((await getDoc(doc(web, 'boxes', box.id))).data().status, 'received');

  // ปัดของหมด + Clear · เริ่มวันถัดไป
  await addDoc(collection(web, 'dismissals'), { sku: '100002', kind: 'out', boxId: box.id, at: Date.now() });
  const clear = writeBatch(web);
  clear.set(doc(web, 'history', String(Date.now())), { dateKey: '2026-12-09', boxes: [box] });
  clear.delete(doc(web, 'boxes', box.id));
  clear.delete(doc(web, 'boxItems', box.id));
  clear.delete(doc(web, 'config', 'receive'));
  await clear.commit();
  assert.equal((await getDoc(doc(web, 'boxes', box.id))).exists(), false);

  // อัปโหลดไฟล์ฝั่งเว็บ + listener lotMap (query ช่วง documentId ใน collection config)
  await setDoc(doc(web, 'config', 'catalog'), { items: [{ sku: '100001', unit: 'กล่อง', qty: 2 }] });
  await setDoc(doc(web, 'config', 'lotMap_1'), { entries: [] });
  const lotDocs = await getDocs(query(
    collection(web, 'config'),
    where(documentId(), '>=', 'lotMap'),
    where(documentId(), '<=', 'lotMap\uf8ff'),
  ));
  assert.deepEqual(lotDocs.docs.map(d => d.id), ['lotMap_1']);
});
