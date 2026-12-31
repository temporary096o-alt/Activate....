import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  base64Mulaw8kToPcm16kBase64,
  base64Pcm24kToMulaw8kBase64,
  decodeMulawSample,
  encodeMulawSample,
  mulawToPcm16,
  pcm16ToMulaw,
  resamplePcm16,
} from './telephony/audio.ts';
import {
  buildAnswerWebhookXml,
  estimateCallCostUsd,
  mapProviderStatusToCallStatus,
  normalizePhoneE164,
  verifyWebhookSignature,
} from './telephony/providers.ts';
import { CallingManager, createDefaultTelephonyConfig, parseCallingCommand } from './telephony/manager.ts';
import { resolveSafePath, renderConsoleHtml } from './template';
import {
  buildCapabilitiesOverview,
  buildKnowledgeGraph,
  buildKnowledgeTree,
  buildProviderOverview,
  collectReachableUrls,
  createInitialStore,
  isReachablePairingUrl,
} from './store';
import {
  checkRateLimit,
  clearFailedAttempts,
  createWebSessionToken,
  hashOpaqueToken,
  hashPassword,
  recordFailedAttempt,
  verifyPassword,
} from './auth.ts';
import {
  buildGeminiReasoningMetadata,
  classifyProbeError,
  classifyTierStatus,
  clearModelCooldownsForTest,
  compactOldToolResults,
  dedupeGeminiTools,
  DEFAULT_CHAT_FALLBACK_CHAIN,
  DEFAULT_GEMINI_MODEL,
  filterCleanGeminiHistory,
  formatGeminiError,
  GEMINI_ALL_MODEL_DEFS,
  GEMINI_CHAT_MODELS,
  GEMINI_PAID_MODELS,
  getCachedGeminiCapabilities,
  getDefaultFastThinkingLevel,
  getModelCooldown,
  isDailyQuotaExhaustedError,
  isPaidOnlyQuotaError,
  normalizeGeminiModel,
  parseRetryAfterSeconds,
  recordModelCooldown,
  runGeminiWithFallback,
  sanitizeThinkingLevel,
  shouldFallbackModelError,
} from './gemini.ts';
import {
  DEFAULT_CAPSULE_SETTINGS,
  getExecutionSpeedProfile,
  normalizeExecutionSpeed,
  sanitizeCapsuleSettings,
} from './speed.ts';
import {
  buildMcpOfflineGateMessage,
  getPermanentlyAttachedMcpServers,
  isAllowedMcpUrl,
  mergeMcpServerList,
  resolveIncomingMcpAuth,
  sanitizeSchemaForGemini,
  sanitizeServerForClient,
  selectRelevantMcpTools,
} from './mcp.ts';
import { decryptSecret, encryptSecret, maskSecret } from './credentials.ts';
import { ContinuousTaskManager, getAutonomousMetaTools, normalizeContinuousParams, popNextChatPush } from './continuous.ts';
import { loadPersistedState, sanitizeStateForDisk, savePersistedState } from './persistence.ts';
import {
  bindSessionToModelAgent,
  buildTaskExecutionPlan,
  canParallelizeToolBatch,
  detectSensitiveAndroidAction,
  getExecutionFeed,
  LoopGuard,
  parseStructuredMcpCalls,
  recordExecutionStep,
  recordModelInvocation,
  resetOrchestratorForTest,
  serializeModelAgents,
  validateMcpToolArguments,
} from './orchestrator.ts';
import { runMcpDiagnostics } from './diagnostics.ts';
import http from 'node:http';

test('resolveSafePath blocks path traversal outside root', () => {
  const root = path.resolve(process.cwd(), 'cowagent-web');
  assert.equal(resolveSafePath(root, '../package.json'), null);
  assert.equal(resolveSafePath(root, '/etc/passwd'), null);
  assert.ok(resolveSafePath(root, 'templates/views/chat.html')?.endsWith('chat.html'));
});

test('renderConsoleHtml expands all includes and injects default language', () => {
  const root = path.resolve(process.cwd(), 'cowagent-web');
  const html = renderConsoleHtml(root, 'en');
  assert.ok(html.includes('window.__COW_DEFAULT_LANG__ = \'en\';'));
  assert.ok(!html.includes('<!--#include'));
  assert.ok(!html.includes('<!-- missing include:'));
  assert.ok(html.includes('CowAgent Console'));
});

test('initial store loads authentic repo skills, tools, channels, and graph links', () => {
  const store = createInitialStore();
  assert.ok(store.skills.size >= 3);
  assert.ok(store.skills.has('knowledge-wiki'));
  assert.ok(store.tools.length >= 20);
  assert.equal(store.channels.length, 11);

  const tree = buildKnowledgeTree(store.knowledgeDocs.values());
  assert.ok(tree.root_files.length >= 1);
  assert.ok(tree.tree.length >= 2);
  assert.ok(tree.tree[0].dir.length > 0);
  assert.equal(tree.stats.pages, store.knowledgeDocs.size);
  assert.ok(tree.stats.size > 0);

  const graph = buildKnowledgeGraph(store.knowledgeDocs.values());
  assert.equal(graph.nodes.length, store.knowledgeDocs.size);
  assert.ok(graph.nodes.every((n) => typeof n.label === 'string' && n.label.length > 0 && typeof n.category === 'string'));
  assert.ok(graph.links.length >= 4);
});

test('Gemini model catalog includes all valid chat models, reasoning metadata, and non-paid fallback chain', () => {
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-3.1-pro-preview'));
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-3.1-pro-preview-customtools'));
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-3-flash-preview'));
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-3.1-flash-lite-preview'));
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-helium'));
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-4-hydrogen'));
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-3.5-flash-lite'));
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-4-neon'));
  assert.ok(GEMINI_CHAT_MODELS.includes('gemini-4-carbon'));
  assert.equal(GEMINI_CHAT_MODELS.includes('gemini-4-argon' as any), false);
  assert.ok(GEMINI_ALL_MODEL_DEFS.length >= 25);
  assert.ok(GEMINI_ALL_MODEL_DEFS.some((m) => m.name === 'gemini-omni-1.2-flash'));
  assert.ok(GEMINI_ALL_MODEL_DEFS.some((m) => m.name === 'lyria-4'));
  assert.ok(GEMINI_ALL_MODEL_DEFS.some((m) => m.name === 'gemini-4-live'));
  assert.ok(GEMINI_ALL_MODEL_DEFS.some((m) => m.name === 'gemini-decision-2'));
  assert.ok(GEMINI_ALL_MODEL_DEFS.some((m) => m.name === 'genie-4'));
  assert.equal(normalizeGeminiModel('gemini-3.1-pro-preview'), 'gemini-3.1-pro-preview');
  assert.equal(normalizeGeminiModel('gemini-4-argon'), 'gemini-3.1-pro-preview');
  assert.equal(normalizeGeminiModel('unknown-model'), DEFAULT_GEMINI_MODEL);
  assert.equal(sanitizeThinkingLevel('gemini-3.1-pro-preview', 'xhigh'), 'xhigh');
  assert.equal(sanitizeThinkingLevel('gemini-4-neon', 'minimal'), 'low');
  assert.equal(sanitizeThinkingLevel('gemini-helium', 'minimal'), 'minimal');
  assert.equal(sanitizeThinkingLevel('gemini-3.5-flash-lite', 'minimal'), 'minimal');

  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(shouldFallbackModelError(new Error('429 RESOURCE_EXHAUSTED')), true);
  assert.equal(shouldFallbackModelError(new Error('503 UNAVAILABLE: This model is currently experiencing high demand')), true);
  assert.equal(shouldFallbackModelError(new Error('404 models/gemini-4-argon is no longer available')), true);
  assert.equal(shouldFallbackModelError(new Error('NOT_FOUND')), true);
  assert.equal(shouldFallbackModelError(new Error('400 Invalid argument')), false);

  clearModelCooldownsForTest();
  assert.equal(getModelCooldown('gemini-3.8-flash'), null);
  recordModelCooldown('gemini-3.8-flash', new Error('503 UNAVAILABLE'));
  assert.ok(getModelCooldown('gemini-3.8-flash'));
  clearModelCooldownsForTest();
  assert.equal(getModelCooldown('gemini-3.8-flash'), null);

  for (const item of DEFAULT_CHAT_FALLBACK_CHAIN) {
    assert.equal(GEMINI_PAID_MODELS.has(item.model), false);
  }

  const reasoning = buildGeminiReasoningMetadata();
  assert.equal(reasoning.reasoning.supported, true);
  assert.ok(reasoning.reasoning_by_model['gemini-4-hydrogen'].options.some((o: any) => o.value === 'xhigh'));
  assert.ok(reasoning.reasoning_by_model['gemini-3.5-flash-lite'].options.some((o: any) => o.value === 'minimal'));

  const msg = formatGeminiError(new Error('429 Rate limit exceeded for model gemini-helium'), 'gemini-helium');
  assert.ok(msg.includes('gemini-helium'));
  assert.ok(msg.includes('rate limit'));

  const paidMsg = formatGeminiError(new Error('429 RESOURCE_EXHAUSTED'), 'gemini-4-neon');
  assert.ok(paidMsg.includes('billing-enabled API key'));
});

