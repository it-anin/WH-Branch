import { assertReadOnlySql } from './mssql-readonly.mjs';

// SQL จริงถอดจากไฟล์รายงาน ProMaxx (.REP):
//   - R05.106.REP -> Barcode + ชื่อสินค้า + หน่วย + ตัวคูณหน่วยฐาน (CF_BASEMULTIPLE)
//   - R05.105.REP -> ราคาทุน (ITEMPRICELEVEL.LEVELNO = 4, ใช้คอลัมน์ FMLPRICE ตาม Col H ของรายงาน)
//   - R14.102.REP -> สต็อกคงเหลือราย LOT เฉพาะคลังกลาง (Warehouse) หน่วยฐาน (BASEQUANTITY * FSTOCKMAIN)
//                    นับยอดต่อ LOT แบบ R01.119.REP + EXP จากใบรับล่าสุดที่มี EXP (ดู buildR14102Sql)
//
// หมายเหตุ:
//   - ทุกคำสั่งต้องขึ้นต้นด้วย SELECT และผ่าน assertReadOnlySql() เสมอ
//   - วันที่แปลงเป็นข้อความใน SQL (CONVERT style 103/120) กันไดรเวอร์แปลง timezone ทำวันเลื่อน
//   - ตัวเลข/รหัสแปลงเป็นข้อความก่อนส่งออก เพื่อรักษาเลข 0 นำหน้าและทศนิยมเดิม

export const PROMAXX_REQUIRED_TABLES = Object.freeze([
  'ITEMS',
  'ITEMBARCODE',
  'ITEMUNIT',
  'UNITNAME',
  'ITEMPRICELEVEL',
  'TRANS',
  'TRANDETAILITEM',
  'VOUCHER',
  'BRANCH',
  'WAREHOUSE',
]);

export function buildR05106Sql() {
  const sql = `SELECT
  RTRIM(CONVERT(nvarchar(100), ITEMBARCODE.BARCODE)) AS CF_BARCODE,
  RTRIM(CONVERT(nvarchar(100), ITEMS.ITEMID)) AS CF_ITEMID,
  RTRIM(ITEMS.ITEMNAME) AS CF_ITEMNAME,
  RTRIM(UNITNAME.UNITNAME) AS CF_UNITNAME,
  CONVERT(varchar(40), ITEMUNIT.BASEMULTIPLE) AS CF_BASEMULTIPLE
FROM ITEMS
INNER JOIN ITEMBARCODE
  ON ITEMS.SYSITEMID = ITEMBARCODE.SYSITEMID
LEFT JOIN ITEMUNIT
  ON ITEMUNIT.SYSITEMID = ITEMS.SYSITEMID
 AND ITEMUNIT.SYSUNITID = ITEMBARCODE.SYSUNITID
LEFT JOIN UNITNAME
  ON UNITNAME.SYSUNITID = ITEMUNIT.SYSUNITID
WHERE ITEMS.ITEMID NOT IN ('DEPOSIT', 'DEPOSIT-NV')
  AND ITEMS.FShowOnReport = 1
ORDER BY
  ITEMS.ORDINARY,
  ITEMS.ITEMID,
  ITEMUNIT.BASEMULTIPLE,
  ITEMBARCODE.BARCODE`;
  return { sql: assertReadOnlySql(sql), params: {} };
}

export function buildR05105Sql() {
  const sql = `SELECT
  RTRIM(CONVERT(nvarchar(100), ITEMS.ITEMID)) AS CF_ITEMID,
  RTRIM(UNITNAME.UNITNAME) AS CF_UNITNAME,
  ITEMPRICELEVEL.LEVELNO AS CF_LEVELNO,
  RTRIM(CONVERT(nvarchar(100), ITEMPRICELEVEL.FMLPRICE)) AS CF_FMLPRICE
FROM ITEMS
INNER JOIN ITEMPRICELEVEL
  ON ITEMS.SYSITEMID = ITEMPRICELEVEL.SYSITEMID
INNER JOIN ITEMUNIT
  ON ITEMPRICELEVEL.SYSITEMID = ITEMUNIT.SYSITEMID
 AND ITEMPRICELEVEL.SYSUNITID = ITEMUNIT.SYSUNITID
LEFT JOIN UNITNAME
  ON UNITNAME.SYSUNITID = ITEMUNIT.SYSUNITID
WHERE ITEMS.ITEMID NOT IN ('DEPOSIT', 'DEPOSIT-NV')
  AND ITEMS.FShowOnReport = 1
  AND ITEMPRICELEVEL.LEVELNO = 4
ORDER BY
  ITEMS.ORDINARY,
  ITEMS.ITEMID,
  ITEMUNIT.BASEMULTIPLE,
  ITEMPRICELEVEL.SYSUNITID`;
  return { sql: assertReadOnlySql(sql), params: {} };
}

