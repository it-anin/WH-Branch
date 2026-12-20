---
name: packer-avatar-pixellab
description: Use when onboarding or updating a packer character avatar in public/characters/chibi/ and src/packerAvatars.js (2D Chibi Fantasy Guild 256x256 transparent PNG pipeline; replaced the legacy PixelLab 8-bit pixel sprite workflow).
---

# 2D Chibi Fantasy Guild — Packer Avatar Workflow

> **หมายเหตุ:** ระบบเปลี่ยนจาก 8-bit pixel sprites (PixelLab.ai 8 ทิศ × 4 เฟรม) มาเป็น **2D Chibi Fantasy Illustration PNG เดี่ยวความละเอียดสูง (`256×256` RGBA)** คู่กับแอนิเมชันลื่นไหลบน HiDPI `<canvas>` แล้ว (ไฟล์ pixel art เดิมถูกลบออกทั้งหมด)

## โครงสร้างไฟล์ปัจจุบัน
```text
public/characters/chibi/
├── emp-01.png      # มุก — Amber Orange (#e8692b) · หมวกเบเรต์ใบไม้ทอง + ขวดน้ำยาเรืองแสง
├── emp-02.png      # แล็ค (ชาย) — Cobalt Blue (#2b6ce8) · ผมสั้นสีทอง + หมวกจอมเวท + แว่นกลม + สมุดเช็กลิสต์
├── emp-03.png      # พี (ชาย) — Emerald Moss (#4f8a3e) · ผมสั้นสีน้ำตาลเข้ม + ฮู้ดสมุนไพร + ตะเกียงวิเศษ
├── emp-04.png      # ตั๋ง (ชาย) — Ruby Rose (#c94a6a) · ผมสั้นเกรียนเท่ + หมวกกัปตันกิลด์ + หีบลังไม้จิ๋ว
├── emp-05.png      # กิฟ — Amethyst (#7c52c7) · หมวกเบเรต์ขนนก + คทาคริสตัลสแกน
├── emp-06.png      # อาย — Frost Teal (#1b8a99) · หมวกนักสำรวจติดก๊อกเกิล + โพชันน้ำแข็ง
├── apprentice.png  # ตัวสำรองอัตโนมัติสำหรับพนักงานใหม่ (EMP-07+) · โทน Honey Gold + คลิปบอร์ด
├── sheets/         # Sprite Sheet ท่าเดิน (รองรับ 3 ขนาดอัตโนมัติ):
│   ├── emp-01.png .. emp-06.png  # 2048×512 (8×2 front+back 16 เฟรม)
│   └── apprentice.png            # 768×256 (3×1 puppet fallback)
├── sleep/          # ท่านั่งหลับ (256×256 RGBA · สเกลหัวเท่าท่ายืน · topPad ≈ 45px, footPad = 10px)
│   ├── emp-01.png .. emp-06.png
│   └── apprentice.png
├── pack/           # ท่าเก็บสินค้าใส่กระเป๋าสะพาย 4 เฟรม (1024×256 RGBA · F0 ถือกล่อง → F1 เปิดกระเป๋า → F2 หย่อนเก็บ → F3 ปิดกระเป๋ายิ้ม)
│   ├── emp-01.png .. emp-06.png
│   └── apprentice.png
└── desk/           # โต๊ะคอมพิวเตอร์ประจำหัวหน้า (โซน D-E · สเกลหัว 1:1 กับท่ายืนที่ deskDrawSize=77px)
    ├── emp-05.png      # 512×256 RGBA (2 เฟรม: มือจับเมาส์+พิมพ์ ↔ พิมพ์สองมือยิ้ม)
    └── desk-empty.png  # 256×256 RGBA (โต๊ะคอม+เก้าอี้ว่าง พิกัด 1:1 ตรงกับตอนนั่ง)
```

## มาตรฐานภาพ (Art & Geometry Spec)
- **สไตล์:** Cozy Storybook / Warm Fantasy RPG 2D Chibi (Unisex กิลด์คลังยา Anin — สลับพนักงานในสล็อต `EMP-XX` ได้โดยไม่ต้องเปลี่ยนรูป)
- **สัดส่วน & เส้นขอบ:** หัวโตป้อม ~2 ส่วน, เส้นขอบนอกสีน้ำตาลเข้มหนาชัด (`#2a180e`) อ่านง่ายเมื่อย่อ `76px` บนผังคลัง, หันหน้า 3/4 ไปทางขวา (`facing = +1`)
- **ชุดยูนิฟอร์มกิลด์ร่วมกัน:** เสื้อทูนิกสีครีม + ผ้ากันเปื้อนหนังคาราเมลมีขวดยาจิ๋วในกระเป๋า + กระเป๋าสะพายข้างหนัง + กางเกงขาสั้นเข้ม + รองเท้าบู๊ตหนังพับขอบ
- **มาตรฐานไฟล์ PNG:**
  - ขนาดคงที่ **`256×256` RGBA โปร่งใส** (ไม่มีเงาพื้นติดมาในภาพ, ลบขอบขาวฟุ้งแล้ว)
  - ระดับฝ่าเท้ามาตรฐาน **`footPad = 10px`** (baseline ที่ `y = 246`), ท่ายืน `topPad ≈ 15px`, ท่านั่งหลับ `topPad ≈ 45px` (เทียบสเกลหัวเท่าท่ายืนเป๊ะ)
  - ใช้ `emp-01.png` (หรือต้นฉบับ) เป็น Style Reference เมื่อสร้างตัวละครใหม่เพื่อให้สเกลลำตัวและเส้นขอบเท่ากันทั้งทีม

## การเพิ่มพนักงานใหม่ (`EMP-07+`)
1. **แบบเร็ว (ไม่ต้องสร้างรูปเพิ่ม):** เพิ่มชื่อใน `PACKERS` (`src/App.jsx`) เท่านั้น — `getPackerAvatar()` ใน [`src/packerAvatars.js`](src/packerAvatars.js) จะ fallback ไปใช้ `/characters/chibi/apprentice.png` และวนสีจาก `PACKER_COLORS` อัตโนมัติ
2. **แบบมีภาพประจำตัวใหม่:**
   - เจนภาพ 2D Chibi บนพื้นขาวล้วน `#FFFFFF` โดยใช้ภาพที่มีอยู่เป็น Style Reference (เปลี่ยนสีหมวก/ผ้าคลุม + ไอเทมประจำตัว)
   - ตัดพื้นหลังโปร่งใส (ลบขอบขาวฟุ้ง + ช่องว่างสายกระเป๋า) และจัดวางในกรอบ `256×256` RGBA โดยให้ฝ่าเท้าอยู่ที่ `y = 246` (`footPad = 10px`) และสเกลลำตัวเทียบเท่า `emp-01.png`
   - บันทึกไว้ที่ `public/characters/chibi/emp-XX.png`
   - เพิ่ม entry ใน `PACKER_AVATARS` ใน [`src/packerAvatars.js`](src/packerAvatars.js)
   - รัน `node --test tests/packer-dashboard-avatars.test.js` และ `npm run build` เพื่อยืนยันขนาด `256×256` และ build ผ่าน
