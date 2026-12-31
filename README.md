# CowAgent Console (Preview)

Live web preview imported from [`temporary096o-alt/CowAgent`](https://github.com/temporary096o-alt/CowAgent).

## What's Included
- **Authentic Web Console UI** (`cowagent-web/`): `chat.html`, modular HTML partials (`templates/`), all 16 ordered stylesheets (`static/css/`), client runtime & views (`static/js/`), logos, and vendored libraries (Tailwind, FontAwesome, D3, Highlight.js, Markdown-it, Inter).
- **Node.js + Express Backend** (`server.ts`, `server/`):
  - Recursive `<!--#include ...-->` template rendering matching `channel/web/core/template.py`.
  - Complete API surface for Chat Sessions, Streaming SSE, Agents, Models, Channels, Skills, Tools, MCP, Memory, Knowledge Wiki + Graph, Workspace, Projects, Artifacts, Scheduler, Background Task Board, Approvals, Themes, Menu Editor, Devices, and Live Logs.
  - Seeded with authentic skills, built-in tools, channel definitions, and repository documentation extracted from `temporary096o-alt/CowAgent`.
  - Live AI chat streaming powered server-side by `@google/genai` (`gemini-helium`) via `GEMINI_API_KEY`.

## Scripts
- `npm run dev` — Starts the CowAgent Console server on `http://0.0.0.0:3000`
- `npm run build` — Runs the Vite build check
- `npm start` — Starts the server with Node.js
- `npx --yes tsx --test server/store.test.ts` — Runs unit tests
