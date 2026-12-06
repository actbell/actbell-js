# actbell-js

JavaScript/TypeScript tools for [ActBell](https://actbell.com).

| Package | npm | What |
|---|---|---|
| [`packages/actbell`](packages/actbell) | `actbell` | SDK + CLI (`npx actbell send "..."`), webhook verification |
| [`packages/mcp`](packages/mcp) | `@actbell/mcp` | MCP server so AI agents can send alerts and manage tasks, templates and boards |

```bash
npm ci
npm run check      # build, typecheck, unit tests, npm pack dry run
```

Integration tests against a running ActBell backend:

```bash
ACTBELL_IT_BASE_URL=http://localhost:3000/v1 ACTBELL_IT_API_KEY=tk_live_... \
ACTBELL_IT_PROJECT_ID=prj_... ACTBELL_IT_INGEST_TOKEN=ing_... \
npx -w actbell vitest run test/integration
```

Releases: see [PUBLISHING.th.md](PUBLISHING.th.md). What the MCP covers: [MCP-COVERAGE.th.md](MCP-COVERAGE.th.md). Changes: [CHANGELOG.md](CHANGELOG.md).

## ภาษาไทย (สรุป)

- `actbell` คือ SDK + CLI: ส่งแจ้งเตือน (alert) สร้าง/แก้/ปิดงาน จัดการ webhook และตรวจลายเซ็น webhook ใช้ใน Node 20.19+ ไม่มี dependency
- `@actbell/mcp` คือ MCP server ให้ AI agent (Claude ฯลฯ) ส่งแจ้งเตือน สร้างงาน และร่าง template/บอร์ด ค่าเริ่มต้นห้ามใช้ priority `critical` และจำกัด project ได้
- วิธี publish ขึ้น npm อยู่ใน [PUBLISHING.th.md](PUBLISHING.th.md)

MIT
