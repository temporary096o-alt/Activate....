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

## Deploying with free models
Local development automatically discovers the AntiGem/OpenCode bridge on the same machine. Deployed copies (Google AI Studio / any external host) automatically use the permanent phone bridge:

- `https://precongressional-subretinal-yuri.ngrok-free.dev/opencode`
- Stable Basic-auth password is built into `server/bridge.ts` (no env vars or API key needed in the UI).

The connection order is: explicit `OPENCODE_SERVER_URL` env override → local OpenCode server on this machine → permanent phone bridge. You can still override it with your own backend if needed:

- `OPENCODE_API_BASE=https://opencode.ai/inference/openai/v1`
- `OPENCODE_API_KEY=<server-side OpenCode access key/token>`
- `OPENCODE_ORG_ID=<org id, if required by the gateway>`
- `OPENCODE_SERVER_URL=https://your-opencode-server.example.com`
- `OPENCODE_SERVER_PASSWORD=<basic auth password, username is "opencode">`

The browser UI never asks for a key when the backend has one of these configured.

Google AI Studio / AI Studio Build automatically provides server-side `GEMINI_API_KEY`: when the OpenCode bridge is not reachable there, the free OpenCode model entries automatically fall back to Gemini through that key (default fallback model: `gemini-helium`, override with `GEMINI_FALLBACK_MODEL`).
