# MCP ทำแทนคนได้แค่ไหน (เทียบกับเมนูในแอป/เว็บ)

สถานะ ณ 20 ธ.ค. 2026 ทดสอบกับ backend main c70410b (หลัง scale plan) บนเครื่อง local แล้ว

## 2 โหมด
- **โหมด API key**: สำหรับระบบอื่นหรือ agent ที่รันเองอัตโนมัติ ทำได้ตาม scope ของ key
- **โหมดล็อกอินแทนเรา** (`ACTBELL_MCP_AUTH=user`): AI ขอเข้าสู่ระบบ → มือถือเด้งให้กดเลข 2 หลักที่ AI แสดง → AI ทำงานในนามเรา ด้วยสิทธิ์ (role) ของเรา ทุกอย่างบันทึกเป็นชื่อเรา ตัดสิทธิ์ได้ทันทีจากมือถือ (หน้าอุปกรณ์ที่เข้าสู่ระบบ จะเห็นชื่อ "ActBell MCP (AI agent)")

ระดับสิทธิ์ที่ตั้งให้ AI: `read` (อ่านอย่างเดียว) / `write` (ค่าเริ่มต้น: งานประจำวัน) / `admin` (ตั้งค่าระบบ) และ server ยังเช็ก role ของคนนั้นซ้ำทุกครั้ง

## เทียบเมนู

| เมนู | AI ทำได้ | Tool |
|---|---|---|
| งานของฉัน / รายการงาน | ✅ | list_tasks, get_task (รวมแชตและประวัติ), my_open_work (งานค้างทุก project เรียงตามด่วน) |
| หน้าแรก (สรุปตัวเลข) | ✅ | task_summary |
| สร้าง/แก้/รับทราบ/ปิดงาน | ✅ | create_task, update_task, acknowledge_task |
| แชตในงาน | ✅ | add_comment |
| กดปุ่มในงาน (Action) | ✅ | press_task_button |
| ส่งแจ้งเตือนจากระบบ | ✅ | send_alert, resolve_alert (โหมด API key) |
| ทดสอบแจ้งเตือนเข้ามือถือตัวเอง | ✅ | send_test_alert |
| การแจ้งเตือนของฉัน | ✅ | my_notifications |
| รายงาน / Dashboard | ✅ | get_report (MTTA/MTTR, รายวัน, ราย project, คนตอบไว, alert ที่ซ้ำบ่อย) |
| Project (สร้าง/แก้/เก็บถาวร/สมาชิก) | ✅ | create_project, update_project, add_project_members, remove_project_member |
| สมาชิก (เปลี่ยน role, ปิดบัญชี, รหัสพนักงาน) | ✅ | update_member |
| เชิญคน | ✅ | invite_member, list_invites, revoke_invite |
| ลิงก์รับแจ้งเตือน (ingest) | ✅ | create/list/revoke_ingest_link |
| API key | ✅ | create/list/revoke_api_key |
| Webhook | ✅ (โหมด API key) | create/list/delete/test_webhook (รวม board.action_triggered, ทุก event มี aggregate.seq และ trace_id) |
| การยกระดับ (escalation) | ✅ | save_escalation_policy, set_project_default_policy |
| ตารางเวร (on-call) | ✅ | save_oncall_schedule, who_is_on_call |
| อุปกรณ์ที่เข้าสู่ระบบ | ✅ | list_signed_in_sessions, sign_out_session |
| แผนก | ✅ | list/create/update/delete_department, set_department_members (เพิ่ม/แก้ได้เฉพาะโหมดล็อกอินแทนเรา) |
| แบบงาน (มีช่องกรอก) / ต้นแบบ | ✅ | list/get/create/update/delete_template, copy_template, create_task ใส่ template + fields ได้ |
| บอร์ด (แบบเดียว) | ✅ | list/get_board, get_board_data, get_board_format, validate_board, create/update/delete_board, create_default_board, press_board_button (ตรวจกับ validator ก่อนบันทึกเสมอ ถ้ามีส่วนที่ถูกตัด จะส่งรายการกลับให้ AI แก้ก่อน) |
| แนบไฟล์/รูปในงาน | ✅ (โหมดล็อกอินแทนเรา) | attach_file (ส่งไฟล์เป็น base64) |
| Google Drive | ❌ ยังไม่มี API | |
| ทีม (teams), ตั้งค่าองค์กร (timezone ฯลฯ), ลบ project | ❌ ยังไม่มี API | |
| แพ็กเกจ/ชำระเงิน | ❌ ตั้งใจไม่ให้ AI ทำ | |
| ลงทะเบียนมือถือ, อนุมัติการเข้าสู่ระบบ | ❌ ตั้งใจไม่ให้ AI ทำ (ต้องเป็นคนกดบนเครื่องเท่านั้น) | |

## ตัวอย่างการใช้
- "สร้างงานให้ช่างสมชายไปเช็กปั๊ม 3 พรุ่งนี้ 9 โมง" → create_task
- "ตั้งลิงก์ให้ n8n ส่งแจ้งเตือนเข้า project โรงงาน" → create_ingest_link (AI นำลิงก์ไปใส่ใน n8n เอง)
- "สรุปเดือนนี้ใครตอบงานช้าที่สุด" → get_report
- AI เขียนโค้ด (Claude Code ฯลฯ): prompt `work_on_task` → อ่านงาน → ตั้ง in_progress → แก้โค้ด → comment ลิงก์ PR → ปิดงานพร้อมบันทึก

## ความปลอดภัยที่ใส่ไว้
- AI ใช้ priority `critical` (โทรทะลุโหมดห้ามรบกวน) ไม่ได้ ถ้าไม่เปิด `ACTBELL_MCP_ALLOW_CRITICAL=1`
- จำกัด project ได้ด้วย `ACTBELL_MCP_PROJECTS`
- tool ที่ลบ/ปิด/กดปุ่มสั่งระบบ ติดป้าย destructive ให้โปรแกรม AI ถามก่อนทำ
- key/ลิงก์ที่สร้างใหม่แสดงครั้งเดียว และบอก AI ให้ใส่ในระบบปลายทาง ห้ามวางในแชต
- token ของโหมดล็อกอินเก็บในไฟล์ที่อ่านได้เฉพาะเจ้าของเครื่อง (mode 600)

## ขั้นต่อไปที่แนะนำ
1. **MCP แบบออนไลน์ที่ mcp.actbell.com พร้อม OAuth**: ผู้ใช้กด "เชื่อมต่อ" ใน Claude/ChatGPT ได้เลย ไม่ต้องติดตั้ง ใช้ได้บนเว็บและมือถือ
2. scope ใหม่ของ API key (`members:write`, `admin:read`, `admin:write`, `reports:read`) ให้ agent ที่รันอัตโนมัติทำงานตั้งค่าได้โดยไม่ต้องใช้ session ของคน (backend ตกลงแล้ว รอทำ)
3. API ที่ยังขาด: teams, ตั้งค่าองค์กร, แนบไฟล์ผ่าน API key (`/v1/attachments` อยู่ใน openapi แต่ backend ยังไม่มี)