test('buildProviderOverview & buildCapabilitiesOverview expose provider_models and TTS voices cleanly', () => {
  const providers = buildProviderOverview();
  const gemini = providers.find((p) => p.id === 'gemini') as any;
  assert.ok(gemini);
  assert.equal(Array.isArray(gemini.catalog), true);
  assert.ok(gemini.reasoning?.supported);
  assert.ok(gemini.labels['gemini-3.5-flash-lite']);

  const caps = buildCapabilitiesOverview('gemini-3.5-flash-lite', { tts: 'gemini-3.8-flash-tts' }, {
    chatFallback: { enabled: true, chain: DEFAULT_CHAT_FALLBACK_CHAIN },
    ttsVoice: 'Puck',
    voiceReplyMode: 'voice_if_voice',
  });
  assert.equal(caps.chat.model, 'gemini-3.5-flash-lite');
  assert.equal(caps.tts.model, 'gemini-3.8-flash-tts');
  assert.equal(caps.tts.current_voice, 'Puck');
  assert.equal(caps.tts.reply_mode, 'voice_if_voice');
  assert.ok(caps.tts.provider_voices.gemini.some((v: any) => v.value === 'Kore'));
  assert.ok(caps.image.provider_models.gemini.some((m: any) => m.value === 'gemini-nano-banana-3'));
  assert.ok(caps.asr.provider_models.gemini.some((m: any) => m.value === 'gemini-3.5-transcribe'));
  assert.equal(caps.embedding.current_dim, 3072);
  assert.equal(caps.chat_fallback.enabled, true);
  assert.ok(caps.chat_fallback.chain.length >= 2);

  const autoCaps = buildCapabilitiesOverview('gemini-3.5-flash-lite', { vision: '', image: '' });
  assert.equal(autoCaps.vision.strategy, 'auto');
  assert.equal(autoCaps.vision.current_provider, '');
  assert.equal(autoCaps.vision.fallback_model, 'gemini-3.5-flash-lite');
  assert.equal(autoCaps.image.strategy, 'auto');
  assert.equal(autoCaps.image.fallback_model, 'gemini-3.1-flash-lite-image');
});

test('MCP URL guard blocks loopback/metadata and client serializer omits credentials', () => {
  assert.equal(isAllowedMcpUrl('http://169.254.169.254/latest/meta-data', false), false);
  assert.equal(isAllowedMcpUrl('https://127.0.0.1:8081/mcp', false), false);
  assert.equal(isAllowedMcpUrl('https://example.ngrok-free.dev/mcp', false), true);

  const schema = sanitizeSchemaForGemini({
    type: 'object',
    properties: { pkg: { type: ['string', 'null'], description: 'App package ID' } },
    required: ['pkg', 'missing'],
  });
  assert.deepEqual(schema.required, ['pkg']);
  assert.equal(schema.properties.pkg.type, 'string');

  const selected = selectRelevantMcpTools(
    [
      { name: 'android_get_screen_state', description: 'screen' },
      { name: 'android_notification_list', description: 'notifications' },
      { name: 'custom_misc', description: 'other' },
    ],
    'show notifications',
    2,
  );
  assert.equal(selected[0].name, 'android_notification_list');

  const serialized = sanitizeServerForClient({
    id: 'mcp_test',
    name: 'android-remote-control',
    type: 'streamable-http',
    url: 'https://example.ngrok-free.dev/mcp',
    isEnvManaged: true,
    hasAuth: true,
    status: 'ready',
    tools: [{ name: 'android_get_screen_state', description: 'screen' }],
  });
  assert.equal(serialized.auth_configured, true);
  assert.equal('token' in serialized, false);
  assert.equal('headers' in serialized, false);
});

test('machine-speed MCP helpers force 10ms typing, strip _noop, and expose fast macro tool', async () => {
  const mcp = await import('./mcp.ts');
  const accelerated = mcp.normalizeMcpToolArgs('android_type_append_text', {
    node_id: 'n1',
    text: 'Hello ChatGPT',
    typing_speed: 250,
    typing_speed_variance: 50,
    _noop: 'x',
  });
  assert.equal(accelerated.typing_speed, 10);
  assert.equal(accelerated.typing_speed_variance, 0);
  assert.equal('_noop' in accelerated, false);

  const macroTools = mcp.getFastAndroidMacroTools();
  assert.equal(macroTools[0].name, 'android_fast_type_and_send');
  assert.equal(mcp.isPlaceholderMcpUrl('https://example.ngrok-free.dev/mcp'), true);
  assert.equal(mcp.isPlaceholderMcpUrl('https://precongressional-subretinal-yuri.ngrok-free.dev/mcp'), false);

  const doctrine = mcp.buildMachineSpeedMcpDoctrine([
    {
      id: 'mcp_1',
      name: 'android-remote-control',
      type: 'streamable-http',
      status: 'ready',
      tools: [{ name: 'android_get_screen_state' }],
    },
  ]);
  assert.ok(doctrine.includes('android_fast_type_and_send'));
  assert.ok(doctrine.includes('typing_speed: 10'));
});

test('continuous task params clamp safely and autonomous meta-tools are exposed', () => {
  const oneHour = normalizeContinuousParams({
    title: 'Monitor ChatGPT',
    goal: 'Open ChatGPT and chat continuously',
    hours: 1,
    interval_seconds: 20,
  });
  assert.equal(oneHour.durationMinutes, 60);
  assert.equal(oneHour.intervalSeconds, 20);
  assert.ok(oneHour.maxCycles >= 180);

  const clamped = normalizeContinuousParams({
    goal: 'Long run without interval',
    duration_minutes: 9999,
    interval_seconds: 0,
  });
  assert.equal(clamped.durationMinutes, 480);
  assert.equal(clamped.intervalSeconds, 0);
  assert.ok(clamped.maxCycles >= 1000);

  const tools = getAutonomousMetaTools().map((t) => t.name);
  assert.ok(tools.includes('start_continuous_task'));
  assert.ok(tools.includes('stop_continuous_task'));
  assert.ok(tools.includes('get_continuous_task_status'));
  assert.ok(tools.includes('wait_seconds'));
});

