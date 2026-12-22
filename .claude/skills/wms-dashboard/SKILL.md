---
name: wms-dashboard
description: Use when touching src/screens/PackerDashboard.jsx or src/packerAvatars.js — real-time packer counters, employee summary medallion cards, or the WarehouseScene HiDPI 2D Chibi Fantasy canvas visualisation (top-down Warm Apothecary Parchment warehouse layout, zones/bays, chibi guild sprites + soft 2D fallback, walk pathing, location highlight, scan sparkles, 100% crown).
---

# PackerDashboard + WarehouseScene

> **อ่านคู่กับ `CLAUDE.md`** — ไฟล์นี้ถูกแยกออกมาจาก CLAUDE.md เพื่อลดขนาด context
> ที่โหลดทุก session กฎ Flow หลักที่ห้ามแก้โดยไม่แจ้ง อยู่ใน CLAUDE.md เช่นกัน

---
## PackerDashboard — Logic สำคัญ
- ส่วนหัวแสดง **ป้ายตราเกียรติยศกิลด์ (Guild Ribbon Crest)** ผ่าน `resolveDashboardBranchBanner` อ้างอิงจาก `catalogMeta` (`Picklist_SRC` → `SRC · สาขาชากค้อ`, `Picklist_KKL_เบิกด่วน` → ป้าย `⚡ เบิกด่วน : KKL สาขาเก้ากิโล` คู่ข้าง ๆ หรือเป็นป้ายหลักเมื่อมีเฉพาะเบิกด่วน) พร้อมแคปซูล `✨ สำเร็จแล้ว Y%` และ `ลงลังแล้ว X ลัง เตรียมส่ง` (แทนตัวเลข `totalGot / totalNeed ชิ้น` เดิม) วางคู่ข้างกับ **การ์ดลังทั้งหมดที่เตรียมส่ง (`DailyCrateVaultCard` — แบบที่ 9)** ที่แสดงกองลังไม้ซ้อนครบตามจำนวนจริง แถวละ 5 ลัง (`StackedCratesSvg` + `computeCrateStackLayout`), ยอดจำนวนลังที่จัดเสร็จแล้วของวันนี้ (`closed`/`exported`/`received`) และ `🕒 ลังล่าสุด` คำนวณผ่าน `summarizeDailyCompletedBoxes` (ใช้ `boxes` ที่มีอยู่แล้ว 0 Firestore reads เพิ่มเติม · กรองเฉพาะสาขาตัวเองเมื่อล็อกอินฝั่งสาขา และนับลังจำลองในโหมด `🧪 ทดลองจำลอง` อัตโนมัติ)
- `totalGot` = closed boxes (จาก `itemsByBox`) + in-progress (จาก `scanProgress`) ต่อ packer **เฉพาะ `picklistRunId` ที่อยู่ใน assignment ปัจจุบัน**; ลังรอบเก่าไม่ถูกรวมใน Dashboard รอบใหม่
- `scanProgress` ข้าม-reference กับ `boxes` เพื่อหา packer ของแต่ละ in-progress box
- Props: `catalogByPacker, catalogMeta, boxes, itemsByBox, PACKERS, scanProgress, branchCode = null`
- **สิทธิ์ฝั่งสาขา (`SRC`, `KKL`, `SSS` — Desktop เท่านั้น):** `ROLE_TABS.branch = ['receive', 'flow']` (หน้าแรกหลังล็อกอินยังคงเป็น `📥 รับสินค้า (สาขา)`, มีแท็บ `Dashboard` ให้กดสลับดูได้) · ส่ง `branchCode={profile.code}` เข้า `PackerDashboard` เพื่อกรองข้อมูลขาด 100% ผ่าน `scopeDashboardDataForBranch` (เห็นเฉพาะรอบปกติ `Picklist_<สาขา>` และเบิกด่วน `Picklist_เบิกด่วน_<สาขา>` ของสาขาตัวเอง · ซ่อนปุ่ม `🧪 ทดลองจำลอง` · ถ้าคลังกำลังทำสาขาอื่นจะเห็น `รอรอบเบิก` และไม่ต่อ `progress` listener เพื่อรักษาโควต้า Firestore)
- การ์ด **📦 ภาพรวมรายคน**: แสดงเหรียญพาร์ชเมนต์ Chibi (`104×104px`) ด้านบนเหนือชื่อ + รหัส + `Doughnut` `%` + ยอดชิ้น + mini progress bar · เมื่อ `isPackerComplete(need, got)` เป็นจริง จะขึ้นแบดจ์ **`👑 ครบแล้ว!`** และกรอบทองละมุน
- แท็บ Dashboard (`tab === 'flow'`) ใช้ `.canvas-wide` (`max-width: 1920px`) เช่นเดียวกับหน้าส่งออก/QR เพื่อให้ผังคลังขยายเต็มจอ Desktop และมองเห็นรายละเอียดตัวละครชัดเจน

