# WH-Branch — AGENTS.md

> เอกสารอ้างอิงโครงสร้างสำหรับ AI Agents และผู้พัฒนาในโปรเจ็กต์ `it-anin/WH-Branch`
> อ่านคู่กับ [CLAUDE.md](CLAUDE.md) (ภาพรวมระบบ WMS, state, Box Status Flow, Known Pitfalls) และ skill ใน `.claude/skills/`

---

## 1. กฎสำคัญของโปรเจ็กต์ (ต้องปฏิบัติตามทุกครั้ง)

1. **🔒 ห้ามแตะ Flow หลักโดยไม่แจ้งผู้ใช้ก่อน:** `PackScanC` (แพ็ค) → `BoxClosedLabel` (ส่งออก/อนุมัติ) → `BranchReceive` (สาขารับสินค้าแบบ Blind Receiving) ถือว่าเสถียรและใช้งานจริงแล้ว
2. **ห้ามเดาชื่อตาราง / คอลัมน์ / กฎธุรกิจของ ProMaxx MSSQL** — ต้องยืนยันจากไฟล์รายงาน `.REP` หรือ SSMS เสมอ
3. **ระบบต้นทาง ProMaxx (`MSMAXX`) เป็นแบบอ่านอย่างเดียว (READ-ONLY) เท่านั้น** — ห้าม `INSERT` / `UPDATE` / `DELETE` / `DDL` / สร้าง Trigger หรือแก้ schema ต้นทางเด็ดขาด
4. **ห้าม commit ค่าลับลง Git** — `.env`, รหัสผ่าน MSSQL/Firebase และ log (`*.log`) อยู่ใน `.gitignore` เสมอ และห้ามใส่ prefix `VITE_` กับค่าลับใด ๆ
5. **รักษาโควตา Firestore (Free Tier 50,000 reads/day):** ดู [FIRESTORE_QUOTA_OPTIMIZATION.md](FIRESTORE_QUOTA_OPTIMIZATION.md) — ทุก listener ใหม่ต้องจำกัด scope เฉพาะ role/tab ที่ใช้จริง และหลีกเลี่ยงการเขียนเอกสารที่ broadcast ไปยัง Android PDA โดยไม่จำเป็น

---

## 2. โครงสร้างระบบ SQL Sync Agent (`agent/`)

ระบบ Agent ทำหน้าที่เป็นสะพานแบบ **ต่อออกทางเดียว (outbound-only)** รันค้างบนเครื่อง Windows ใน LAN (เครื่องเดียวกับ `anin_sale_support`) เพื่อดึงข้อมูล 3 รายงานจาก ProMaxx MSSQL (`MSMAXX`) ขึ้น Firebase Firestore (`warehousetobranch`, `asia-southeast3`) แทนการ export/upload ไฟล์ Excel/CSV ด้วยมือในแท็บ **รายการเบิกสินค้า**

*(หมายเหตุ: Picklist ปกติ และ Picklist เบิกด่วน ยังคงอัปโหลดไฟล์ผ่าน `ImportCatalog.jsx` ตามเดิม และปุ่มอัปโหลดไฟล์ของ 3 รายงานเดิมยังถูกเก็บไว้ในส่วนพับ **📂 อัปโหลดไฟล์สำรอง** เผื่อเครื่อง Agent หรือ LAN ขัดข้อง)*

### แผนผังการทำงาน

```text
[Desktop คลัง · แท็บ รายการเบิกสินค้า]
   │ 1. กดปุ่มดึงข้อมูล (On-demand เท่านั้น · 0 query เมื่อไม่มีคนกด)
   │    เขียนคำขอ (requestId, target, requestedBy, refreshRequestedAt) ลง config/agentSync
   │    (บังคับ cooldown 15 วินาทีทั้งฝั่ง UI + Firestore Rules + Agent)
   ▼
[Firebase Firestore: config/agentSync]
   │ 2. Agent ฟัง onSnapshot (Realtime) + fallback poll ทุก 60 วินาที (0 idle writes/วัน)
   ▼
[Windows LAN PC: C:\Users\AninMainPC\Automation\anin-wh-agent\wh-sync-agent.mjs]
   │ 3. รันแบบ single-flight queue (Named Pipe Lock: \\.\pipe\wh-branch-sync-agent)
   │    ล็อกอิน ProMaxx ด้วยบัญชีอ่านอย่างเดียว wh_readonly + ผ่านด่าน assertReadOnlySql()
   ▼
[ProMaxx MSSQL: BIGYAMAINPC\SQLSERVER · DB: MSMAXX]
   │ 4. SELECT (R05.106 → R05.105 → R14.102) → Normalize → คำนวณ SHA-256 hash
   ▼
[Agent เทียบ hash กับ _meta.sourceHash บนเอกสารปลายทางจริง]
   ├─ เหมือนเดิม → อัปเดตเฉพาะ config/agentSync (ข้ามการเขียน sharded docs · 0 fan-out reads ไป PDA)
   └─ เปลี่ยนแปลง → เขียนเอกสารปลายทาง + อัปเดต config/agentSync (เวลาใช้ serverTimestamp ของ DB)
   ▼
[Web / Android PDA / หน้า QR] อ่าน config/* ผ่าน onSnapshot เดิมทันที
```