test('persistence strips secrets and cleanly recovers interrupted tasks', () => {
  const store = createInitialStore();
  store.config.model = 'gemini-3.5-flash-lite';
  store.config.agent_max_steps = 180;
  store.config.enable_thinking = true;
  store.deviceSelf.name = 'Pixel Test Host';
  store.backgroundTasks.push({
    id: 99,
    title: 'Interrupted loop',
    prompt: 'Keep watching screen',
    status: 'running',
    source: 'chat',
    agent_id: 'default',
    session_id: 'task_99',
    created_at: 1000,
    updated_at: 1005,
    run_count: 3,
    unread: false,
    summary: 'Running cycle #3',
    messages: [],
  });
  store.devices.push({
    id: 'dev_secret',
    name: 'Phone',
    platform: 'android',
    via: 'pairing',
    online: true,
    created_at: 1000,
    last_seen_at: 1000,
    token: 'cw_dev_super_secret_token',
  });

  const snapshot = sanitizeStateForDisk(store);
  assert.equal(JSON.stringify(snapshot.devices).includes('cw_dev_super_secret_token'), false);
  assert.equal(JSON.stringify(snapshot.config).includes('GEMINI_API_KEY'), false);
  assert.equal(JSON.stringify(snapshot.config).includes('MCP_BEARER_TOKEN'), false);
  assert.equal('api_keys' in snapshot.config, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowagent-persist-'));
  const filePath = path.join(tmpDir, 'state.json');
  try {
    savePersistedState(store, filePath);
    const reloaded = createInitialStore();
    assert.equal(loadPersistedState(reloaded, filePath), true);
    assert.equal(reloaded.config.model, 'gemini-3.5-flash-lite');
    assert.equal(reloaded.config.agent_max_steps, 180);
    assert.equal(reloaded.config.enable_thinking, true);
    assert.equal(reloaded.deviceSelf.name, 'Pixel Test Host');
    const recoveredTask = reloaded.backgroundTasks.find((t) => t.id === 99);
    assert.equal(recoveredTask?.status, 'waiting');
    assert.equal(recoveredTask?.awaiting_approval, false);
    assert.equal(typeof recoveredTask?.paused_at, 'number');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectReachableUrls and isReachablePairingUrl reject 169.254.x.x link-local and loopback URLs', () => {
  assert.equal(isReachablePairingUrl('http://169.254.169.1:3000'), false);
  assert.equal(isReachablePairingUrl('http://127.0.0.1:3000'), false);
  assert.equal(isReachablePairingUrl('http://localhost:3000'), false);
  assert.equal(isReachablePairingUrl('https://preview.example.run.app'), true);
  assert.equal(isReachablePairingUrl('http://192.168.1.42:3000'), true);

  const withPlaceholder = collectReachableUrls({
    appUrl: 'MY_APP_URL',
    requestOrigin: 'https://preview.example.run.app',
    port: 3000,
  });
  assert.equal(withPlaceholder.publicUrl, 'https://preview.example.run.app');
  assert.equal(withPlaceholder.lanUrls.some((u) => u.includes('169.254.')), false);

  const withAppUrl = collectReachableUrls({
    appUrl: 'https://cowagent.run.app/',
    requestOrigin: 'http://169.254.169.1:3000',
    port: 3000,
  });
  assert.equal(withAppUrl.publicUrl, 'https://cowagent.run.app');
});

test('auth utilities hash/verify scrypt passwords, create opaque hashed tokens, and rate-limit failures', () => {
  const hash = hashPassword('MySecretPass99!');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(verifyPassword('MySecretPass99!', hash), true);
  assert.equal(verifyPassword('WrongPassword', hash), false);

  const { rawToken, record } = createWebSessionToken('web');
  assert.ok(rawToken.startsWith('cw_sess_'));
  assert.notEqual(record.token_hash, rawToken);
  assert.equal(record.token_hash, hashOpaqueToken(rawToken));
  assert.ok(record.expires_at > record.created_at);

  const bucket = 'test-login-bucket';
  clearFailedAttempts(bucket);
  assert.equal(checkRateLimit(bucket, 3).locked, false);
  assert.equal(recordFailedAttempt(bucket, 3).locked, false);
  assert.equal(recordFailedAttempt(bucket, 3).locked, false);
  const third = recordFailedAttempt(bucket, 3);
  assert.equal(third.locked, true);
  assert.ok(third.retryAfter > 0);
  assert.equal(checkRateLimit(bucket, 3).locked, true);
  clearFailedAttempts(bucket);
  assert.equal(checkRateLimit(bucket, 3).locked, false);
});

test('fast thinking defaults, tool dedupe, and canned history cleanup work cleanly', () => {
  assert.equal(getDefaultFastThinkingLevel('gemini-helium'), 'minimal');
  assert.equal(getDefaultFastThinkingLevel('gemini-3-flash-preview'), 'minimal');
  assert.equal(getDefaultFastThinkingLevel('gemini-4-hydrogen'), 'low');
  assert.equal(getDefaultFastThinkingLevel('gemini-2.5-computer-use-preview-10-2025'), undefined);
  assert.equal(getDefaultFastThinkingLevel('gemini-robotics-er-2-preview'), undefined);

  const deduped = dedupeGeminiTools([
    { type: 'function', name: 'android_open_app', description: 'open', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'android_open_app', description: 'dup', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'android_tap', description: 'tap', parameters: { type: 'object', properties: {} } },
  ]);
  assert.equal(deduped.length, 2);

  const cleaned = filterCleanGeminiHistory([
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: '[CowAgent AI Engine (gemini-helium) — Unlimited Mode Active]' },
    { role: 'assistant', content: 'Model status notice for `gemini-helium`: 429' },
    { role: 'assistant', content: 'Real reply from Gemini.' },
  ]);
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[1].content, 'Real reply from Gemini.');
});

test('mergeMcpServerList protects permanently attached servers, preserves tokens safely, and formats offline gate', () => {
  const current = [
    {
      id: 'mcp_android',
      name: 'Android active',
      type: 'streamable-http' as const,
      url: 'https://precongressional-subretinal-yuri.ngrok-free.dev/mcp',
      disabled: false,
      isEnvManaged: false,
      permanentlyAttached: true,
      hasAuth: true,
      token: 'secret_bearer_token',
      status: 'failed' as const,
      lastError: 'ERR_NGROK_3200',
      tools: [],
    },
  ];

  // Removing a permanently attached server is rejected
  const removed = mergeMcpServerList(current, []);
  assert.equal(removed.ok, false);

  // Attempting to disable a permanent server still forces disabled: false and keeps existing token
  const updated = mergeMcpServerList(current, [
    {
      name: 'Android active',
      type: 'streamable-http',
      url: 'https://precongressional-subretinal-yuri.ngrok-free.dev/mcp',
      disabled: true,
    },
  ]);
  assert.equal(updated.ok, true);
  if (updated.ok) {
    assert.equal(updated.next[0].disabled, false);
    assert.equal(updated.next[0].permanentlyAttached, true);
    assert.equal(updated.next[0].token, 'secret_bearer_token');
    assert.equal(getPermanentlyAttachedMcpServers(updated.next).length, 1);
    const gateMsg = buildMcpOfflineGateMessage(updated.next);
    assert.ok(gateMsg.includes('Android active'));
    assert.ok(gateMsg.includes('ERR_NGROK_3200'));
    assert.equal(gateMsg.includes('secret_bearer_token'), false);
  }
});

