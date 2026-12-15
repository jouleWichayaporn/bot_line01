# คู่มือการนำ Classroom LINE Bot ขึ้นออนไลน์ 24 ชม. (Cloud Deployment)

โปรเจกต์นี้ถูกตั้งค่าให้พร้อม Deploy ขึ้น Cloud แล้ว เพื่อให้บอททำงานตลอด 24 ชม. โดยไม่ต้องเปิดคอมพิวเตอร์ทิ้งไว้

---

## สิ่งที่เพิ่ม/ปรับปรุงไว้ให้แล้ว
- **`npm start` & `render.yaml` & `Dockerfile`**: รองรับการรันบน Render, Railway, Koyeb และ Google Cloud Run
- **`.gitignore` & `.env.example`**: ป้องกันไม่ให้ไฟล์ `.env` (ที่มี Key ลับ) หลุดขึ้น GitHub
- **Health Check (`/health`)**: ใช้ให้ระบบ Cloud และ Uptime Monitor เช็กสถานะบอทตลอดเวลา
- **กู้คืนข้อมูลอัตโนมัติ**: หาก Cloud รีสตาร์ทหรือหลับแล้วตื่น ระบบจะดึงสถานะรอบคำถาม (`Rounds`) และประวัติเช็กชื่อวันนี้ (`Attendance`) จาก Google Sheets กลับมาให้อัตโนมัติ

---

## ขั้นตอน Deploy ขึ้น Render.com (แนะนำ - เริ่มใช้งานฟรีได้ทันที)

### 1. นำโค้ดขึ้น GitHub
1. สร้าง Repository ใหม่บน GitHub (แบบ Private หรือ Public ก็ได้ — `.gitignore` จะกันไฟล์ `.env` ไว้ให้แล้ว)
2. เปิด Terminal ในโฟลเดอร์ `C:\test_line_bot` แล้วรัน:
   ```bash
   git init
   git add .
   git commit -m "Prepare Classroom LINE Bot for 24/7 cloud deploy"
   git branch -M main
   git remote add origin https://github.com/<username>/<repo>.git
   git push -u origin main
   ```

### 2. สร้าง Web Service บน Render
1. สมัคร/เข้าสู่ระบบที่ [render.com](https://render.com) ด้วยบัญชี GitHub
2. กด **New +** → **Blueprint** (หรือ **Web Service** แล้วเลือก Repo ที่อัปโหลดไว้)
3. ตั้งค่า **Environment Variables** ให้ตรงกับค่าในไฟล์ `.env` ของเครื่องคุณ:
   - `CHANNEL_ACCESS_TOKEN`
   - `CHANNEL_SECRET`
   - `GAS_WEBAPP_URL`
   - `LIFF_ID`
   - `ADMIN_USER_ID` (ถ้ามีอาจารย์หลายคน ให้คั่นด้วย `,` เช่น `U111...,U222...`)
   - `ADMIN_PIN` *(แนะนำให้ตั้ง เช่น `1234` เพื่อล็อกปุ่ม Export Excel และรีเฟรชบนหน้า Dashboard)*
4. กด Deploy แล้วรอจนขึ้นสถานะ **Live** จากนั้นจะได้ URL ถาวร เช่น `https://classroom-line-bot.onrender.com`

> **เคล็ดลับสำหรับ Render Free Tier (ไม่ให้บอทหลับ):**
> แผนฟรีของ Render จะพักเครื่องหากไม่มีการใช้งานครบ 15 นาที (ทำให้ตอบข้อความแรกช้า ~30 วิ)
> สามารถใช้บริการฟรีอย่าง **UptimeRobot** (`https://uptimerobot.com`) ตั้งให้ยิง HTTP GET ไปที่ `https://<url-ของคุณ>/health` ทุก ๆ 5–10 นาที เพื่อให้เซิร์ฟเวอร์ตื่นอยู่ตลอด 24 ชม. หรือใช้ Railway / Cloud Run ได้เลยครับ

---

## ขั้นตอนตั้งค่า LINE Developers หลังได้ URL ถาวร

1. **LINE Messaging API (LINE Official Account / Developers Console)**:
   - ไปที่ **Messaging API** → **Webhook URL**
   - แก้เป็น: `https://<url-ของคุณ>/webhook`
   - กดปุ่ม **Verify** (ต้องขึ้น Success) และเปิด **Use webhook**
2. **LINE LIFF**:
   - ไปที่แท็บ **LIFF** → กดแก้ไข LIFF App เดิม
   - แก้ **Endpoint URL** เป็น: `https://<url-ของคุณ>/register.html`
3. **ทดสอบใช้งาน**:
   - เปิดเบราว์เซอร์เข้า `https://<url-ของคุณ>/health` (ต้องขึ้น `"status": "ok"`)
   - เปิดหน้า Dashboard ที่ `https://<url-ของคุณ>/dashboard.html`
   - พิมพ์ `menu` ในแชท LINE เพื่อทดสอบปุ่มทั้งหมด
