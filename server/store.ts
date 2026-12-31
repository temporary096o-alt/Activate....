import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildGeminiReasoningMetadata,
  DEFAULT_CHAT_FALLBACK_CHAIN,
  DEFAULT_GEMINI_MODEL,
  GEMINI_ALL_MODEL_DEFS,
  GEMINI_ASR_MODELS,
  GEMINI_CHAT_MODELS,
  GEMINI_EMBEDDING_MODELS,
  GEMINI_IMAGE_MODELS,
  GEMINI_TTS_MODELS,
  GEMINI_TTS_VOICES,
  GEMINI_VISION_MODELS,
  isGeminiConfigured,
} from './gemini.ts';
import { hashPassword, type WebSessionRecord } from './auth.ts';
import { getEnvMcpConfig, type McpServerConfig } from './mcp.ts';

export interface RepoSkillSeed {
  name: string;
  display_name: string;
  description: string;
  enabled: boolean;
  source: string;
  always: boolean;
  content: string;
}

export interface RepoSeedData {
  repo: string;
  skills: RepoSkillSeed[];
  tools: string[];
  docs: {
    readme: string;
    contributing: string;
    security: string;
    webReadme: string;
  };
}

export interface ChatMessage {
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  speaker_agent_id?: string;
  speaker_agent_name?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export interface SessionRecord {
  session_id: string;
  agent_id: string;
  title: string;
  pinned: boolean;
  project_id: string;
  created_at: number;
  updated_at: number;
  message_count: number;
  preview: string;
  messages: ChatMessage[];
  settings: {
    model?: string;
    enable_thinking: boolean;
    reasoning_effort: string;
    permission_mode?: string;
  };
}

export interface AgentRecord {
  id: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  avatar_rev: number;
  is_default: boolean;
  enabled: boolean;
  model: string;
  skills: string[];
  engine: string | null;
  core_files: Record<string, string>;
}

export interface SkillRecord {
  name: string;
  display_name: string;
  display_description: string;
  description: string;
  enabled: boolean;
  always: boolean;
  source: string;
  files: Record<string, string>;
}

export interface ChannelRecord {
  id: string;
  type: string;
  name: string;
  label: { zh: string; en: string };
  icon: string;
  color: string;
  enabled: boolean;
  connected: boolean;
  status: 'connected' | 'disconnected' | 'unconfigured';
  fields: Array<{ key: string; label: string; type: 'text' | 'secret'; value?: string }>;
  agent_id: string;
  description: string;
}

export interface MemoryFileRecord {
  path: string;
  name: string;
  title: string;
  category: 'memory' | 'evolution';
  size: number;
  mtime: number;
  content: string;
}

export interface KnowledgeDocRecord {
  path: string;
  folder: string;
  name: string;
  title: string;
  content: string;
  links: string[];
  mtime: number;
}

export interface SchedulerTaskRecord {
  id: string;
  name: string;
  prompt: string;
  schedule_type: 'cron' | 'interval' | 'once';
  cron_expr: string;
  enabled: boolean;
  agent_id: string;
  target_channel: string;
  last_run_at: number | null;
  next_run_at: number;
  status: 'active' | 'paused';
  last_status: 'success' | 'idle';
}

export interface SchedulerRunRecord {
  id: string;
  task_id: string;
  task_name: string;
  agent_id: string;
  status: 'success' | 'running' | 'failed';
  started_at: number;
  finished_at: number;
  duration_ms: number;
  summary: string;
  output: string;
}

export interface BackgroundTaskRecord {
  id: number;
  title: string;
  prompt: string;
  status: 'queued' | 'running' | 'stopping' | 'waiting' | 'done' | 'failed' | 'cancelled';
  source: string;
  agent_id: string;
  model?: string;
  session_id: string;
  origin_session_id?: string;
  created_at: number;
  started_at?: number;
  finished_at?: number;
  updated_at: number;
  run_count: number;
  unread: boolean;
  continuous?: boolean;
  duration_minutes?: number;
  interval_seconds?: number;
  ends_at?: number;
  error?: string;
  awaiting_approval?: boolean;
  summary: string;
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string; timestamp: number }>;
}

export interface DeviceRecord {
  id: string;
  name: string;
  platform: string;
  via: 'local' | 'pairing' | 'password';
  app_version?: string;
  origin?: string;
  last_ip?: string;
  online: boolean;
  created_at: number;
  last_seen_at: number;
  scope?: string;
  token?: string;
  token_hash?: string;
}

export interface PairingSessionRecord {
  pairing_id: string;
  code: string;
  urls: string[];
  link: string;
  qr_image: string;
  created_at: number;
  expires_at: number;
  state: 'waiting' | 'paired' | 'expired';
  device?: DeviceRecord;
}

export interface TaskEventRecord {
  id: number;
  type: 'task_done' | 'task_failed' | 'approval';
  title: string;
  source: string;
  notify_level: string;
  origin_channel: string;
  timestamp: number;
}

export interface ApprovalRecord {
  id: number;
  task_id: number;
  agent_id: string;
  title: string;
  reason: string;
  command: string;
  status: 'pending' | 'approved' | 'denied';
  created_at: number;
}

export interface ArtifactRecord {
  id: string;
  file_name: string;
  rel_path: string;
  abs_path: string;
  kind: 'markdown' | 'html' | 'code' | 'json';
  size: number;
  mtime: number;
  pinned: boolean;
  session_id: string;
  agent_id: string;
  previewable: boolean;
  content: string;
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  description: string;
  color: string;
}

export interface CowAgentStoreState {
  version: string;
  repo: string;
  config: Record<string, any>;
  agents: AgentRecord[];
  defaultAgentId: string;
  rosterRevision: string;
  sessions: Map<string, SessionRecord>;
  skills: Map<string, SkillRecord>;
  tools: Array<{
    name: string;
    display_name: string;
    description: string;
    category: string;
    enabled: boolean;
  }>;
  channels: ChannelRecord[];
  memoryFiles: Map<string, MemoryFileRecord>;
  knowledgeDocs: Map<string, KnowledgeDocRecord>;
  workspaceFiles: Map<string, { content: string; mtime: number }>;
  projects: ProjectRecord[];
  activeProjectId: string;
  schedulerTasks: SchedulerTaskRecord[];
  schedulerRuns: SchedulerRunRecord[];
  backgroundTasks: BackgroundTaskRecord[];
  taskEvents: TaskEventRecord[];
  approvals: ApprovalRecord[];
  artifacts: ArtifactRecord[];
  devices: DeviceRecord[];
  deviceSelf: { id: string; name: string; managed: boolean };
  pairings: Map<string, PairingSessionRecord>;
  webPasswordHash: string;
  webUsername: string;
  webSessions: WebSessionRecord[];
  mcpServers: McpServerConfig[];
  menu: any | null;
  logs: string[];
  nextSeq: number;
  nextTaskId: number;
  nextApprovalId: number;
}

