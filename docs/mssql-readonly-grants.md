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

## คำสั่งตรวจสิทธิ์ด้วย `fn_my_permissions` (ห้ามทดสอบด้วยการลองเขียนจริง)

ล็อกอินใน SSMS ด้วยบัญชี read-only (`wh_readonly`) แล้วรันคำสั่งนี้ ต้องเห็นเฉพาะ `SELECT` ครบทั้ง 10 ตาราง และต้อง **ไม่มี** `INSERT` / `UPDATE` / `DELETE` / `ALTER`:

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
