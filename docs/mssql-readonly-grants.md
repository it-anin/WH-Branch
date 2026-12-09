# สิทธิ์ READ-ONLY บน ProMaxx MSSQL สำหรับ WH-Branch Agent

> บันทึกไว้ตามบทเรียนเหตุการณ์ถอน GRANT วันที่ 2026-11-18 ใน `agent-architecture.md` — ทุกครั้งที่ปรับสิทธิ์ของบัญชีอ่านอย่างเดียวที่ใช้ร่วมกันระหว่าง `anin_sale_support` และ `WH-Branch` ต้องตรวจว่าตารางทั้งหมดด้านล่างยังมีสิทธิ์ `SELECT` ครบ

## ตารางที่ WH-Branch Agent ต้องอ่าน (`SELECT` เท่านั้น)

| ตาราง | ใช้ในรายงาน | วัตถุประสงค์ |
|---|---|---|
| `dbo.ITEMS` | R05.106, R05.105, R14.102 | รหัสสินค้า (`ITEMID`), ชื่อสินค้า (`ITEMNAME`), `FShowOnReport`, `FUSED`, `ORDINARY` |
| `dbo.ITEMBARCODE` | R05.106 | บาร์โค้ด (`BARCODE`) และหน่วย (`SYSUNITID`) |
| `dbo.ITEMUNIT` | R05.106, R05.105, R14.102 | ตัวคูณหน่วยฐาน (`BASEMULTIPLE`) และหน่วยฐาน (`MULTIPLE = 1`) |
| `dbo.UNITNAME` | R05.106, R05.105, R14.102 | ชื่อหน่วย (`UNITNAME`) |
| `dbo.ITEMPRICELEVEL` | R05.105 | ราคาทุน (`LEVELNO = 4`, คอลัมน์ `FMLPRICE`) |
| `dbo.TRANS` | R14.102 | หัวเอกสารรับ/จ่าย (`TRANDATE`, `SYSBRANCHID`, `SYSWAREHOUSEID`, `FAPPROVE`, `FCANCEL`, `FTaxInvoiceReplacement`, `FVoidTaxInvoice`) |
| `dbo.TRANDETAILITEM` | R14.102 | รายการ LOT/EXP (`LOTNO`, `EXPIREDATE`, `BASEQUANTITY`, `FPROCESS`) |
| `dbo.VOUCHER` | R14.102 | ทิศทางสต็อก (`FSTOCKMAIN`: +1 รับเข้า / -1 จ่ายออก) |
| `dbo.BRANCH` | R14.102 | รหัสสาขา (`SYSBRANCHID`) สำหรับจับคู่กับคลัง |
| `dbo.WAREHOUSE` | R14.102 | ชื่อคลัง (`NAME = 'Warehouse'`) JOIN ด้วยคู่คีย์ `(SYSBRANCHID, SYSWAREHOUSEID)` |

## คำสั่งสร้างบัญชีและให้สิทธิ์ (รันด้วย `sa` ใน SSMS)

> **แนะนำสร้างบัญชีแยกชื่อ `[wh_readonly]`** แยกจากบัญชีของ `anin_sale_support` เพื่อป้องกันการแก้สิทธิ์กระทบข้ามโปรเจ็กต์
> *(หรือหากต้องการใช้บัญชีอ่านอย่างเดียวเดิมที่มีอยู่แล้ว ให้เปลี่ยนชื่อ `[wh_readonly]` เป็นชื่อบัญชีเดิมและข้ามขั้นที่ 1–2)*

### ขั้นที่ 1: สร้าง Login ระดับ Server (รันครั้งเดียว · เปลี่ยนรหัสผ่านก่อนรัน)

```sql
USE [master];
GO

IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'wh_readonly')
BEGIN
  CREATE LOGIN [wh_readonly]
    WITH PASSWORD = N'เปลี่ยนเป็นรหัสผ่านยาวที่ปลอดภัย',
         DEFAULT_DATABASE = [MSMAXX],
         CHECK_EXPIRATION = OFF,         -- กันรหัสหมดอายุเงียบ ๆ ระหว่างรัน Agent
         CHECK_POLICY = ON;
END
GO
```

### ขั้นที่ 2: สร้าง User ในฐานข้อมูล `MSMAXX` และให้สิทธิ์ `SELECT` เฉพาะ 10 ตาราง

