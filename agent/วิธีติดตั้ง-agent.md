# คู่มือติดตั้งและใช้งาน WH-Branch SQL Sync Agent (Windows)

> เอกสารนี้จัดทำตามแนวทางใน `agent-architecture.md` (ใช้บนเครื่อง Windows ใน LAN เครื่องเดียวกับ `anin_sale_support` โดยแยกโฟลเดอร์, แยก Task Scheduler, แยก named-pipe lock และไม่ใช้ `git pull` บนเครื่องหน้างาน)

---

## 1. สิ่งที่ต้องเตรียมก่อนติดตั้ง

1. **Node.js LTS** (เวอร์ชัน 20 หรือ 22 ขึ้นไป — ตรวจด้วย `node -v`)
2. **บัญชี Firebase Authentication เฉพาะของ Agent** (ไม่ต้องสร้าง Service Account JSON และไม่ต้องปลด GCP Org Policy):
   - สร้างบัญชี Email/Password ใน Firebase Console → **Authentication → Users** (UID ที่ผูกไว้ใน `firestore.rules`: `jn9ljbvVjXT81T2LX4DPGGnRf5m2`)
   - เก็บอีเมลและรหัสผ่านไว้ใส่เฉพาะในไฟล์ `agent/.env` บนเครื่อง Windows เท่านั้น (**ห้ามส่งผ่านแชต และห้าม commit ลง Git**)
3. **สิทธิ์ READ-ONLY บน ProMaxx MSSQL Server**:
   - รันสคริปต์ขั้นที่ 1–3 ใน [../docs/mssql-readonly-grants.md](../docs/mssql-readonly-grants.md) (ขั้นที่ 3 = ปิดสิทธิ์เขียนทุกทางด้วย `DENY`) แล้วรันชุดตรวจ A1–A3 / B1–B3 ให้ผ่านครบ
   - **ห้ามใช้บัญชี `sa`** และ **ห้ามทดสอบสิทธิ์ด้วยการลองเขียนข้อมูลจริง** (ให้ตรวจด้วย `fn_my_permissions`)
4. **Firestore Rules**:
   - นำกฎทั้งหมดจากไฟล์ `firestore.rules` ที่ root ของโปรเจ็กต์ไปวางใน Firebase Console → **Firestore Database → Rules** แล้วกด **Publish**

---

## 2. ขั้นตอนติดตั้งครั้งแรก (ทำตามลำดับ)