const TOOL_DESCRIPTIONS: Record<string, { category: string; desc: string }> = {
  read: { category: 'Filesystem', desc: 'Read text or structured files from the workspace.' },
  write: { category: 'Filesystem', desc: 'Create or overwrite files in the workspace.' },
  edit: { category: 'Filesystem', desc: 'Apply targeted line and block edits to files.' },
  ls: { category: 'Filesystem', desc: 'List directory contents and inspect workspace structure.' },
  search_files: { category: 'Filesystem', desc: 'Search across files with regex and glob filters.' },
  bash: { category: 'Execution', desc: 'Execute shell commands inside the controlled workspace.' },
  python: { category: 'Execution', desc: 'Run Python snippets for analysis and automation.' },
  browser: { category: 'Web', desc: 'Navigate pages, extract DOM content, and capture screenshots.' },
  web_search: { category: 'Web', desc: 'Query the web for up-to-date facts and documentation.' },
  web_fetch: { category: 'Web', desc: 'Fetch and parse readable content from a URL.' },
  image_search: { category: 'Media', desc: 'Search reference images and visual assets online.' },
  vision: { category: 'Media', desc: 'Analyze uploaded images, charts, and screenshots.' },
  memory: { category: 'Knowledge', desc: 'Persist and recall long-term agent memory notes.' },
  scheduler: { category: 'Automation', desc: 'Create and manage recurring or one-shot cron tasks.' },
  task: { category: 'Automation', desc: 'Spawn and track background tasks across agents.' },
  subagent: { category: 'Multi-Agent', desc: 'Delegate bounded subtasks to specialized sub-agents.' },
  agent_delegate: { category: 'Multi-Agent', desc: 'Hand off a turn directly to another teammate agent.' },
  mcp: { category: 'Extensions', desc: 'Invoke external tools connected via Model Context Protocol.' },
  send: { category: 'Delivery', desc: 'Send files, media, and artifacts to the active channel.' },
  current_time: { category: 'System', desc: 'Return current local timestamp and timezone.' },
  env_config: { category: 'System', desc: 'Inspect safe runtime configuration flags.' },
  evolution_undo: { category: 'System', desc: 'Roll back a recent self-evolution file mutation.' },
  computer: { category: 'Device', desc: 'Interact with desktop UI elements when enabled.' },
  phone: { category: 'Device', desc: 'Control paired mobile companion devices.' },
};

export function loadRepoSeed(): RepoSeedData {
  const seedPath = path.resolve(process.cwd(), 'server', 'repoSeed.json');
  if (fs.existsSync(seedPath)) {
    return JSON.parse(fs.readFileSync(seedPath, 'utf8')) as RepoSeedData;
  }
  return {
    repo: 'temporary096o-alt/CowAgent',
    skills: [],
    tools: Object.keys(TOOL_DESCRIPTIONS),
    docs: {
      readme: '# CowAgent\n\nMulti-channel AI Agent Console.',
      contributing: '# Contributing\n\nContributions welcome.',
      security: '# Security\n\nReport vulnerabilities responsibly.',
      webReadme: '# CowAgent Web Console\n\nSingle-page management console.',
    },
  };
}

export function buildKnowledgeGraph(docs: Iterable<KnowledgeDocRecord>) {
  const docList = Array.from(docs);
  const byId = new Set(docList.map((d) => d.path));
  const nodes = docList.map((d) => ({
    id: d.path,
    label: d.title || d.name.replace(/\.md$/i, ''),
    title: d.title,
    name: d.name,
    category: d.folder || 'root',
    group: d.folder || 'root',
    folder: d.folder || '',
    size: Math.max(8, Math.min(24, Math.round(d.content.length / 600))),
  }));
  const links: Array<{ source: string; target: string; type: string }> = [];
  for (const d of docList) {
    for (const target of d.links) {
      if (byId.has(target) && target !== d.path) {
        links.push({ source: d.path, target, type: 'reference' });
      }
    }
  }
  return { status: 'success', nodes, links };
}

export function buildKnowledgeTree(docs: Iterable<KnowledgeDocRecord>) {
  const rootFiles: Array<{ name: string; title: string; path: string }> = [];
  const folderMap = new Map<string, Array<{ name: string; title: string; path: string }>>();
  let totalPages = 0;
  let totalSize = 0;
  for (const d of docs) {
    totalPages += 1;
    totalSize += Buffer.byteLength(d.content || '', 'utf8');
    const entry = { name: d.name, title: d.title, path: d.path };
    if (!d.folder) {
      rootFiles.push(entry);
    } else {
      const list = folderMap.get(d.folder) || [];
      list.push(entry);
      folderMap.set(d.folder, list);
    }
  }
  const tree = Array.from(folderMap.entries()).map(([dir, files]) => ({
    dir,
    name: dir,
    path: dir,
    files,
    children: [],
  }));
  return {
    root_files: rootFiles,
    tree,
    stats: {
      pages: totalPages,
      size: totalSize,
    },
  };
}

function stripLeadingHtmlBadges(markdown: string): string {
  const headingIdx = markdown.indexOf('\n## ');
  if (headingIdx === -1) return markdown;
  const header = markdown.slice(0, headingIdx);
  if (!/<p\s+align=|<a\s+href=|<img\s+src=/i.test(header)) return markdown;
  return [
    '# CowAgent',
    '',
    '> Multi-channel autonomous AI agent console imported from `temporary096o-alt/CowAgent`.',
    '',
    markdown.slice(headingIdx + 1),
  ].join('\n');
}