```sql
USE [MSMAXX];
GO

IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'wh_readonly')
BEGIN
  CREATE USER [wh_readonly] FOR LOGIN [wh_readonly];
END
GO

GRANT SELECT ON dbo.ITEMS          TO [wh_readonly];
GRANT SELECT ON dbo.ITEMBARCODE    TO [wh_readonly];
GRANT SELECT ON dbo.ITEMUNIT       TO [wh_readonly];
GRANT SELECT ON dbo.UNITNAME       TO [wh_readonly];
GRANT SELECT ON dbo.ITEMPRICELEVEL TO [wh_readonly];
GRANT SELECT ON dbo.TRANS          TO [wh_readonly];
GRANT SELECT ON dbo.TRANDETAILITEM TO [wh_readonly];
GRANT SELECT ON dbo.VOUCHER        TO [wh_readonly];
GRANT SELECT ON dbo.BRANCH         TO [wh_readonly];
GRANT SELECT ON dbo.WAREHOUSE      TO [wh_readonly];
GO
```

### ขั้นที่ 3: ปิดช่องทางเขียนทุกทาง (แนะนำ · รันด้วย `sa`)

`GRANT SELECT` ในขั้นที่ 2 "ให้อ่าน" อย่างเดียว แต่ **ไม่ได้ห้ามเขียน** — บัญชียังได้สิทธิ์ที่ role `public` ได้รับ (ทุก user ในฐานข้อมูลสืบทอดอัตโนมัติ) และ Stored Procedure ที่เขียนข้อมูลสามารถข้ามการตรวจสิทธิ์ตารางได้ (ownership chaining) ขั้นนี้ใช้ `DENY` ซึ่ง **ชนะ `GRANT` เสมอ** ปิดทั้งสองช่องทาง:

```sql
USE [MSMAXX];
GO

-- 1) ห้าม INSERT / UPDATE / DELETE ทุกตารางในฐานข้อมูล (ชนะ GRANT ที่อาจได้มาจาก public หรือ role อื่น)
ALTER ROLE [db_denydatawriter] ADD MEMBER [wh_readonly];
-- SQL Server 2008 R2 หรือเก่ากว่า ใช้บรรทัดนี้แทน:
-- EXEC sp_addrolemember N'db_denydatawriter', N'wh_readonly';
GO

-- 2) ห้ามรัน Stored Procedure / ฟังก์ชันใน dbo — Procedure ที่เขียนข้อมูลจะข้ามข้อ 1 ได้
DENY EXECUTE ON SCHEMA::[dbo] TO [wh_readonly];
GO

-- 3) ห้ามสร้าง / แก้ / ลบ object ใน dbo (ตาราง, View, Trigger, Procedure)
DENY ALTER ON SCHEMA::[dbo] TO [wh_readonly];
GO
```

- **ไม่กระทบ Agent:** SQL ทั้ง 3 รายงานเป็น `SELECT` ตารางล้วน ใช้แค่ฟังก์ชันในตัวของ SQL Server (`RTRIM`, `CONVERT`, `SUM`, `MAX`) ไม่เรียก Procedure/ฟังก์ชันของ `dbo` (ตรวจได้ด้วย `node wh-sync-agent.mjs --print-sql`)
- **⚠ ถ้าใช้บัญชีร่วมกับ `anin_sale_support`** (ไม่ได้สร้าง `wh_readonly` แยก): ตรวจกับโปรเจ็กต์นั้นก่อนว่าไม่ได้เรียก Stored Procedure / ฟังก์ชันของ `dbo` — ไม่งั้นข้อ 2 จะทำให้โปรเจ็กต์นั้นใช้งานไม่ได้
- **`DENY` ไม่มีผลกับ `sysadmin`** และบัญชีใน role `db_owner` แก้สิทธิ์ตัวเองคืนได้ — จึงต้องตรวจข้อ A1–A2 ด้านล่างเสมอ

## คำสั่งตรวจสิทธิ์ด้วย `fn_my_permissions` (ห้ามทดสอบด้วยการลองเขียนจริง)

### ตรวจ A — รันด้วย `sa`: บัญชีอยู่ใน role อะไรบ้าง

