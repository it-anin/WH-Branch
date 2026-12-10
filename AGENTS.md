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

*(หมายเหตุ: Picklist ปกติ และ Picklist เบิกด่วน ยังคงอัปโหลดไฟล์ผ่าน `ImportCatalog.jsx` ตามเดิม และปุ่มอัปโหลดไฟล์ของ 3 รายงานเดิมยังถูกเก็บไว้ในส่วนพับ **📂 อัปโหลดไฟล์สำรอง** — แต่ผู้ใช้ตัดสินใจใช้ Agent 100% (9 ธ.ค. 2026) และปุ่ม LOT+EXP สำรองนับยอดซ้ำ ดู Agent Pitfalls ข้อ 6)*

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
   │    ล็อกอิน ProMaxx ด้วยบัญชีอ่านอย่างเดียว wh_readonly + ผ่านด่าน assertReadOnlySql() + allowlist SELECT 3 รายงาน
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
| `agent/wh-sync-agent.mjs` | ตัวรันหลัก (Daemon + CLI `--print-sql`, `--dry-run`, `--once`, `--force`, `--help`), `watchSyncRequests` (Realtime + poll 60s · listener พังแล้วเปิดใหม่เอง backoff 10 วิ→5 นาที · คำขอที่มาช่วง cooldown นัดเริ่มตอน cooldown หมด), single-flight queue, named-pipe lock, watchdog 180s, log rotation ทุก 200 บรรทัด (5MB) |
| `agent/mssql-readonly.mjs` | โหลด `.env` (process.env มาก่อน), สร้าง MSSQL config (`readOnlyIntent: true`), ด่านชั้นที่ 2 `assertReadOnlySql()` (ตรวจข้อความดิบที่ส่งจริง) และด่านชั้นที่ 3 allowlist ใน `runReadOnlyQuery` (ส่งได้เฉพาะ SQL ที่ลงทะเบียนใน `loadKnownReportSql()` ตรงทุกตัวอักษร) |
| `agent/sql-queries.mjs` | คำสั่ง `SELECT` ของ `R05.106`, `R05.105`, `R14.102` ที่ถอดและยืนยันจากไฟล์ `.REP` และ CSV จริง |
| `agent/transforms.mjs` | normalize ข้อความ/วันที่/เลข 0 นำหน้า, SHA-256 hash แบบเรียงคีย์, chunk splitting, `applyBarcodeMapToCatalog`, `computeCatalogByPacker`, `collectLotSettledBoxIds`, `publicErrorMessage` (ตัด IP/path/≤200 ตัวอักษร) |
| `agent/firestore-writer.mjs` | เชื่อมต่อ Firestore ด้วย Firebase Client SDK (`firebase ^12.12.1`) ล็อกอิน Email/Password + ตรวจ `FIREBASE_AGENT_UID` + adapter ครอบ `batch`/`runTransaction`/`onSnapshot`, เขียน sharded docs และอัปเดต `config/agentSync` |
| `agent/run-wh-agent.bat` | Launcher สำหรับ Windows Task Scheduler (`cd /d "%~dp0"`, วนลูปหน่วง 10 วิด้วย `ping -n 11 127.0.0.1 > nul`, **ต้องเป็น CRLF เสมอ**) |
| `agent/.gitattributes` | ตั้ง `*.bat -text whitespace=cr-at-eol` เพื่อให้ Git เก็บ byte CRLF ดิบและได้ SHA-256 ตรงเมื่อดาวน์โหลดจาก GitHub |
| `agent/package.json` & `package-lock.json` | dependency แยกของฝั่ง Agent (`firebase`, `mssql`) — **ไม่ถูก Vite bundle ขึ้น Vercel** |
| `agent/.env.example` | แม่แบบการตั้งค่า (ค่าเริ่มต้น `MSSQL_INSTANCE=SQLSERVER`, `MSSQL_DATABASE=MSMAXX`, `R14_WAREHOUSE_NAME=Warehouse`) |
| `agent/วิธีติดตั้ง-agent.md` | คู่มือติดตั้ง, อัปเดตเวอร์ชันด้วย SHA-256 (ไม่ใช้ `git pull`), ตั้ง Task Scheduler และแก้ปัญหา |
| `agent/tests/agent.test.mjs` | Unit tests, read-only guard + allowlist tests, `watchSyncRequests` tests (fake timers), mock Firestore tests, SQLite (`node:sqlite`) SQL logic tests |
| `docs/mssql-readonly-grants.md` | รายชื่อ 10 ตาราง ProMaxx, สคริปต์ `CREATE LOGIN`/`CREATE USER`/`GRANT SELECT` สำหรับ `wh_readonly`, ขั้นที่ 3 `DENY` เขียนทุกทาง (`db_denydatawriter`, `EXECUTE`/`ALTER ON SCHEMA::dbo`) และสคริปต์ตรวจ role + สิทธิ์เขียนทุก object ด้วย `fn_my_permissions` |
| `firestore.rules` | กฎ Firestore ล็อกสิทธิ์เขียนสถานะ `config/agentSync` ให้เฉพาะ Agent UID และบังคับ throttle 15s ฝั่งเว็บ (wildcard ยกเว้นการเขียนเอกสารนี้ไว้ ดูหัวข้อ 5) |
| `tests/firestore-rules.test.js` | เทส `firestore.rules` บน Firestore Emulator: ล็อก `config/agentSync`, ฟังก์ชันเขียนสถานะของ Agent ตัวจริง และ collection ของ flow แพ็ค → ส่งออก → รับสินค้า ยังเขียนได้ (`npm run test:emulator`) |
| `src/agentSyncHelpers.js` | Helper ฝั่งเว็บ: `shouldSubscribeToAgentSync`, cooldown 15s, ตรวจ Agent ไม่ตอบ 60s, derive สถานะรายชุด |
| `src/components/AgentSyncPanel.jsx` | UI แผงดึง SQL (ปุ่มรวม 3 ชุด + ปุ่มแยกรายชุด + แบนเนอร์เตือน/error + ส่วนพับ **📂 อัปโหลดไฟล์สำรอง**) |
| `tests/agent-sync.test.js` | เทส helper ฝั่งเว็บ + Cross-module parity tests เทียบ `agent/transforms.mjs` กับ `src/r14QrHelpers.js`, `src/warehouseHelpers.js` และ `src/units.js` |