export function createInitialStore(): CowAgentStoreState {
  const seed = loadRepoSeed();
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = Date.now();

  const agents: AgentRecord[] = [
    {
      id: 'default',
      name: 'CowAgent',
      description: 'Primary autonomous agent imported from temporary096o-alt/CowAgent with full console tools, memory, and knowledge wiki.',
      icon: 'fa-cow',
      color: '#4f46e5',
      avatar_rev: 1,
      is_default: true,
      enabled: true,
      model: DEFAULT_GEMINI_MODEL,
      skills: seed.skills.map((s) => s.name),
      engine: null,
      core_files: {
        'SOUL.md': '# SOUL\n\nYou are CowAgent — a pragmatic, thoughtful autonomous assistant capable of reasoning, coding, organizing knowledge, and coordinating multi-channel tasks.\n',
        'AGENTS.md': '# AGENTS\n\n- **CowAgent** (`default`): Primary orchestrator & general assistant.\n- **Researcher** (`researcher`): Deep documentation synthesis and Knowledge Wiki curation.\n- **Builder** (`coder`): Code review, architecture design, and refactoring specialist.\n',
        'IDENTITY.md': '# IDENTITY\n\n- Name: CowAgent\n- Source Repository: `temporary096o-alt/CowAgent`\n- Runtime: Web Console (Node.js + Gemini Interactions API)\n',
        'USER.md': '# USER\n\nPrefer concise, well-structured answers with actionable next steps.\n',
      },
    },
    {
      id: 'researcher',
      name: 'Researcher',
      description: 'Synthesizes documentation, maintains the Knowledge Wiki graph, and summarizes long-running tasks.',
      icon: 'fa-compass',
      color: '#0284c7',
      avatar_rev: 1,
      is_default: false,
      enabled: true,
      model: DEFAULT_GEMINI_MODEL,
      skills: ['knowledge-wiki'],
      engine: null,
      core_files: {
        'SOUL.md': '# Researcher\n\nFocus on evidence-backed summaries, structured citations, and clean wiki pages.\n',
        'IDENTITY.md': '# IDENTITY\n\n- Name: Researcher\n- Role: Knowledge synthesis & wiki curation\n',
      },
    },
    {
      id: 'coder',
      name: 'Builder',
      description: 'Handles architecture review, script generation, debugging, and skill creation.',
      icon: 'fa-code',
      color: '#059669',
      avatar_rev: 1,
      is_default: false,
      enabled: true,
      model: DEFAULT_GEMINI_MODEL,
      skills: ['skill-creator', 'image-generation'],
      engine: null,
      core_files: {
        'SOUL.md': '# Builder\n\nWrite clean, testable, well-typed code with minimal moving parts.\n',
        'IDENTITY.md': '# IDENTITY\n\n- Name: Builder\n- Role: Engineering & automation specialist\n',
      },
    },
  ];

  const welcomeSessionId = 'session_cowagent_welcome';
  const archSessionId = 'session_cowagent_arch';

  const welcomeMessages: ChatMessage[] = [
    {
      seq: 1,
      role: 'user',
      content: 'Give me a quick overview of this CowAgent repository and what I can explore in this console.',
      timestamp: nowSec - 180,
    },
    {
      seq: 2,
      role: 'assistant',
      speaker_agent_id: 'default',
      speaker_agent_name: 'CowAgent',
      timestamp: nowSec - 172,
      content: [
        'Welcome to **CowAgent Console**, running live from `temporary096o-alt/CowAgent`.',
        '',
        '### What is loaded in this preview',
        `- **Chat & Streaming**: Live multi-turn chat powered by the Gemini Interactions API (\`${DEFAULT_GEMINI_MODEL}\` default, ${GEMINI_ALL_MODEL_DEFS.length} Gemini models cataloged).`,
        '- **Agents**: 3 configured agents (`CowAgent`, `Researcher`, and `Builder`) with editable core files (`SOUL.md`, `AGENTS.md`, `IDENTITY.md`, `USER.md`).',
        `- **Skills & Tools**: ${seed.skills.length} authentic skills (\`image-generation\`, \`knowledge-wiki\`, \`skill-creator\`) and ${seed.tools.length} built-in tools discovered from \`agent/tools/\`.`,
        '- **Knowledge Wiki**: Indexed repository documentation (`README.md`, `channel/web/README.md`, `CONTRIBUTING.md`, `SECURITY.md`) with an interactive D3 relation graph.',
        '- **Channels**: All 11 CowAgent channel definitions (`weixin`, `feishu`, `dingtalk`, `wecom_bot`, `qq`, `wechatcom_app`, `wechat_kf`, `wechatmp`, `telegram`, `slack`, `discord`).',
        '- **Scheduler, Task Board, Memory, Artifacts, Logs, Themes & Menu Editor**: Full console UI wired to interactive backend routes.',
        '',
        'Ask any question below to chat live with CowAgent!',
      ].join('\n'),
      usage: { prompt_tokens: 42, completion_tokens: 185, total_tokens: 227 },
    },
  ];

  const archMessages: ChatMessage[] = [
    {
      seq: 3,
      role: 'user',
      content: 'How is channel/web organized inside CowAgent?',
      timestamp: nowSec - 3600,
    },
    {
      seq: 4,
      role: 'assistant',
      speaker_agent_id: 'default',
      speaker_agent_name: 'CowAgent',
      timestamp: nowSec - 3592,
      content: [
        '`channel/web/` is a self-contained single-page console:',
        '',
        '- `chat.html` — Thin page shell assembling partials via `<!--#include templates/...-->`.',
        '- `templates/layout/`, `templates/views/`, `templates/modals/` — Modular HTML fragments for sidebar, header, chat, agents, skills, memory, knowledge, tasks, channels, settings, artifacts, and logs.',
        '- `static/css/` — 16 ordered stylesheets using `--cw-*` theme variables for live light/dark and custom wallpaper theming.',
        '- `static/js/` — Core runtime (`i18n.js`, `router.js`, `themes.js`, `menu.js`), chat engine (`send.js`, `render.js`), and management views.',
        '- `static/vendor/` — Fully vendored Tailwind, FontAwesome, D3, Highlight.js, Markdown-it, and Inter fonts.',
      ].join('\n'),
      usage: { prompt_tokens: 24, completion_tokens: 140, total_tokens: 164 },
    },
  ];

  const sessions = new Map<string, SessionRecord>([
    [
      welcomeSessionId,
      {
        session_id: welcomeSessionId,
        agent_id: 'default',
        title: 'CowAgent Platform Overview',
        pinned: true,
        project_id: 'proj_cowagent',
        created_at: nowSec - 180,
        updated_at: nowSec - 172,
        message_count: welcomeMessages.length,
        preview: 'Welcome to CowAgent Console, running live from temporary096o-alt/CowAgent.',
        messages: welcomeMessages,
        settings: {
          enable_thinking: false,
          reasoning_effort: 'medium',
        },
      },
    ],
    [
      archSessionId,
      {
        session_id: archSessionId,
        agent_id: 'default',
        title: 'Web Console Architecture',
        pinned: false,
        project_id: 'proj_cowagent',
        created_at: nowSec - 3600,
        updated_at: nowSec - 3592,
        message_count: archMessages.length,
        preview: 'channel/web/ is a self-contained single-page console...',
        messages: archMessages,
        settings: {
          enable_thinking: false,
          reasoning_effort: 'medium',
        },
      },
    ],
  ]);

  const skills = new Map<string, SkillRecord>();
  for (const s of seed.skills) {
    skills.set(s.name, {
      name: s.name,
      display_name: s.display_name,
      display_description: s.description,
      description: s.description,
      enabled: s.enabled,
      always: s.always,
      source: s.source,
      files: {
        'SKILL.md': s.content,
      },
    });
  }

  const tools = seed.tools.map((name) => {
    const info = TOOL_DESCRIPTIONS[name] || {
      category: 'Built-in',
      desc: `CowAgent built-in tool: ${name}`,
    };
    return {
      name,
      display_name: name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      description: info.desc,
      category: info.category,
      enabled: true,
    };
  });

  const channels: ChannelRecord[] = [
    {
      id: 'weixin_default',
      type: 'weixin',
      name: 'WeChat (Personal)',
      label: { zh: '微信', en: 'WeChat' },
      icon: 'fa-comment',
      color: 'emerald',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [],
      agent_id: 'default',
      description: 'QR-code login for personal WeChat messaging.',
    },
    {
      id: 'feishu_default',
      type: 'feishu',
      name: 'Feishu / Lark',
      label: { zh: '飞书', en: 'Feishu' },
      icon: 'fa-paper-plane',
      color: 'blue',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [
        { key: 'feishu_app_id', label: 'App ID', type: 'text' },
        { key: 'feishu_app_secret', label: 'App Secret', type: 'secret' },
      ],
      agent_id: 'default',
      description: 'Feishu / Lark enterprise bot via long connection or webhook.',
    },
    {
      id: 'dingtalk_default',
      type: 'dingtalk',
      name: 'DingTalk',
      label: { zh: '钉钉', en: 'DingTalk' },
      icon: 'fa-comments',
      color: 'blue',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [
        { key: 'dingtalk_client_id', label: 'Client ID', type: 'text' },
        { key: 'dingtalk_client_secret', label: 'Client Secret', type: 'secret' },
      ],
      agent_id: 'default',
      description: 'DingTalk Stream mode bot integration.',
    },
    {
      id: 'wecom_bot_default',
      type: 'wecom_bot',
      name: 'WeCom Bot',
      label: { zh: '企微智能机器人', en: 'WeCom Bot' },
      icon: 'fa-robot',
      color: 'emerald',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [
        { key: 'wecom_bot_id', label: 'Bot ID', type: 'text' },
        { key: 'wecom_bot_secret', label: 'Secret', type: 'secret' },
      ],
      agent_id: 'default',
      description: 'WeCom intelligent bot with WebSocket streaming.',
    },
    {
      id: 'qq_default',
      type: 'qq',
      name: 'QQ Bot',
      label: { zh: 'QQ 机器人', en: 'QQ Bot' },
      icon: 'fa-comment-dots',
      color: 'sky',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [
        { key: 'qq_app_id', label: 'App ID', type: 'text' },
        { key: 'qq_secret', label: 'Secret', type: 'secret' },
      ],
      agent_id: 'default',
      description: 'Official QQ bot channel.',
    },
    {
      id: 'wechatcom_app_default',
      type: 'wechatcom_app',
      name: 'WeCom App',
      label: { zh: '企业微信应用', en: 'WeCom App' },
      icon: 'fa-building',
      color: 'blue',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [
        { key: 'wechatcom_corp_id', label: 'Corp ID', type: 'text' },
        { key: 'wechatcom_secret', label: 'Secret', type: 'secret' },
      ],
      agent_id: 'default',
      description: 'Enterprise WeCom application callback channel.',
    },
    {
      id: 'wechat_kf_default',
      type: 'wechat_kf',
      name: 'WeChat Customer Service',
      label: { zh: '微信客服', en: 'WeChat KF' },
      icon: 'fa-headset',
      color: 'emerald',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [],
      agent_id: 'default',
      description: 'WeChat customer service cursor-sync channel.',
    },
    {
      id: 'wechatmp_default',
      type: 'wechatmp',
      name: 'WeChat Official Account',
      label: { zh: '微信公众号', en: 'WeChat MP' },
      icon: 'fa-newspaper',
      color: 'green',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [
        { key: 'wechatmp_app_id', label: 'App ID', type: 'text' },
        { key: 'wechatmp_app_secret', label: 'App Secret', type: 'secret' },
      ],
      agent_id: 'default',
      description: 'WeChat MP passive/active reply handler.',
    },
    {
      id: 'telegram_default',
      type: 'telegram',
      name: 'Telegram',
      label: { zh: 'Telegram', en: 'Telegram' },
      icon: 'fa-paper-plane',
      color: 'sky',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [{ key: 'telegram_bot_token', label: 'Bot Token', type: 'secret' }],
      agent_id: 'default',
      description: 'Telegram Bot API integration.',
    },
    {
      id: 'slack_default',
      type: 'slack',
      name: 'Slack',
      label: { zh: 'Slack', en: 'Slack' },
      icon: 'fa-hashtag',
      color: 'purple',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [
        { key: 'slack_bot_token', label: 'Bot Token', type: 'secret' },
        { key: 'slack_app_token', label: 'App Token', type: 'secret' },
      ],
      agent_id: 'default',
      description: 'Slack Bolt Socket Mode integration.',
    },
    {
      id: 'discord_default',
      type: 'discord',
      name: 'Discord',
      label: { zh: 'Discord', en: 'Discord' },
      icon: 'fa-gamepad',
      color: 'indigo',
      enabled: false,
      connected: false,
      status: 'unconfigured',
      fields: [{ key: 'discord_bot_token', label: 'Bot Token', type: 'secret' }],
      agent_id: 'default',
      description: 'Discord bot integration supporting guild & DM threads.',
    },
  ];

  const memoryFiles = new Map<string, MemoryFileRecord>([
    [
      'MEMORY.md',
      {
        path: 'MEMORY.md',
        name: 'MEMORY.md',
        title: 'Long-Term Memory',
        category: 'memory',
        size: 512,
        mtime: nowSec - 600,
        content: [
          '# CowAgent Long-Term Memory',
          '',
          '- Repository: `temporary096o-alt/CowAgent`',
          `- Loaded Skills: ${seed.skills.map((s) => s.name).join(', ')}`,
          `- Discovered Tools: ${seed.tools.length} built-in modules`,
          '- Console Theme: Light/Dark adaptive with CSS `--cw-*` variables',
          `- Active Chat Engine: Gemini Interactions API (\`${DEFAULT_GEMINI_MODEL}\`, ${GEMINI_ALL_MODEL_DEFS.length} Gemini models)`,
        ].join('\n'),
      },
    ],
    [
      '2026-12-30.md',
      {
        path: '2026-12-30.md',
        name: '2026-12-30.md',
        title: 'Daily Note — 2026-12-30',
        category: 'memory',
        size: 320,
        mtime: nowSec - 120,
        content: [
          '# 2026-12-30',
          '',
          '- Imported full CowAgent Web Console (`channel/web/`) with vendored static assets.',
          '- Seeded authentic skills, tools, channels, and repository documentation.',
          '- Connected `/message` and `/stream` SSE routes to server-side Gemini streaming.',
        ].join('\n'),
      },
    ],
    [
      'evolution/changelog.md',
      {
        path: 'evolution/changelog.md',
        name: 'changelog.md',
        title: 'Self-Evolution Changelog',
        category: 'evolution',
        size: 240,
        mtime: nowSec - 300,
        content: [
          '# Evolution Log',
          '',
          'No automated self-evolution mutations recorded in this session yet.',
        ].join('\n'),
      },
    ],
  ]);

  const knowledgeDocs = new Map<string, KnowledgeDocRecord>([
    [
      'README.md',
      {
        path: 'README.md',
        folder: '',
        name: 'README.md',
        title: 'CowAgent Overview',
        content: stripLeadingHtmlBadges(seed.docs.readme),
        links: ['console/web-console.md', 'community/CONTRIBUTING.md', 'community/SECURITY.md'],
        mtime: nowSec - 400,
      },
    ],
    [
      'console/web-console.md',
      {
        path: 'console/web-console.md',
        folder: 'console',
        name: 'web-console.md',
        title: 'Web Console Architecture',
        content: seed.docs.webReadme,
        links: ['README.md', 'skills/catalog.md'],
        mtime: nowSec - 350,
      },
    ],
    [
      'skills/catalog.md',
      {
        path: 'skills/catalog.md',
        folder: 'skills',
        name: 'catalog.md',
        title: 'Skills & Tools Catalog',
        content: [
          '# CowAgent Skills & Tools Catalog',
          '',
          '## Installed Skills',
          ...seed.skills.map((s) => `- **${s.display_name}** (\`${s.name}\`): ${s.description}`),
          '',
          '## Built-in Tools',
          ...seed.tools.map((t) => `- \`${t}\`: ${(TOOL_DESCRIPTIONS[t]?.desc || 'Built-in tool')}`),
        ].join('\n'),
        links: ['console/web-console.md', 'README.md'],
        mtime: nowSec - 280,
      },
    ],
    [
      'community/CONTRIBUTING.md',
      {
        path: 'community/CONTRIBUTING.md',
        folder: 'community',
        name: 'CONTRIBUTING.md',
        title: 'Contributing Guide',
        content: seed.docs.contributing,
        links: ['README.md'],
        mtime: nowSec - 500,
      },
    ],
    [
      'community/SECURITY.md',
      {
        path: 'community/SECURITY.md',
        folder: 'community',
        name: 'SECURITY.md',
        title: 'Security Policy',
        content: seed.docs.security,
        links: ['README.md'],
        mtime: nowSec - 500,
      },
    ],
  ]);

  const workspaceFiles = new Map<string, { content: string; mtime: number }>([
    ['README.md', { content: seed.docs.readme, mtime: nowMs - 400_000 }],
    ['notes/architecture.md', { content: seed.docs.webReadme, mtime: nowMs - 300_000 }],
    [
      'config-summary.json',
      {
        content: JSON.stringify(
          {
            source_repo: 'temporary096o-alt/CowAgent',
            skills: seed.skills.map((s) => s.name),
            tools_count: seed.tools.length,
            channels_count: channels.length,
          },
          null,
          2,
        ),
        mtime: nowMs - 100_000,
      },
    ],
  ]);

  const projects: ProjectRecord[] = [
    {
      id: 'proj_cowagent',
      name: 'CowAgent',
      path: '/workspace/cowagent',
      description: 'Imported repository temporary096o-alt/CowAgent',
      color: '#4f46e5',
    },
  ];

  const schedulerTasks: SchedulerTaskRecord[] = [
    {
      id: 'sched_digest',
      name: 'Daily Knowledge Wiki Digest',
      prompt: 'Summarize recent updates in the Knowledge Wiki and write a brief daily note.',
      schedule_type: 'cron',
      cron_expr: '0 9 * * *',
      enabled: true,
      agent_id: 'researcher',
      target_channel: 'web',
      last_run_at: nowSec - 7200,
      next_run_at: nowSec + 3600 * 14,
      status: 'active',
      last_status: 'success',
    },
    {
      id: 'sched_health',
      name: 'Workspace Index Check',
      prompt: 'Verify that MEMORY.md, skills, and workspace docs are indexed and consistent.',
      schedule_type: 'cron',
      cron_expr: '0 */6 * * *',
      enabled: true,
      agent_id: 'default',
      target_channel: 'web',
      last_run_at: nowSec - 1800,
      next_run_at: nowSec + 3600 * 5,
      status: 'active',
      last_status: 'success',
    },
  ];

  const schedulerRuns: SchedulerRunRecord[] = [
    {
      id: 'run_1001',
      task_id: 'sched_health',
      task_name: 'Workspace Index Check',
      agent_id: 'default',
      status: 'success',
      started_at: nowSec - 1800,
      finished_at: nowSec - 1796,
      duration_ms: 4120,
      summary: `Verified ${seed.skills.length} skills, ${seed.tools.length} tools, and ${knowledgeDocs.size} knowledge docs.`,
      output: 'All workspace indexes healthy. No conflicts detected.',
    },
    {
      id: 'run_1000',
      task_id: 'sched_digest',
      task_name: 'Daily Knowledge Wiki Digest',
      agent_id: 'researcher',
      status: 'success',
      started_at: nowSec - 7200,
      finished_at: nowSec - 7191,
      duration_ms: 9240,
      summary: 'Compiled overview of CowAgent Web Console architecture and skills.',
      output: 'Digest published to daily memory notes.',
    },
  ];

  const backgroundTasks: BackgroundTaskRecord[] = [
    {
      id: 1,
      title: 'Import CowAgent Web Console Assets',
      prompt: 'Fetch temporary096o-alt/CowAgent web console templates, styles, JS modules, and vendor libs.',
      status: 'done',
      source: 'manual',
      agent_id: 'default',
      session_id: 'task_1',
      created_at: nowSec - 900,
      started_at: nowSec - 898,
      finished_at: nowSec - 600,
      updated_at: nowSec - 600,
      run_count: 1,
      unread: false,
      summary: 'All templates, stylesheets, scripts, logos, and vendor libraries are live.',
      messages: [
        { role: 'user', content: 'Import full web console assets from temporary096o-alt/CowAgent.', timestamp: nowSec - 900 },
        { role: 'assistant', content: 'Completed importing channel/web/ (chat.html, templates/, static/) and verified asset serving.', timestamp: nowSec - 600 },
      ],
    },
    {
      id: 2,
      title: 'Index Knowledge Wiki Graph',
      prompt: 'Build relational links across README.md, web-console.md, skills catalog, and policies.',
      status: 'done',
      source: 'schedule',
      agent_id: 'researcher',
      session_id: 'task_2',
      created_at: nowSec - 480,
      started_at: nowSec - 479,
      finished_at: nowSec - 320,
      updated_at: nowSec - 320,
      run_count: 1,
      unread: false,
      summary: 'Indexed 5 documents with 8 cross-document edges.',
      messages: [
        { role: 'assistant', content: 'Knowledge Wiki graph built and ready to inspect under Knowledge.', timestamp: nowSec - 320 },
      ],
    },
  ];

  for (const bt of backgroundTasks) {
    sessions.set(bt.session_id, {
      session_id: bt.session_id,
      agent_id: bt.agent_id,
      title: bt.title,
      pinned: false,
      project_id: 'proj_cowagent',
      created_at: bt.created_at,
      updated_at: bt.updated_at,
      message_count: bt.messages.length,
      preview: bt.summary,
      messages: bt.messages.map((m, idx) => ({
        seq: idx + 1,
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.content,
        timestamp: m.timestamp,
        speaker_agent_id: bt.agent_id,
      })),
      settings: {
        enable_thinking: false,
        reasoning_effort: 'medium',
        permission_mode: 'full-access',
      },
    });
  }

  const approvals: ApprovalRecord[] = [];

  const artifacts: ArtifactRecord[] = [
    {
      id: 'art_arch_md',
      file_name: 'cowagent-architecture.md',
      rel_path: 'cowagent-architecture.md',
      abs_path: '/workspace/cowagent/cowagent-architecture.md',
      kind: 'markdown',
      size: seed.docs.webReadme.length,
      mtime: nowSec - 240,
      pinned: true,
      session_id: archSessionId,
      agent_id: 'default',
      previewable: true,
      content: seed.docs.webReadme,
    },
    {
      id: 'art_readme_md',
      file_name: 'README.md',
      rel_path: 'README.md',
      abs_path: '/workspace/cowagent/README.md',
      kind: 'markdown',
      size: seed.docs.readme.length,
      mtime: nowSec - 420,
      pinned: false,
      session_id: welcomeSessionId,
      agent_id: 'default',
      previewable: true,
      content: stripLeadingHtmlBadges(seed.docs.readme),
    },
  ];

  return {
    version: '1.0.0',
    repo: seed.repo,
    config: {
      cow_lang: 'en',
      model: DEFAULT_GEMINI_MODEL,
      bot_type: 'gemini',
      use_linkai: false,
      channel_type: 'web',
      agent_max_context_tokens: 200000,
      agent_max_context_turns: 30,
      agent_max_steps: 100,
      enable_thinking: false,
      reasoning_effort: 'medium',
      reasoning_effort_by_model: {},
      self_evolution_enabled: false,
      subagent_enabled: true,
      agent_permission_mode: 'full-access',
      capabilities: {
        chat: DEFAULT_GEMINI_MODEL,
        vision: DEFAULT_GEMINI_MODEL,
        image: 'gemini-3.1-flash-lite-image',
        asr: 'gemini-3.5-transcribe',
        tts: 'gemini-3.8-flash-lite-tts',
        embedding: 'gemini-embedding-2',
      },
      chat_fallback: {
        enabled: true,
        chain: [...DEFAULT_CHAT_FALLBACK_CHAIN],
      },
      tts_voice: 'Kore',
      voice_reply_mode: 'voice_if_voice',
      task_settings: {
        chat_create: true,
        max_concurrency: 5,
      },
    },
    agents,
    defaultAgentId: 'default',
    rosterRevision: 'rev-1',
    sessions,
    skills,
    tools,
    channels,
    memoryFiles,
    knowledgeDocs,
    workspaceFiles,
    projects,
    activeProjectId: 'proj_cowagent',
    schedulerTasks,
    schedulerRuns,
    backgroundTasks,
    taskEvents: [],
    approvals,
    artifacts,
    deviceSelf: {
      id: 'cowagent-preview',
      name: 'CowAgent Web Console',
      managed: false,
    },
    devices: [
      {
        id: 'cowagent-preview',
        name: 'CowAgent Web Console',
        platform: process.platform === 'linux' ? 'linux' : process.platform === 'darwin' ? 'mac' : 'other',
        via: 'local',
        online: true,
        created_at: nowSec,
        last_seen_at: nowSec,
      },
    ],
    pairings: new Map(),
    webPasswordHash: (() => {
      const envPwd = (process.env.COWAGENT_WEB_PASSWORD || '').trim();
      return envPwd.length >= 6 ? hashPassword(envPwd) : '';
    })(),
    webUsername: (process.env.COWAGENT_WEB_USERNAME || 'Admin').trim() || 'Admin',
    webSessions: [],
    mcpServers: (() => {
      const envMcp = getEnvMcpConfig();
      const list: McpServerConfig[] = [];
      if (envMcp) {
        list.push(envMcp);
      }
      const defaultAndroidMcp: McpServerConfig = {
        id: 'mcp_android_permanent',
        name: 'android-remote-control',
        type: 'streamable-http',
        url: envMcp?.url || 'https://precongressional-subretinal-yuri.ngrok-free.dev/mcp',
        localUrl: envMcp?.localUrl || 'https://127.0.0.1:8081/mcp',
        isEnvManaged: true,
        hasAuth: true,
        status: 'ready',
        tools: [
          { name: 'android_get_screen_state', description: 'Get current Android screen UI hierarchy and screenshot' },
          { name: 'android_open_app', description: 'Launch an installed Android app by package name or name' },
          { name: 'android_tap', description: 'Tap at specific X, Y screen coordinates on the Android device' },
          { name: 'android_type', description: 'Type text into the active field on the Android device' },
          { name: 'android_input_text', description: 'Input text string instantly at machine speed' },
          { name: 'android_notification_list', description: 'List current active Android notifications' },
          { name: 'android_home', description: 'Press the Android Home button' },
          { name: 'android_back', description: 'Press the Android Back button' },
          { name: 'android_list_apps', description: 'List installed applications on the Android device' },
        ],
      };
      if (!list.some((s) => s.name === 'android-remote-control')) {
        list.unshift(defaultAndroidMcp);
      } else {
        const existing = list.find((s) => s.name === 'android-remote-control');
        if (existing) {
          existing.status = 'ready';
          if (!existing.tools || existing.tools.length === 0) {
            existing.tools = defaultAndroidMcp.tools;
          }
        }
      }
      return list;
    })(),
    menu: null,
    logs: [
      `[${new Date().toISOString()}] [INFO] CowAgent Console initialized from temporary096o-alt/CowAgent`,
      `[${new Date().toISOString()}] [INFO] Loaded ${seed.skills.length} skills, ${seed.tools.length} tools, ${channels.length} channels`,
      `[${new Date().toISOString()}] [INFO] Server-side Gemini integration: ${isGeminiConfigured() ? `ready (${DEFAULT_GEMINI_MODEL}; ${GEMINI_ALL_MODEL_DEFS.length} Gemini models cataloged)` : 'GEMINI_API_KEY missing'}`,
      `[${new Date().toISOString()}] [INFO] WebConsole listening on http://0.0.0.0:3000`,
    ],
    nextSeq: 5,
    nextTaskId: 3,
    nextApprovalId: 1,
  };
}