### WarehouseScene — มุมมองคลังจำลอง 2D Chibi Fantasy (อ่านอย่างเดียว ไม่แตะ flow)
- **เป้าหมาย:** วิช่วลไลซ์เรียลไทม์ — ตัวการ์ตูน 2D Chibi Fantasy Illustration (กิลด์คลังยา Anin, Unisex) เดินไปโซน/เชลฟ์ที่ "เพิ่งสแกน" ตามผังคลังจริง วาดด้วย HiDPI `<canvas>` (`devicePixelRatio` สูงสุด 2×, `imageSmoothingEnabled = true`, ไม่ใช้ `pixelated`) ใน [`PackerDashboard.jsx`](src/screens/PackerDashboard.jsx)
- **เป็นแค่การแสดงผล** อ่านจาก `scanProgress` + `catalogByPacker` (location) — **ไม่เขียน Firestore, ไม่แตะ flow สแกน/รับสินค้า**
- **โทนฉาก (Warm Apothecary Parchment):**
  - ผังคลังจริง (hardcoded): ในห้อง = `A` ชิดผนังซ้าย · คู่ `B-C / D-E / F-G / H-I / J-K` หลังชนกัน · ทางเดินระหว่างชั้นกว้าง `1.6×` ของความกว้างชั้นวาง · ทางเดินหลักล่าง · ประตูกลาง (`ZONE_AISLE`, `buildLayout()`)
  - `N_BAYS = { A: 6, default: 8 }` — โซน A มี 6 เชลฟ์, โซนอื่น 8 เชลฟ์ (นับจากทางเดินหลักเข้าผนัง); สเกลตัวละครและความสูงผังคลังคำนวณแบบ Responsive ผ่าน `computeWarehouseSceneMetrics(w)` (`drawSize = 95–128px`, `deskDrawSize = 97–130px`, `canvasHeight ≈ 638–848px`) โดยรักษาความกว้างทางเดินหลัก `1.56 × drawSize` แยกเลนเดินพนักงานชิดชั้นวาง (`mainAisleY = aisleTop + 0.24 × drawSize`) ออกจากมุมโต๊ะคอมกิฟชิดขอบประตู (`deskPos.y = roomBottom - 0.16 × drawSize`) ให้ป้ายชื่อ `"กิฟ"` อยู่ใต้เท้าพนักงานที่เดินผ่านเสมอ และกันหมวก/ป้ายชื่อตัดขอบบนเมื่อยืนเชลฟ์ 8
  - ชั้นวางไม้โอ๊คมุมมน (`drawShelfTop`) + หัวป้ายไม้วอลนัท · โซนนอกอาคาร (`OUTSIDE_ZONES = L, M, N, S, COOL`) พื้นลานลังไม้และโซน `COOL` โทนผลึกน้ำแข็งฟ้าพาสเทล (`drawArea`)