---

## 4. รายละเอียด 3 ชุดข้อมูลจาก ProMaxx (`MSMAXX`)

| ชุดข้อมูล | ตาราง MSSQL ที่อ่าน | กฎสำคัญที่ต้องคงไว้ | เอกสาร Firestore ปลายทาง |
|---|---|---|---|
| **R05.106** | `ITEMS`, `ITEMBARCODE`, `ITEMUNIT`, `UNITNAME` | กรอง `ITEMID NOT IN ('DEPOSIT','DEPOSIT-NV')` และ `FShowOnReport = 1` · รักษาเลข `0` นำหน้า · `factorMap` และ `nameMap` แบบ first-wins · หลังเขียนแล้วรัน **Transaction** merge บาร์โค้ดเข้า `config/catalog` + `config/catalogByPacker` (คง `_meta` เดิม และไม่แตะ field ที่ `catalogSig` ใช้ → Android `PackScanC` ไม่ remount) | `config/barcodeMap`, `config/factorMap`, `config/nameMap`..`nameMap_N` (shard ≤700KB, max 5), อัปเดต `config/catalog` (ถ้ามี) |
| **R05.105** | `ITEMS`, `ITEMPRICELEVEL`, `ITEMUNIT`, `UNITNAME` | กรอง `LEVELNO = 4` (ราคาทุน) และอ่านจาก **`ITEMPRICELEVEL.FMLPRICE`** (ตรงกับ Col H ใน CSV จริง — ห้ามเปลี่ยนเป็น `PRICE` เพราะบาง SKU ค่า `PRICE = 0` แต่ `FMLPRICE` เป็นราคาทุนจริง) | `config/costMap` |
| **R14.102** | `TRANS`, `TRANDETAILITEM`, `VOUCHER`, `ITEMS`, `BRANCH`, `WAREHOUSE`, `ITEMUNIT`, `UNITNAME` | **นับยอดต่อ LOT แบบรายงาน R01.119** — SQL ส่งกลุ่มย่อย `(LOT สะกดตรงตัว, EXP)` กลุ่มละ 1 แถว ครบทุกกลุ่ม แล้ว `transformR14102Rows` รวมยอดต่อ LOT + เลือก EXP จากใบรับล่าสุดที่มี EXP (`.REP` พิมพ์ยอดคงเหลือของกลุ่มซ้ำทุกแถวใบรับ — ดู Agent Pitfalls ข้อ 6–7) · **ต้อง JOIN `WAREHOUSE` ด้วยคู่คีย์ `(SYSBRANCHID, SYSWAREHOUSEID)` เสมอ** (ทุกสาขามี `SYSWAREHOUSEID = 0`) · กรอง `WAREHOUSE.NAME = 'Warehouse'`, `FSTOCKMAIN <> 0`, `FPROCESS = 1`, `FCANCEL = 0`, `FAPPROVE = 1`, `FTaxInvoiceReplacement = 0`, `FVoidTaxInvoice = 0`, `FUSED = 1` · แปลงวันที่ใน SQL (`CONVERT` style 103/120) กัน timezone เลื่อน · ถ้ารันเดี่ยว `r14102` ตอนยังไม่มี `factorMap` จะดึง `r05106` ก่อนอัตโนมัติ · อ่าน `boxes/` สดจาก Firestore จด `settledBoxIds` (`textExported`/`exported`/`received`) ใส่ `config/lotMap._meta` กันหน้าแพ็คหักยอด LOT ซ้ำ | `config/lotMap`..`lotMap_N` (shard ≤700KB, max 10) + `config/qrProducts`..`qrProducts_N` (shard ≤700KB, max 10) ใน `WriteBatch` เดียวกัน |