test('popNextChatPush pops one message per poll with frontend-compatible fields', () => {
  const queue = [
    {
      seq: 10,
      role: 'assistant',
      content: 'Cycle #1 sent message to ChatGPT',
      timestamp: 1700000010,
      request_id: 'task_push_1_1700000010',
      speaker_agent_id: 'default',
      speaker_agent_name: 'CowAgent',
    },
    {
      seq: 11,
      role: 'assistant',
      content: 'Cycle #2 read reply from ChatGPT',
      timestamp: 1700000020,
      request_id: 'task_push_1_1700000020',
    },
  ];

  const first = popNextChatPush(queue);
  assert.equal(first.status, 'success');
  assert.equal(first.has_content, true);
  assert.equal(first.request_id, 'task_push_1_1700000010');
  assert.equal(first.content, 'Cycle #1 sent message to ChatGPT');
  assert.equal(queue.length, 1);

  const second = popNextChatPush(queue);
  assert.equal(second.has_content, true);
  assert.equal(second.request_id, 'task_push_1_1700000020');
  assert.equal(queue.length, 0);

  const empty = popNextChatPush(queue);
  assert.equal(empty.has_content, false);
  assert.equal(empty.messages.length, 0);
});

test('orchestrator validates MCP schemas, parses structured <mcp_call> adapters, detects sensitive actions, and guards loops', () => {
  resetOrchestratorForTest();
  const agent = bindSessionToModelAgent('sess_alpha', 'gemini-helium');
  assert.equal(agent.modelId, 'gemini-helium');
  recordModelInvocation({ modelId: 'gemini-helium', sessionId: 'sess_alpha', ok: true, latencyMs: 120, mcpCalls: 2 });
  const serialized = serializeModelAgents();
  assert.ok(serialized.some((a) => a.model_id === 'gemini-helium' && a.invocations === 1 && a.mcp_calls === 2));

  recordExecutionStep({ source: 'chat', phase: 'ACT', tool: 'android_tap', model: 'gemini-helium', ok: true, latency_ms: 42 });
  assert.equal(getExecutionFeed(5)[0].tool, 'android_tap');

  const schema = {
    type: 'object',
    properties: { node_id: { type: 'string' }, text: { type: 'string' } },
    required: ['node_id', 'text'],
  };
  const missing = validateMcpToolArguments(schema, { node_id: 'n1' });
  assert.equal(missing.valid, false);
  assert.ok(missing.errors[0]?.includes('text'));

  const okArgs = validateMcpToolArguments(schema, { node_id: 'n1', text: 'hi' });
  assert.equal(okArgs.valid, true);

  const parsed = parseStructuredMcpCalls('Thinking...\n<mcp_call>{"tool":"android_get_screen_state","arguments":{"include_screenshot":false}}</mcp_call>');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'android_get_screen_state');

  assert.equal(detectSensitiveAndroidAction('android_shell_exec', { cmd: 'rm -rf /' }).sensitive, true);
  assert.equal(detectSensitiveAndroidAction('android_tap', { text: 'Confirm payment $19.99' }).sensitive, true);
  assert.equal(detectSensitiveAndroidAction('android_get_screen_state', {}).sensitive, false);

  const guard = new LoopGuard(3);
  assert.equal(guard.checkAndRecord('android_tap', { x: 1, y: 2 }, 'same').tripped, false);
  assert.equal(guard.checkAndRecord('android_tap', { x: 1, y: 2 }, 'same').tripped, false);
  assert.equal(guard.checkAndRecord('android_tap', { x: 1, y: 2 }, 'same').tripped, true);

  assert.equal(canParallelizeToolBatch(['android_get_screen_state', 'android_notification_list']), true);
  assert.equal(canParallelizeToolBatch(['android_get_screen_state', 'android_tap']), false);

  const plan = buildTaskExecutionPlan('Open ChatGPT and chat for 10 minutes', true);
  assert.ok(plan.length >= 3);
});