---

## 3. แผนผังไฟล์ที่เกี่ยวข้องกับ Agent

| ตำแหน่งไฟล์ | หน้าที่ |
|---|---|
| `agent/wh-sync-agent.mjs` | ตัวรันหลัก (Daemon + CLI `--print-sql`, `--dry-run`, `--once`, `--force`, `--help`), single-flight queue, named-pipe lock, watchdog 300s (ขยายอัตโนมัติระหว่างดึง SQL), log rotation ทุก 200 บรรทัด (5MB) |
| `agent/mssql-readonly.mjs` | โหลด `.env` (process.env มาก่อน), สร้าง MSSQL config (`readOnlyIntent: true`, query timeout 300s / connect 60s / pool acquire 75s + retry ชั่วคราว) และด่านชั้นที่ 2 `assertReadOnlySql()` |
| `agent/sql-queries.mjs` | คำสั่ง `SELECT` ของ `R05.106`, `R05.105`, `R14.102` ที่ถอดและยืนยันจากไฟล์ `.REP` และ CSV จริง |
| `agent/transforms.mjs` | normalize ข้อความ/วันที่/เลข 0 นำหน้า, SHA-256 hash แบบเรียงคีย์, chunk splitting, `applyBarcodeMapToCatalog`, `computeCatalogByPacker`, `collectLotSettledBoxIds`, `publicErrorMessage` (ตัด IP/path/≤200 ตัวอักษร) |
| `agent/firestore-writer.mjs` | เชื่อมต่อ Firestore ด้วย Firebase Client SDK (`firebase ^12.12.1`) ล็อกอิน Email/Password + ตรวจ `FIREBASE_AGENT_UID` + adapter ครอบ `batch`/`runTransaction`/`onSnapshot`, เขียน sharded docs และอัปเดต `config/agentSync` |
| `agent/run-wh-agent.bat` | Launcher สำหรับ Windows Task Scheduler (`cd /d "%~dp0"`, วนลูปหน่วง 10 วิด้วย `ping -n 11 127.0.0.1 > nul`, **ต้องเป็น CRLF เสมอ**) |
| `agent/.gitattributes` | ตั้ง `*.bat -text whitespace=cr-at-eol` เพื่อให้ Git เก็บ byte CRLF ดิบและได้ SHA-256 ตรงเมื่อดาวน์โหลดจาก GitHub |
| `agent/package.json` & `package-lock.json` | dependency แยกของฝั่ง Agent (`firebase`, `mssql`) — **ไม่ถูก Vite bundle ขึ้น Vercel** |
| `agent/.env.example` | แม่แบบการตั้งค่า (ค่าเริ่มต้น `MSSQL_INSTANCE=SQLSERVER`, `MSSQL_DATABASE=MSMAXX`, `R14_WAREHOUSE_NAME=Warehouse`, timeout/retry รองรับ 4G) |
| `agent/วิธีติดตั้ง-agent.md` | คู่มือติดตั้ง, อัปเดตเวอร์ชันด้วย SHA-256 (ไม่ใช้ `git pull`), ตั้ง Task Scheduler และแก้ปัญหา |
| `agent/tests/agent.test.mjs` | Unit tests, read-only guard tests, mock Firestore tests, SQLite (`node:sqlite`) SQL logic tests |
| `docs/mssql-readonly-grants.md` | รายชื่อ 10 ตาราง ProMaxx, สคริปต์ `CREATE LOGIN`/`CREATE USER`/`GRANT SELECT` สำหรับ `wh_readonly` และสคริปต์ตรวจด้วย `fn_my_permissions` |
| `firestore.rules` | กฎ Firestore ล็อกสิทธิ์เขียนสถานะ `config/agentSync` ให้เฉพาะ Agent UID และบังคับ throttle 15s ฝั่งเว็บ |
| `src/agentSyncHelpers.js` | Helper ฝั่งเว็บ: `shouldSubscribeToAgentSync`, cooldown 15s, ตรวจ Agent ไม่ตอบ 120s, derive สถานะรายชุด |
| `src/components/AgentSyncPanel.jsx` | UI แผงดึง SQL (ปุ่มรวม 3 ชุด + ปุ่มแยกรายชุด + แบนเนอร์เตือน/error + ส่วนพับ **📂 อัปโหลดไฟล์สำรอง**) |
| `tests/agent-sync.test.js` | เทส helper ฝั่งเว็บ + Cross-module parity tests เทียบ `agent/transforms.mjs` กับ `src/r14QrHelpers.js`, `src/warehouseHelpers.js` และ `src/units.js` |