### ขั้นที่ 1: วางไฟล์ในโฟลเดอร์แยก
สร้างโฟลเดอร์ใหม่แยกจาก `anin_sale_support` เช่น `C:\wh-branch-agent\` แล้วคัดลอกไฟล์ทั้งหมดในโฟลเดอร์ `agent/` มาวาง:
- `package.json`
- `package-lock.json`
- `mssql-readonly.mjs`
- `sql-queries.mjs`
- `transforms.mjs`
- `firestore-writer.mjs`
- `wh-sync-agent.mjs`
- `run-wh-agent.bat`
- `.env.example`

### ขั้นที่ 2: ติดตั้ง Dependencies
เปิด Command Prompt / PowerShell ใน `C:\wh-branch-agent\`:
```bat
npm ci --omit=dev
```

### ขั้นที่ 3: ตั้งค่า `.env`
1. คัดลอก `.env.example` เป็น `.env`
2. แก้ค่าใน `.env` ให้ตรงกับเครื่อง:
   - `MSSQL_SERVER`, `MSSQL_INSTANCE` (หรือ `MSSQL_PORT`), `MSSQL_DATABASE`, `MSSQL_USER`, `MSSQL_PASSWORD`
   - `FIREBASE_AGENT_EMAIL` และ `FIREBASE_AGENT_PASSWORD` (บัญชีที่สร้างไว้ใน Firebase Authentication)
   - `FIREBASE_AGENT_UID=jn9ljbvVjXT81T2LX4DPGGnRf5m2` (ค่าเริ่มต้นตั้งไว้ให้แล้ว ใช้ตรวจกันใส่บัญชีผิด)
   - `R14_WAREHOUSE_NAME=Warehouse` *(ถ้ามีหลายสาขาที่มีชื่อคลังซ้ำว่า Warehouse ให้ตั้ง `R14_SYSBRANCHID=0`)*

### ขั้นที่ 4: ทดสอบทีละขั้น (ต้องผ่านทุกขั้นก่อนเปิด Task Scheduler)

1. **`--print-sql` (ไม่ต้องมี `.env`)** — นำ SQL ไปรันใน SSMS เทียบจำนวนแถวและค่ากับรายงาน R05.106 / R05.105 เดิม · R14.102 ส่งเป็นกลุ่มย่อย (LOT, EXP) ให้ Agent รวมยอดต่อ LOT แบบรายงาน **R01.119** จึงเทียบยอดต่อ LOT กับ R01.119 แทน (ดู `AGENTS.md` Agent Pitfalls ข้อ 7):
   ```bat
   node wh-sync-agent.mjs --print-sql
   ```
2. **`--dry-run` (อ่าน SQL อย่างเดียว ไม่เขียน Firestore)** — ตรวจว่าต่อ MSSQL ผ่าน อ่านครบ และจำนวน SKU/LOT สมเหตุสมผล:
   ```bat
   node wh-sync-agent.mjs --dry-run
   ```
3. **`--once` (ซิงค์จริง 1 รอบขึ้น Firestore)** — เสร็จแล้วเปิดหน้าเว็บ WH-Branch → แท็บ **รายการเบิกสินค้า** ตรวจว่าป้ายวันที่/จำนวนตรงและไม่ error:
   ```bat
   node wh-sync-agent.mjs --once
   ```
   *(ถ้าต้องการบังคับเขียนทับแม้ข้อมูลเหมือนเดิม ใช้ `node wh-sync-agent.mjs --once --force`)*

### ขั้นที่ 5: ตั้ง Task Scheduler บน Windows

1. เปิด **Task Scheduler** → **Create Task...**
2. แท็บ **General**:
   - Name: `WH-Branch SQL Sync Agent`
   - เลือก **Run whether user is logged on or not**
3. แท็บ **Triggers**:
   - **New...** → Begin the task: **At startup**
4. แท็บ **Actions**:
   - **New...** → Action: **Start a program**
   - Program/script: `C:\wh-branch-agent\run-wh-agent.bat`
   *(ไฟล์ `.bat` มี `cd /d "%~dp0"` ในตัวแล้ว ไม่ต้องตั้ง Start in)*
5. แท็บ **Settings** **(สำคัญมาก — ป้องกัน Agent ดับเองหลัง 3 วัน)**:
   - **ยกเลิกติ๊ก** `Stop the task if it runs longer than: 3 days`
   - ติ๊ก `If the task fails, restart every: 1 minute`
   - If the task is already running: **Do not start a new instance**
6. กด **OK** แล้วคลิกขวาที่ Task → **Run**
7. เปิดไฟล์ `C:\wh-branch-agent\wh-sync-agent.log` ยืนยันว่าเห็นข้อความ:
   `พร้อมรับคำขอจากหน้าเว็บแล้ว (Realtime + poll ทุก 60 วินาที · 0 SQL query จนกว่าจะมีคำขอ)`

---

## 3. ขั้นตอนอัปเดตเวอร์ชัน (ไม่ใช้ `git pull`)

1. หยุด Task `WH-Branch SQL Sync Agent` ใน Task Scheduler (และเช็คว่าไม่มีโปรเซส `node wh-sync-agent.mjs` ค้างอยู่)
2. ดาวน์โหลดไฟล์ที่เปลี่ยนมาวางทับให้ครบในรอบเดียวกัน **(ห้ามวางทับไฟล์ `.env` เด็ดขาด)**
3. ตรวจ SHA-256 ของไฟล์ที่ดาวน์โหลดเทียบกับค่าที่แจ้งในรอบอัปเดต:
   ```bat
   certutil -hashfile wh-sync-agent.mjs SHA256
   ```
4. ถ้ารอบนั้นมีแก้ `package.json` / `package-lock.json` ให้รัน `npm ci --omit=dev`
5. ทดสอบ `node wh-sync-agent.mjs --dry-run`
6. เปิด Task `WH-Branch SQL Sync Agent` กลับคืน และตรวจ log

---

## 4. การดู Log และแก้ปัญหาเบื้องต้น

- ไฟล์ log อยู่ที่ `C:\wh-branch-agent\wh-sync-agent.log` (หมุนไฟล์อัตโนมัติเป็น `.log.1` เมื่อเกิน 5 MB)
- **อาการ: หน้าเว็บขึ้นว่า "Agent ที่เครื่องคลังยังไม่ตอบสนอง"**
  1. ตรวจ Task Scheduler ว่า Task `WH-Branch SQL Sync Agent` มีสถานะ `Running` อยู่ไหม
  2. เปิดดูบรรทัดท้ายของ `wh-sync-agent.log` ว่าติด error อะไร (เช่น เน็ตหลุด, SQL Server หยุด, สิทธิ์ GRANT หาย)
  3. ระหว่างแก้ไข ข้อมูลจากการดึงครั้งล่าสุดยังอยู่ใน Firestore หน้าแพ็คใช้งานต่อได้ — **ไม่ใช้ 📂 อัปโหลดไฟล์สำรอง** (ผู้ใช้ตัดสินใจใช้ Agent 100% และปุ่ม LOT+EXP สำรองนับยอดซ้ำจนยอด LOT เกินจริงประมาณ 1.8 เท่า — ดู `AGENTS.md` Agent Pitfalls ข้อ 6)
- **อาการ: "ล็อกอินบัญชี Firebase ของ Agent ไม่สำเร็จ" หรือ `permission-denied` บน `config/agentSync`**
  1. ตรวจ `FIREBASE_AGENT_EMAIL` และ `FIREBASE_AGENT_PASSWORD` ใน `.env`
  2. ตรวจว่าได้ Publish ไฟล์ `firestore.rules` (ที่มี UID `jn9ljbvVjXT81T2LX4DPGGnRf5m2`) ใน Firebase Console แล้ว
- **อาการ: หน้าเว็บขึ้น "⚠ ส่งคำขอไม่ได้ — อาจอยู่ในช่วง cooldown 15 วินาที..."**
  - Firestore Rules ปฏิเสธคำขอที่ส่งถี่กว่า 15 วินาที (นับด้วยนาฬิกาเซิร์ฟเวอร์) — รอสักครู่แล้วกดใหม่ ถ้านาฬิกาเครื่องที่กดเดินเร็วกว่าจริงก็เจอได้บ้าง
- **อาการ: log ขึ้น "อ่าน config/agentSync ไม่สำเร็จ [realtime] ... — จะเปิด Realtime ใหม่ใน N วินาที"**
  - Agent เปิดการฟังคำขอใหม่เอง (รอห่างขึ้นเรื่อย ๆ สูงสุด 5 นาทีถ้ายังพัง) ไม่ต้องรีสตาร์ท
  - ถ้าขึ้นซ้ำต่อเนื่องเป็น `permission-denied` → ตรวจรหัสผ่าน/UID ตามหัวข้อด้านบน · ถ้าเป็น `resource-exhausted` → โควตา Firestore รายวันหมด รอรอบวันใหม่ (ข้อมูลเดิมใน Firestore ยังใช้งานได้)
- **อาการ: "พบ Agent (wh-branch-sync-agent) กำลังทำงานอยู่แล้ว"**
  - เป็นระบบ named-pipe lock กันเปิดซ้ำ ให้เช็ค Task Manager ว่ามี `node.exe` ที่รัน `wh-sync-agent.mjs` ค้างอยู่ก่อนเปิดใหม่
- **อาการ: "บัญชี SQL ไม่มีสิทธิ์อ่านตารางที่ต้องใช้"**
  - รันสคริปต์ตรวจสิทธิ์ใน [../docs/mssql-readonly-grants.md](../docs/mssql-readonly-grants.md) ใน SSMS (อาจเกิดจากการปรับ GRANT ของบัญชีร่วมกับโปรเจ็กต์อื่น)
