# คู่มือติดตั้งและใช้งาน WH-Branch SQL Sync Agent (Windows)

> เอกสารนี้จัดทำตามแนวทางใน `agent-architecture.md` (ใช้บนเครื่อง Windows ใน LAN เครื่องเดียวกับ `anin_sale_support` โดยแยกโฟลเดอร์, แยก Task Scheduler, แยก named-pipe lock และไม่ใช้ `git pull` บนเครื่องหน้างาน)

---

## 1. สิ่งที่ต้องเตรียมก่อนติดตั้ง

1. **Node.js LTS** (เวอร์ชัน 20 หรือ 22 ขึ้นไป — ตรวจด้วย `node -v`)
2. **บัญชี Firebase Authentication เฉพาะของ Agent** (ไม่ต้องสร้าง Service Account JSON และไม่ต้องปลด GCP Org Policy):
   - สร้างบัญชี Email/Password ใน Firebase Console → **Authentication → Users** (UID ที่ผูกไว้ใน `firestore.rules`: `jn9ljbvVjXT81T2LX4DPGGnRf5m2`)
   - เก็บอีเมลและรหัสผ่านไว้ใส่เฉพาะในไฟล์ `agent/.env` บนเครื่อง Windows เท่านั้น (**ห้ามส่งผ่านแชต และห้าม commit ลง Git**)
3. **สิทธิ์ READ-ONLY บน ProMaxx MSSQL Server**:
   - ดูรายชื่อตารางทั้ง 10 ตารางและสคริปต์ตรวจสิทธิ์ใน [../docs/mssql-readonly-grants.md](../docs/mssql-readonly-grants.md)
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

1. **`--print-sql` (ไม่ต้องมี `.env`)** — นำ SQL ไปรันใน SSMS เทียบจำนวนแถวและค่ากับรายงาน R05.106 / R05.105 / R14.102 เดิม:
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
  3. ระหว่างแก้ไข พนักงานคลังสามารถกดเปิด **📂 อัปโหลดไฟล์สำรอง** ในหน้าเว็บเพื่ออัปโหลด Excel/CSV ทำงานต่อได้ทันทีโดยไม่ต้องรอ
- **อาการ: "ล็อกอินบัญชี Firebase ของ Agent ไม่สำเร็จ" หรือ `permission-denied` บน `config/agentSync`**
  1. ตรวจ `FIREBASE_AGENT_EMAIL` และ `FIREBASE_AGENT_PASSWORD` ใน `.env`
  2. ตรวจว่าได้ Publish ไฟล์ `firestore.rules` (ที่มี UID `jn9ljbvVjXT81T2LX4DPGGnRf5m2`) ใน Firebase Console แล้ว
- **อาการ: "พบ Agent (wh-branch-sync-agent) กำลังทำงานอยู่แล้ว"**
  - เป็นระบบ named-pipe lock กันเปิดซ้ำ ให้เช็ค Task Manager ว่ามี `node.exe` ที่รัน `wh-sync-agent.mjs` ค้างอยู่ก่อนเปิดใหม่
- **อาการ: "บัญชี SQL ไม่มีสิทธิ์อ่านตารางที่ต้องใช้"**
  - รันสคริปต์ตรวจสิทธิ์ใน [../docs/mssql-readonly-grants.md](../docs/mssql-readonly-grants.md) ใน SSMS (อาจเกิดจากการปรับ GRANT ของบัญชีร่วมกับโปรเจ็กต์อื่น)
- **อาการ: "ดึงข้อมูลจาก SQL Server เกินเวลาที่กำหนด" หรือ "เชื่อมต่อ SQL Server เกินเวลาที่กำหนด" (ช่วงใช้เน็ต 4G / เน็ตช้า)**
  1. ปรับค่าในไฟล์ `.env` บนเครื่องคลังเพื่อขยายเวลาเชื่อมต่อ/ดึงข้อมูลและลองใหม่เมื่อเน็ตสะดุด แล้ว **Stop → Start** Task `WH-Branch SQL Sync Agent` ใหม่:
     ```env
     MSSQL_CONNECT_TIMEOUT_MS=60000
     QUERY_TIMEOUT_MS=300000
     QUERY_RETRY_COUNT=1
     QUERY_RETRY_DELAY_MS=5000
     WATCHDOG_MS=300000
     ```
     *(ถ้าเน็ต 4G ช้ามากเป็นพิเศษ สามารถเพิ่ม `QUERY_TIMEOUT_MS=420000` (7 นาที) หรือ `QUERY_RETRY_COUNT=2` ชั่วคราวได้ แล้วค่อยลดกลับเมื่อเน็ตหลักกลับมาปกติ)*
  2. ตรวจใน `wh-sync-agent.log` ว่าบรรทัดเริ่มต้นแสดง `query=300s, connect=60s` ตรงตามที่แก้ (ถ้ายังเป็น `60s` แปลว่าค่าเก่าใน `.env` ยังไม่ได้แก้หรือยังไม่ได้รีสตาร์ท Task)
  3. **ข้อควรเช็คเมื่อสลับไปใช้ฮอตสปอต 4G:** ตรวจว่าเครื่อง Agent ยังอยู่ในวง LAN เดียวกับเครื่อง ProMaxx SQL (`BIGYAMAINPC\SQLSERVER`) และไม่ได้สลับเครือข่ายจนหลุดวง LAN — หากหลุดวง LAN หรือเน็ตช้ามาก สามารถกด **📂 อัปโหลดไฟล์สำรอง** ในหน้าเว็บเพื่อทำงานต่อได้ทันที