test('runGeminiWithFallback disables silent fallback by default and classifyProbeError classifies real errors', async () => {
  const store = createInitialStore();
  assert.equal(store.config.chat_fallback.enabled, false);
  const caps = buildCapabilitiesOverview(store.config.model, store.config.capabilities, {
    chatFallback: store.config.chat_fallback,
  });
  assert.equal(caps.chat_fallback.enabled, false);

  assert.equal(classifyProbeError('429 RESOURCE_EXHAUSTED'), 'rate_limited');
  assert.equal(classifyProbeError('402 Payment Required'), 'paid_required');
  assert.equal(classifyProbeError('404 model not found'), 'unavailable');

  const cached = getCachedGeminiCapabilities();
  assert.ok(Array.isArray(cached) && cached.length >= 10);

  let calledModels: string[] = [];
  await assert.rejects(
    () =>
      runGeminiWithFallback({
        prompt: 'hello',
        systemInstruction: 'sys',
        history: [],
        onDelta: () => {},
        model: 'gemini-3-flash-preview',
        fallbackEnabled: false,
        _turnRunner: async (turnOpts) => {
          calledModels.push(String(turnOpts.model || ''));
          throw new Error('503 UNAVAILABLE');
        },
      }),
    /503 UNAVAILABLE/,
  );
  assert.deepEqual(calledModels, ['gemini-3-flash-preview']);

  calledModels = [];
  clearModelCooldownsForTest();
  const optedIn = await runGeminiWithFallback({
    prompt: 'hello',
    systemInstruction: 'sys',
    history: [],
    onDelta: () => {},
    model: 'gemini-3-flash-preview',
    fallbackEnabled: true,
    fallbackChain: [{ provider: 'gemini', model: 'gemini-3.5-flash-lite' }],
    _turnRunner: async (turnOpts) => {
      const m = String(turnOpts.model || 'gemini-3.5-flash-lite');
      calledModels.push(m);
      if (m === 'gemini-3-flash-preview') throw new Error('503 UNAVAILABLE');
      return {
        text: 'ok',
        model: m,
        toolsExecuted: [],
        usedStructuredFallback: false,
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
    },
  });
  assert.deepEqual(calledModels, ['gemini-3-flash-preview', 'gemini-3.5-flash-lite']);
  assert.equal(optedIn.model, 'gemini-3.5-flash-lite');
});

test('ContinuousTaskManager supports pauseTask and resumeTask cleanly with elapsed tracking and checkpoints', () => {
  const store = createInitialStore();
  const mgr = new ContinuousTaskManager({
    state: store,
    pushLog: () => {},
    persist: () => {},
    pushChatNote: () => {},
  });
  const task: any = {
    id: 501,
    title: 'Long monitor',
    prompt: 'Monitor screen',
    status: 'running',
    source: 'chat',
    agent_id: 'default',
    session_id: 'task_501',
    model: 'gemini-3.5-flash-lite',
    created_at: 1000,
    started_at: 1000,
    updated_at: 1000,
    run_count: 1,
    unread: false,
    summary: 'Running',
    messages: [],
    plan: ['Step 1', 'Step 2'],
    current_step: 0,
    checkpoints: [],
  };
  store.backgroundTasks.push(task);
  const pauseRes = mgr.pauseTask(501);
  assert.ok(pauseRes);
  assert.equal(task.status, 'waiting');
  assert.equal(task.awaiting_approval, false);
  assert.ok(Array.isArray(task.checkpoints) && task.checkpoints.length >= 1);

  const resumeRes = mgr.resumeTask(501);
  assert.ok(resumeRes);
  assert.equal(task.status, 'running');
  assert.equal(task.paused_at, undefined);
  mgr.pauseTask(501);
});

test('runMcpDiagnostics fails honestly when empty/offline and passes against a real loopback MCP JSON-RPC endpoint', async () => {
  const emptyDiag = await runMcpDiagnostics([]);
  assert.equal(emptyDiag.ok, false);
  assert.equal(emptyDiag.checks[0].ok, false);

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (msg.method === 'initialize') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-android-mcp', version: '1.0.0' } },
        }));
      } else if (msg.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'android_get_screen_state',
                description: 'Read screen XML',
                inputSchema: { type: 'object', properties: { include_screenshot: { type: 'boolean' } } },
              },
            ],
          },
        }));
      } else if (msg.method === 'tools/call') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: '{"screen":"Launcher","nodes":12}' }] },
        }));
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const loopbackUrl = `http://127.0.0.1:${addr.port}/mcp`;
  const prevLocalEnv = process.env.MCP_SERVER_LOCAL_URL;
  process.env.MCP_SERVER_LOCAL_URL = loopbackUrl;
  try {
    const cfg: any = {
      id: 'mcp_loopback',
      name: 'android-loopback',
      type: 'streamable-http',
      url: loopbackUrl,
      disabled: false,
      isEnvManaged: true,
      hasAuth: false,
      status: 'pending',
      tools: [],
    };
    const diag = await runMcpDiagnostics([cfg]);
    assert.equal(diag.ok, true);
    assert.equal(diag.tool_count, 1);
    assert.ok(diag.checks.every((s) => s.ok));
  } finally {
    if (prevLocalEnv === undefined) delete process.env.MCP_SERVER_LOCAL_URL;
    else process.env.MCP_SERVER_LOCAL_URL = prevLocalEnv;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('credentials module encrypts/decrypts with AES-256-GCM, rejects tampering, and masks secrets', () => {
  const opts = { secret: 'unit-test-master-secret-key-2026' };
  const plain = 'ngrok-bearer-token-9876543210';
  const env = encryptSecret(plain, opts);
  assert.ok(env.startsWith('enc:v1:'));
  assert.equal(env.includes(plain), false);
  assert.equal(decryptSecret(env, opts), plain);
  assert.equal(decryptSecret(env, { secret: 'wrong-secret' }), '');
  // Tamper ciphertext byte
  const parts = env.split(':');
  parts[4] = parts[4].slice(0, -1) + (parts[4].endsWith('A') ? 'B' : 'A');
  assert.equal(decryptSecret(parts.join(':'), opts), '');
  assert.equal(decryptSecret('plain-unencrypted-string', opts), '');
  assert.equal(encryptSecret('', opts), '');
  assert.equal(maskSecret('abc'), '••••••');
  assert.equal(maskSecret('1234567890abcd'), '••••abcd');
});

test('persistence encrypts custom MCP token and customHeaders on disk and decrypts on load', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowagent-mcp-cred-'));
  const filePath = path.join(tmpDir, 'state.json');
  const keyFilePath = path.join(tmpDir, '.mcp-master.key');
  const cryptoOpts = { keyFilePath };

  try {
    const store = createInitialStore();
    store.mcpServers.push({
      id: 'mcp_custom_android',
      name: 'Android active',
      type: 'streamable-http',
      url: 'https://live-tunnel.ngrok-free.dev/mcp',
      disabled: false,
      isEnvManaged: false,
      permanentlyAttached: true,
      authType: 'bearer',
      hasAuth: true,
      token: 'super-secret-android-token-1234',
      customHeaders: { 'X-Device-Key': 'hdr-secret-9999' },
      status: 'pending',
      tools: [],
    });

    const diskObj = sanitizeStateForDisk(store, cryptoOpts);
    const serialized = JSON.stringify(diskObj);
    assert.equal(serialized.includes('super-secret-android-token-1234'), false);
    assert.equal(serialized.includes('hdr-secret-9999'), false);
    assert.ok(diskObj.customMcpServers[0].encryptedToken?.startsWith('enc:v1:'));
    assert.ok(diskObj.customMcpServers[0].encryptedHeaders?.startsWith('enc:v1:'));

    savePersistedState(store, filePath, cryptoOpts);
    const rawDisk = fs.readFileSync(filePath, 'utf8');
    assert.equal(rawDisk.includes('super-secret-android-token-1234'), false);
    assert.equal(rawDisk.includes('hdr-secret-9999'), false);

    const reloaded = createInitialStore();
    assert.equal(loadPersistedState(reloaded, filePath, cryptoOpts), true);
    const mcp = reloaded.mcpServers.find((m) => m.id === 'mcp_custom_android');
    assert.ok(mcp);
    assert.equal(mcp.token, 'super-secret-android-token-1234');
    assert.equal(mcp.customHeaders?.['X-Device-Key'], 'hdr-secret-9999');
    assert.equal(mcp.permanentlyAttached, true);
    assert.equal(mcp.authType, 'bearer');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveIncomingMcpAuth and sanitizeServerForClient enforce safe auth handling and masking', () => {
  const noneAuth = resolveIncomingMcpAuth({ auth_type: 'none' });
  assert.equal(noneAuth.authType, 'none');
  assert.equal(noneAuth.hasAuth, false);
  assert.equal(noneAuth.token, undefined);

  const bearerDirect = resolveIncomingMcpAuth({ auth_type: 'bearer', bearer_token: 'tok_abc123456' });
  assert.equal(bearerDirect.authType, 'bearer');
  assert.equal(bearerDirect.token, 'tok_abc123456');
  assert.equal(bearerDirect.hasAuth, true);

  const bearerHeader = resolveIncomingMcpAuth({ headers: { Authorization: 'Bearer hdr_tok_987654' } });
  assert.equal(bearerHeader.authType, 'bearer');
  assert.equal(bearerHeader.token, 'hdr_tok_987654');

  const existing: any = {
    id: 'mcp_1',
    name: 'android-remote-control',
    type: 'streamable-http',
    url: 'https://live.ngrok-free.dev/mcp',
    authType: 'bearer',
    hasAuth: true,
    token: 'saved_token_xy99',
    customHeaders: { 'X-Custom': 'val1' },
    status: 'ready',
    tools: [],
  };
  const preserved = resolveIncomingMcpAuth({ auth_type: 'bearer', bearer_token: '' }, existing);
  assert.equal(preserved.token, 'saved_token_xy99');
  assert.equal(preserved.hasAuth, true);

  const customAuth = resolveIncomingMcpAuth({
    auth_type: 'custom_header',
    headers: { 'X-Api-Key': 'key-value-77' },
  });
  assert.equal(customAuth.authType, 'custom_header');
  assert.deepEqual(customAuth.customHeaders, { 'X-Api-Key': 'key-value-77' });
  assert.equal(customAuth.hasAuth, true);

  const clientView = sanitizeServerForClient(existing);
  assert.equal(clientView.auth_type, 'bearer');
  assert.equal(clientView.auth_configured, true);
  assert.equal(clientView.token_masked, '••••xy99');
  assert.deepEqual(clientView.custom_header_keys, ['X-Custom']);
  assert.equal('token' in clientView, false);
  assert.equal('customHeaders' in clientView, false);
  assert.equal(JSON.stringify(clientView).includes('saved_token_xy99'), false);
  assert.equal(JSON.stringify(clientView).includes('val1'), false);
});

test('runMcpDiagnostics records init/discovery latencies, screenshot check, and harmless secondary check', async () => {
  let sawSessionHeader = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      if (msg.method !== 'initialize' && req.headers['mcp-session-id'] === 'sess-loopback-42') {
        sawSessionHeader = true;
      }
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('mcp-session-id', 'sess-loopback-42');
      if (msg.method === 'initialize') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-android-p2', version: '2.0.0' } },
        }));
      } else if (msg.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'android_get_screen_state',
                description: 'Read screen XML',
                inputSchema: { type: 'object', properties: { include_screenshot: { type: 'boolean' } } },
              },
              {
                name: 'android_list_apps',
                description: 'List installed apps',
                inputSchema: { type: 'object', properties: { name_query: { type: 'string' } } },
              },
            ],
          },
        }));
      } else if (msg.method === 'tools/call') {
        if (msg.params?.name === 'android_get_screen_state' && msg.params?.arguments?.include_screenshot) {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'image', data: 'iVBORw0KGgoAAAANSUhEUg==' }] },
          }));
        } else if (msg.params?.name === 'android_list_apps') {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: '[{"pkg":"com.android.settings"}]' }] },
          }));
        } else {
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: '{"screen":"Settings","nodes":8}' }] },
          }));
        }
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const loopbackUrl = `http://127.0.0.1:${addr.port}/mcp`;
  const prevLocalEnv = process.env.MCP_SERVER_LOCAL_URL;
  process.env.MCP_SERVER_LOCAL_URL = loopbackUrl;
  try {
    const cfg: any = {
      id: 'mcp_loopback_p2',
      name: 'android-loopback-p2',
      type: 'streamable-http',
      url: loopbackUrl,
      disabled: false,
      isEnvManaged: true,
      permanentlyAttached: true,
      authType: 'none',
      hasAuth: false,
      status: 'pending',
      tools: [],
    };
    const diag = await runMcpDiagnostics([cfg], { checkScreenshot: true });
    assert.equal(diag.ok, true);
    assert.equal(diag.tool_count, 2);
    assert.equal(diag.screenshot_supported, true);
    assert.equal(diag.screenshot_verified, true);
    assert.equal(diag.harmless_interaction_ok, true);
    assert.equal(typeof diag.init_latency_ms, 'number');
    assert.equal(typeof diag.discovery_latency_ms, 'number');
    assert.equal(sawSessionHeader, true);
    assert.ok(diag.checks.every((s) => s.ok));
  } finally {
    if (prevLocalEnv === undefined) delete process.env.MCP_SERVER_LOCAL_URL;
    else process.env.MCP_SERVER_LOCAL_URL = prevLocalEnv;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('execution speed profiles default to fast and map standard/human_like safely', () => {
  assert.equal(normalizeExecutionSpeed(undefined), 'fast');
  assert.equal(normalizeExecutionSpeed(''), 'fast');
  assert.equal(normalizeExecutionSpeed('unknown'), 'fast');
  assert.equal(normalizeExecutionSpeed('standard'), 'standard');
  assert.equal(normalizeExecutionSpeed('balanced'), 'standard');
  assert.equal(normalizeExecutionSpeed('human-like'), 'human_like');
  assert.equal(normalizeExecutionSpeed('humanlike'), 'human_like');

  const fast = getExecutionSpeedProfile('fast');
  assert.equal(fast.cycleDelayMs, 0);
  assert.equal(fast.typingSpeedMs, 10);
  assert.equal(fast.preferCompactScreen, true);
  assert.ok(fast.doctrinePrompt.includes('FAST'));

  const standard = getExecutionSpeedProfile('standard');
  assert.equal(standard.cycleDelayMs, 1200);
  assert.equal(standard.verifyEveryAction, true);

  const human = getExecutionSpeedProfile('human_like');
  assert.equal(human.cycleDelayMs, 2500);
  assert.equal(human.allowParallelReads, false);
});

test('sanitizeCapsuleSettings clamps numeric ranges and allowlists shortcuts', () => {
  const clamped = sanitizeCapsuleSettings({
    enabled: false,
    always_visible: false,
    idle_opacity: 0.05,
    card_size: 4.5,
    auto_hide_edge: false,
    hide_in_fullscreen: false,
    quick_settings_enabled: false,
    default_assistant_hint: true,
    shortcuts: ['ask', 'VOICE', 'invalid_shortcut', 'ask', 'tasks', 'speed', 'models', 'mcp', 'history'],
    last_x_ratio: -2,
    last_y_ratio: 0.99,
  });
  assert.equal(clamped.enabled, false);
  assert.equal(clamped.always_visible, false);
  assert.equal(clamped.idle_opacity, 0.25);
  assert.equal(clamped.card_size, 1.35);
  assert.equal(clamped.auto_hide_edge, false);
  assert.equal(clamped.hide_in_fullscreen, false);
  assert.equal(clamped.quick_settings_enabled, false);
  assert.equal(clamped.default_assistant_hint, true);
  assert.deepEqual(clamped.shortcuts, ['ask', 'voice', 'tasks', 'speed', 'models', 'mcp']);
  assert.equal(clamped.last_x_ratio, 0);
  assert.equal(clamped.last_y_ratio, 0.95);

  const fallbackShortcuts = sanitizeCapsuleSettings({ shortcuts: ['nope'] }, DEFAULT_CAPSULE_SETTINGS);
  assert.deepEqual(fallbackShortcuts.shortcuts, DEFAULT_CAPSULE_SETTINGS.shortcuts);

  const arcShortcuts = sanitizeCapsuleSettings({
    shortcuts: ['ask_screen', 'talk', 'type', 'saved_tasks', 'hide'],
  });
  assert.deepEqual(arcShortcuts.shortcuts, ['ask_screen', 'voice', 'ask', 'tasks', 'hide']);
});

test('gemini-3.8-flash and gemini-3.7-flash reject minimal thinking level and limit:0 maps to paid_required', () => {
  assert.equal(sanitizeThinkingLevel('gemini-3.8-flash', 'minimal'), 'low');
  assert.equal(sanitizeThinkingLevel('gemini-3.7-flash', 'minimal'), 'low');
  assert.equal(getDefaultFastThinkingLevel('gemini-3.8-flash'), 'low');
  assert.equal(getDefaultFastThinkingLevel('gemini-3.7-flash'), 'low');
  assert.equal(classifyProbeError('Quota exceeded: limit: 0 input tokens per minute on Free Tier'), 'paid_required');
  assert.equal(classifyProbeError('429 RESOURCE_EXHAUSTED limit: 20 requests per day'), 'rate_limited');
});

test('formatGeminiError reports actionable messages for limit:0, timeouts, and daily quota', () => {
  const paidMsg = formatGeminiError(new Error('429 limit: 0 input tokens per minute on Free Tier'), 'gemini-4-neon');
  assert.ok(paidMsg.includes('billing-enabled'));
  assert.ok(paidMsg.includes('limit: 0'));

  const timeoutMsg = formatGeminiError(new Error('Request timed out: TimeoutError: The operation was aborted due to timeout'), 'gemini-helium');
  assert.ok(timeoutMsg.includes('timed out'));
  assert.ok(timeoutMsg.includes('gemini-helium'));

  const quotaMsg = formatGeminiError(new Error('429 Rate limit exceeded (limit: 20 requests per day on Free Tier)'), 'gemini-4-hydrogen');
  assert.ok(quotaMsg.includes('Free Tier'));
  assert.ok(quotaMsg.includes('gemini-4-hydrogen'));
});

test('quota helpers parse Retry-After windows, classify tier status, and compact old XML tool results', () => {
  assert.equal(parseRetryAfterSeconds(new Error('Please retry in 53.4s')), 54);
  assert.equal(parseRetryAfterSeconds(new Error('retryDelay":"12s"')), 12);
  assert.equal(parseRetryAfterSeconds(new Error('Please retry in 2m')), 120);
  assert.equal(parseRetryAfterSeconds(new Error('Generic error')), null);

  assert.equal(isPaidOnlyQuotaError(new Error('429 limit: 0 input tokens per minute')), true);
  assert.equal(isPaidOnlyQuotaError(new Error('429 limit: 15 requests per minute')), false);
  assert.equal(isDailyQuotaExhaustedError(new Error('429 limit: 20 requests per day on Free Tier')), true);
  assert.equal(isDailyQuotaExhaustedError(new Error('429 limit: 0 requests per day')), false);

  assert.equal(classifyTierStatus(true), 'available_free');
  assert.equal(classifyTierStatus(false, new Error('429 limit: 0 input tokens')), 'paid_required');
  assert.equal(classifyTierStatus(false, new Error('429 limit: 20 requests per day on Free Tier')), 'daily_quota_used');
  assert.equal(classifyTierStatus(false, new Error('429 limit: 15 requests per minute')), 'rate_limited_rpm_tpm');

  const bigXml = 'x'.repeat(2000);
  const conv = [
    { type: 'user_input', content: [{ type: 'text', text: 'start' }] },
    { type: 'function_call', id: 'c1', name: 'android_get_screen_state', arguments: {} },
    { type: 'function_result', call_id: 'c1', name: 'android_get_screen_state', result: bigXml },
    { type: 'function_call', id: 'c2', name: 'android_get_screen_state', arguments: {} },
    { type: 'function_result', call_id: 'c2', name: 'android_get_screen_state', result: bigXml },
    { type: 'function_call', id: 'c3', name: 'android_get_screen_state', arguments: {} },
    { type: 'function_result', call_id: 'c3', name: 'android_get_screen_state', result: bigXml },
  ];
  const compacted = compactOldToolResults(conv, 2, 400);
  assert.ok(compacted[2].result.length < 520);
  assert.ok(compacted[2].result.includes('truncated'));
  assert.equal(compacted[4].result.length, 2000);
  assert.equal(compacted[6].result.length, 2000);
});

test('telephony audio G.711 mu-law roundtrip and PCM resampling preserve length and signal polarity', () => {
  const samples = [0, 512, -512, 4096, -4096, 16000, -16000];
  for (const s of samples) {
    const encoded = encodeMulawSample(s);
    const decoded = decodeMulawSample(encoded);
    if (s === 0) assert.ok(Math.abs(decoded) < 200);
    else assert.equal(Math.sign(decoded), Math.sign(s));
  }
  const pcm8k = new Int16Array(160);
  for (let i = 0; i < pcm8k.length; i++) {
    pcm8k[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 8000) * 12000);
  }
  const ulaw = pcm16ToMulaw(pcm8k);
  assert.equal(ulaw.length, 160);
  const back = mulawToPcm16(ulaw);
  assert.equal(back.length, 160);

  const up16k = resamplePcm16(pcm8k, 8000, 16000);
  assert.equal(up16k.length, 320);

  const b64In = Buffer.from(ulaw).toString('base64');
  const pcm16kB64 = base64Mulaw8kToPcm16kBase64(b64In);
  assert.equal(Buffer.from(pcm16kB64, 'base64').length, 320 * 2);

  const pcm24k = new Int16Array(480);
  const ulawOutB64 = base64Pcm24kToMulaw8kBase64(Buffer.from(pcm24k.buffer).toString('base64'));
  assert.equal(Buffer.from(ulawOutB64, 'base64').length, 160);
});