function escapeSqlLiteral(value) {
  return String(value ?? '').replace(/'/g, "''");
}

// ใช้ derived table แทน CTE (WITH ...) เพื่อให้ขึ้นต้นด้วย SELECT ผ่าน assertReadOnlySql()
// และยุบ correlated subquery เดิมของ R14.102.REP ให้เป็นการ GROUP BY รอบเดียว (เร็วกว่ามากบน SQL Server Express)
// โดย JOIN WAREHOUSE ด้วยคู่คีย์ (SYSBRANCHID + SYSWAREHOUSEID) เสมอเพื่อกันแถวคูณข้ามสาขา
//
// นับยอดต่อ LOT แบบรายงาน R01.119 (ผู้ใช้ยืนยัน 10 ธ.ค. 2026): ProMaxx หักสต็อกต่อ LOT โดยไม่ดู EXP
// และ R01.119.REP ไม่กรอง/ไม่แยกกลุ่มตาม EXP → ส่งกลุ่มย่อย (LOT สะกดตรงตัว, EXP) มา "ครบทุกกลุ่ม"
// รวมบรรทัดที่ไม่มี EXP กลุ่มที่มีแต่ใบจ่าย และกลุ่มยอด 0 แล้วให้ transformR14102Rows รวมยอดต่อ LOT + เลือก EXP/ตัวสะกด
// - จับกลุ่มด้วยไบต์ของ LOT (varbinary): collation ของฐานข้อมูลไม่สนตัวพิมพ์ ถ้าจับกลุ่มด้วยข้อความ SQL Server
//   จะคืนตัวสะกดแบบใดก็ได้ในกลุ่ม → ส่งแต่ละตัวสะกดแยกมาให้เลือกตัวสะกดของใบรับแรกสุดแบบคงที่
//   (LOTNO ยาวไม่เกิน 50 ตัวอักษร ตาม R01.119.REP char(50) = ไม่เกิน 100 ไบต์ ไม่ถูกตัดใน varbinary(200))
// - CF_IN_LINE_COUNT = จำนวนบรรทัดใบรับในกลุ่ม (0 = มีแต่ใบจ่าย) · CF_FIRST_IN_TRANDATE = ใบรับแรกสุดของกลุ่ม
export function buildR14102Sql({
  warehouseName = 'Warehouse',
  sysBranchId = null,
  literalForPrint = false,
} = {}) {
  const cleanWarehouse = String(warehouseName || 'Warehouse').trim() || 'Warehouse';
  const hasBranch = Number.isInteger(sysBranchId);

  const warehouseExpr = literalForPrint
    ? `N'${escapeSqlLiteral(cleanWarehouse)}'`
    : '@warehouseName';
  const branchClause = hasBranch
    ? `\n    AND H.SYSBRANCHID = ${literalForPrint ? sysBranchId : '@sysBranchId'}`
    : '';

  const sql = `SELECT
  CONVERT(varchar(19), S.LATEST_IN_TRANDATE, 120) AS TRANDATE,
  CONVERT(char(10), S.EXPIREDATE, 103) AS CF_EXPIREDATE_TEXT,
  CONVERT(char(10), S.LATEST_IN_TRANDATE, 103) AS CF_TRANDATE,
  CONVERT(varchar(19), S.FIRST_IN_TRANDATE, 120) AS CF_FIRST_IN_TRANDATE,
  S.IN_LINE_COUNT AS CF_IN_LINE_COUNT,
  S.SYSBRANCHID AS CF_SYSBRANCHID,
  S.SYSWAREHOUSEID AS CF_SYSWAREHOUSEID,
  RTRIM(W.NAME) AS CF_WAREHOUSE_NAME,
  RTRIM(CONVERT(nvarchar(100), I.ITEMID)) AS CF_ITEMID,
  RTRIM(I.ITEMNAME) AS CF_ITEMNAME,
  S.LOTNO AS CF_LOTNO,
  (
    SELECT TOP 1 RTRIM(U.UNITNAME)
    FROM ITEMUNIT IU
    INNER JOIN UNITNAME U
      ON U.SYSUNITID = IU.SYSUNITID
    WHERE IU.SYSITEMID = I.SYSITEMID
      AND IU.MULTIPLE = 1
    ORDER BY IU.SYSUNITID
  ) AS CF_UNITNAME,
  CONVERT(varchar(40), S.NET_QTY) AS CF_QUANTITY
FROM (
  SELECT
    H.SYSBRANCHID,
    H.SYSWAREHOUSEID,
    D.SYSITEMID,
    MIN(RTRIM(D.LOTNO)) AS LOTNO,
    D.EXPIREDATE,
    SUM(D.BASEQUANTITY * V.FSTOCKMAIN) AS NET_QTY,
    MAX(CASE WHEN V.FSTOCKMAIN = 1 THEN H.TRANDATE END) AS LATEST_IN_TRANDATE,
    MIN(CASE WHEN V.FSTOCKMAIN = 1 THEN H.TRANDATE END) AS FIRST_IN_TRANDATE,
    SUM(CASE WHEN V.FSTOCKMAIN = 1 THEN 1 ELSE 0 END) AS IN_LINE_COUNT
  FROM TRANS H
  INNER JOIN TRANDETAILITEM D
    ON H.SYSTRANNO = D.SYSTRANNO
  INNER JOIN VOUCHER V
    ON H.SYSVOUCHERID = V.SYSVOUCHERID
  INNER JOIN BRANCH B
    ON B.SYSBRANCHID = H.SYSBRANCHID
  INNER JOIN WAREHOUSE W
    ON W.SYSWAREHOUSEID = H.SYSWAREHOUSEID
   AND W.SYSBRANCHID = H.SYSBRANCHID
  INNER JOIN ITEMS I
    ON I.SYSITEMID = D.SYSITEMID
  WHERE H.FTaxInvoiceReplacement = 0
    AND H.FVoidTaxInvoice = 0
    AND V.FSTOCKMAIN <> 0
    AND D.FPROCESS = 1
    AND H.FCANCEL = 0
    AND H.FAPPROVE = 1
    AND RTRIM(D.LOTNO) <> ''
    AND I.FUSED = 1
    AND RTRIM(W.NAME) = ${warehouseExpr}${branchClause}
  GROUP BY
    H.SYSBRANCHID,
    H.SYSWAREHOUSEID,
    D.SYSITEMID,
    CONVERT(varbinary(200), RTRIM(D.LOTNO)),
    D.EXPIREDATE
) S
INNER JOIN ITEMS I
  ON I.SYSITEMID = S.SYSITEMID
INNER JOIN WAREHOUSE W
  ON W.SYSWAREHOUSEID = S.SYSWAREHOUSEID
 AND W.SYSBRANCHID = S.SYSBRANCHID
ORDER BY
  S.SYSBRANCHID,
  S.SYSWAREHOUSEID,
  I.ITEMID,
  S.LOTNO,
  S.EXPIREDATE`;

  const params = literalForPrint
    ? {}
    : {
        warehouseName: cleanWarehouse,
        ...(hasBranch ? { sysBranchId } : {}),
      };
  return { sql: assertReadOnlySql(sql), params };
}

export function buildAllPrintSql(r14Options = {}) {
  return {
    r05106: buildR05106Sql().sql,
    r05105: buildR05105Sql().sql,
    r14102: buildR14102Sql({ ...r14Options, literalForPrint: true }).sql,
  };
}
