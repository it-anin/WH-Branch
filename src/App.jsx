import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { collection, doc, setDoc, deleteDoc, deleteField, onSnapshot, writeBatch, runTransaction, query, where, orderBy, documentId, getDocs, addDoc, serverTimestamp } from 'firebase/firestore';
import { db, ensureAuthReady } from './firebase.js';
import { commitWarehouseBoxItems } from './warehouseFirestore.js';
// สูตร need + ตัวคูณหน่วยฐาน — ตัวเดียวกับที่ PackScanC ใช้จริง (ใช้ใน __wh.audit เพื่อยืนยันเลขบนจอพนักงาน)
import {
  boxPicklistRunFields,
  buildPackItems,
  catalogSig,
  createPicklistRunId,
  effectivePicklistRunKey,
  isUrgentItem,
  lookupFactor,
  mergePicklistRun,
  picklistClearBlockingBoxes,
  picklistRunKey,
  planPicklistClear,
  samePicklistRun,
  STANDARD_UNIT_FACTOR,
  UNIT_FACTOR_OVERRIDE,
} from './units.js';
import {
  HISTORY_RETENTION_DAYS,
  buildClearBlockedMessage,
  buildTopLevelFieldPatch,
  calculateLotUsage,
  collectLotSettledBoxIds,
  computeCatalogByPacker,
  countReceiveExemptBoxes,
  historyCutoff,
  isHistoryExpired,
  isReceiveProblemExpired,
  normalizeReceiveProblem,
  shouldSubscribeToHistory,
  shouldSubscribeToProgress,
  summarizeClearBlockers,
} from './warehouseHelpers.js';
import { classifyFirestoreError } from './firestoreErrors.js';
import {
  AGENT_SYNC_COOLDOWN_MS,
  AGENT_SYNC_TARGETS,
  computeCooldownRemainingSec,
  createSyncRequestId,
  shouldSubscribeToAgentSync,
  timestampToMs,
} from './agentSyncHelpers.js';
import {
  fetchMasterLocations,
  formatMasterLocationNotice,
  refreshCatalogLocations,
} from './masterLocationHelpers.js';

import BoxList from './screens/BoxList.jsx';
import PackScanC from './screens/PackScanC.jsx';
import BoxClosedLabel from './screens/BoxClosedLabel.jsx';
import LookupByBoxBarcode from './screens/LookupByBoxBarcode.jsx';
import BranchReceive from './screens/BranchReceive.jsx';
import ProductQrPage from './screens/ProductQrPage.jsx';
import PackerDashboard from './screens/PackerDashboard.jsx';
import AndroidApp from './screens/AndroidApp.jsx';
import Login from './screens/Login.jsx';
import { branchLabel, resolveProfile } from './branches.js';
import { hasActivePicklistForBranch } from './packerAvatars.js';
import Toast from './components/Toast.jsx';
import FirestoreStatusBanner from './components/FirestoreStatusBanner.jsx';
import ImportCatalog from './components/ImportCatalog.jsx';
import ImportBarcodeMap from './components/ImportBarcodeMap.jsx';
import ImportCostMap from './components/ImportCostMap.jsx';
import ImportLotMap from './components/ImportLotMap.jsx';
import AgentSyncPanel from './components/AgentSyncPanel.jsx';
import ZoneAssign from './components/ZoneAssign.jsx';
import { PicklistViewTrigger } from './components/PicklistView.jsx';
import ClearPicklistDialog from './components/ClearPicklistDialog.jsx';

const TABS = [
  { k: 'flow',   label: 'Dashboard' },
  { k: 'list',   label: 'รายการเบิกสินค้า' },
  { k: 'scan',   label: 'แพ็คกิ้ง' },
  { k: 'closed', label: 'คลังสินค้าส่งออก' },
  { k: 'qr',     label: 'QR' },
  { k: 'receive', label: '📥 รับสินค้า (สาขา)' },
];

const PACKERS = [
  { code: 'EMP-01', name: 'มุก' },
  { code: 'EMP-02', name: 'แล็ค' },
  { code: 'EMP-03', name: 'พี' },
  { code: 'EMP-04', name: 'ตั๋ง' },
  { code: 'EMP-05', name: 'กิฟ' },
  { code: 'EMP-06', name: 'อาย' },
];

// tab ที่แต่ละ role เห็นบน Desktop (A1 login) — warehouse = งานคลัง, branch = รับสินค้า (หน้าแรก) + Dashboard เฉพาะสาขาตัวเอง
const ROLE_TABS = {
  warehouse: ['flow', 'list', 'scan', 'closed', 'qr'],
  branch: ['receive', 'flow'],
};

// ประมาณขนาด Firestore doc จาก JSON (ใกล้เคียงพอ) — guard ก่อนเขียน config/catalog + catalogByPacker
// เคยเจอจริง: ไฟล์เบิกด่วนทดสอบหลักพันแถว → append แล้ว doc เกิน 1MB → "invalid-argument" ล้มทั้ง 2 doc
const approxDocBytes = (obj) => new TextEncoder().encode(JSON.stringify(obj)).length;
const CATALOG_DOC_LIMIT = 950_000; // Firestore 1MB/doc (1,048,576) — เผื่อ headroom overhead field name/encoding

const ACCENT = '#e8692b';
const ACCENT_SOFT = '#f5c9a8';
const PROGRESS_WRITE_INTERVAL_MS = 1000;

// lotMap (พร้อม exp) ทั้งก้อน ~1.3MB เกินลิมิต Firestore 1MB/doc → แบ่งเขียนหลาย doc: config/lotMap (chunk 0 + _meta) + config/lotMap_1..N
// MAX_CHUNKS = เพดานที่ listener/cleanup รู้จัก (10 × ~700KB = ข้อมูล LOT ได้ ~7MB — เหลือเฟือ)
const LOTMAP_MAX_CHUNKS = 10;
const LOTMAP_CHUNK_BUDGET = 700_000; // ~700KB ต่อ doc (JSON length โดยประมาณ)
const QR_PRODUCTS_MAX_CHUNKS = 10;
const QR_PRODUCTS_CHUNK_BUDGET = 700_000;

// nameMap (ชื่อสินค้าต่อ SKU จาก R05.106 ColF) — วัดไฟล์จริง 7,868 SKU = ~555KB ยังลง doc เดียวได้
// แต่ shard ตั้งแต่แรกตาม Known Pitfall (config/lotMap ชนลิมิต 1MB/doc มาแล้ว 2 รอบเพราะไม่ได้เผื่อ)
const NAMEMAP_MAX_CHUNKS = 5;
const NAMEMAP_CHUNK_BUDGET = 700_000;

const isAndroidMode = new URLSearchParams(window.location.search).get('android') === '1';