```sql
USE [MSMAXX];
GO

-- A1) role ระดับ Server — ต้องได้ 0 แถว (โดยเฉพาะห้ามเป็น sysadmin เพราะ DENY ทุกข้อไม่มีผล)
SELECT r.name AS server_role
FROM sys.server_role_members AS m
JOIN sys.server_principals AS r ON r.principal_id = m.role_principal_id
JOIN sys.server_principals AS l ON l.principal_id = m.member_principal_id
WHERE l.name = N'wh_readonly';

-- A2) role ในฐานข้อมูล MSMAXX — ต้องเห็นแค่ db_denydatawriter
--     ถ้าเจอ db_owner / db_datawriter / db_ddladmin ให้ถอดออก: ALTER ROLE [ชื่อ role] DROP MEMBER [wh_readonly];
SELECT r.name AS database_role
FROM sys.database_role_members AS m
JOIN sys.database_principals AS r ON r.principal_id = m.role_principal_id
JOIN sys.database_principals AS u ON u.principal_id = m.member_principal_id
WHERE u.name = N'wh_readonly';

-- A3) สิทธิ์เขียนที่ role public ได้รับ (ทุก user สืบทอด) — ขั้นที่ 3 ปิดไว้แล้ว แต่ควรรู้ว่ามีอะไรบ้าง
SELECT p.class_desc,
       CASE p.class
         WHEN 0 THEN N'(ทั้งฐานข้อมูล)'
         WHEN 1 THEN OBJECT_SCHEMA_NAME(p.major_id) + N'.' + OBJECT_NAME(p.major_id)
         WHEN 3 THEN SCHEMA_NAME(p.major_id)
         ELSE CAST(p.major_id AS nvarchar(20))
       END AS target_name,
       p.permission_name,
       p.state_desc
FROM sys.database_permissions AS p
WHERE p.grantee_principal_id = DATABASE_PRINCIPAL_ID(N'public')
  AND p.state IN ('G', 'W')
  AND p.permission_name IN (N'INSERT', N'UPDATE', N'DELETE', N'EXECUTE', N'ALTER', N'CONTROL', N'TAKE OWNERSHIP')
  AND (p.class <> 1 OR OBJECTPROPERTY(p.major_id, 'IsMSShipped') = 0)
ORDER BY target_name, p.permission_name;
```

### ตรวจ B — ล็อกอินใน SSMS ด้วย `wh_readonly` แล้วรันใน `MSMAXX`

**B1)** ต้องเห็น `SELECT` ครบทั้ง 10 ตาราง (Agent ใช้งานได้):

```sql
SELECT t.tbl AS table_name, p.permission_name
FROM (VALUES
  ('dbo.ITEMS'),
  ('dbo.ITEMBARCODE'),
  ('dbo.ITEMUNIT'),
  ('dbo.UNITNAME'),
  ('dbo.ITEMPRICELEVEL'),
  ('dbo.TRANS'),
  ('dbo.TRANDETAILITEM'),
  ('dbo.VOUCHER'),
  ('dbo.BRANCH'),
  ('dbo.WAREHOUSE')
) AS t(tbl)
OUTER APPLY fn_my_permissions(t.tbl, 'OBJECT') AS p
ORDER BY t.tbl, p.permission_name;
```

**B2)** สิทธิ์ระดับฐานข้อมูลที่เขียน/แก้ได้ — **ต้องได้ 0 แถว**:

```sql
SELECT permission_name
FROM fn_my_permissions(NULL, 'DATABASE')
WHERE permission_name IN (N'INSERT', N'UPDATE', N'DELETE', N'EXECUTE', N'CONTROL',
                          N'TAKE OWNERSHIP', N'IMPERSONATE', N'BACKUP DATABASE', N'BACKUP LOG')
   OR permission_name LIKE N'ALTER%'
   OR permission_name LIKE N'CREATE%';
```

**B3)** ไล่ทุกตาราง / View / Procedure / ฟังก์ชัน ในฐานข้อมูล (ไม่ใช่แค่ 10 ตาราง) — **ต้องได้ 0 แถว** ถ้ามีแถว = ยังมีช่องทางเขียน/แก้ object นั้น (อาจใช้เวลาหลายวินาที):

```sql
SELECT s.name AS schema_name, o.name AS object_name, o.type_desc, p.permission_name
FROM sys.objects AS o
JOIN sys.schemas AS s ON s.schema_id = o.schema_id
CROSS APPLY fn_my_permissions(QUOTENAME(s.name) + N'.' + QUOTENAME(o.name), N'OBJECT') AS p
WHERE o.is_ms_shipped = 0
  AND o.type IN ('U', 'V', 'P', 'PC', 'X', 'FN', 'FS', 'IF', 'TF', 'FT', 'SN')
  AND p.subentity_name = N''
  AND p.permission_name IN (N'INSERT', N'UPDATE', N'DELETE', N'EXECUTE', N'ALTER', N'CONTROL', N'TAKE OWNERSHIP')
ORDER BY schema_name, object_name, p.permission_name;
```