---

## 4. รายละเอียด 3 ชุดข้อมูลจาก ProMaxx (`MSMAXX`)

| ชุดข้อมูล | ตาราง MSSQL ที่อ่าน | กฎสำคัญที่ต้องคงไว้ | เอกสาร Firestore ปลายทาง |
|---|---|---|---|
| **R05.106** | `ITEMS`, `ITEMBARCODE`, `ITEMUNIT`, `UNITNAME` | กรอง `ITEMID NOT IN ('DEPOSIT','DEPOSIT-NV')` และ `FShowOnReport = 1` · รักษาเลข `0` นำหน้า · `factorMap` และ `nameMap` แบบ first-wins · หลังเขียนแล้วรัน **Transaction** merge บาร์โค้ดเข้า `config/catalog` + `config/catalogByPacker` (คง `_meta` เดิม และไม่แตะ field ที่ `catalogSig` ใช้ → Android `PackScanC` ไม่ remount) | `config/barcodeMap`, `config/factorMap`, `config/nameMap`..`nameMap_N` (shard ≤700KB, max 5), อัปเดต `config/catalog` (ถ้ามี) |
| **R05.105** | `ITEMS`, `ITEMPRICELEVEL`, `ITEMUNIT`, `UNITNAME` | กรอง `LEVELNO = 4` (ราคาทุน) และอ่านจาก **`ITEMPRICELEVEL.FMLPRICE`** (ตรงกับ Col H ใน CSV จริง — ห้ามเปลี่ยนเป็น `PRICE` เพราะบาง SKU ค่า `PRICE = 0` แต่ `FMLPRICE` เป็นราคาทุนจริง) | `config/costMap` |
| **R14.102** | `TRANS`, `TRANDETAILITEM`, `VOUCHER`, `ITEMS`, `BRANCH`, `WAREHOUSE`, `ITEMUNIT`, `UNITNAME` | ยุบเป็น `GROUP BY (SYSBRANCHID, SYSWAREHOUSEID, SYSITEMID, LOTNO, EXPIREDATE)` รอบเดียว · **ต้อง JOIN `WAREHOUSE` ด้วยคู่คีย์ `(SYSBRANCHID, SYSWAREHOUSEID)` เสมอ** (ทุกสาขามี `SYSWAREHOUSEID = 0`) · กรอง `WAREHOUSE.NAME = 'Warehouse'`, `FSTOCKMAIN <> 0`, `FPROCESS = 1`, `FCANCEL = 0`, `FAPPROVE = 1`, `FTaxInvoiceReplacement = 0`, `FVoidTaxInvoice = 0`, `FUSED = 1` · แปลงวันที่ใน SQL (`CONVERT` style 103/120) กัน timezone เลื่อน · ถ้ารันเดี่ยว `r14102` ตอนยังไม่มี `factorMap` จะดึง `r05106` ก่อนอัตโนมัติ · อ่าน `boxes/` สดจาก Firestore จด `settledBoxIds` (`textExported`/`exported`/`received`) ใส่ `config/lotMap._meta` กันหน้าแพ็คหักยอด LOT ซ้ำ | `config/lotMap`..`lotMap_N` (shard ≤700KB, max 10) + `config/qrProducts`..`qrProducts_N` (shard ≤700KB, max 10) ใน `WriteBatch` เดียวกัน |

---

## 5. การยืนยันตัวตน, สิทธิ์ และโควตา Firestore

- **ทำไมไม่ใช้ Firebase Admin Service Account JSON:** องค์กรเปิด GCP Organization Policy `iam.disableServiceAccountKeyCreation` (ห้ามสร้างไฟล์ private key) จึงใช้บัญชี **Firebase Authentication (Email/Password)** เฉพาะของ Agent แทน โดยเก็บอีเมล/รหัสผ่านไว้ใน `agent/.env` เท่านั้น
- **Agent UID ที่ผูกใน `firestore.rules`:** `jn9ljbvVjXT81T2LX4DPGGnRf5m2`
  - `config/agentSync`: `isAgent()` เขียนสถานะ/ผลลัพธ์ได้เต็มสิทธิ์ · เว็บ (Anonymous Auth) อ่านได้และเขียนได้เฉพาะ 4 ฟิลด์คำขอ (`requestId`, `target`, `requestedBy`, `refreshRequestedAt == request.time`) โดยมี cooldown 15 วินาทีที่ฝั่ง Firestore Rules · ห้าม client ลบเอกสารนี้ (`allow delete: if false`)
  - เอกสารอื่นยังคง `request.auth != null` เพื่อให้ระบบหลักและโหมด **📂 อัปโหลดไฟล์สำรอง** ทำงานได้ปกติ