export default function App() {
  // โปรไฟล์ login รายที่ทำงาน (A1) — resolve จาก localStorage; null = ยังไม่ login → แสดงหน้า Login
  const [profile, setProfile] = useState(() => resolveProfile(localStorage.getItem('wh_profile')));
  const [tab, setTab] = useState(() => {
    const initialProfile = resolveProfile(localStorage.getItem('wh_profile'));
    const allowed = ROLE_TABS[initialProfile?.role] || [];
    const saved = localStorage.getItem('wh_tab');
    if (saved && (allowed.length === 0 || allowed.includes(saved))) return saved;
    return allowed[0] || 'flow';
  });
  // ทิศ slide ตอนสลับ tab (คอสเมติก) — เก็บ tab ก่อนหน้า + ทิศล่าสุดไว้ใน ref เพื่อคำนวณตอน render (ดูก่อน return หลัก)
  const prevTabRef = useRef(tab);
  const tabDirRef = useRef(1);
  const handleLogin = useCallback((nextProfile) => {
    setProfile(nextProfile);
    const defaultTab = ROLE_TABS[nextProfile?.role]?.[0];
    if (defaultTab) setTab(defaultTab);
  }, []);
  const logout = useCallback(() => { localStorage.removeItem('wh_profile'); setProfile(null); }, []);
  const [boxes, _setBoxes] = useState([]);
  const [boxesLoaded, setBoxesLoaded] = useState(false);
  const [boxItemsLoaded, setBoxItemsLoaded] = useState(false);
  const [receiveDataLoadErrors, setReceiveDataLoadErrors] = useState({ boxes: null, boxItems: null });
  const [activeBoxId, setActiveBoxId] = useState(null);
  const [packer, setPacker] = useState(null);
  const [catalog, setCatalog] = useState([]);
  const [catalogImporting, setCatalogImporting] = useState(false);
  const [locationRefreshing, setLocationRefreshing] = useState(false);
  const catalogBusy = catalogImporting || locationRefreshing;
  const [catalogLoaded, setCatalogLoaded] = useState(false); // true หลังได้ Firestore snapshot ของ catalog ครั้งแรก — แยก "กำลังโหลด" จาก "catalog ว่างจริงๆ"
  const [itemsByBox, _setItemsByBox] = useState({});
  const [history, setHistory] = useState(() => {
    // Migration: ถ้ามี localStorage เก่าหลงเหลือ ใช้เป็น initial — Firestore listener จะ overwrite ทันที
    try { return JSON.parse(localStorage.getItem('wh_history')) || []; }
    catch { return []; }
  });
  const [toasts, setToasts] = useState([]);
  const [firestoreAlert, setFirestoreAlert] = useState(null);
  const toastTimers = useRef([]);
  const [receiveBoxIds, _setReceiveBoxIds] = useState([]);
  const [pendingApprovalBoxId, setPendingApprovalBoxId] = useState(null);
  const [scanProgress, setScanProgress] = useState({});
  const [progressLoaded, setProgressLoaded] = useState(false);

  const boxesRef = useRef([]);
  const itemsByBoxRef = useRef({});
  const receiveBoxIdsRef = useRef([]);
  const progressWriteRef = useRef(new Map());

  const reportFirestoreError = useCallback((error, context = {}) => {
    const alert = classifyFirestoreError(error, context);
    console.error(`Firestore [${alert.source}]:`, alert.code, error?.message || '');
    setFirestoreAlert(alert);
    return alert;
  }, []);

  useEffect(() => { localStorage.setItem('wh_tab', tab); }, [tab]);
  // Desktop: ถ้า tab ปัจจุบันไม่อยู่ในสิทธิ์ของ role ที่ login (เช่นสาขาค้างที่ tab คลังจาก wh_tab เดิม) → เด้งไป tab แรกที่เห็นได้
  useEffect(() => {
    if (!profile) return;
    const allowed = ROLE_TABS[profile.role] || [];
    if (allowed.length > 0 && !allowed.includes(tab)) setTab(allowed[0]);
  }, [profile, tab]);
  // history เก็บใน Firestore (config/history collection) — ไม่ต้อง persist localStorage แล้ว

  useEffect(() => {
    document.documentElement.style.setProperty('--accent', ACCENT);
    document.documentElement.style.setProperty('--accent-soft', ACCENT_SOFT);
    document.documentElement.style.setProperty('--note-display', 'none');
  }, []);

  useEffect(() => {
    return () => {
      toastTimers.current.forEach(clearTimeout);
      progressWriteRef.current.forEach(entry => clearTimeout(entry.timer));
      progressWriteRef.current.clear();
    };
  }, []);

  // Android hardware scanner bridge — รับ wh-scan event จาก WebView → inject เข้า input ที่ focused
  useEffect(() => {
    function onAndroidScan(e) {
      const barcode = e.detail;
      if (!barcode) return;

      // PackScanC รับ wh-scan ตรงๆ ผ่าน useEffect ของตัวเอง — ไม่ต้อง inject
      if (document.querySelector('[data-android-barcode="true"]')) return;

      // BranchReceive และหน้าอื่น: inject เข้า input ที่ focused หรือ input แรกที่มองเห็น
      let input = document.activeElement;
      if (!input || input.tagName !== 'INPUT' || input.type === 'file' || input.disabled) {
        const all = Array.from(document.querySelectorAll('input[type="text"],input:not([type])'));
        input = all.find(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.disabled && !el.readOnly;
        });
      }
      if (!input) return;

      input.focus();
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSetter.call(input, barcode);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true,
      }));
    }
    window.addEventListener('wh-scan', onAndroidScan);
    return () => window.removeEventListener('wh-scan', onAndroidScan);
  }, []);

  // Firestore connectivity test
  useEffect(() => {
    // Production ทุกเครื่องมี listeners ตรวจสถานะการเชื่อมต่ออยู่แล้ว
    // ห้ามเขียน config/test ทุกครั้งที่เปิดแอป เพราะเพิ่ม write โดยไม่ช่วยการทำงานจริง
    if (!import.meta.env.DEV) return;
    setDoc(doc(db, 'config', 'test'), { ts: Date.now() })
      .then(() => console.log('✅ Firestore connected'))
      .catch(err => console.error('❌ Firestore failed:', err.code, err.message));
  }, []);

  // Firestore real-time listeners
  useEffect(() => {
    const onErr = (label) => (err) => {
      reportFirestoreError(err, { source: label, critical: label !== 'progress' });
    };
    const unsubBoxes = onSnapshot(collection(db, 'boxes'), { includeMetadataChanges: true }, snap => {
      const data = snap.docs.map(d => d.data())
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      boxesRef.current = data;
      _setBoxes(data);
      // Cold-start อาจได้ snapshot จาก memory cache ที่ว่างก่อน server ตอบกลับ
      // ต้องรอ fromCache=false ไม่งั้นการยิงครั้งแรกยังถูกตัดสินว่า "ไม่พบลัง" ได้
      if (!snap.metadata.fromCache) setBoxesLoaded(true);
      setReceiveDataLoadErrors(prev => ({ ...prev, boxes: null }));
    }, err => {
      onErr('boxes')(err);
      setReceiveDataLoadErrors(prev => ({ ...prev, boxes: err.code || err.message || 'unknown' }));
    });
    const unsubItems = onSnapshot(collection(db, 'boxItems'), { includeMetadataChanges: true }, snap => {
      const data = {};
      snap.docs.forEach(d => { data[d.id] = d.data().items || []; });
      itemsByBoxRef.current = data;
      _setItemsByBox(data);
      if (!snap.metadata.fromCache) setBoxItemsLoaded(true);
      setReceiveDataLoadErrors(prev => ({ ...prev, boxItems: null }));
    }, err => {
      onErr('boxItems')(err);
      setReceiveDataLoadErrors(prev => ({ ...prev, boxItems: err.code || err.message || 'unknown' }));
    });
    const unsubReceive = onSnapshot(doc(db, 'config', 'receive'), snap => {
      const ids = snap.exists() ? (snap.data().ids || []) : [];
      receiveBoxIdsRef.current = ids;
      _setReceiveBoxIds(ids);
    }, onErr('receive'));
    const unsubCatalog = onSnapshot(doc(db, 'config', 'catalog'), snap => {
      if (snap.exists()) {
        setCatalog(snap.data().items || []);
        setCatalogMeta(snap.data()._meta || null);
      } else {
        setCatalogMeta(null);
      }
      setCatalogLoaded(true);
    }, onErr('catalog'));
    const unsubBarcodeMap = onSnapshot(doc(db, 'config', 'barcodeMap'), snap => {
      if (snap.exists()) {
        const entries = snap.data().entries || [];
        const map = Object.fromEntries(entries.map(e => [e.key, e.barcodes]));
        setBarcodeMap(map);
        setBarcodeMapMeta(snap.data()._meta || null);
      } else {
        setBarcodeMapMeta(null);
      }
    }, onErr('barcodeMap'));
    const unsubCostMap = onSnapshot(doc(db, 'config', 'costMap'), snap => {
      if (snap.exists()) {
        const entries = snap.data().entries || [];
        setCostMap(Object.fromEntries(entries.map(e => [e.key, e.cost])));
        setCostMapMeta(snap.data()._meta || null);
      } else {
        setCostMapMeta(null);
      }
    }, onErr('costMap'));
    const unsubFactorMap = onSnapshot(doc(db, 'config', 'factorMap'), snap => {
      if (snap.exists()) {
        const entries = snap.data().entries || [];
        setFactorMap(Object.fromEntries(entries.map(e => [e.key, e.factor])));
      }
    }, onErr('factorMap'));
    // lotMap แบ่งเก็บหลาย doc (shard) — query ทุก doc ที่ id ขึ้นต้น 'lotMap' (รวม doc เดี่ยวเดิม = backward-compat) แล้วรวม entries
    const lotMapQuery = query(collection(db, 'config'),
      where(documentId(), '>=', 'lotMap'), where(documentId(), '<=', 'lotMap\uf8ff'));
    const unsubLotMap = onSnapshot(lotMapQuery, snap => {
      if (snap.empty) { setLotMapMeta(null); return; }
      const entries = [];
      let meta = null;
      snap.docs.forEach(d => {
        entries.push(...(d.data().entries || []));
        if (d.id === 'lotMap') meta = d.data()._meta || null; // _meta อยู่ chunk 0 เท่านั้น
      });
      // รูปแบบใหม่: lots = [{lot, qty, exp?}], รูปแบบเก่า (backward-compat): lots = [string] หรือ lot=string
      setLotMap(Object.fromEntries(entries.map(e => {
        const raw = e.lots || (e.lot ? [e.lot] : []);
        const normalized = raw.map(l => typeof l === 'string' ? { lot: l, qty: Infinity } : l);
        return [e.key, normalized];
      })));
      setLotMapMeta(meta);
    }, onErr('lotMap'));
    // nameMap ~555KB และใช้แค่หน้า Outbound (desktop คลัง) → ไม่ subscribe บน PDA สาขา ให้เครื่องรับสินค้าโหลดเท่าเดิม
    // sharded เหมือน lotMap: query ทุก doc ที่ id ขึ้นต้น 'nameMap' แล้วรวม entries
    // upper bound ประกอบด้วย String.fromCharCode(0xf8ff) — ห้ามพิมพ์ escape ตรงๆ (Known Pitfall: กลายเป็น literal char ล่องหน)
    const nameMapQuery = query(collection(db, 'config'),
      where(documentId(), '>=', 'nameMap'), where(documentId(), '<=', 'nameMap' + String.fromCharCode(0xf8ff)));
    const unsubNameMap = isAndroidMode ? null : onSnapshot(nameMapQuery, snap => {
      const entries = [];
      snap.docs.forEach(d => { entries.push(...(d.data().entries || [])); });
      setNameMap(Object.fromEntries(entries.map(e => [e.key, e.name])));
    }, onErr('nameMap'));
    const unsubZone = onSnapshot(doc(db, 'config', 'zoneAssignments'), snap => {
      if (snap.exists()) setZoneAssignments(snap.data().assignments || {});
    }, onErr('zoneAssignments'));
    return () => { unsubBoxes(); unsubItems(); unsubReceive(); unsubCatalog(); unsubBarcodeMap(); unsubCostMap(); unsubFactorMap(); unsubLotMap(); unsubNameMap?.(); unsubZone(); }; // nameMap เป็น null บน Android → ต้อง ?.
  }, [reportFirestoreError]);

  // ประวัติใช้เฉพาะหน้า Box List ของ Desktop คลัง และอ่านเฉพาะช่วง retention จริง 30 วัน
  const historyListenerEnabled = shouldSubscribeToHistory({
    isAndroid: isAndroidMode,
    role: profile?.role,
    tab,
  });
  useEffect(() => {
    if (!historyListenerEnabled) {
      setHistory([]);
      return undefined;
    }

    const cutoffIso = historyCutoff(new Date(), HISTORY_RETENTION_DAYS).toISOString();
    const historyQuery = query(
      collection(db, 'history'),
      where('clearedAt', '>=', cutoffIso),
      orderBy('clearedAt', 'desc'),
    );
    const unsubscribe = onSnapshot(
      historyQuery,
      snap => {
        setHistory(snap.docs.map(d => ({ ...d.data(), id: d.id })));
      },
      err => reportFirestoreError(err, { source: 'history', critical: true }),
    );
    return unsubscribe;
  }, [historyListenerEnabled, reportFirestoreError]);

  function setBoxes(updater) {
    const prev = boxesRef.current;
    const next = typeof updater === 'function' ? updater(prev) : updater;
    boxesRef.current = next;
    _setBoxes(next);
    // ⚠ เขียน "เฉพาะลังที่เปลี่ยนจริง" (ลังใหม่ หรือ object reference ต่างจากเดิม) — ห้ามเขียนลังทุกใบทั้งชุด
    // เดิมเขียนทุกใบจาก snapshot เครื่องนี้ → เครื่องอื่นที่เพิ่งปิดลัง (snapshot ยังไม่ sync มา) ถูกเขียนทับกลับเป็น open → ลังปิดแล้วหาย
    // callers ทุกตัวใช้ prev.map(b => id===X ? {...b} : b) → ลังไม่เปลี่ยนคง reference เดิม → เทียบ !== ตรวจได้แม่น (pattern เดียวกับ setItemsByBox)
    const prevById = new Map(prev.map(b => [b.id, b]));
    const batch = writeBatch(db);
    let changes = 0;
    next.forEach(box => {
      const previous = prevById.get(box.id);
      if (!previous) {
        batch.set(doc(db, 'boxes', box.id), box);
        changes++;
      } else if (previous !== box) {
        const patch = buildTopLevelFieldPatch(previous, box, deleteField());
        if (Object.keys(patch).length > 0) {
          batch.set(doc(db, 'boxes', box.id), patch, { merge: true });
          changes++;
        }
      }
    });
    prev.filter(b => !next.find(n => n.id === b.id))
        .forEach(b => { batch.delete(doc(db, 'boxes', b.id)); changes++; });
    if (changes > 0) {
      batch.commit().catch(err => {
        reportFirestoreError(err, { source: 'boxes-write', critical: true });
        showToast('⚠ บันทึกลังไม่สำเร็จ ลองใหม่อีกครั้ง', 'error');
      });
    }
  }

  function setItemsByBox(updater) {
    const prev = itemsByBoxRef.current;
    const next = typeof updater === 'function' ? updater(prev) : updater;
    itemsByBoxRef.current = next;
    _setItemsByBox(next);
    Object.entries(next).forEach(([boxId, items]) => {
      if (prev[boxId] !== items) {
        setDoc(doc(db, 'boxItems', boxId), { items })
          .catch(err => reportFirestoreError(err, { source: 'boxItems-write', critical: true }));
      }
    });
  }

  async function saveWarehouseBoxItems(boxId, expectedItems, items, summaryPatch) {
    try {
      await commitWarehouseBoxItems(db, { boxId, expectedItems, items, summaryPatch });
    } catch (err) {
      reportFirestoreError(err, { source: 'outbound-save', critical: true });
      throw err;
    }

    itemsByBoxRef.current = { ...itemsByBoxRef.current, [boxId]: items };
    _setItemsByBox(itemsByBoxRef.current);
    boxesRef.current = boxesRef.current.map(box => box.id === boxId ? { ...box, ...summaryPatch } : box);
    _setBoxes(boxesRef.current);
  }

  async function loadReceiveProblems(boxId) {
    let snap;
    try {
      snap = boxId
        ? await getDocs(query(
            collection(db, 'receiveProblems'),
            where('boxId', '==', boxId),
          ))
        : await getDocs(collection(db, 'receiveProblems'));
    } catch (err) {
      reportFirestoreError(err, { source: 'receiveProblems-read', critical: true });
      throw err;
    }
    return snap.docs
      .map(problemDoc => ({ ...problemDoc.data(), id: problemDoc.id }))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async function upsertReceiveProblem(problem) {
    const normalized = normalizeReceiveProblem(problem);
    if (!normalized.boxId || !normalized.sku || normalized.types.length === 0) {
      throw new Error('invalid-receive-problem');
    }
    try {
      await setDoc(doc(db, 'receiveProblems', normalized.id), normalized, { merge: true });
    } catch (err) {
      reportFirestoreError(err, { source: 'receiveProblems-write', critical: true });
      throw err;
    }
    return normalized;
  }

  async function deleteReceiveProblem(problemId) {
    if (!problemId) return;
    try {
      await deleteDoc(doc(db, 'receiveProblems', problemId));
    } catch (err) {
      reportFirestoreError(err, { source: 'receiveProblems-delete', critical: true });
      throw err;
    }
  }

  // Write the box outcome and every item problem atomically. The transaction
  // also rechecks the live box lock so a stale confirmation dialog cannot win.
  async function commitReceiveOutcome(boxId, boxPatch, problems = [], problemStatus = null, expectedReceivingCode = null) {
    const now = Date.now();
    const savedProblems = (problems || []).map(problem => normalizeReceiveProblem({
      ...problem,
      ...(problemStatus ? { status: problemStatus } : {}),
      ...(problemStatus === 'submitted' ? { submittedAt: problem.submittedAt || now } : {}),
      ...(problemStatus === 'resolved' ? { resolvedAt: now } : {}),
    }, now));
    const boxRef = doc(db, 'boxes', boxId);
    try {
      await runTransaction(db, async transaction => {
        const boxSnapshot = await transaction.get(boxRef);
        if (!boxSnapshot.exists()) {
          const error = new Error('receive-box-missing');
          error.code = 'receive-box-missing';
          throw error;
        }
        const current = boxSnapshot.data();
        if (expectedReceivingCode && (current.status === 'received' || current.receivePending)) {
          const error = new Error('receive-box-already-finished');
          error.code = 'receive-box-already-finished';
          throw error;
        }
        if (expectedReceivingCode && current.receivingBy?.code && current.receivingBy.code !== expectedReceivingCode) {
          const error = new Error('receive-lock-lost');
          error.code = 'receive-lock-lost';
          throw error;
        }
        transaction.set(boxRef, boxPatch, { merge: true });
        savedProblems.forEach(problem => {
          transaction.set(doc(db, 'receiveProblems', problem.id), problem, { merge: true });
        });
      });
    } catch (err) {
      if (String(err?.code || '').startsWith('receive-')) throw err;
      reportFirestoreError(err, { source: 'receive-confirm', critical: true });
      throw err;
    }

    boxesRef.current = boxesRef.current.map(box => box.id === boxId ? { ...box, ...boxPatch } : box);
    _setBoxes(boxesRef.current);
    return savedProblems;
  }

  function persistScanProgress(boxId, items) {
    const progress = items.filter(it => it.got > 0).map(it => ({
      sku: it.sku,
      unit: it.unit || '',
      got: it.got,
      gotBase: it.gotBase ?? it.got,
      ...(it.picklistRunId ? { picklistRunId: it.picklistRunId } : {}),
      ...(it.picklistRowId ? { picklistRowId: it.picklistRowId } : {}),
    }));
    const operation = progress.length > 0
      ? setDoc(doc(db, 'progress', boxId), { items: progress })
      : deleteDoc(doc(db, 'progress', boxId));
    operation.catch(err => reportFirestoreError(err, { source: 'progress', critical: false }));
  }

  function handleScanProgress(boxId, items) {
    if (!boxId) return;
    const previous = progressWriteRef.current.get(boxId);

    // ปิดลังต้องลบ progress ทันที และยกเลิก trailing write ที่อาจเขียนข้อมูลเก่ากลับมา
    if (items.length === 0) {
      if (previous?.timer) clearTimeout(previous.timer);
      progressWriteRef.current.delete(boxId);
      persistScanProgress(boxId, []);
      return;
    }

    const now = Date.now();
    const entry = previous || { lastWriteAt: 0, pendingItems: null, timer: null };
    const elapsed = now - entry.lastWriteAt;

    // เขียนครั้งแรกทันทีเพื่อให้ Dashboard เห็นลัง แล้ว throttle ครั้งต่อไปไม่เกิน 1 ครั้ง/วินาที
    if (entry.lastWriteAt === 0 || elapsed >= PROGRESS_WRITE_INTERVAL_MS) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.lastWriteAt = now;
      entry.pendingItems = null;
      entry.timer = null;
      progressWriteRef.current.set(boxId, entry);
      persistScanProgress(boxId, items);
      return;
    }

    entry.pendingItems = items;
    if (!entry.timer) {
      entry.timer = setTimeout(() => {
        const current = progressWriteRef.current.get(boxId);
        if (!current) return;
        current.timer = null;
        if (!current.pendingItems) return;
        const latest = current.pendingItems;
        current.pendingItems = null;
        current.lastWriteAt = Date.now();
        persistScanProgress(boxId, latest);
      }, PROGRESS_WRITE_INTERVAL_MS - elapsed);
    }
    progressWriteRef.current.set(boxId, entry);
  }

  // บันทึกตอนพนักงานปัดการ์ด "ของหมด" ใน PackScanC — append-only log แยกจากวงจรชีวิตลัง
  // ทำไมต้องมี: การปัดเป็น local state ล้วน (dismissedSkus) และ handleScanProgress เขียนแค่ตัวที่ got > 0
  //   → ปัดตอนยังไม่สแกน = ไม่มีร่องรอยที่ไหนเลย หัวหน้าตอบไม่ได้ว่าพนักงานปัดอะไรทิ้งไปบ้าง
  // ไม่มี listener — ไม่มีใคร subscribe (ทุกเครื่องโหลดเท่าเดิม) อ่านตอนเรียก __wh.audit เท่านั้น
  // clearBoxes (เริ่มวันใหม่) ไม่ลบ — ร่องรอยต้องอยู่ข้ามวันได้; clearFirestore (reset ทั้งระบบ) ลบ
  function handleDismiss(info) {
    // fire-and-forget — เขียนพลาดห้ามทำให้ปัดไม่ได้ พนักงานต้องทำงานต่อได้เสมอ
    addDoc(collection(db, 'dismissals'), {
      ...info,
      kind: (info.gotBase ?? 0) > 0 ? 'short' : 'out', // สแกนไปบ้างแล้ว = ของไม่พอ / ยังไม่สแกน = ของหมด
      packer: packer || null,
      at: Date.now(),
    }).catch(err => reportFirestoreError(err, { source: 'dismissals', critical: false }));
  }

  function setReceiveBoxIds(updater) {
    const prev = receiveBoxIdsRef.current;
    const next = typeof updater === 'function' ? updater(prev) : updater;
    receiveBoxIdsRef.current = next;
    _setReceiveBoxIds(next);
    setDoc(doc(db, 'config', 'receive'), { ids: next })
      .catch(err => reportFirestoreError(err, { source: 'receive-state', critical: true }));
  }

  const showToast = useCallback((message, type = 'default') => {
    const id = Date.now() + Math.random();   // กันชนกันเมื่อ toast โผล่ใน ms เดียวกัน
    setToasts(prev => [...prev, { id, message, type }]);
    // เฟส 1: ค้าง 2s แล้ว mark leaving → เล่นขาออก (toastOut)
    const t1 = setTimeout(() => {
      setToasts(prev => prev.map(t => t.id === id ? { ...t, leaving: true } : t));
    }, 2000);
    // เฟส 2: ลบจริงหลัง exit animation จบ (ตรงกับ TOAST_EXIT_MS 340ms ใน styles.css)
    const t2 = setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 2340);
    toastTimers.current.push(t1, t2);
  }, []);

  function generateBoxId(currentBoxes) {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const todayPrefix = `BX-${dd}${mm}-`;
    const serials = currentBoxes
      .filter(b => b.id.startsWith(todayPrefix))
      .map(b => parseInt(b.id.slice(-4), 10))
      .filter(n => !isNaN(n));
    const next = serials.length > 0 ? Math.max(...serials) + 1 : 1;
    return `${todayPrefix}${String(next).padStart(4, '0')}`;
  }

  async function createNewBox(initialBranch = null) {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const todayKey = `${dd}${mm}`;
    const todayPrefix = `BX-${todayKey}-`;
    const time = now.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
    const counterRef = doc(db, 'config', 'boxCounter');
    let newId;
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(counterRef);
        const data = snap.exists() ? snap.data() : {};
        const next = (data[todayKey] || 0) + 1;
        tx.set(counterRef, { ...data, [todayKey]: next });
        newId = `${todayPrefix}${String(next).padStart(4, '0')}`;
      });
    } catch (err) {
      reportFirestoreError(err, { source: 'open-box', critical: true });
      throw err;
    }
    // ลังที่พนักงานกดเปิดเองยังไม่กำหนดสาขา — สแกนสินค้าสำเร็จชิ้นแรกจึง lock ผ่าน lockBoxBranch
    // Desktop ที่ auto-open ตอนสแกนส่ง initialBranch มาได้ เพื่อสร้างลังพร้อมปลายทางใน write เดียว
    const packCatalog = packer ? (catalogByPacker[packer.code] ?? []) : catalog;
    const boxBranch = String(initialBranch || '').trim().toUpperCase() || null;
    const runFields = boxPicklistRunFields(packCatalog);
    const newBox = { id: newId, pos: '—', status: 'open', packer: packer || null, branch: boxBranch, ...runFields, skuCount: 0, totalQty: 0, updated: time, createdAt: Date.now() };
    try {
      // ต้อง await ให้เอกสารลังมีอยู่ก่อนคืนค่า ไม่เช่นนั้น transaction lock สาขาจาก scan แรกอาจอ่านไม่พบลัง
      await setDoc(doc(db, 'boxes', newId), newBox);
    } catch (err) {
      reportFirestoreError(err, { source: 'open-box-save', critical: true });
      throw err;
    }
    boxesRef.current = [newBox, ...boxesRef.current.filter(box => box.id !== newId)];
    _setBoxes(boxesRef.current);
    setActiveBoxId(newId);
    return newId;
  }

  // ล็อกปลายทางแบบ transaction เพื่อกัน PDA สองเครื่องสแกนสินค้าคนละสาขาลงลังเดียวกันพร้อมกัน
  async function lockBoxBranch(boxId, requestedBranch) {
    const branch = String(requestedBranch || '').trim().toUpperCase();
    if (!boxId || !branch) {
      const error = new Error('box-branch-required');
      error.code = 'box-branch-required';
      throw error;
    }

    const boxRef = doc(db, 'boxes', boxId);
    let lockedBranch = branch;
    try {
      await runTransaction(db, async transaction => {
        const snapshot = await transaction.get(boxRef);
        if (!snapshot.exists()) {
          const error = new Error('box-branch-box-missing');
          error.code = 'box-branch-box-missing';
          throw error;
        }
        const current = snapshot.data();
        if (!['open', 'packing'].includes(current.status)) {
          const error = new Error('box-branch-box-closed');
          error.code = 'box-branch-box-closed';
          throw error;
        }
        const existing = String(current.branch || '').trim().toUpperCase();
        if (existing && existing !== branch) {
          const error = new Error('box-branch-mismatch');
          error.code = 'box-branch-mismatch';
          error.lockedBranch = existing;
          error.itemBranch = branch;
          throw error;
        }
        lockedBranch = existing || branch;
        if (!existing) transaction.set(boxRef, { branch: lockedBranch }, { merge: true });
      });
    } catch (err) {
      if (!String(err?.code || '').startsWith('box-branch-')) {
        reportFirestoreError(err, { source: 'box-branch-lock', critical: true });
      }
      throw err;
    }

    boxesRef.current = boxesRef.current.map(box => box.id === boxId ? { ...box, branch: lockedBranch } : box);
    _setBoxes(boxesRef.current);
    return lockedBranch;
  }

  async function clearBoxes() {
    if (boxes.length === 0) { showToast('ไม่มีข้อมูลลังในวันนี้'); return; }
    // ด่านกัน Clear ลบลังที่ยังไม่จบ flow — history เก็บแค่หัวลัง ส่วน boxItems/progress/receive ถูกลบจริง กู้กลับไม่ได้
    // (ลังที่สาขายังไม่รับจะสแกนไม่เจอ "ไม่พบลัง" และไม่เหลือรายการสินค้าให้ตรวจ)
    // อ่านจาก ref ที่สดที่สุด; ปุ่มใน BoxList ล็อกด้วยเงื่อนไขเดียวกันอยู่แล้ว ตรงนี้คือด่านสุดท้ายถ้าถูกเรียกทางอื่น
    const blockers = summarizeClearBlockers(boxesRef.current, { itemsByBox: itemsByBoxRef.current, scanProgress, progressLoaded });
    if (blockers.total > 0) { showToast(buildClearBlockedMessage(blockers), 'error'); return; }
    // ลังเลขที่เอกสาร BKK… ผ่านด่านได้เพราะไม่มีสาขารับในระบบ — บอกในกล่องยืนยันว่าจะลบกี่ใบ
    // (กันพิมพ์เลขที่เอกสารผิดเป็น BKK ทั้งที่ลังไปสาขาที่ใช้ระบบ แล้ว Clear ลบทิ้งโดยไม่รู้ตัว)
    const exemptCount = countReceiveExemptBoxes(boxesRef.current);
    const receivedNote = exemptCount
      ? `สาขารับครบแล้ว · ลังเลขที่เอกสาร BKK… ${exemptCount} ลัง ไม่ผ่านการรับในระบบ`
      : 'สาขารับครบแล้ว';
    if (!window.confirm(
      `ล้างข้อมูลลังทั้งหมด ${boxes.length} ลัง? (${receivedNote})\n` +
      `ประวัติย้อนหลังเก็บเฉพาะรายการลัง (เลขลัง/สถานะ/เลขที่เอกสาร) ${HISTORY_RETENTION_DAYS} วัน\n` +
      '⚠ รายการสินค้าในลังจะไม่ถูกเก็บ',
    )) return;
    const now = new Date();
    const dateKey = now.toISOString().slice(0, 10);
    const label = now.toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: 'numeric' });
    const docId = String(now.getTime());
    const entry = { dateKey, label, clearedAt: now.toISOString(), boxes: [...boxes] };

    let problemSnap;
    try {
      problemSnap = await getDocs(collection(db, 'receiveProblems'));
    } catch (err) {
      reportFirestoreError(err, { source: 'clear-day-read', critical: true });
      showToast('⚠ ตรวจสอบข้อมูลปัญหาก่อนเริ่มวันถัดไปไม่สำเร็จ ลองใหม่อีกครั้ง', 'error');
      return;
    }
    const currentBoxIds = new Set(boxesRef.current.map(box => box.id));
    const batch = writeBatch(db);
    // history: เขียน entry ใหม่ + ลบ entries ที่เก่ากว่า retention (ครบ 30 วันพอดียังอยู่)
    batch.set(doc(db, 'history', docId), entry);
    history.filter(h => h.id && isHistoryExpired(h.clearedAt, now, HISTORY_RETENTION_DAYS)).forEach(h => {
      batch.delete(doc(db, 'history', h.id));
    });
    problemSnap.docs.forEach(problemDoc => {
      const problem = problemDoc.data();
      const isUnsubmittedForClearedBox = currentBoxIds.has(problem.boxId)
        && (problem.status === 'draft' || problem.status === 'pending_recheck');
      if (isUnsubmittedForClearedBox || isReceiveProblemExpired(problem, now, HISTORY_RETENTION_DAYS)) {
        batch.delete(problemDoc.ref);
      }
    });
    // ล้าง boxes / items / progress / receive (เดิม)
    boxesRef.current.forEach(b => batch.delete(doc(db, 'boxes', b.id)));
    Object.keys(itemsByBoxRef.current).forEach(id => batch.delete(doc(db, 'boxItems', id)));
    Object.keys(scanProgress).forEach(id => batch.delete(doc(db, 'progress', id)));
    batch.delete(doc(db, 'config', 'receive'));
    try {
      await batch.commit();
    } catch (err) {
      reportFirestoreError(err, { source: 'clear-day-write', critical: true });
      showToast('⚠ เริ่มวันถัดไปไม่สำเร็จ ลองใหม่อีกครั้ง', 'error');
      return;
    }

    // Optimistic local update — Firestore listener จะ overwrite ใน sync ครั้งถัดไป
    setHistory(prev => [
      { ...entry, id: docId },
      ...prev.filter(h => h.id !== docId && !isHistoryExpired(h.clearedAt, now, HISTORY_RETENTION_DAYS)),
    ]);
    boxesRef.current = [];
    itemsByBoxRef.current = {};
    receiveBoxIdsRef.current = [];
    _setBoxes([]);
    _setItemsByBox({});
    _setReceiveBoxIds([]);
    showToast(`ล้างข้อมูลแล้ว · เก็บประวัติไว้ ${HISTORY_RETENTION_DAYS} วัน`);
  }

  async function deleteHistoryEntry(historyId) {
    const removed = history.find(entry => entry.id === historyId);
    if (!removed) return;
    setHistory(prev => prev.filter(entry => entry.id !== historyId));
    try {
      await deleteDoc(doc(db, 'history', historyId));
      showToast('ลบประวัติแล้ว ✓', 'success');
    } catch (err) {
      reportFirestoreError(err, { source: 'history-delete', critical: true });
      setHistory(prev => prev.some(entry => entry.id === historyId)
        ? prev
        : [...prev, removed].sort((a, b) => new Date(b.clearedAt) - new Date(a.clearedAt)));
      showToast('⚠ ลบประวัติไม่สำเร็จ รายการถูกคืนแล้ว', 'error');
    }
  }

  // ลบลังเดียว (Outbound) — กรณียกเลิกรายการเบิก; ห้ามลบลังที่สาขารับแล้ว (เสีย audit trail การรับสินค้า)
  // bypass setBoxes/setItemsByBox wrapper เพราะ setItemsByBox ไม่ deleteDoc ให้ตอน key หายไปจาก object (ต่างจาก setBoxes ที่ diff ให้)
  async function deleteBox(boxId) {
    const box = boxesRef.current.find(b => b.id === boxId);
    if (!box || box.status === 'received') return false;

    const problemSnap = await getDocs(query(
      collection(db, 'receiveProblems'),
      where('boxId', '==', boxId),
    ));
    const batch = writeBatch(db);
    batch.delete(doc(db, 'boxes', boxId));
    batch.delete(doc(db, 'boxItems', boxId));
    batch.delete(doc(db, 'progress', boxId)); // กันไว้เผื่อหลงเหลือ — ปกติ doClose() ลบไปแล้ว
    problemSnap.docs
      .filter(problemDoc => problemDoc.data().status === 'draft' || problemDoc.data().status === 'pending_recheck')
      .forEach(problemDoc => batch.delete(problemDoc.ref));
    await batch.commit();

    boxesRef.current = boxesRef.current.filter(b => b.id !== boxId);
    _setBoxes(boxesRef.current);

    const nextItems = { ...itemsByBoxRef.current };
    delete nextItems[boxId];
    itemsByBoxRef.current = nextItems;
    _setItemsByBox(nextItems);

    if (receiveBoxIdsRef.current.includes(boxId)) {
      receiveBoxIdsRef.current = receiveBoxIdsRef.current.filter(id => id !== boxId);
      _setReceiveBoxIds(receiveBoxIdsRef.current);
      setDoc(doc(db, 'config', 'receive'), { ids: receiveBoxIdsRef.current });
    }
    return true;
  }

  async function clearFirestore() {
    if (!window.confirm(
      'ล้างข้อมูล Firestore ทั้งหมด?\n\n' +
      '— boxes, boxItems, progress, history, dismissals\n' +
      '— catalog, barcodeMap, costMap, lotMap, qrProducts, receive\n\n' +
      '⚠ ไม่สามารถกู้คืนได้'
    )) return;
    try {
      const batch = writeBatch(db);
      boxesRef.current.forEach(b => batch.delete(doc(db, 'boxes', b.id)));
      Object.keys(itemsByBoxRef.current).forEach(id => batch.delete(doc(db, 'boxItems', id)));
      Object.keys(scanProgress).forEach(id => batch.delete(doc(db, 'progress', id)));
      history.filter(h => h.id).forEach(h => batch.delete(doc(db, 'history', h.id)));
      // dismissals ไม่มี listener → ไม่มี local state ให้อ่าน id ต้อง getDocs เอา (reset ทั้งระบบเท่านั้นที่ลบ)
      const dismissSnap = await getDocs(collection(db, 'dismissals'));
      dismissSnap.docs.forEach(d => batch.delete(d.ref));
      const receiveProblemsSnap = await getDocs(collection(db, 'receiveProblems'));
      receiveProblemsSnap.docs.forEach(d => batch.delete(d.ref));
      batch.delete(doc(db, 'config', 'catalog'));
      batch.delete(doc(db, 'config', 'barcodeMap'));
      batch.delete(doc(db, 'config', 'catalogByPacker'));
      batch.delete(doc(db, 'config', 'receive'));
      batch.delete(doc(db, 'config', 'costMap'));
      batch.delete(doc(db, 'config', 'factorMap'));
      batch.delete(doc(db, 'config', 'lotMap'));
      for (let i = 1; i < LOTMAP_MAX_CHUNKS; i++) batch.delete(doc(db, 'config', `lotMap_${i}`)); // ลบ shard ทุกตัว (no-op ถ้าไม่มี)
      batch.delete(doc(db, 'config', 'qrProducts'));
      for (let i = 1; i < QR_PRODUCTS_MAX_CHUNKS; i++) batch.delete(doc(db, 'config', `qrProducts_${i}`));
      batch.delete(doc(db, 'config', 'nameMap'));
      for (let i = 1; i < NAMEMAP_MAX_CHUNKS; i++) batch.delete(doc(db, 'config', `nameMap_${i}`));
      await batch.commit();
      boxesRef.current = [];
      itemsByBoxRef.current = {};
      receiveBoxIdsRef.current = [];
      _setBoxes([]);
      _setItemsByBox({});
      _setReceiveBoxIds([]);
      setCatalog([]);
      setZoneAssignments({});
      setBarcodeMap({});
      setFactorMap({});
      setNameMap({});
      setCostMap({});
      setLotMap({});
      setQrProducts({});
      setQrProductsLoaded(false);
      setQrProductsLoadError(null);
      setHistory([]);
      setCatalogMeta(null);
      setBarcodeMapMeta(null);
      setCostMapMeta(null);
      setLotMapMeta(null);
      setQrProductsMeta(null);
      showToast('ล้าง Firestore ทั้งหมดแล้ว ✓');
    } catch (err) {
      reportFirestoreError(err, { source: 'firestore-reset', critical: true });
      showToast('⚠ ลบข้อมูลล้มเหลว: ' + err.code);
    }
  }

  function csvCell(value) {
    const text = value == null ? '' : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function generateCSV(targetBoxes) {
    const header = ['box_id', 'pos_number', 'packer', 'sku_count', 'total_qty', 'status', 'updated'].join(',');
    const rows = targetBoxes.map(b =>
      [b.id, b.pos, b.packer?.name || '', b.skuCount, b.totalQty, b.status, b.updated].map(csvCell).join(',')
    );
    return [header, ...rows].join('\n');
  }

  function triggerDownload(content, filename, mimeType) {
    const isCsv = mimeType?.startsWith('text/csv');
    const blob = new Blob(isCsv ? ['\ufeff', content] : [content], {
      type: isCsv ? 'text/csv;charset=utf-8' : mimeType,
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  const showAll = false;

  const [barcodeMap, setBarcodeMap] = useState({});
  const [factorMap, setFactorMap] = useState({}); // {sku__unit: ตัวคูณหน่วยฐาน} จาก R05.106 ColH — ใช้แปลงหน่วย picklist↔หน่วยที่สแกน
  const [nameMap, setNameMap] = useState({}); // {sku: ชื่อสินค้า} จาก R05.106 ColF — แหล่งชื่อสำรองตอนสแกนสินค้านอก Picklist (Outbound); คงเป็น {} บน Android (ไม่ subscribe)
  const [costMap, setCostMap] = useState({});
  const [lotMap, setLotMap] = useState({});
  const [qrProducts, setQrProducts] = useState({});
  const [qrProductsLoaded, setQrProductsLoaded] = useState(false);
  const [qrProductsLoadError, setQrProductsLoadError] = useState(null);
  const [catalogMeta, setCatalogMeta] = useState(null);
  const [barcodeMapMeta, setBarcodeMapMeta] = useState(null);
  const [costMapMeta, setCostMapMeta] = useState(null);
  const [lotMapMeta, setLotMapMeta] = useState(null);
  // ลังที่ไฟล์ LOT ล่าสุดหักไปแล้ว (จดตอน import ดู handleLotMapImport) — หน้าแพ็คไม่หักซ้ำ
  // ไฟล์ LOT ที่อัปก่อนมี field นี้ = [] = หักทุกลังที่ปิดแล้วเหมือนเดิม
  // ประกาศไว้ตรงนี้ (ก่อน useEffect ของ __wh) เพราะ dependency array ถูกอ่านตอน render — ประกาศทีหลังจะติด TDZ
  const lotSettledBoxIds = useMemo(
    () => (Array.isArray(lotMapMeta?.settledBoxIds) ? lotMapMeta.settledBoxIds : []),
    [lotMapMeta],
  );
  const [qrProductsMeta, setQrProductsMeta] = useState(null);
  const [zoneAssignments, setZoneAssignments] = useState({});
  // ใช้ Catalog + Zone Assignments สดเป็น source of truth; config/catalogByPacker
  // เป็น cache สำหรับ client รุ่นเก่าเท่านั้นและไม่ถูกอ่านกลับใน client รุ่นนี้
  const catalogByPacker = useMemo(
    () => computeCatalogByPacker(catalog, zoneAssignments, PACKERS),
    [catalog, zoneAssignments],
  );
  // progress ใช้เฉพาะ:
  // 1) Desktop คลัง (Dashboard + หน้ารายการเบิกสินค้า)
  // 2) Desktop สาขา (หน้า Dashboard) เฉพาะตอนที่มีรอบเบิกของสาขานั้นจริงเท่านั้น (คลังทำสาขาอื่นหรืออยู่แท็บรับสินค้า = 0 reads)
  const hasMatchingBranchCatalog = useMemo(
    () => (profile?.role === 'branch'
      ? hasActivePicklistForBranch({ branchCode: profile.code, catalogByPacker, catalogMeta })
      : false),
    [profile, catalogByPacker, catalogMeta],
  );
  const progressListenerEnabled = shouldSubscribeToProgress({
    isAndroid: isAndroidMode,
    role: profile?.role,
    tab,
    hasMatchingBranchCatalog,
  });
  useEffect(() => {
    if (!progressListenerEnabled) {
      setScanProgress({});
      setProgressLoaded(false);
      return undefined;
    }

    setProgressLoaded(false);
    const unsubscribe = onSnapshot(
      collection(db, 'progress'),
      { includeMetadataChanges: true },
      snap => {
        const data = {};
        snap.docs.forEach(d => { data[d.id] = d.data().items || []; });
        setScanProgress(data);
        // Cache อาจว่าง/เก่า ห้ามใช้ปลด guard การอัป Picklistจนกว่า server จะยืนยัน
        if (!snap.metadata.fromCache) setProgressLoaded(true);
      },
      err => {
        setProgressLoaded(false);
        reportFirestoreError(err, { source: 'progress', critical: false });
      },
    );
    return unsubscribe;
  }, [progressListenerEnabled, reportFirestoreError]);
  const [showZoneAssign, setShowZoneAssign] = useState(false);
  const [showClearPicklist, setShowClearPicklist] = useState(false);

  // ดัชนีสินค้า R14.102 สำหรับพิมพ์ QR ใช้เฉพาะหน้า QR ของ Desktop Warehouse
  // แยกจาก lotMap เพื่อไม่เพิ่ม payload ให้ Android/สาขา และเพื่อกรอง Warehouse โดยไม่เปลี่ยน flow แพ็คเดิม
  useEffect(() => {
    const enabled = !isAndroidMode && profile?.role === 'warehouse' && tab === 'qr';
    if (!enabled) {
      setQrProducts({});
      setQrProductsMeta(null);
      setQrProductsLoaded(false);
      setQrProductsLoadError(null);
      return undefined;
    }

    setQrProductsLoaded(false);
    setQrProductsLoadError(null);
    const qrQuery = query(
      collection(db, 'config'),
      where(documentId(), '>=', 'qrProducts'),
      where(documentId(), '<=', 'qrProducts' + String.fromCharCode(0xf8ff)),
    );
    return onSnapshot(qrQuery, snap => {
      if (snap.empty) {
        setQrProducts({});
        setQrProductsMeta(null);
        setQrProductsLoaded(true);
        return;
      }
      const entries = [];
      let meta = null;
      snap.docs.forEach(d => {
        entries.push(...(d.data().entries || []));
        if (d.id === 'qrProducts') meta = d.data()._meta || null;
      });
      setQrProducts(Object.fromEntries(entries.map(e => [
        e.key,
        { sku: e.key, name: typeof e.name === 'string' ? e.name : '', lots: Array.isArray(e.lots) ? e.lots : [] },
      ])));
      setQrProductsMeta(meta);
      setQrProductsLoaded(true);
      setQrProductsLoadError(null);
    }, err => {
      setQrProductsLoaded(true);
      setQrProductsLoadError(err.code || err.message || 'unknown');
      reportFirestoreError(err, { source: 'qrProducts', critical: true });
    });
  }, [profile?.role, reportFirestoreError, tab]);

  const [agentSyncDoc, setAgentSyncDoc] = useState(null);
  const [pendingAgentRequest, setPendingAgentRequest] = useState(null);
  const [agentSyncRequesting, setAgentSyncRequesting] = useState(false);
  const pendingAgentRequestRef = useRef(null);
  useEffect(() => { pendingAgentRequestRef.current = pendingAgentRequest; }, [pendingAgentRequest]);

  // สถานะ Agent ซิงค์ SQL (R05.106 / R05.105 / R14.102) — subscribe เฉพาะ Desktop คลังที่เปิดแท็บรายการเบิกสินค้า
  // เพื่อไม่เพิ่ม Firestore reads ให้ Android PDA หรือเครื่องสาขา
  const agentSyncListenerEnabled = shouldSubscribeToAgentSync({
    isAndroid: isAndroidMode,
    role: profile?.role,
    tab,
  });
  useEffect(() => {
    if (!agentSyncListenerEnabled) {
      setAgentSyncDoc(null);
      return undefined;
    }
    return onSnapshot(
      doc(db, 'config', 'agentSync'),
      snap => {
        const data = snap.exists() ? snap.data() : null;
        setAgentSyncDoc(data);
        const pending = pendingAgentRequestRef.current;
        if (pending && data && data.lastHandledRequestId === pending.requestId && data.status !== 'running') {
          setPendingAgentRequest(null);
          if (data.status === 'error') {
            showToast(`⚠ ดึงข้อมูลจาก SQL ไม่สำเร็จ: ${data.lastError || 'ดูรายละเอียดในแผงสถานะ'}`, 'error');
          } else {
            showToast('ดึงข้อมูลจาก SQL เสร็จเรียบร้อย ✓', 'success');
          }
        }
      },
      err => reportFirestoreError(err, { source: 'agentSync', critical: false }),
    );
  }, [agentSyncListenerEnabled, reportFirestoreError, showToast]);

  const handleRequestAgentSync = useCallback(async (target = 'all') => {
    const safeTarget = AGENT_SYNC_TARGETS.includes(target) ? target : 'all';
    if (agentSyncRequesting) return false;

    const nowMs = Date.now();
    const lastRequestedMs = Math.max(
      timestampToMs(agentSyncDoc?.refreshRequestedAt),
      Number(pendingAgentRequestRef.current?.sentAtMs || 0),
    );
    const waitSec = computeCooldownRemainingSec(lastRequestedMs, nowMs, AGENT_SYNC_COOLDOWN_MS);
    if (waitSec > 0) {
      showToast(`กรุณารออีก ${waitSec} วินาทีก่อนส่งคำขอดึงข้อมูลซ้ำ`, 'warn');
      return false;
    }

    const requestId = createSyncRequestId(nowMs);
    setAgentSyncRequesting(true);
    try {
      await ensureAuthReady();
      await setDoc(doc(db, 'config', 'agentSync'), {
        requestId,
        target: safeTarget,
        requestedBy: profile?.code || 'WAREHOUSE',
        refreshRequestedAt: serverTimestamp(),
      }, { merge: true });
      setPendingAgentRequest({ requestId, target: safeTarget, sentAtMs: nowMs });
      showToast(
        safeTarget === 'all'
          ? 'ส่งคำขอดึงข้อมูลทั้ง 3 ชุดไปยัง Agent แล้ว…'
          : `ส่งคำขอดึง ${safeTarget.toUpperCase()} ไปยัง Agent แล้ว…`,
      );
      return true;
    } catch (err) {
      if (err?.code === 'permission-denied') {
        showToast('⚠ ส่งคำขอไม่ได้ — อาจอยู่ในช่วง cooldown 15 วินาที หรือยังไม่ได้ตั้ง Firestore Rules ของ config/agentSync', 'warn');
      } else {
        reportFirestoreError(err, { source: 'agentSync-request', critical: false });
        showToast(`⚠ ส่งคำขอไปที่ Agent ไม่สำเร็จ: ${err?.code || err?.message || 'unknown'}`, 'error');
      }
      return false;
    } finally {
      setAgentSyncRequesting(false);
    }
  }, [agentSyncDoc?.refreshRequestedAt, agentSyncRequesting, profile?.code, reportFirestoreError, showToast]);

  // ── สถานะความพร้อมของข้อมูล (Tab: รายการเบิกสินค้า)
  // ⚠ ต้องอยู่ "หลัง" useState ของ catalog/barcodeMap/costMap เสมอ — const อยู่ใน temporal dead zone
  // ถ้าย้ายบล็อกนี้ขึ้นไปก่อนบรรทัดประกาศ จะได้ ReferenceError ตอนรัน = แอปขาวทั้งจอ (build ไม่จับให้)
  // เช็คจาก "มีข้อมูลจริงหรือยัง" ไม่ใช่ _meta เพราะข้อมูลเก่าที่ import ไว้ก่อนจะมี _meta อาจมีข้อมูลครบแต่ meta ว่าง
  // เหตุผลเชิงข้อมูลสำหรับโหมดอัปโหลดไฟล์สำรอง: ImportLotMap ต้องมี factorMap จาก R05.106 ก่อนเสมอ
  // ไม่งั้น qty ทุกแถวจะได้ factor=1 แบบเงียบ ๆ (ดู skill wms-import)
  const barcodeMapCount = useMemo(() => Object.keys(barcodeMap).length, [barcodeMap]);
  const costMapCount = useMemo(() => Object.keys(costMap).length, [costMap]);
  const lotMapCount = useMemo(() => Object.keys(lotMap).length, [lotMap]);
  const hasBarcodeMap = barcodeMapCount > 0;

  // debug helper — พิมพ์ใน console: __wh.sku('708422') | __wh.info()
  useEffect(() => {
    window.__wh = {
      sku: (s) => {
        const inCatalog = catalog.filter(c => c.sku === s).map(c => ({ sku: c.sku, unit: c.unit, qty: c.qty, barcode: c.barcode }));
        const inMap     = Object.keys(barcodeMap).filter(k => k.startsWith(s + '__')).map(k => ({ key: k, barcodes: barcodeMap[k] }));
        console.table(inCatalog.length ? inCatalog : [{ note: 'ไม่พบใน catalog' }]);
        console.table(inMap.length     ? inMap     : [{ note: 'ไม่พบใน barcodeMap' }]);
      },
      info: () => {
        console.log(`catalog: ${catalog.length} items | barcodeMap keys: ${Object.keys(barcodeMap).length}`);
        if (catalog.length > 0) console.table(catalog.slice(0, 5).map(c => ({ sku: c.sku, unit: c.unit, qty: c.qty, barcode: c.barcode })));
      },
      mapKeys: (s) => {
        const keys = Object.keys(barcodeMap).filter(k => k.startsWith(s));
        console.log(keys.map(k => JSON.stringify(k))); // แสดง invisible chars ด้วย
      },
      noBarcodes: () => {
        const r = catalog.filter(c => !c.barcode).map(c => ({ sku: c.sku, name: c.name, unit: c.unit }));
        console.log(`items ไม่มี barcode: ${r.length} / ${catalog.length}`);
        console.table(r.length ? r : [{ note: 'ทุก item มี barcode' }]);
      },
      find: (s) => {
        const r = catalog.filter(c => c.sku.toLowerCase().includes(s.toLowerCase())).map(c => ({ sku: c.sku, unit: c.unit, qty: c.qty, barcode: c.barcode, src: 'catalog' }));
        const allPacker = Object.entries(catalogByPacker).flatMap(([code, items]) =>
          items.filter(c => c.sku.toLowerCase().includes(s.toLowerCase())).map(c => ({ sku: c.sku, unit: c.unit, qty: c.qty, barcode: c.barcode, src: `packer:${code}` }))
        );
        const combined = [...r, ...allPacker];
        console.table(combined.length ? combined : [{ note: `ไม่พบ SKU ที่มี "${s}" ในทั้ง catalog และ catalogByPacker` }]);
      },
      // ตรวจ "⚠ LOT นี้สินค้าหมด" — ไล่จากยอดในไฟล์ LOT → ลังที่ใช้ LOT นั้น → คงเหลือที่หน้าแพ็คเห็น
      // ใช้ calculateLotUsage ตัวเดียวกับ PackScanC (ทีละลัง) ไม่เขียนสูตรใหม่ — เรียก: __wh.lot('500504')
      lot: (s) => {
        const sku = String(s ?? '').trim();
        const fileLots = lotMap[sku] || [];
        const settled = new Set(lotSettledBoxIds);
        console.log(`%c===== LOT ของ SKU ${sku} =====`, 'font-weight:bold');
        console.log(
          `1) ไฟล์ LOT: อัปโหลด ${lotMapMeta?.fileDate || '?'} · ${lotMapMeta?.sourceReport || '?'} · ไม่หักซ้ำ ${settled.size} ลังที่ส่ง POS แล้ว`
          + (Array.isArray(lotMapMeta?.settledBoxIds) ? '' : ' ⚠ ไฟล์ LOT อัปก่อนมีระบบกันหักซ้ำ — อัปโหลดไฟล์ LOT ใหม่'),
        );
        if (fileLots.length === 0) {
          const found = Object.keys(lotMap).filter(k => k.includes(sku));
          console.log('ไม่พบ SKU นี้ในไฟล์ LOT (ไม่มี LOT ที่ยอดคงเหลือ > 0) · SKU ที่ใกล้เคียง:', found.length ? found : '(ไม่มี)');
          return;
        }
        console.table(fileLots.map(l => ({ lot: l.lot, ในไฟล์: l.qty, exp: l.exp || '' })));
        console.log('2) ลังที่ใช้ LOT ของ SKU นี้ (ลังปิด/อนุมัติ/รับแล้ว ที่ยังไม่ Clear):');
        const prefix = `${sku}__`;
        const deducted = {};
        const rows = [];
        boxes.forEach(b => {
          const perBox = calculateLotUsage({ boxes: [b], itemsByBox, factorMap });
          Object.entries(perBox).forEach(([key, used]) => {
            if (!key.startsWith(prefix)) return;
            const lot = key.slice(prefix.length);
            const isSettled = settled.has(b.id);
            if (!isSettled) deducted[lot] = (deducted[lot] || 0) + used;
            rows.push({
              ลัง: b.id, สถานะ: b.status, พนักงาน: b.packer?.name || '—', สาขา: b.branch || '—',
              ส่งTextแล้ว: b.textExported ? '✓' : '', lot, ใช้ไป: used,
              หักไหม: isSettled ? 'ไม่หัก · ERP หักแล้ว' : 'หัก',
            });
          });
        });
        console.table(rows.length ? rows : [{ note: 'ไม่มีลังที่ใช้ LOT ของ SKU นี้' }]);
        console.log('3) คงเหลือที่หน้าแพ็คเห็น (ยังไม่รวมของที่กำลังสแกนค้างในเครื่องพนักงาน):');
        console.table(fileLots.map(l => ({
          lot: l.lot, ในไฟล์: l.qty, หักจากลัง: deducted[l.lot] || 0, คงเหลือ: l.qty - (deducted[l.lot] || 0),
        })));
      },
      // ตรวจข้อพิพาท "จำนวนบนจอ Android ไม่ตรง Picklist" — ไล่ทั้งเส้นทางจนถึงเลขที่พนักงานเห็นจริง
      // ใช้ buildPackItems ตัวเดียวกับที่ PackScanC ใช้ → ยืนยันเลขบนจอได้ ไม่ใช่คำนวณเลียนแบบ
      // async เพราะอ่าน dismissals — เรียกด้วย: await __wh.audit('800038')
      audit: async (s) => {
        const rows = catalog.filter(c => c.sku === s);
        console.log(`%c===== audit SKU ${s} =====`, 'font-weight:bold');
        console.log(`1) Picklist (catalog): ${rows.length} แถว` + (rows.length > 1 ? ' ⚠ SKU นี้มีหลายแถว — พนักงานอาจถูกแบ่งคนละแถว' : ''));
        console.table(rows.length ? rows.map(c => ({ sku: c.sku, name: c.name, unit: c.unit, qty: c.qty, location: c.location, barcode: c.barcode, picklistRunId: c.picklistRunId || 'legacy' })) : [{ note: 'ไม่พบใน catalog — SKU นี้ไม่ได้อยู่ใน Picklist ที่ import ล่าสุด' }]);
        if (rows.length) {
          console.log('2) ตัวคูณหน่วยฐาน (factor) ต่อหน่วยที่ Picklist ใช้:');
          console.table(rows.map(c => {
            const key = `${c.sku}__${c.unit}`;
            const src = factorMap[key] !== undefined ? 'R05.106 (ColH)'
              : UNIT_FACTOR_OVERRIDE[key] !== undefined ? 'UNIT_FACTOR_OVERRIDE (hardcode)'
              : STANDARD_UNIT_FACTOR[c.unit] !== undefined ? 'STANDARD_UNIT_FACTOR (หน่วยสากล)'
              : 'default 1 (ไม่พบที่ไหนเลย)';
            return { unit: c.unit, factor: lookupFactor(factorMap, c.sku, c.unit), มาจาก: src };
          }));
        }
        console.log('3) แต่ละพนักงานเห็นเลขอะไรบนจอ (สูตรเดียวกับ PackScanC):');
        const perPacker = [];
        for (const p of PACKERS) {
          const packCatalog = catalogByPacker[p.code] ?? [];
          const assigned = packCatalog.filter(c => c.sku === s);
          if (assigned.length === 0) { perPacker.push({ พนักงาน: p.name, สถานะ: 'ไม่ได้รับ SKU นี้' }); continue; }
          const shown = buildPackItems({ catalog: packCatalog, boxes, itemsByBox, packer: p, factorMap }).filter(it => it.sku === s);
          assigned.forEach(c => {
            const packedIn = boxes
              .filter(b => b.packer?.code === p.code && ['closed', 'exported', 'received'].includes(b.status))
              .flatMap(b => (itemsByBox[b.id] || [])
                .filter(it => it.sku === s && (it.unit || '') === (c.unit || '') && samePicklistRun(c, b, it))
                .map(it => ({
                  box: b.id,
                  status: b.status,
                  run: effectivePicklistRunKey(b, it),
                  unit: it.unit,
                  qty: it.qty,
                  gotBase: it.gotBase ?? ((it.qty ?? it.got ?? 0) * lookupFactor(factorMap, it.sku, it.unit)),
                })));
            const row = shown.find(it =>
              (c.picklistRowId && it.picklistRowId ? it.picklistRowId === c.picklistRowId : it.unit === c.unit)
              && picklistRunKey(it.picklistRunId) === picklistRunKey(c.picklistRunId),
            );
            const fullNeed = c.qty * lookupFactor(factorMap, c.sku, c.unit);
            const deducted = row ? fullNeed - row.need : fullNeed;
            perPacker.push({
              พนักงาน: p.name,
              รอบ: c.picklistRunId || 'legacy',
              คำนวณ: `${c.qty} × ${lookupFactor(factorMap, c.sku, c.unit)} − ${deducted} (${packedIn.map(x => x.box).join(',') || 'ยังไม่แพ็ค'})`,
              ขึ้นบนจอ: row ? `${row.need} ${row.baseUnit}` : '— หายจาก checklist (แพ็คครบแล้ว)',
            });
            if (packedIn.length) { console.log(`   ↳ ${p.name} · ${c.unit} · run ${c.picklistRunId || 'legacy'} แพ็คไปแล้วในลังที่ปิด:`); console.table(packedIn); }
          });
        }
        console.table(perPacker);
        const openProg = boxes.filter(b => b.status === 'open' || b.status === 'packing')
          .flatMap(b => (scanProgress[b.id] || []).filter(it => it.sku === s).map(it => ({ box: b.id, packer: b.packer?.name, got: it.got })));
        console.log('4) กำลังแพ็คอยู่ (ลังที่ยังไม่ปิด — ยังไม่ถูกหักออกจาก need):');
        console.table(openProg.length ? openProg : [{ note: 'ไม่มี' }]);
        console.log('5) ประวัติการปัด "ของหมด":');
        try {
          const snap = await getDocs(query(collection(db, 'dismissals'), where('sku', '==', s)));
          const ds = snap.docs.map(d => d.data())
            .sort((a, b) => (b.at || 0) - (a.at || 0))
            .map(d => ({ เมื่อ: new Date(d.at).toLocaleString('th-TH'), พนักงาน: d.packer?.name, รอบ: d.picklistRunId || 'legacy', ประเภท: d.kind === 'out' ? 'ของหมด (ยังไม่สแกน)' : 'ของไม่พอ', สแกนไปแล้ว: d.gotBase, ต้องการ: d.need, ลัง: d.boxId || '—' }));
          console.table(ds.length ? ds : [{ note: 'ไม่เคยถูกปัดทิ้ง' }]);
        } catch (err) {
          console.error('อ่าน dismissals ไม่ได้:', err.code || err.message);
        }
      },
    };
  }, [catalog, barcodeMap, catalogByPacker, lotMap, lotMapMeta, lotSettledBoxIds, boxes, itemsByBox, factorMap, scanProgress]);

  function applyBarcodeMap(items, map) {
    const skuBarcodes = {};
    Object.entries(map).forEach(([key, barcodes]) => {
      const sku = key.split('__')[0];
      if (!skuBarcodes[sku]) skuBarcodes[sku] = [];
      for (const barcode of barcodes || []) {
        if (barcode && !skuBarcodes[sku].includes(barcode)) skuBarcodes[sku].push(barcode);
      }
    });

    const mergeBarcodes = (...groups) => {
      const merged = [];
      groups.flat().forEach(barcode => {
        const value = String(barcode ?? '').trim();
        if (value && !merged.includes(value)) merged.push(value);
      });
      return merged;
    };

    return items.map(item => {
      const key = `${item.sku}__${item.unit}`;
      const barcodes = mergeBarcodes(item.barcode ? item.barcode.split(',') : [], map[key] || [], skuBarcodes[item.sku] || []);
      if (barcodes.length > 0) return { ...item, barcode: barcodes.join(',') };
      return item;
    });
  }

  function handleBarcodeMapImport(map, importedFactorMap, importedNameMap, meta) {
    setBarcodeMap(map);
    const mapEntries = Object.entries(map).map(([key, barcodes]) => ({ key, barcodes }));
    setDoc(doc(db, 'config', 'barcodeMap'), { entries: mapEntries, ...(meta ? { _meta: meta } : {}) })
      .catch(err => reportFirestoreError(err, { source: 'barcodeMap-write', critical: true }));
    // ตัวคูณหน่วยฐาน (ColH) มากับไฟล์เดียวกัน — sync เป็น config/factorMap (array format กัน index limit เหมือน costMap)
    if (importedFactorMap && Object.keys(importedFactorMap).length > 0) {
      setFactorMap(importedFactorMap);
      const factorEntries = Object.entries(importedFactorMap).map(([key, factor]) => ({ key, factor }));
      setDoc(doc(db, 'config', 'factorMap'), { entries: factorEntries })
        .catch(err => reportFirestoreError(err, { source: 'factorMap-write', critical: true }));
    }
    // ชื่อสินค้า (ColF) มากับไฟล์เดียวกัน — sync แบบ sharded (chunk logic แยกของตัวเอง ไม่แตะ path ของ lotMap)
    // เขียนเฉพาะเมื่อมีข้อมูลจริง — ไฟล์ผิดฟอร์แมตจะได้ไม่ล้าง nameMap เดิมทิ้ง
    if (importedNameMap && Object.keys(importedNameMap).length > 0) {
      setNameMap(importedNameMap);
      const nameEntries = Object.entries(importedNameMap).map(([key, name]) => ({ key, name }));
      const chunks = [];
      let cur = [], curSize = 0;
      for (const e of nameEntries) {
        const size = JSON.stringify(e).length + 1;
        if (curSize + size > NAMEMAP_CHUNK_BUDGET && cur.length > 0) { chunks.push(cur); cur = []; curSize = 0; }
        cur.push(e); curSize += size;
      }
      if (cur.length > 0) chunks.push(cur);
      const nb = writeBatch(db);
      chunks.slice(0, NAMEMAP_MAX_CHUNKS).forEach((chunkEntries, i) => {
        nb.set(doc(db, 'config', i === 0 ? 'nameMap' : `nameMap_${i}`), { entries: chunkEntries });
      });
      for (let i = Math.max(chunks.length, 1); i < NAMEMAP_MAX_CHUNKS; i++) nb.delete(doc(db, 'config', `nameMap_${i}`)); // ลบ chunk เก่าที่เกินรอบนี้ (no-op ถ้าไม่มี)
      nb.commit().catch(err => reportFirestoreError(err, { source: 'nameMap-write', critical: true }));
    }
    const updated = applyBarcodeMap(catalog, map);
    const matched = updated.filter(it => it.barcode).length; // จำนวนรายการเบิกที่ได้ barcode หลัง merge
    setCatalog(updated);
    setDoc(doc(db, 'config', 'catalog'), { items: updated, ...(catalogMeta ? { _meta: catalogMeta } : {}) })
      .catch(err => reportFirestoreError(err, { source: 'catalog-write', critical: true }));
    const result = computeCatalogByPacker(updated, zoneAssignments, PACKERS);
    setDoc(doc(db, 'config', 'catalogByPacker'), { assignments: result, ...(catalogMeta ? { _meta: catalogMeta } : {}) })
      .catch(err => reportFirestoreError(err, { source: 'catalogByPacker-write', critical: true }));
    showToast(`Barcode map: ${matched} รายการ matched ✓`);
  }

  function handleCostMapImport(map, meta) {
    setCostMap(map);
    const entries = Object.entries(map).map(([key, cost]) => ({ key, cost }));
    setDoc(doc(db, 'config', 'costMap'), { entries, ...(meta ? { _meta: meta } : {}) })
      .catch(err => reportFirestoreError(err, { source: 'costMap-write', critical: true }));
    showToast(`Cost map: ${entries.length} รายการ ✓`);
  }

  async function handleLotMapImport(snapshot, meta) {
    const map = snapshot?.lotMap || snapshot || {};
    const importedQrProducts = snapshot?.qrProducts || {};
    const isR14102 = snapshot?.isR14102 === true;

    const splitIntoChunks = (entries, budget, maxChunks, code) => {
      const chunks = [];
      let current = [];
      let currentSize = 0;
      entries.forEach(entry => {
        const size = approxDocBytes(entry) + 1;
        if (size > budget) {
          const error = new Error(`${code}-entry`);
          error.code = `${code}-entry`;
          throw error;
        }
        if (currentSize + size > budget && current.length > 0) {
          chunks.push(current);
          current = [];
          currentSize = 0;
        }
        current.push(entry);
        currentSize += size;
      });
      if (current.length > 0) chunks.push(current);
      if (chunks.length > maxChunks) {
        const error = new Error(code);
        error.code = code;
        throw error;
      }
      return chunks;
    };

    const entries = Object.entries(map).map(([key, lots]) => ({ key, lots }));
    const total = entries.reduce((sum, entry) => sum + (entry.lots?.length || 0), 0);
    if (entries.length === 0) {
      const error = new Error('lot-map-empty');
      error.code = 'lot-map-empty';
      throw error;
    }

    // จด "ลังที่ส่งเข้า POS แล้ว" ณ ตอนอัปไฟล์ — ไฟล์ LOT จาก ERP หักลังพวกนี้ไปแล้ว หน้าแพ็คจะได้ไม่หักซ้ำ
    // (ดู collectLotSettledBoxIds) ข้อมูลลังต้องโหลดครบก่อน ไม่งั้นลิสต์ว่าง = กลับไปหักซ้ำแบบเงียบ ๆ
    if (!boxesLoaded) {
      showToast('⚠ ข้อมูลลังยังโหลดไม่ครบ รอสักครู่แล้วอัปโหลดไฟล์ LOT ใหม่', 'warn');
      const error = new Error('boxes-not-loaded');
      error.code = 'boxes-not-loaded';
      throw error;
    }
    const settledBoxIds = collectLotSettledBoxIds(boxesRef.current);
    // ใส่เฉพาะ _meta ของ config/lotMap (chunk 0) — qrMeta ยังสร้างจาก meta เดิม ไม่ต้องลากลิสต์ลังไปด้วย
    const lotMeta = { ...(meta || {}), settledBoxIds, settledBoxCount: settledBoxIds.length };

    let lotChunks;
    let qrEntries = [];
    let qrChunks = [];
    try {
      lotChunks = splitIntoChunks(entries, LOTMAP_CHUNK_BUDGET, LOTMAP_MAX_CHUNKS, 'lot-map-too-large');
      if (isR14102) {
        qrEntries = Object.entries(importedQrProducts).map(([key, product]) => ({
          key,
          name: typeof product?.name === 'string' ? product.name : '',
          lots: Array.isArray(product?.lots) ? product.lots : [],
        }));
        if (qrEntries.length === 0) {
          const error = new Error('qr-products-empty');
          error.code = 'qr-products-empty';
          throw error;
        }
        qrChunks = splitIntoChunks(
          qrEntries,
          QR_PRODUCTS_CHUNK_BUDGET,
          QR_PRODUCTS_MAX_CHUNKS,
          'qr-products-too-large',
        );
      }
    } catch (err) {
      showToast(`⚠ บันทึก R14.102 ไม่ได้: ${err.code || err.message}`, 'error');
      throw err;
    }

    const batch = writeBatch(db);
    lotChunks.forEach((chunkEntries, i) => {
      batch.set(
        doc(db, 'config', i === 0 ? 'lotMap' : `lotMap_${i}`),
        { entries: chunkEntries, ...(i === 0 ? { _meta: lotMeta } : {}) },
      );
    });
    for (let i = Math.max(lotChunks.length, 1); i < LOTMAP_MAX_CHUNKS; i++) {
      batch.delete(doc(db, 'config', `lotMap_${i}`));
    }

    if (isR14102) {
      const warningCount = Number(
        snapshot?.counts?.warningCount
        ?? (Array.isArray(snapshot?.warnings) ? snapshot.warnings.length : 0),
      );
      const qrMeta = {
        ...(meta || {}),
        schemaVersion: 1,
        sourceReport: 'R14.102',
        warehouse: 'Warehouse',
        warningCount,
        ...(snapshot?.counts ? { counts: snapshot.counts } : {}),
        ...(snapshot?.warnings ? { warnings: snapshot.warnings } : {}),
      };
      qrChunks.forEach((chunkEntries, i) => {
        batch.set(
          doc(db, 'config', i === 0 ? 'qrProducts' : `qrProducts_${i}`),
          { entries: chunkEntries, ...(i === 0 ? { _meta: qrMeta } : {}) },
        );
      });
      for (let i = Math.max(qrChunks.length, 1); i < QR_PRODUCTS_MAX_CHUNKS; i++) {
        batch.delete(doc(db, 'config', `qrProducts_${i}`));
      }
    } else {
      // R01.119 ยังใช้กับ packing ได้ แต่ไม่มีชื่อ/warehouse ครบพอสำหรับ QR — ล้าง snapshot เก่ากันข้อมูลค้าง
      batch.delete(doc(db, 'config', 'qrProducts'));
      for (let i = 1; i < QR_PRODUCTS_MAX_CHUNKS; i++) {
        batch.delete(doc(db, 'config', `qrProducts_${i}`));
      }
    }

    try {
      // lotMap + qrProducts ต้องเปลี่ยนพร้อมกันเท่านั้น; listeners จะอัปเดต local state หลัง commit สำเร็จ
      await batch.commit();
      const qrText = isR14102
        ? ` · QR ${qrEntries.length} SKU (${qrChunks.length} doc)`
        : ' · ล้างดัชนี QR เดิมแล้ว';
      showToast(`LOT map: ${entries.length} SKU · ${total} LOT ✓ (${lotChunks.length} doc)${qrText} · ไม่หักซ้ำ ${settledBoxIds.length} ลังที่ส่ง POS แล้ว`, 'success');
    } catch (err) {
      reportFirestoreError(err, { source: 'r14102-write', critical: true });
      showToast('⚠ Firestore error: ' + (err.code || err.message), 'error');
      throw err;
    }
  }

  function handleZoneAssign(assignments) {
    setZoneAssignments(assignments);
    setDoc(doc(db, 'config', 'zoneAssignments'), { assignments })
      .catch(err => reportFirestoreError(err, { source: 'zoneAssignments-write', critical: true }));
    const result = computeCatalogByPacker(catalog, assignments, PACKERS);
    setDoc(doc(db, 'config', 'catalogByPacker'), { assignments: result, ...(catalogMeta ? { _meta: catalogMeta } : {}) })
      .catch(err => reportFirestoreError(err, { source: 'catalogByPacker-write', critical: true }));
    showToast('บันทึกโซนแล้ว ✓', 'success');
  }

  async function handleClearPicklist(kind) {
    if (catalogBusy) return false;
    if (!progressLoaded) {
      showToast('กำลังตรวจสอบลังที่แพ็คอยู่ กรุณารอสักครู่', 'warn');
      return false;
    }

    const plan = planPicklistClear(catalog, catalogMeta, kind);
    if (plan.removed.length === 0) {
      showToast(kind === 'urgent' ? 'ไม่มีรายการ Picklist เบิกด่วนให้ล้าง' : 'ไม่มีรายการ Picklist ปกติให้ล้าง', 'warn');
      return false;
    }

    const blockingBoxes = picklistClearBlockingBoxes({ catalog, boxes, scanProgress, kind });
    if (blockingBoxes.length > 0) {
      showToast(`⚠ ล้างไม่ได้ — มี ${blockingBoxes.length} ลังกำลังแพ็คสินค้าประเภทนี้ (${blockingBoxes.map(box => box.id).slice(0, 3).join(', ')})`, 'error');
      return false;
    }

    const label = kind === 'urgent' ? 'Picklist เบิกด่วน' : 'Picklist ปกติ';
    const remainingLabel = kind === 'urgent' ? 'Picklist ปกติ' : 'Picklist เบิกด่วน';
    if (!window.confirm(
      `ยืนยันล้าง ${label} ${plan.removed.length} รายการ?\n\n` +
      `${remainingLabel} ${plan.items.length} รายการจะยังอยู่ตามเดิม\n` +
      `ลังที่ปิดแล้วและประวัติย้อนหลังจะไม่ถูกลบ`,
    )) return false;

    const assignments = computeCatalogByPacker(plan.items, zoneAssignments, PACKERS);
    const metaPayload = plan.meta ? { _meta: plan.meta } : {};
    const batch = writeBatch(db);
    batch.set(doc(db, 'config', 'catalog'), { items: plan.items, ...metaPayload });
    batch.set(doc(db, 'config', 'catalogByPacker'), { assignments, ...metaPayload });

    setCatalogImporting(true);
    try {
      await batch.commit();
      setCatalog(plan.items);
      setCatalogMeta(plan.meta);
      setShowClearPicklist(false);
      showToast(`ล้าง ${label} แล้ว ${plan.removed.length} รายการ ✓`, 'success');
      return true;
    } catch (err) {
      reportFirestoreError(err, { source: 'picklist-clear', critical: true });
      showToast(`⚠ ล้าง ${label} ไม่สำเร็จ ข้อมูลเดิมยังอยู่ครบ กรุณาลองใหม่`, 'error');
      return false;
    } finally {
      setCatalogImporting(false);
    }
  }

  async function handleRefreshLocations() {
    if (catalogBusy) {
      showToast('กำลังบันทึกหรืออัปเดต Picklist อยู่ กรุณารอสักครู่', 'warn');
      return false;
    }
    if (!progressLoaded) {
      showToast('กำลังตรวจสอบลังที่แพ็คอยู่ กรุณารอสักครู่', 'warn');
      return false;
    }
    if (catalog.length === 0) {
      showToast('ยังไม่มีรายการ Picklist ให้ปรับปรุง Location', 'warn');
      return false;
    }

    const boxesWithProgress = boxes.filter(box =>
      (box.status === 'open' || box.status === 'packing')
      && (scanProgress[box.id] || []).some(item => (item.got ?? item.gotBase ?? 0) > 0),
    );
    if (boxesWithProgress.length > 0) {
      showToast(`⚠ อัปเดต Location ไม่ได้ — มี ${boxesWithProgress.length} ลังกำลังแพ็ค กรุณาปิดหรือตรวจลังให้เรียบร้อยก่อน`, 'error');
      return false;
    }

    setLocationRefreshing(true);
    try {
      const masterMap = await fetchMasterLocations(catalog.map(it => it.sku));
      const refreshed = refreshCatalogLocations(catalog, masterMap);
      const notice = formatMasterLocationNotice({
        borrowed: refreshed.borrowed,
        unresolved: refreshed.unresolved,
        totalCount: catalog.length,
        mode: 'refresh',
        fallbackFromFile: false,
      });

      if (refreshed.changedCount === 0) {
        showToast('🔄 Location ตรงกับ AninMasterLocation ล่าสุดแล้ว ✓', 'success');
        if (notice) window.alert(notice);
        return true;
      }

      const nextByPacker = computeCatalogByPacker(refreshed.items, zoneAssignments, PACKERS);
      const metaPayload = catalogMeta ? { _meta: catalogMeta } : {};
      const catalogBytes = approxDocBytes({ items: refreshed.items, ...metaPayload });
      const byPackerBytes = approxDocBytes({ assignments: nextByPacker, ...metaPayload });
      if (catalogBytes > CATALOG_DOC_LIMIT || byPackerBytes > CATALOG_DOC_LIMIT) {
        showToast(`⚠ บันทึก Location ไม่ได้ — ข้อมูลใหญ่เกินลิมิตระบบ (~950KB)`, 'error');
        return false;
      }

      const previousCatalog = catalog;
      setCatalog(refreshed.items);
      const batch = writeBatch(db);
      batch.set(doc(db, 'config', 'catalog'), { items: refreshed.items, ...metaPayload });
      batch.set(doc(db, 'config', 'catalogByPacker'), { assignments: nextByPacker, ...metaPayload });
      try {
        await batch.commit();
      } catch (err) {
        setCatalog(previousCatalog);
        reportFirestoreError(err, { source: 'location-refresh', critical: true });
        showToast('⚠ บันทึก Location ไม่สำเร็จ: ' + err.code, 'error');
        return false;
      }

      showToast(`🔄 อัปเดต Location จาก AninMasterLocation แล้ว (เปลี่ยน ${refreshed.changedCount} รายการ) ✓`, 'success');
      if (notice) window.alert(notice);
      return true;
    } catch (err) {
      showToast(`⚠ อัปเดต Location ไม่ได้: ${err?.message || 'เชื่อมต่อ AninMasterLocation ไม่สำเร็จ'}`, 'error');
      return false;
    } finally {
      setLocationRefreshing(false);
    }
  }

  const receiveDataLoadError = receiveDataLoadErrors.boxes || receiveDataLoadErrors.boxItems;
  // ลังที่ยังไม่จบ flow = ห้าม Clear — BoxList ล็อกปุ่ม + โชว์แถบเตือน (clearBoxes กันซ้ำอีกชั้น) คำนวณทุก render ให้ตามสถานะสด
  const clearBlockers = summarizeClearBlockers(boxes, { itemsByBox, scanProgress, progressLoaded });
  const screenProps = { boxes, setBoxes, boxesLoaded, boxItemsLoaded, receiveDataReady: boxesLoaded && boxItemsLoaded, receiveDataLoadError, activeBoxId, setActiveBoxId, catalog, catalogLoaded, itemsByBox, setItemsByBox, saveWarehouseBoxItems, history, deleteHistoryEntry, historyRetentionDays: HISTORY_RETENTION_DAYS, clearBoxes, clearBlockers, clearFirestore, deleteBox, loadReceiveProblems, upsertReceiveProblem, deleteReceiveProblem, commitReceiveOutcome, packer, setTab, showToast, createNewBox, lockBoxBranch, generateCSV, triggerDownload, receiveBoxIds, setReceiveBoxIds, costMap, lotMap, lotSettledBoxIds, barcodeMap, factorMap, nameMap, onDismiss: handleDismiss, pendingApprovalBoxId, setPendingApprovalBoxId };

  // Gate: ยังไม่ login → แสดงหน้า Login (ทั้ง Android + Desktop)
  if (!profile) {
    return (
      <>
        <Login onLogin={handleLogin} showToast={showToast} reportFirestoreError={reportFirestoreError} />
        <FirestoreStatusBanner alert={firestoreAlert} onDismiss={() => setFirestoreAlert(null)} />
        <Toast toasts={toasts} />
      </>
    );
  }

  if (isAndroidMode) {
    return (
      <>
        <AndroidApp
          screenProps={screenProps}
          profile={profile}
          logout={logout}
          packer={packer}
          setPacker={setPacker}
          PACKERS={PACKERS}
          catalogByPacker={catalogByPacker}
          onScanProgress={handleScanProgress}
          catalogMeta={catalogMeta}
        />
        <FirestoreStatusBanner alert={firestoreAlert} onDismiss={() => setFirestoreAlert(null)} />
        <Toast toasts={toasts} />
      </>
    );
  }

  const visibleTabs = (ROLE_TABS[profile.role] || [])
    .map(key => TABS.find(t => t.k === key))
    .filter(Boolean);

  // ทิศ slide: แท็บใหม่อยู่ขวาของเดิม (index มากกว่า) → เลื่อนเข้าจากขวา (+1), ซ้าย → -1
  // เก็บใน ref (คงที่ตลอดอายุ tab นั้น) → re-render อื่นที่ไม่ได้สลับ tab ไม่ทำ --dir กระตุกกลางอนิเมชั่น
  if (prevTabRef.current !== tab) {
    const order = visibleTabs.map(t => t.k);
    tabDirRef.current = order.indexOf(tab) > order.indexOf(prevTabRef.current) ? 1 : -1;
    prevTabRef.current = tab;
  }

  return (
    <>
      <div className="topbar">
        <h1>Warehouse - Inbound &amp; Outbound</h1>
        <div className="tabs">
          {visibleTabs.map((t) => {
            const problemReceiveN = boxes.filter(b => b.problemReported && !b.problemResolved).length;
            const problemOutboundN = boxes.filter(b => b.problemReviewed && !b.problemResolved).length;
            const badgeCount = t.k === 'receive' ? boxes.filter(b => b.receivePending).length + problemReceiveN
              : t.k === 'closed' ? boxes.filter(b => b.status === 'closed').length + problemOutboundN
              : 0;
            return (
              <button key={t.k} className={`tab ${tab === t.k ? 'active' : ''}`} onClick={() => setTab(t.k)} style={{ position: 'relative' }}>
                {t.label}
                {badgeCount > 0 && (
                  <span style={{
                    marginLeft: 6, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    minWidth: 18, height: 18, padding: '0 5px', borderRadius: 999,
                    background: '#e8692b', color: 'white', fontSize: 11, fontWeight: 700,
                    fontFamily: 'JetBrains Mono', verticalAlign: 'middle',
                  }}>{badgeCount}</span>
                )}
              </button>
            );
          })}
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontFamily: 'system-ui', fontSize: 13, fontWeight: 700, color: 'var(--accent)' }}>
            {profile.warehouse ? '📦 WAREHOUSE' : `🏢 ${profile.name}`}
          </span>
          <button className="btn sm ghost" onClick={logout} title="ออกจากระบบ">ออกจากระบบ</button>
        </div>
      </div>

      {/* overflow-x: clip → กัน slide แนวนอนดันขอบขวาเกิด scrollbar วูบ + ทำให้เนื้อหา "เลื่อนเข้าจากขอบ" จริง
          (clip ไม่สร้าง scroll container/containing block → ไม่กระทบ sticky/fixed; modal อยู่นอก canvas อยู่แล้ว) */}
      <div style={{ overflowX: 'clip' }}>
      {/* key={tab} → remount ทุกครั้งที่สลับ tab ให้ .tab-slide เล่นซ้ำ; --dir = ทิศเลื่อน (คอสเมติกล้วน ไม่แตะ flow) */}
      <div key={tab} className={`canvas tab-slide${!showAll && (tab === 'flow' || tab === 'closed' || tab === 'qr') ? ' canvas-wide' : ''}`} style={{ '--dir': tabDirRef.current }}>
        {(showAll || tab === 'flow') && (
          <>
            <div className="screen-label">
              <span className="num">00</span> Dashboard แพ็คกิ้ง
              <span className="desc">
                {profile.role === 'branch'
                  ? `— ติดตามสถานะการจัดสินค้ารอบเบิกของ ${branchLabel(profile.code)} (${profile.code})`
                  : '— ติดตามความคืบหน้าพนักงานแพ็คกิ้งแต่ละคน'}
              </span>
            </div>
            <PackerDashboard
              catalogByPacker={catalogByPacker}
              catalogMeta={catalogMeta}
              boxes={boxes}
              itemsByBox={itemsByBox}
              PACKERS={PACKERS}
              scanProgress={scanProgress}
              branchCode={profile.role === 'branch' ? profile.code : null}
            />
          </>
        )}

        {showAll && <div className="section-divider">screens</div>}

        {(showAll || tab === 'list') && (
          <>
            <div className="screen-label">
              <span className="num">01</span> Box List
              <span className="desc">— อัปโหลด Picklist และดึงข้อมูลรายงาน ERP จาก SQL ผ่าน Agent</span>
            </div>
            <div style={{ marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <ImportCatalog
                  catalog={catalog}
                  meta={catalogMeta}
                  locked={!progressLoaded || locationRefreshing}
                  lockedHint={locationRefreshing ? 'กำลังอัปเดต Location จาก AninMasterLocation' : 'กำลังตรวจสอบลังที่แพ็คอยู่จาก Firestore'}
                  onImport={(items, meta, opts) => {
                  if (!progressLoaded) {
                    showToast('กำลังตรวจสอบลังที่แพ็คอยู่ กรุณารอสักครู่', 'warn');
                    return false;
                  }
                  if (catalogBusy) {
                    showToast('กำลังบันทึกหรืออัปเดต Picklist อยู่ กรุณารอให้เสร็จก่อน', 'warn');
                    return false;
                  }
                  const boxesWithProgress = boxes.filter(box =>
                    (box.status === 'open' || box.status === 'packing')
                    && (scanProgress[box.id] || []).some(item => (item.got ?? item.gotBase ?? 0) > 0),
                  );
                  if (boxesWithProgress.length > 0) {
                    showToast(`⚠ อัปโหลดไม่ได้ — มี ${boxesWithProgress.length} ลังกำลังแพ็ค กรุณาปิดหรือตรวจลังให้เรียบร้อยก่อนเริ่ม Picklist รอบใหม่`, 'error');
                    return false;
                  }

                  const startedAt = Date.now();
                  const runId = createPicklistRunId(opts?.urgent ? 'urgent' : 'normal', startedAt);
                  const source = Object.keys(barcodeMap).length > 0 ? applyBarcodeMap(items, barcodeMap) : items;
                  const updated = mergePicklistRun(catalog, source, { urgent: Boolean(opts?.urgent), runId });
                  // เบิกด่วน (opts.urgent) = แทนที่รายการด่วนเดิม "ทั้งหมดทุกสาขา" — อัปซ้ำได้ชุดใหม่เสมอ ไม่บวกทับ
                  // รายการ Picklist ปกติไม่ถูกแตะ → จำนวนรายการของพนักงานคนอื่นเท่าเดิม → key ของ PackScanC ไม่เปลี่ยน → จอไม่ remount
                  // ⚠ ต้องกรองด้วย isUrgentItem เท่านั้น — zoneOfItem(it)===NOLOC_ZONE จะเหวี่ยงรายการปกติที่ location ว่างทิ้งไปด้วย
                  // ⚠ setDoc ทับทั้ง doc — โหมดเบิกด่วนต้องเขียน _meta "เดิม" กลับไปด้วย ไม่งั้น catalogMeta หาย
                  // ทุกเครื่อง → ลังใหม่ของงานปกติได้ branch null (สาขาสแกนรับไม่ได้) — เบิกด่วนไม่ใช่เจ้าของ _meta
                  const metaToWrite = opts?.urgent
                    ? {
                        ...(catalogMeta || {}),
                        urgent: {
                          branch: opts.branch || null,
                          fileDate: opts.fileDate || null,
                          fileName: opts.fileName || null,
                          picklistRunId: runId,
                          picklistRunStartedAt: startedAt,
                        },
                      }
                    : {
                        ...(meta || {}),
                        picklistRunId: runId,
                        picklistRunStartedAt: startedAt,
                      };
                  // ใช้โซนที่กำหนดไว้เดิมกับ Picklist ใหม่ทันที — ไม่ต้องเข้าไปกดบันทึกโซนซ้ำทุกครั้งที่อัปโหลด
                  const result = computeCatalogByPacker(updated, zoneAssignments, PACKERS);
                  // guard 1MB/doc ก่อนแตะ state ใด ๆ — ครอบทั้ง append + replace (ไฟล์ปกติยักษ์ก็พังแบบเดียวกัน)
                  // catalogByPacker ยังอาจมีขนาดใกล้ catalog ทั้งก้อน จึง guard แยกจาก catalog เสมอ
                  const catalogBytes = approxDocBytes({ items: updated, ...(metaToWrite ? { _meta: metaToWrite } : {}) });
                  const byPackerBytes = approxDocBytes({ assignments: result, _meta: metaToWrite });
                  if (catalogBytes > CATALOG_DOC_LIMIT || byPackerBytes > CATALOG_DOC_LIMIT) {
                    showToast(`⚠ ไฟล์ใหญ่เกินระบบรองรับ — รวม ${updated.length} รายการ ≈ ${Math.round(Math.max(catalogBytes, byPackerBytes) / 1024)}KB (ลิมิต ~950KB) กรุณาลดรายการหรือแยกไฟล์`, 'error');
                    return false;
                  }
                  const previousCatalog = catalog;
                  const previousMeta = catalogMeta;
                  setCatalogImporting(true);
                  setCatalog(updated);
                  setCatalogMeta(metaToWrite);
                  const importBatch = writeBatch(db);
                  importBatch.set(doc(db, 'config', 'catalog'), { items: updated, _meta: metaToWrite });
                  importBatch.set(doc(db, 'config', 'catalogByPacker'), { assignments: result, _meta: metaToWrite });
                  return importBatch.commit()
                    .then(() => {
                      console.log('Firestore catalog saved', updated.length, 'items', runId);
                      showToast(opts?.urgent
                        ? `📌 เบิกด่วน ${items.length} รายการ (${opts.branch || 'ไม่ระบุสาขา'}) — เริ่มรอบใหม่แล้ว ✓`
                        : `นำเข้าแล้ว ${items.length} รายการ · เริ่มรอบใหม่ ✓`);
                      return true;
                    })
                    .catch(err => {
                      setCatalog(previousCatalog);
                      setCatalogMeta(previousMeta);
                      reportFirestoreError(err, { source: 'picklist-import', critical: true });
                      showToast('⚠ บันทึก Picklist ไม่สำเร็จ: ' + err.code, 'error');
                      return false;
                    })
                    .finally(() => setCatalogImporting(false));
                }} />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <PicklistViewTrigger
                    catalog={catalog}
                    boxes={boxes}
                    itemsByBox={itemsByBox}
                    factorMap={factorMap}
                  />
                  <button
                    className="btn sm"
                    disabled={!progressLoaded || catalogBusy || catalog.length === 0}
                    title="ดึงตำแหน่งล่าสุดจาก AninMasterLocation มาอัปเดต Picklist รอบปัจจุบัน (ไม่รีเซ็ตยอดที่แพ็คแล้ว)"
                    onClick={handleRefreshLocations}
                  >
                    {locationRefreshing ? '⏳ กำลังอัปเดต Location…' : '🔄 อัปเดต Location'}
                  </button>
                  <button
                    className="btn sm ghost"
                    style={{ color: 'var(--red)', borderColor: 'var(--red)' }}
                    disabled={catalogBusy || catalog.length === 0}
                    onClick={() => setShowClearPicklist(true)}
                  >
                    🧹 ล้าง Picklist
                  </button>
                  <button className="btn sm" style={{ minWidth: 240 }} disabled={catalogBusy} onClick={() => setShowZoneAssign(true)}>
                    📍 กำหนดโซน
                  </button>
                </div>
              </div>
              <AgentSyncPanel
                syncDoc={agentSyncDoc}
                pendingRequest={pendingAgentRequest}
                requesting={agentSyncRequesting}
                onRequestSync={handleRequestAgentSync}
                metas={{ r05106: barcodeMapMeta, r05105: costMapMeta, r14102: lotMapMeta }}
                counts={{
                  r05106: barcodeMapCount,
                  r05105: costMapCount,
                  r14102: lotMapCount,
                }}
                disabled={catalogBusy}
                disabledHint={locationRefreshing ? 'กำลังอัปเดต Location กรุณารอ' : catalogImporting ? 'กำลังบันทึก Picklist กรุณารอ' : ''}
                fallbackChildren={(
                  <>
                    <ImportBarcodeMap
                      matchCount={barcodeMapCount}
                      meta={barcodeMapMeta}
                      onImport={handleBarcodeMapImport}
                      locked={catalogBusy}
                      lockedHint={locationRefreshing ? 'กำลังอัปเดต Location กรุณารอ' : 'กำลังบันทึก Picklist กรุณารอ'}
                    />
                    <ImportCostMap
                      matchCount={costMapCount}
                      meta={costMapMeta}
                      onImport={handleCostMapImport}
                      locked={catalogBusy}
                      lockedHint={locationRefreshing ? 'กำลังอัปเดต Location กรุณารอ' : 'กำลังบันทึก Picklist กรุณารอ'}
                    />
                    <ImportLotMap
                      matchCount={lotMapCount}
                      meta={lotMapMeta}
                      onImport={handleLotMapImport}
                      factorMap={factorMap}
                      locked={!hasBarcodeMap || catalogBusy}
                      lockedHint={locationRefreshing ? 'กำลังอัปเดต Location กรุณารอ' : catalogImporting ? 'กำลังบันทึก Picklist กรุณารอ' : 'ต้องมีข้อมูล R05.106 (factorMap) ก่อนอัปโหลด LOT'}
                    />
                  </>
                )}
              />
            </div>
            <BoxList
              {...screenProps}
              catalogByPacker={catalogByPacker}
              catalogMeta={catalogMeta}
              scanProgress={scanProgress}
            />
          </>
        )}

        {(showAll || tab === 'scan') && (
          <>
            <div className="screen-label" style={{ marginTop: 40 }}>
              <span className="num">02</span>พนักงานแพ็คกิ้ง
              <span className="desc">— จัดสินค้าลงลัง</span>
            </div>

            {/* packer selector — above all variants */}
            <div style={{
              display: 'flex', alignItems: 'center', gap: 10,
              marginBottom: 16, flexWrap: 'wrap',
            }}>
              <span style={{ fontFamily: 'system-ui', fontSize: 15, color: 'var(--mute)' }}>
                พนักงานแพ็คกิ้ง:
              </span>
              {PACKERS.map(p => {
                const active = packer?.code === p.code;
                return (
                  <button
                    key={p.code}
                    onClick={() => setPacker(active ? null : p)}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 6,
                      padding: '6px 14px',
                      border: `2px solid ${active ? 'var(--accent)' : 'var(--line)'}`,
                      borderRadius: 999,
                      background: active ? 'var(--accent)' : 'white',
                      color: active ? 'white' : 'var(--ink)',
                      fontFamily: 'system-ui', fontSize: 15,
                      cursor: 'pointer',
                      boxShadow: active ? '2px 2px 0 var(--line)' : '1px 1px 0 var(--line)',
                      transition: 'all 0.12s',
                    }}
                  >
                    <span style={{ fontFamily: 'JetBrains Mono', fontSize: 11, opacity: 0.75 }}>{p.code}</span>
                    <span style={{ fontWeight: active ? 700 : 400 }}>{p.name}</span>
                  </button>
                );
              })}
              {packer && (
                <span style={{ fontFamily: 'system-ui', fontSize: 14, color: 'var(--mute)' }}>
                  · กำลังแพ็คโดย <b>{packer.name}</b>
                  {catalogByPacker[packer.code] && (
                    <span style={{ marginLeft: 6 }}>({catalogByPacker[packer.code].length} SKU)</span>
                  )}
                </span>
              )}
            </div>

            {packer ? (
              <PackScanC key={`${packer.code}-${catalogSig(catalogByPacker[packer.code] ?? [])}`} {...screenProps} catalog={catalogByPacker[packer.code] ?? []} onScanProgress={handleScanProgress} catalogMeta={catalogMeta} />
            ) : (
              <div style={{
                border: '2px dashed var(--line)', borderRadius: 14,
                padding: '60px 20px', textAlign: 'center',
                background: 'var(--paper-dark)',
              }}>
                <div style={{ fontSize: 48, marginBottom: 12 }}>👆</div>
                <div style={{ fontFamily: 'system-ui', fontSize: 28, fontWeight: 700, color: 'var(--ink)', marginBottom: 8 }}>
                  เลือกชื่อพนักงานก่อน
                </div>
                <div style={{ fontFamily: 'system-ui', fontSize: 16, color: 'var(--mute)' }}>
                  กดปุ่มชื่อพนักงานด้านบนเพื่อดูรายการสินค้าที่ต้องแพ็ค
                </div>
              </div>
            )}
          </>
        )}

        {(showAll || tab === 'closed') && (
          <>
            <div className="screen-label" style={{ marginTop: 40 }}>
              <span className="num">03</span> รายการส่งสินค้า
              <span className="desc">— ออกเลข POS + บาร์โค้ดปิดลัง พร้อมพิมพ์</span>
            </div>
            <BoxClosedLabel {...screenProps} />
          </>
        )}

        {(showAll || tab === 'qr') && (
          <>
            <div className="screen-label" style={{ marginTop: 40 }}>
              <span className="num">04</span> สินค้า / QR
              <span className="desc">— ค้นหา SKU, ชื่อสินค้า หรือ LOT จาก R14.102 แล้วพิมพ์ฉลาก 20×10 มม.</span>
            </div>
            <ProductQrPage
              products={qrProducts}
              meta={qrProductsMeta}
              loaded={qrProductsLoaded}
              loadError={qrProductsLoadError}
              setTab={setTab}
              showToast={showToast}
            />
          </>
        )}

        {(showAll || tab === 'lookup') && (
          <>
            <div className="screen-label" style={{ marginTop: 40 }}>
              <span className="num">05</span> สแกนบาร์โค้ดลัง → ดูรายการ
              <span className="desc">— ยืนยันสินค้าในลังโดยไม่ต้องเปิดลัง</span>
            </div>
            <LookupByBoxBarcode {...screenProps} />
          </>
        )}

{(showAll || tab === 'receive') && (
          <>
            <div className="screen-label" style={{ marginTop: 40 }}>
              <span className="num">06</span> รับสินค้าเข้าสาขา
              <span className="desc">— สาขาสแกนบาร์โค้ดลัง → ตรวจและยืนยันรับสินค้า</span>
            </div>
            <BranchReceive {...screenProps} branch={profile.role === 'branch' ? profile.code : null} />
          </>
        )}

        <div style={{ marginTop: 50, padding: 20, borderTop: '2px dashed var(--line)', fontFamily: 'system-ui', color: 'var(--mute)' }}>
          <b style={{ fontFamily: 'system-ui', fontSize: 20 }}>NOTED</b>
          <ul style={{ marginTop: 8 }}>
            <li>แสดงสถานะการดำเนินงานของพนักงานแพ็คกิ้งแต่ละคน</li>
            <li>รายการเบิกสินค้าดึงข้อมูลจากไฟล์ PickList_xxx โดยตรง</li>
            <li>รายการเบิกสินค้าจัดสรรให้พนักงานแพ็คกิ้งได้รับเท่าๆกัน</li>
            <li>ภายในหนึ่งลังจะแบ่งสินค้าแต่ละ SKU ตาม Dimension ไม่ให้เกินขนาดลัง</li>
            <li>Outbound ใส่เลขที่เอกสารก่อนถึงจะพิมพ์ใบปิดลัง + ส่งออกไฟล์ Text ได้</li>
            <li>ลังไหนสินค้าขาด/เสียหาย/ไม่ครบ ถ่ายรูปและอัปโหลดแจ้งคลังสินค้า</li>
            <li>สาขาสแกนสินค้าเข้าแบบ Blind Receiving</li>
          </ul>
        </div>
      </div>
      </div>

      {showZoneAssign && (
        <ZoneAssign
          catalog={catalog}
          packers={PACKERS}
          zoneAssignments={zoneAssignments}
          onSave={handleZoneAssign}
          onClose={() => setShowZoneAssign(false)}
        />
      )}
      {showClearPicklist && (
        <ClearPicklistDialog
          normalCount={catalog.filter(item => !isUrgentItem(item)).length}
          urgentCount={catalog.filter(isUrgentItem).length}
          clearing={catalogBusy}
          onClear={handleClearPicklist}
          onClose={() => { if (!catalogBusy) setShowClearPicklist(false); }}
        />
      )}
      <FirestoreStatusBanner alert={firestoreAlert} onDismiss={() => setFirestoreAlert(null)} />
      <Toast toasts={toasts} />
    </>
  );
}