---

## 5. การยืนยันตัวตน, สิทธิ์ และโควตา Firestore

- **ทำไมไม่ใช้ Firebase Admin Service Account JSON:** องค์กรเปิด GCP Organization Policy `iam.disableServiceAccountKeyCreation` (ห้ามสร้างไฟล์ private key) จึงใช้บัญชี **Firebase Authentication (Email/Password)** เฉพาะของ Agent แทน โดยเก็บอีเมล/รหัสผ่านไว้ใน `agent/.env` เท่านั้น
- **Agent UID ที่ผูกใน `firestore.rules`:** `jn9ljbvVjXT81T2LX4DPGGnRf5m2`
  - `config/agentSync`: `isAgent()` เขียนสถานะ/ผลลัพธ์ได้เต็มสิทธิ์ · เว็บ (Anonymous Auth) อ่านได้และเขียนได้เฉพาะ 4 ฟิลด์คำขอ (`requestId`, `target`, `requestedBy`, `refreshRequestedAt == request.time`) โดยมี cooldown 15 วินาทีที่ฝั่ง Firestore Rules · ห้าม client ลบเอกสารนี้ (`allow delete: if false`)
  - เอกสารอื่นยังคง `request.auth != null` เพื่อให้ระบบหลักและโหมด **📂 อัปโหลดไฟล์สำรอง** ทำงานได้ปกติ
  - Firestore อนุญาตถ้า `match` ใดข้อหนึ่งอนุญาต — wildcard `/{document=**}` จึงต้องยกเว้นการเขียน `config/agentSync` (ก่อน ธ.ค. 2026 ไม่ได้ยกเว้น กฎเฉพาะด้านบนทั้งหมดไม่มีผล) · กฎ `match` เฉพาะเอกสารใหม่ทุกข้อต้องยกเว้นใน wildcard แบบเดียวกัน
  - แก้ `firestore.rules` แล้วรัน `npm run test:emulator` และ **Publish ใน Firebase Console เอง** (`firebase.json` ไม่มีส่วน deploy rules)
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

# เทสที่ต้องใช้ Firestore Emulator รวม firestore.rules (ข้ามอัตโนมัติถ้าไม่ได้ตั้ง FIRESTORE_EMULATOR_HOST)
# เปิด emulator ก่อน เช่น java -jar cloud-firestore-emulator.jar --host=127.0.0.1 --port=8080
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm run test:emulator

# ตรวจคำสั่ง SQL โดยไม่ต้องมี .env
node agent/wh-sync-agent.mjs --print-sql