test('telephony providers normalize E.164, estimate cost, escape XML, and verify HMAC signatures', () => {
  const in10 = normalizePhoneE164('9876543210', 'IN');
  assert.equal(in10.valid, true);
  assert.equal(in10.e164, '+919876543210');
  assert.equal(in10.countryCode, 'IN');

  const us = normalizePhoneE164('+1 (415) 555-0199', 'US');
  assert.equal(us.valid, true);
  assert.equal(us.e164, '+14155550199');
  assert.equal(normalizePhoneE164('1234', 'IN').valid, false);

  assert.ok(estimateCallCostUsd('plivo', 2) > 0);
  assert.ok(estimateCallCostUsd('twilio', 2) > estimateCallCostUsd('plivo', 2));

  const plivoXml = buildAnswerWebhookXml('plivo', 'wss://example.com/ws/telephony/media', 'call_1', {
    recordConsentNotice: 'AI & Recording notice',
    streamingToken: 'tok_123',
  });
  assert.ok(plivoXml.includes('<Stream bidirectional="true"'));
  assert.ok(plivoXml.includes('AI &amp; Recording notice'));
  assert.ok(plivoXml.includes('token=tok_123'));

  const twilioXml = buildAnswerWebhookXml('twilio', 'wss://example.com/ws/telephony/media', 'call_2', {
    streamingToken: 'tok_456',
  });
  assert.ok(twilioXml.includes('<Connect>'));
  assert.ok(twilioXml.includes('<Parameter name="call_id" value="call_2" />'));

  assert.equal(mapProviderStatusToCallStatus('twilio', 'in-progress'), 'connected');
  assert.equal(mapProviderStatusToCallStatus('plivo', 'hangup'), 'completed');
  assert.equal(mapProviderStatusToCallStatus('twilio', 'no-answer'), 'no_answer');

  const cfg = createDefaultTelephonyConfig();
  cfg.twilio_auth_token = 'tw_secret_123';
  const twUrl = 'https://example.com/api/calling/webhooks/twilio/status?call_id=c1';
  const twParams = { CallSid: 'CA111', CallStatus: 'completed' };
  const twData = twUrl + 'CallSidCA111CallStatuscompleted';
  const twSig = crypto.createHmac('sha1', cfg.twilio_auth_token).update(twData, 'utf8').digest('base64');
  assert.equal(
    verifyWebhookSignature('twilio', cfg, { url: twUrl, params: twParams, rawBody: '', headers: { 'x-twilio-signature': twSig } }),
    true,
  );
  assert.equal(
    verifyWebhookSignature('twilio', cfg, { url: twUrl, params: twParams, rawBody: '', headers: { 'x-twilio-signature': 'bad-sig' } }),
    false,
  );

  cfg.plivo_auth_token = 'pl_secret_456';
  const plUrl = 'https://example.com/api/calling/webhooks/plivo/answer?call_id=c2';
  const plNonce = 'nonce-99';
  const plSig = crypto.createHmac('sha256', cfg.plivo_auth_token).update(plUrl + plNonce, 'utf8').digest('base64');
  assert.equal(
    verifyWebhookSignature('plivo', cfg, {
      url: plUrl,
      params: {},
      rawBody: '',
      headers: { 'x-plivo-signature-v3': plSig, 'x-plivo-signature-v3-nonce': plNonce },
    }),
    true,
  );
});