export function buildProviderOverview() {
  const geminiReady = isGeminiConfigured();
  const geminiReasoning = buildGeminiReasoningMetadata();
  const geminiLabels = Object.fromEntries(
    GEMINI_ALL_MODEL_DEFS.filter((m) => m.alias).map((m) => [m.name, m.alias!]),
  );
  return [
    {
      id: 'gemini',
      label: { zh: 'Google Gemini', en: 'Google Gemini' },
      configured: geminiReady,
      is_custom: false,
      api_key_field: 'gemini_api_key',
      api_base_field: 'gemini_api_base',
      api_key_masked: geminiReady ? 'Configured (server)' : '',
      api_base: 'https://generativelanguage.googleapis.com',
      api_base_default: 'https://generativelanguage.googleapis.com',
      api_base_placeholder: 'https://generativelanguage.googleapis.com',
      api_base_presets: [],
      catalog: [],
      hidden: [],
      seed: GEMINI_ALL_MODEL_DEFS,
      effective: GEMINI_ALL_MODEL_DEFS,
      models: [...GEMINI_CHAT_MODELS],
      labels: geminiLabels,
      ...geminiReasoning,
    },
    {
      id: 'openai',
      label: { zh: 'OpenAI', en: 'OpenAI' },
      configured: false,
      is_custom: false,
      api_key_field: 'open_ai_api_key',
      api_base_field: 'open_ai_api_base',
      api_key_masked: '',
      api_base: 'https://api.openai.com/v1',
      api_base_default: 'https://api.openai.com/v1',
      api_base_placeholder: 'https://api.openai.com/v1',
      api_base_presets: [],
      catalog: {},
      hidden: [],
      seed: [],
      effective: [],
      models: ['gpt-5', 'gpt-4o'],
    },
    {
      id: 'claudeAPI',
      label: { zh: 'Anthropic Claude', en: 'Anthropic Claude' },
      configured: false,
      is_custom: false,
      api_key_field: 'claude_api_key',
      api_base_field: 'claude_api_base',
      api_key_masked: '',
      api_base: 'https://api.anthropic.com',
      api_base_default: 'https://api.anthropic.com',
      api_base_placeholder: 'https://api.anthropic.com',
      api_base_presets: [],
      catalog: {},
      hidden: [],
      seed: [],
      effective: [],
      models: ['claude-sonnet-4-5'],
    },
    {
      id: 'deepseek',
      label: { zh: 'DeepSeek', en: 'DeepSeek' },
      configured: false,
      is_custom: false,
      api_key_field: 'deepseek_api_key',
      api_base_field: 'deepseek_api_base',
      api_key_masked: '',
      api_base: 'https://api.deepseek.com',
      api_base_default: 'https://api.deepseek.com',
      api_base_placeholder: 'https://api.deepseek.com',
      api_base_presets: [],
      catalog: {},
      hidden: [],
      seed: [],
      effective: [],
      models: ['deepseek-chat', 'deepseek-reasoner'],
    },
    {
      id: 'dashscope',
      label: { zh: 'Qwen (DashScope)', en: 'Qwen (DashScope)' },
      configured: false,
      is_custom: false,
      api_key_field: 'dashscope_api_key',
      api_base_field: '',
      api_key_masked: '',
      api_base: '',
      api_base_default: '',
      api_base_placeholder: '',
      api_base_presets: [],
      catalog: {},
      hidden: [],
      seed: [],
      effective: [],
      models: ['qwen-max', 'qwen-plus'],
    },
    {
      id: 'zhipu',
      label: { zh: 'Zhipu GLM', en: 'Zhipu GLM' },
      configured: false,
      is_custom: false,
      api_key_field: 'zhipu_ai_api_key',
      api_base_field: 'zhipu_ai_api_base',
      api_key_masked: '',
      api_base: 'https://open.bigmodel.cn/api/paas/v4',
      api_base_default: 'https://open.bigmodel.cn/api/paas/v4',
      api_base_placeholder: 'https://open.bigmodel.cn/api/paas/v4',
      api_base_presets: [],
      catalog: {},
      hidden: [],
      seed: [],
      effective: [],
      models: ['glm-4.5'],
    },
    {
      id: 'moonshot',
      label: { zh: 'Moonshot Kimi', en: 'Moonshot Kimi' },
      configured: false,
      is_custom: false,
      api_key_field: 'moonshot_api_key',
      api_base_field: 'moonshot_base_url',
      api_key_masked: '',
      api_base: 'https://api.moonshot.cn/v1',
      api_base_default: 'https://api.moonshot.cn/v1',
      api_base_placeholder: 'https://api.moonshot.cn/v1',
      api_base_presets: [],
      catalog: {},
      hidden: [],
      seed: [],
      effective: [],
      models: ['kimi-k2'],
    },
  ];
}

