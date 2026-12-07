# วิธี publish ขึ้น npm (สำหรับ TKK)

Claude ไม่ได้ publish อะไรขึ้น npm ทั้งสิ้น ทำตามขั้นตอนนี้เองหลัง merge PR

แพ็กเกจที่จะออก:
- `actbell` 0.1.0 (ชื่อนี้จองไว้แล้วด้วย 0.0.1 ของ user `actbell`)
- `@actbell/mcp` 0.1.0 (ยังไม่เคยมี ต้อง publish ครั้งแรกจากเครื่องตัวเอง)

## ครั้งแรก: publish จากเครื่องตัวเอง (ประมาณ 10 นาที)

ต้องมี Node 22 ขึ้นไป และ npm 11.5.1 ขึ้นไป (`npm install -g npm@latest`)

```bash
git clone https://github.com/actbell/actbell-js && cd actbell-js
git checkout main && git pull
npm ci
npm run check                          # ต้องผ่านทั้งหมด (build, typecheck, tests, pack)

npm login                              # ล็อกอินเป็น user actbell (ต้องมี 2FA)
npm whoami                             # ต้องขึ้นว่า actbell

# ดูก่อนว่าจะอัปโหลดไฟล์อะไรบ้าง ยังไม่ส่งจริง
npm publish -w actbell --dry-run
npm publish -w @actbell/mcp --access public --dry-run

# ส่งจริง (ต้องทำ actbell ก่อน เพราะ @actbell/mcp ต้องใช้ actbell 0.1.0)
npm publish -w actbell
npm publish -w @actbell/mcp --access public
```

npm จะถามรหัส 2FA (OTP) ตอน publish แต่ละตัว

ตรวจผล:

```bash
npm view actbell version               # 0.1.0
npm view @actbell/mcp version          # 0.1.0
npx -y actbell@0.1.0 --version
npx -y @actbell/mcp --help
```

ถ้า scope `@actbell` ยังไม่ใช่ของ user `actbell` (เช่น ต้องสร้างเป็น org) ให้ไปที่ https://www.npmjs.com/org/create แล้วตั้งชื่อ `actbell` ก่อน

## ครั้งต่อไป: publish ผ่าน GitHub Actions (แนะนำ ไม่ต้องเก็บ token)

ตั้งครั้งเดียวต่อแพ็กเกจ (ทำได้หลังแพ็กเกจมีบน npm แล้ว):
1. npmjs.com → แพ็กเกจ → Settings → Trusted Publisher → GitHub Actions
2. ใส่ Organization `actbell`, Repository `actbell-js`, Workflow `release.yml`, Environment `npm`
3. ใน GitHub repo → Settings → Environments → สร้าง `npm` (แนะนำตั้ง Required reviewers เป็นตัวเอง)
4. หลังตั้งเสร็จ ที่ npm → Settings → Publishing access เลือก "Require two-factor authentication and disallow tokens"

ออกเวอร์ชันใหม่:
1. แก้ `version` ใน `packages/<ชื่อ>/package.json` และ `src/version.ts` ให้ตรงกัน แล้วเพิ่มบันทึกใน CHANGELOG.md, merge เข้า main
2. GitHub → Actions → Release → Run workflow → เลือกแพ็กเกจ, ติ๊ก dry_run ก่อน 1 รอบ แล้วรันอีกครั้งโดยไม่ติ๊ก
3. แพ็กเกจที่ออกทางนี้จะมีป้าย provenance บน npm (ยืนยันว่าสร้างจาก repo นี้)

## หมายเหตุ
- ค่าเริ่มต้นของ SDK ชี้ไปที่ `https://api.actbell.com/v1` ตอนนี้ backend ยังไม่ขึ้นจริง ผู้ใช้ทดสอบกับเครื่องตัวเองได้ด้วย `ACTBELL_BASE_URL`
- `templates` / `boards` ยังเป็น experimental (backend ทำใน sprint 4)
- เลิกใช้ 0.0.1: หลัง 0.1.0 ออกแล้ว สั่ง `npm deprecate actbell@0.0.1 "placeholder, use >=0.1.0"` ได้