- **การประหยัดโควตา Firestore:**
  - ฝั่งเว็บ subscribe `config/agentSync` เฉพาะเมื่อ `shouldSubscribeToAgentSync()` เป็นจริง (**Desktop + `role === 'warehouse'` + `tab === 'list'`** เท่านั้น — PDA และสาขาไม่ subscribe)
  - ฝั่ง Agent ไม่มี heartbeat write (0 idle writes/วัน) ใช้ `onSnapshot` เป็นหลัก + fallback `getDoc` ทุก 60 วินาที (~1,440 reads/วัน)
  - เทียบ `sourceHash` จาก `_meta.sourceHash` บนเอกสารปลายทางจริง (`barcodeMap`, `costMap`, `lotMap`) — ถ้ามีการกด `clearFirestore` หรือใช้อัปโหลดไฟล์สำรองด้วยมือ `_meta.sourceHash` จะหายไป รอบ SQL ถัดไปจึงเขียนข้อมูลใหม่เสมอไม่หลงเข้าใจว่าเหมือนเดิม

---

## 6. การติดตั้ง อัปเดต และคำสั่งทดสอบ

### เครื่องหน้างาน (Windows LAN)
- โฟลเดอร์ติดตั้งจริง: `C:\Users\AninMainPC\Automation\anin-wh-agent\`
- รันผ่าน Windows Task Scheduler → `run-wh-agent.bat` (**ต้องยกเลิกติ๊ก** *"Stop the task if it runs longer than 3 days"*)
- **ไม่ใช้ `git pull` บนเครื่องหน้างาน:** อัปเดตด้วยการหยุด Task → ดาวน์โหลดไฟล์ที่เปลี่ยนมาวางทับ (ห้ามทับ `.env`) → ตรวจ SHA-256 ด้วย `certutil -hashfile` / `Get-FileHash` → รัน `npm ci --omit=dev` (ถ้า `package*.json` เปลี่ยน) → `node wh-sync-agent.mjs --dry-run` → เปิด Task กลับคืน

### คำสั่งทดสอบสำหรับนักพัฒนา
```bash
# รันเทสทั้งหมดของโปรเจ็กต์ (รวม frontend agentSync helpers, parity tests และ agent tests)
npm test

# รันเฉพาะเทสฝั่ง Agent (แบบ standalone)
npm --prefix agent test

# ทดสอบ build ฝั่งเว็บ (ยืนยันว่า agent/ ไม่ถูก bundle)
npm run build

# ตรวจคำสั่ง SQL โดยไม่ต้องมี .env
node agent/wh-sync-agent.mjs --print-sql

# ตรวจ whitespace / CRLF ก่อน commit
git diff --check
```

---

## 7. ข้อควรระวังเฉพาะของระบบ Agent (Agent Pitfalls)

1. **ห้ามเปลี่ยน `agent/run-wh-agent.bat` เป็น LF หรือใช้คำสั่ง `timeout`** — Task Scheduler ที่ไม่มีหน้าจอจะทำให้ `timeout` ล้มทันทีแล้ววนลูปรัว ต้องใช้ `ping -n 11 127.0.0.1 > nul` และคง CRLF ผ่าน `agent/.gitattributes`
2. **ห้ามตัดคำสั่ง `SELECT` ไปขึ้นต้นด้วย `WITH` (CTE) ใน `sql-queries.mjs`** — ด่าน `assertReadOnlySql()` บังคับให้คำสั่ง SQL ขึ้นต้นด้วย `SELECT` เท่านั้น (ให้ใช้ derived table `SELECT ... FROM (...) S` แทน)
3. **อย่าลืม `fb.close()` (`terminate` + `signOut` + `deleteApp`)** ในโหมด `--once` และตอน shutdown — ไม่งั้น Node.js จะค้างไม่ยอมจบโปรเซสเพราะ socket ของ Firebase Client SDK ยังเปิดอยู่
4. **ถ้ามีการแก้สิทธิ์บัญชี MSSQL ที่แชร์กับโปรเจ็กต์อื่น** — ตรวจสิทธิ์ 10 ตารางด้วย `fn_my_permissions` ใน [docs/mssql-readonly-grants.md](docs/mssql-readonly-grants.md) เสมอ (ห้ามทดสอบด้วยการลองเขียนจริง)
5. **ถ้าเปลี่ยน logic ใน `src/r14QrHelpers.js`, `src/warehouseHelpers.js` หรือ `src/components/Import*.jsx`** — ต้องอัปเดต `agent/transforms.mjs` ให้ตรงกันและรัน `tests/agent-sync.test.js` เพื่อยืนยัน parity ทุกครั้ง