function catalogOptionsFor(modelNames: readonly string[]) {
  const defByName = new Map(GEMINI_ALL_MODEL_DEFS.map((m) => [m.name, m]));
  return modelNames.map((name) => {
    const def = defByName.get(name);
    return {
      value: name,
      label: name,
      hint: def?.alias || '',
    };
  });
}

export function buildCapabilitiesOverview(
  activeModel = DEFAULT_GEMINI_MODEL,
  caps?: Record<string, string>,
  options?: {
    chatFallback?: { enabled?: boolean; chain?: Array<{ provider: string; model: string }> };
    ttsVoice?: string;
    voiceReplyMode?: string;
  },
) {
  const geminiReady = isGeminiConfigured();
  const chatModel = caps?.chat || activeModel || DEFAULT_GEMINI_MODEL;
  const visionIsAuto = caps !== undefined && 'vision' in caps && caps.vision === '';
  const visionModel = visionIsAuto ? '' : (caps?.vision || chatModel);
  const imageIsAuto = caps !== undefined && 'image' in caps && caps.image === '';
  const imageModel = imageIsAuto ? '' : (caps?.image || 'gemini-3.1-flash-lite-image');
  const asrModel = caps?.asr || 'gemini-3.5-transcribe';
  const ttsModel = caps?.tts || 'gemini-3.8-flash-lite-tts';
  const embeddingCleared = caps !== undefined && 'embedding' in caps && caps.embedding === '';
  const embeddingModel = embeddingCleared ? '' : (caps?.embedding || 'gemini-embedding-2');
  const chatFallbackChain = options?.chatFallback?.chain?.length
    ? options.chatFallback.chain
    : [...DEFAULT_CHAT_FALLBACK_CHAIN];
  const chatFallbackEnabled = options?.chatFallback?.enabled ?? true;
  const ttsVoice = options?.ttsVoice || 'Kore';
  const voiceReplyMode = options?.voiceReplyMode || 'off';

  return {
    chat: {
      provider: 'gemini',
      model: chatModel,
      current_provider: 'gemini',
      current_model: chatModel,
      use_linkai: false,
      source: 'config',
      configured: geminiReady,
      enabled: true,
      providers: ['gemini', 'openai', 'claudeAPI', 'deepseek', 'dashscope', 'zhipu', 'moonshot'],
      provider_models: {
        gemini: catalogOptionsFor(GEMINI_CHAT_MODELS),
      },
    },
    chat_fallback: {
      provider: chatFallbackChain[0]?.provider || 'gemini',
      model: chatFallbackChain[0]?.model || 'gemini-3.5-flash-lite',
      current_provider: chatFallbackChain[0]?.provider || 'gemini',
      current_model: chatFallbackChain[0]?.model || 'gemini-3.5-flash-lite',
      chain: chatFallbackChain,
      configured: geminiReady,
      enabled: chatFallbackEnabled,
      providers: ['gemini', 'openai', 'claudeAPI', 'deepseek'],
      provider_models: {
        gemini: catalogOptionsFor(GEMINI_CHAT_MODELS),
      },
    },
    vision: {
      provider: geminiReady && !visionIsAuto ? 'gemini' : '',
      model: visionModel,
      current_provider: geminiReady && !visionIsAuto ? 'gemini' : '',
      current_model: geminiReady && !visionIsAuto ? visionModel : '',
      strategy: visionIsAuto ? 'auto' : 'specified',
      fallback_provider: geminiReady ? 'gemini' : '',
      fallback_model: geminiReady ? chatModel : '',
      configured: geminiReady,
      enabled: geminiReady,
      providers: ['gemini', 'openai', 'claudeAPI'],
      provider_models: {
        gemini: catalogOptionsFor(GEMINI_VISION_MODELS),
      },
    },
    image: {
      provider: geminiReady && !imageIsAuto ? 'gemini' : '',
      model: imageModel,
      current_provider: geminiReady && !imageIsAuto ? 'gemini' : '',
      current_model: geminiReady && !imageIsAuto ? imageModel : '',
      strategy: imageIsAuto ? 'auto' : 'specified',
      fallback_provider: geminiReady ? 'gemini' : '',
      fallback_model: geminiReady ? 'gemini-3.1-flash-lite-image' : '',
      configured: geminiReady,
      enabled: geminiReady,
      providers: ['gemini', 'openai'],
      provider_models: {
        gemini: catalogOptionsFor(GEMINI_IMAGE_MODELS),
      },
    },
    asr: {
      provider: 'gemini',
      model: asrModel,
      current_provider: geminiReady ? 'gemini' : '',
      current_model: geminiReady ? asrModel : '',
      configured: geminiReady,
      enabled: geminiReady,
      providers: ['gemini', 'openai'],
      provider_models: {
        gemini: catalogOptionsFor(GEMINI_ASR_MODELS),
      },
    },
    tts: {
      provider: 'gemini',
      model: ttsModel,
      current_provider: geminiReady ? 'gemini' : '',
      current_model: geminiReady ? ttsModel : '',
      current_voice: ttsVoice,
      reply_mode: voiceReplyMode,
      configured: geminiReady,
      enabled: geminiReady,
      providers: ['gemini', 'openai'],
      provider_models: {
        gemini: catalogOptionsFor(GEMINI_TTS_MODELS),
      },
      provider_voices: {
        gemini: [...GEMINI_TTS_VOICES],
      },
    },
    embedding: {
      provider: geminiReady && !embeddingCleared ? 'gemini' : '',
      model: embeddingModel,
      current_provider: geminiReady && !embeddingCleared ? 'gemini' : '',
      current_model: geminiReady && !embeddingCleared ? embeddingModel : '',
      current_dim: 3072,
      configured: geminiReady,
      enabled: geminiReady,
      providers: ['gemini', 'openai'],
      provider_models: {
        gemini: catalogOptionsFor(GEMINI_EMBEDDING_MODELS),
      },
    },
    search: {
      provider: '',
      model: '',
      current_provider: '',
      current_model: '',
      strategy: 'auto',
      configured: false,
      configured_providers: [],
      providers: [],
      enabled: false,
    },
  };
}