- **Location parsing & highlight:** `skuLocation = { [sku]: locationString }` parse `"B65"` → เชลฟ์ 6, ชั้น 5 ด้วย regex `/^[A-Za-z]+(\d)(\d)?/` → highlight เบย์ด้วยสีประจำตัวพนักงาน + โค้ด location + `L[ชั้น]`
- **เดิน & pathing:**
  - ยืนค้างที่โซน/เชลฟ์ของสินค้าที่หยิบล่าสุด ไม่กลับบ้าน; ยังไม่เคยหยิบ → ยืนโซนหลัก (`packerZones[code][0]`)
  - สปีดปรับอัตโนมัติตามระยะทาง (`computeWalkSpeed`: `140–240 px/s` ข้ามคลังถึงใน ~3.5–4 วินาที) · เดินตรงขึ้น-ลงในทางเดินเดียวกันได้เมื่อเปลี่ยนเชลฟ์ในทางเดินเดิม (`sameIndoorAisle`); เปลี่ยนทางเดินเดิน L-path ผ่านทางเดินหลัก; โซนนอกอาคารเดินผ่านประตู
  - หลบซ้อนอัตโนมัติ: กระจายยืนเรียงข้างกันเมื่อหลายคนอยู่โซนนอกอาคารเดียวกัน (`computeOutsideZoneSlotOffset`) + ยกหลบป้ายชื่อแคปซูลไม่ให้ทับกัน (`resolveNamePillLayout`)