# ตรวจ whitespace / CRLF ก่อน commit
git diff --check
```

---

## 7. ข้อควรระวังเฉพาะของระบบ Agent (Agent Pitfalls)

1. **ห้ามเปลี่ยน `agent/run-wh-agent.bat` เป็น LF หรือใช้คำสั่ง `timeout`** — Task Scheduler ที่ไม่มีหน้าจอจะทำให้ `timeout` ล้มทันทีแล้ววนลูปรัว ต้องใช้ `ping -n 11 127.0.0.1 > nul` และคง CRLF ผ่าน `agent/.gitattributes`
2. **ห้ามตัดคำสั่ง `SELECT` ไปขึ้นต้นด้วย `WITH` (CTE) ใน `sql-queries.mjs`** — ด่าน `assertReadOnlySql()` บังคับให้คำสั่ง SQL ขึ้นต้นด้วย `SELECT` เท่านั้น (ให้ใช้ derived table `SELECT ... FROM (...) S` แทน)
   - **เพิ่มรายงานใหม่ หรือ builder ที่ได้ข้อความ SQL หลายแบบ → ลงทะเบียนทุกแบบใน `loadKnownReportSql()`** (`mssql-readonly.mjs`) ไม่งั้น `runReadOnlyQuery` ปฏิเสธก่อนถึง SQL Server · ค่าที่มาจาก `.env` ส่งเป็นพารามิเตอร์ (`@warehouseName`, `@sysBranchId`) เสมอ — allowlist เทียบทุกตัวอักษร ถ้าฝังค่าลงข้อความ SQL จะถูกบล็อกบนเครื่องจริง (มีเทสครอบทุกค่าตั้ง `R14_*`)
3. **อย่าลืม `fb.close()` (`terminate` + `signOut` + `deleteApp`)** ในโหมด `--once` และตอน shutdown — ไม่งั้น Node.js จะค้างไม่ยอมจบโปรเซสเพราะ socket ของ Firebase Client SDK ยังเปิดอยู่
4. **ถ้ามีการแก้สิทธิ์บัญชี MSSQL ที่แชร์กับโปรเจ็กต์อื่น** — รันชุดตรวจใน [docs/mssql-readonly-grants.md](docs/mssql-readonly-grants.md) ให้ครบ (A1–A3 ด้วย `sa`, B1–B3 ล็อกอินด้วย `wh_readonly`): ต้องได้ `SELECT` ครบ 10 ตาราง และไม่มีสิทธิ์เขียน object ใดเลย (ห้ามทดสอบด้วยการลองเขียนจริง)
5. **ถ้าเปลี่ยน logic ใน `src/r14QrHelpers.js`, `src/warehouseHelpers.js` หรือ `src/components/Import*.jsx`** — ต้องอัปเดต `agent/transforms.mjs` ให้ตรงกันและรัน `tests/agent-sync.test.js` เพื่อยืนยัน parity ทุกครั้ง — parity อยู่ที่ขั้น transform และครอบเฉพาะแถวรูปแบบไฟล์ R14.102.CSV (บรรทัดใบรับที่มี EXP, ไม่มีตัวสะกดซ้อน): ไฟล์มีแถวซ้ำ (ข้อ 6) และ Agent ตั้งใจคิดต่างจากปุ่มไฟล์สำรองตามข้อ 7 (รวมตัวพิมพ์เล็ก/ใหญ่ · เลือก EXP ด้วย `TRANDATE` เต็มเวลาแทน `CF_TRANDATE` · ข้ามทั้งแถวเมื่ออ่านจำนวนไม่ได้)
6. **R14.102: SQL ต้องออกกลุ่ม `(SKU, LOT สะกดตรงตัว, EXP)` ละ 1 แถวเสมอ ห้ามแก้เป็นรายแถวใบรับหรือบวกทุกแถวแบบไฟล์** — รายงาน `R14.102.REP` ออก 1 แถวต่อ 1 บรรทัดใบรับเข้า แต่ `CF_QUANTITY` คือ*ยอดคงเหลือของทั้งกลุ่ม*ที่พิมพ์ซ้ำทุกแถว ไม่ใช่จำนวนรายใบ (ไฟล์จริง 9 ธ.ค. 2026: 6,126 จาก 6,129 กลุ่มที่มีหลายแถวเลขเท่ากันทุกแถว · นับกลุ่มละครั้งตรงกับ Agent 18/18 LOT)
   - **ปุ่ม 📂 อัปโหลดไฟล์สำรอง LOT+EXP ยังบวกทุกแถว** (`parseLotRows` / `buildQrProducts` ใน `src/r14QrHelpers.js`) = นับซ้ำตามจำนวนใบรับ — ไฟล์เดียวกันเกิน 561,168 ชิ้นใน 4,724 LOT (≈1.8 เท่า) เช่น 300282 NOLOT 5 แถว × 2,444 = 12,220 · ผู้ใช้ตัดสินใจใช้ Agent 100% แทนการแก้ปุ่ม (9 ธ.ค. 2026) → แนะนำ Agent เสมอ ถ้าจะกลับมาใช้ปุ่มนี้ต้องแก้ให้นับกลุ่มละครั้งก่อน
   - ยอด LOT บนหน้าแพ็คที่ลดลงหลังเปลี่ยนจากไฟล์มาใช้ Agent คือยอดที่ถูกแล้ว
7. **R14.102 นับยอดต่อ LOT แบบรายงาน R01.119 ไม่ใช่ต่อ (LOT, EXP)** (ผู้ใช้ยืนยัน "ทาง 1" 10 ธ.ค. 2026) — ProMaxx หักสต็อกต่อ LOT โดยไม่ดู EXP (`R01.119.REP` ไม่กรองและไม่แยกกลุ่มตาม EXP) และ collation ของฐานข้อมูลไม่สนตัวพิมพ์ · SQL เดิมแยกกลุ่มตาม EXP + ตัดบรรทัดไม่มี EXP + ตัดกลุ่มที่มีแต่ใบจ่าย → ใบจ่ายที่คีย์ EXP ว่างหรือไม่ตรงใบรับ (เช่น ปี 9456) ไม่ไปหักกลุ่มรับเข้า LOT ที่ของหมดแล้วจึงค้างบนหน้าแพ็ค/QR (9 ธ.ค. 2026: เกิน 450 LOT รวม 11,997 ชิ้น) และ LOT ที่ของยังอยู่กลับหาย (800412 ขึ้น −33 ทั้งที่ของจริง 27)
   - **กฎ 4 ข้อ (`transformR14102Rows`):** (1) ยอด = ผลรวมทุกกลุ่มของ LOT รวมบรรทัดไม่มี EXP และกลุ่มที่มีแต่ใบจ่าย · ตัวสะกดต่างกันแค่ตัวพิมพ์เล็ก/ใหญ่ = LOT เดียวกัน (2) ขึ้นเฉพาะ LOT ที่ยอด > 0 และมีใบรับที่ระบุ EXP อย่างน้อย 1 บรรทัด (SOP รับสินค้าปี 2024 — LOT ก่อน SOP ที่ไม่เคยรับแบบมี EXP ไม่ขึ้น) (3) EXP = EXP ของใบรับล่าสุดที่ระบุ EXP ตาม `TRANDATE` เต็มเวลา (เวลาเท่ากันหลายค่า → หน้าแพ็คใช้ EXP ไกลสุด หน้า QR ขึ้น `exp_conflict`) · บรรทัดไม่มี EXP และกลุ่มที่มีแต่ใบจ่ายใช้หักยอดอย่างเดียว ไม่ทำให้หน้า QR ขึ้น `invalid_trandate` (4) ตัวสะกด = ของใบรับแรกสุด (เวลาเท่ากัน → รหัสอักขระน้อยสุด) ใช้ตัวเดียวกันทั้ง `lotMap` และ `qrProducts`
   - **ผลตรวจข้อมูลจริงก่อนแก้ (ตรวจ 11 ใน SSMS):** 800412 = 27 ตรงของจริง · 700129 รวม LOT ที่ขึ้น 13,358 = ยอดต่อ LOT ของ ProMaxx · 300282 NOLOT 2,444 → 481
   - **SQL ต้องส่งครบทุกกลุ่ม** — คง `WHERE` ไว้แค่ `RTRIM(D.LOTNO) <> ''` (ไม่มี `D.EXPIREDATE IS NOT NULL` และไม่มี `HAVING`) เพราะกลุ่มยอด 0 ยังใช้ตัดสินข้อ 2–4 · จับกลุ่มด้วย `CONVERT(varbinary(200), RTRIM(D.LOTNO))` ให้ตัวสะกดแยกแถว (จับด้วยข้อความ SQL Server จะคืนตัวสะกดแบบไหนก็ได้) แล้วรวมตัวพิมพ์ใน JS ด้วย `lot.toUpperCase()` · แถวจาก SQL จึงมากขึ้นราว 2–3 เท่า (`--dry-run` ขึ้นจำนวนแถวมากขึ้นเป็นเรื่องปกติ)
   - **สิ่งที่วิธีนี้แก้ไม่ได้ ต้องปรับยอดใน ProMaxx:** ใบจ่ายที่ไม่ใส่ LOT และ LOT พิมพ์ผิด (เช่น 700129 D382/D384) · LOT ที่ ProMaxx เหลือ 0 แต่ของจริงยังอยู่ (700129 LOT 133772) จะหายจากหน้าแพ็คจนกว่าจะปรับยอด ระหว่างนั้นพนักงานกรอก LOT เองได้
   - **ป้าย QR ที่พิมพ์ก่อนเปลี่ยน:** หน้าแพ็คเทียบ LOT แบบตรงตัวพิมพ์และ EXP ตรงตัว (`validatePackingLotQr` ใน `src/warehouseHelpers.js`) → LOT ที่สะกดหลายแบบหรือ EXP เปลี่ยนตามข้อ 3–4 อาจสแกนป้ายเก่าแล้วขึ้น "⚠ LOT ใน QR ไม่ตรงกับ SKU นี้" หรือ EXP ไม่ตรง ให้พิมพ์ป้ายใหม่ · การเปลี่ยนให้เทียบแบบไม่สนตัวพิมพ์กระทบ flow หน้าแพ็ค ต้องได้คำยืนยันจากผู้ใช้ก่อน