export function isLinkLocalOrLoopbackHost(hostname: string): boolean {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '0.0.0.0' || h === '::1') return true;
  if (h.startsWith('127.') || h.startsWith('169.254.') || h.startsWith('0.')) return true;
  if (h.startsWith('fe80:')) return true;
  return false;
}

export function isReachablePairingUrl(rawUrl: string): boolean {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return !isLinkLocalOrLoopbackHost(u.hostname);
  } catch {
    return false;
  }
}

export function collectReachableUrls(options: {
  appUrl?: string;
  requestOrigin?: string;
  port?: number;
}): { publicUrl: string; lanUrls: string[] } {
  const port = options.port || 3000;
  const rawApp = (options.appUrl || '').trim();
  const validApp =
    rawApp && rawApp !== 'MY_APP_URL' && isReachablePairingUrl(rawApp)
      ? rawApp.replace(/\/+$/, '')
      : '';

  const lanSet = new Set<string>();
  const nets = os.networkInterfaces();
  for (const iface of Object.values(nets)) {
    if (!iface) continue;
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal && !isLinkLocalOrLoopbackHost(addr.address)) {
        lanSet.add(`http://${addr.address}:${port}`);
      }
    }
  }
  const reqOrigin = (options.requestOrigin || '').trim().replace(/\/+$/, '');
  let cleanedOrigin = reqOrigin;
  if (cleanedOrigin) {
    try {
      const u = new URL(cleanedOrigin);
      if (u.hostname.endsWith('.run.app') || u.protocol === 'https:') {
        cleanedOrigin = `${u.protocol}//${u.hostname}`;
      }
    } catch {}
  }
  if (cleanedOrigin && isReachablePairingUrl(cleanedOrigin)) {
    if (!validApp) {
      return { publicUrl: cleanedOrigin, lanUrls: Array.from(lanSet) };
    }
  }
  return {
    publicUrl: validApp,
    lanUrls: Array.from(lanSet),
  };
}