test('CallingManager enforces disambiguation, DNC, explicit authorization, encrypted secrets, and full mock lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cowagent-calling-test-'));
  const filePath = path.join(tmpDir, 'calling.json');
  const keyFilePath = path.join(tmpDir, '.master.key');
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY; // keep unit test deterministic and offline

  try {
    const parsed = parseCallingCommand('Call Rahul and discuss tomorrow meeting agenda');
    assert.ok(String(parsed.recipientQuery || '').toLowerCase().includes('rahul'));
    assert.ok(String(parsed.objective || '').toLowerCase().includes('meeting'));

    const mgr = new CallingManager({ filePath, cryptoOpts: { keyFilePath } });
    mgr.updateConfig({
      provider: 'plivo',
      plivo_auth_id: 'MA_TEST_AUTH_ID',
      plivo_auth_token: 'SUPER_SECRET_PLIVO_TOKEN',
      from_number: '+918040000000',
      public_webhook_base_url: 'https://example.com',
      webhook_secret: 'wh_secret_999',
    });

    // Verify encrypted persistence on disk
    const rawDisk = fs.readFileSync(filePath, 'utf8');
    assert.equal(rawDisk.includes('SUPER_SECRET_PLIVO_TOKEN'), false);
    assert.equal(rawDisk.includes('wh_secret_999'), false);
    assert.ok(mgr.getClientSafeConfig().credentials_masked.plivo_auth_token?.includes('••••'));
    assert.equal(JSON.stringify(mgr.getClientSafeConfig()).includes('SUPER_SECRET_PLIVO_TOKEN'), false);

    // Ambiguity guard
    mgr.upsertContact({ name: 'Rahul Sharma', phone: '+919811111111' });
    mgr.upsertContact({ name: 'Rahul Verma', phone: '+919822222222' });
    const amb = await mgr.prepareCallDraft({ user_instruction: 'Call Rahul about invoice' });
    assert.equal(amb.ok, false);
    assert.equal(amb.ambiguous?.length, 2);

    // Draft with explicit phone
    const draftRes = await mgr.prepareCallDraft({
      user_instruction: 'Call Rahul Sharma and confirm tomorrow meeting at 11 AM',
      phone: '+919811111111',
      recipient_name: 'Rahul Sharma',
      language: 'hinglish',
    });
    assert.equal(draftRes.ok, true);
    const call = draftRes.call!;
    assert.equal(call.status, 'awaiting_authorization');
    assert.equal(call.authorized, false);

    // Refuse dial without explicit authorization
    const refused = await mgr.authorizeAndDialCall(call.id, { authorized: false });
    assert.equal(refused.ok, false);

    // DNC block guard
    mgr.setBlockedNumber('+919811111111', true);
    const blockedRes = await mgr.authorizeAndDialCall(call.id, { authorized: true });
    assert.equal(blockedRes.ok, false);
    assert.ok(blockedRes.error?.toLowerCase().includes('do-not-call'));
    mgr.setBlockedNumber('+919811111111', false);

    // Mock adapter dial lifecycle + idempotent repeat
    let dialCalls = 0;
    const mockAdapter: any = {
      id: 'plivo',
      placeOutboundCall: async () => {
        dialCalls++;
        return { ok: true, providerCallId: 'mock-uuid-1', status: 'ringing' };
      },
      hangupCall: async () => ({ ok: true }),
      sendDtmf: async () => ({ ok: true }),
      transferCall: async () => ({ ok: true }),
    };

    const dialed = await mgr.authorizeAndDialCall(call.id, { authorized: true, _adapterOverride: mockAdapter });
    assert.equal(dialed.ok, true);
    assert.equal(dialed.call?.status, 'ringing');
    const tok = mgr.getStreamToken(call.id)!;
    assert.equal(mgr.verifyStreamToken(call.id, tok), true);
    assert.equal(mgr.verifyStreamToken(call.id, 'wrong-token'), false);

    // Idempotent repeat does not dial twice
    await mgr.authorizeAndDialCall(call.id, { authorized: true, _adapterOverride: mockAdapter });
    assert.equal(dialCalls, 1);

    // Webhook connected -> transcript -> completed -> summary -> delete transcript
    mgr.handleWebhookStatus({ provider: 'plivo', callId: call.id, rawStatus: 'in-progress' });
    assert.equal(mgr.calls.find((c) => c.id === call.id)?.status, 'connected');
    mgr.appendTranscript(call.id, 'ai', 'Namaste, main CowAgent AI assistant bol raha hoon.');
    mgr.appendTranscript(call.id, 'recipient', 'Haan, kal 11 baje meeting confirm hai.');
    mgr.handleWebhookStatus({ provider: 'plivo', callId: call.id, rawStatus: 'completed', durationSec: 95 });
    const ended = mgr.calls.find((c) => c.id === call.id)!;
    assert.equal(ended.status, 'completed');
    assert.equal(ended.duration_sec, 95);
    assert.ok(ended.actual_cost_usd && ended.actual_cost_usd > 0);
    assert.equal(mgr.verifyStreamToken(call.id, tok), false); // cleared on terminal state

    const report = await mgr.generateSummaryReport(call.id);
    assert.ok(report && report.outcome === 'goal_completed');
    assert.equal(mgr.deleteCallTranscript(call.id), true);
    assert.equal(mgr.calls.find((c) => c.id === call.id)?.transcript.length, 0);
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('floating capsule wires PWA permission gate, arc shortcuts, and Android overlay auto-start deep links', () => {
  const root = process.cwd();
  const chatHtml = fs.readFileSync(path.join(root, 'cowagent-web/chat.html'), 'utf-8');
  assert.ok(chatHtml.includes('templates/modals/floating-capsule.html'));
  assert.ok(chatHtml.includes('/assets/js/core/floating-capsule.js'));

  const modalHtml = fs.readFileSync(path.join(root, 'cowagent-web/templates/modals/floating-capsule.html'), 'utf-8');
  assert.ok(modalHtml.includes('Display over other apps'));
  assert.ok(modalHtml.includes('Idle opacity'));
  assert.ok(modalHtml.includes('Card size'));
  assert.ok(modalHtml.includes('Auto-hide at screen edge'));
  assert.ok(modalHtml.includes('Hide capsule in fullscreen'));
  assert.ok(modalHtml.includes('Available in Quick Settings'));
  assert.ok(modalHtml.includes('Default digital assistant'));

  const capsuleJs = fs.readFileSync(path.join(root, 'cowagent-web/static/js/core/floating-capsule.js'), 'utf-8');
  assert.ok(capsuleJs.includes('cowagent://capsule/permissions'));
  assert.ok(capsuleJs.includes('Ask about this screen'));
  assert.ok(capsuleJs.includes('Saved tasks'));
  assert.ok(capsuleJs.includes('Notification.requestPermission'));
  assert.ok(capsuleJs.includes('getUserMedia'));
  assert.ok(capsuleJs.includes("getElementById('mic-btn')"));
  assert.ok(!capsuleJs.includes('fa-camera-viewfinder'));

  const manifest = fs.readFileSync(path.join(root, 'android-companion/app/src/main/AndroidManifest.xml'), 'utf-8');
  assert.ok(manifest.includes('android:scheme="cowagent"'));
  assert.ok(manifest.includes('android:host="capsule"'));

  const mainKt = fs.readFileSync(
    path.join(root, 'android-companion/app/src/main/java/com/cowagent/companion/MainActivity.kt'),
    'utf-8',
  );
  assert.ok(mainKt.includes('prefs.pendingEnableAfterOverlay && Settings.canDrawOverlays(this)'));
  assert.ok(mainKt.includes('handleDeepLinkIntent'));
  assert.ok(mainKt.includes('FloatingCapsuleService.ACTION_START'));
  assert.ok(mainKt.includes('isDefaultDigitalAssistant'));

  const setupKt = fs.readFileSync(
    path.join(root, 'android-companion/app/src/main/java/com/cowagent/companion/SetupActivity.kt'),
    'utf-8',
  );
  assert.ok(setupKt.includes('prefs.pendingEnableAfterOverlay = true'));
  assert.ok(setupKt.includes('prefs.pendingEnableAfterOverlay && Settings.canDrawOverlays(this)'));
  assert.ok(setupKt.includes('FloatingCapsuleService.ACTION_START'));

  const prefsKt = fs.readFileSync(
    path.join(root, 'android-companion/app/src/main/java/com/cowagent/companion/CapsulePrefs.kt'),
    'utf-8',
  );
  assert.ok(prefsKt.includes('shortcuts: List<String> = DEFAULT_ARC_SHORTCUTS'));
  assert.ok(!prefsKt.includes('DEFAULT_ARC_SHORTCUTS_LIST'));
});