- **ตัวละคร 2D Chibi & แอนิเมชัน (`src/packerAvatars.js` + `public/characters/chibi/`):**
  - ข้อมูลสี 6+2 สีไม่ซ้ำ (`PACKER_COLORS`), ภาพเดี่ยว (`256×256` ใช้เป็นท่ายืน + บนการ์ด) และ Sprite Sheet ท่าเดิน (`public/characters/chibi/sheets/*.png`) รองรับอัตโนมัติ 3 รูปแบบผ่าน `inspectSpriteSheetGrid` + `selectSpriteFrameCoord`:
    - `768×256` (3×1 puppet): เล่นวน 4 จังหวะ `[1,0,2,0]`
    - `2048×256` (8×1 front walk): เล่น 8 เฟรมที่ 12–16 FPS (`62–84ms/เฟรม`) ปิดการเด้งซ้ำซ้อนบน Canvas + ปล่อยฝุ่นที่เฟรม 0 และ 4
    - `2048×512` (8×2 front + back walk): แถว 0 หันหน้า 8 เฟรม · แถว 1 หันหลัง 8 เฟรม (ใช้เมื่อเดินขึ้นเหนือ `walkingNorth`)
  - 2-Stage Scan Feedback: ตอนออกเดินแสดงแท็กจุดหมาย `→ B85` + ไฮไลต์เบย์ทันที · พอเดินถึงเชลฟ์แล้วจึงทำ**ท่าเก็บสินค้าใส่กระเป๋าสะพาย 4 เฟรม** (`public/characters/chibi/pack/*.png` `1024×256` RGBA · `F0 ถือกล่องยา → F1 เปิดกระเป๋า → F2 หย่อนเก็บ → F3 ปิดกระเป๋ายิ้ม`, `PACK_ANIM_DURATION_MS = 560ms`) พร้อมเด้งขวดยา `+1/+2/+3` สะสมและประกายดาวเวท 4 แฉก (ถ้าสแกนรัวซ้ำเชลฟ์เดิมจะวนต่อจาก `F1` แบบต่อเนื่องผ่าน `computeRapidPackResetT`, และถ้ามีสแกนเชลฟ์ใหม่จะตัดจบท่าเก็บทันทีเพื่อรีบเดินไปเชลฟ์ถัดไป)
  - ตอนว่าง (Idle): หายใจเบา ๆ + โยกเอียงละมุน (`±1.2°`) โดยยืนนิ่งที่เชลฟ์เดิม (พลิกซ้าย-ขวาเฉพาะเวลาเดิน/ถึงเชลฟ์ด้วย Elastic Turn Pop ~160ms ไม่บีบผ่าน 0 จึงไม่กระพริบ) · ตอนเพิ่งแพ็คครบ 100%: คงท่ากระโดดดีใจ 2 จังหวะพร้อมดาวทองกระจาย 1 รอบ แล้วลอยมงกุฎทองค้างไว้ (เคารพ `prefers-reduced-motion`)
  - **ท่านั่งหลับ (`Zzz`) & สะดุ้งตื่น (`!`):** แสดงผังคลัง `WarehouseScene` ตลอดเวลาแม้ยังไม่มี Picklist — ตัวละครที่ไม่มีโต๊ะคอม (`EMP-01..04, 06`) เข้าสู่ท่านั่งหลับ (`public/characters/chibi/sleep/*.png`, 256×256 RGBA, `sleepTopPadRatio = 45/256`) พร้อมหายใจช้า ๆ และฟอง `Zzz` ลอยเมื่อ (1) ยังไม่มี Picklist, (2) พนักงานคนนั้นไม่มีงาน (`need <= 0`), หรือ (3) ไม่มีการสแกนเกิน 3 นาที (`SLEEP_IDLE_MS = 180_000`) · คนที่ครบ 100% ยืนยิ้มใส่มงกุฎทองไม่หลับ · พอเริ่มเดิน/รับสแกน/กดจำลองจะสะดุ้งตื่นพร้อมฟอง **`!`** สีทอง (`wakeT`)
  - **โต๊ะคอมพิวเตอร์ประจำหัวหน้า — กิฟ (`EMP-05`) ชิดขอบประตูฝั่งซ้าย:** ใช้ `public/characters/chibi/desk/emp-05.png` (`512×256` RGBA · 2 เฟรมสลับพิมพ์งานผ่าน `selectDeskTypingFrame`) และ `desk-empty.png` (`256×256` RGBA · โต๊ะคอมว่างวางพิกัด 1:1 ตรงกันเมื่อกิฟลุกเดินไปหยิบของ) · กิฟนั่งทำงานหน้าคอมเป็นค่าเริ่มต้นเสมอ (`isPackerAtDesk`, ไม่หลับ `Zzz` เด็ดขาด) ทั้งตอน `รอรอบเบิก`, ตอนมี Picklist แต่ยังไม่มีการสแกนของกิฟ, หรือเมื่อว่างไม่สแกนเกิน 3 นาที (เดินกลับโต๊ะคอมแทนการหลับ) และลุกเดินออกจากโต๊ะเฉพาะเมื่อมีการสแกนรอบเบิกจริงหรือจำลอง · จุดพัก/หลับของอีก 5 คนอยู่ฝั่งชิดชั้นวางและจัดเว้นระยะอัตโนมัติผ่าน `computeMainAisleHomeSlots`
  - **โหมดทดลองจำลอง (`🧪 ทดลองจำลอง` — 100% Client-Side Sandbox · 0 Firestore):** ปุ่มกดมุมขวาบนของผังคลัง (และใต้ข้อความเมื่อยังไม่มี Picklist) สร้างข้อมูลจำลองชั่วคราวผ่าน `createSimulationScenario` + `advanceSimulationState` จำลองครบทั้งเดิน 8 เฟรมหันหน้า/หันหลัง/COOL, `+1/+2`, การ์ดโดนัทวิ่งจนครบ 100% ฉลองมงกุฎทอง พร้อมแถบควบคุม (`⏸ พัก / ▶ เล่นต่อ`, `⚡ สแกนทันที`, `🔁 เริ่มรอบใหม่`, `✕ ปิดจำลอง`) และ **ปิดอัตโนมัติทันทีเมื่อมีการสแกนจริงจาก PDA เข้ามา (`hasNewLiveScan`)** เพื่อไม่ให้ค้างทับงานหน้างาน
  - ระหว่างรอภาพ PNG โหลดเสร็จ ใช้ `drawSoftFallbackChibi` (ภาพร่าง 2D นุ่ม ๆ ไม่ใช่ 8-bit pixel)

**เพิ่ม/เปลี่ยนภาพ Chibi พนักงาน → ดู skill `packer-avatar-pixellab`** (แนวทาง 2D Chibi Fantasy 256×256 PNG ล่าสุด)
