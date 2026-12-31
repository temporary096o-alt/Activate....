import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  clearModelCooldownsForTest,
  DEFAULT_CHAT_FALLBACK_CHAIN,
  DEFAULT_GEMINI_MODEL,
  formatGeminiError,
  GEMINI_ALL_MODEL_DEFS,
  GEMINI_CHAT_MODELS,
  GEMINI_PAID_MODELS,
  getModelCooldown,
  normalizeGeminiModel,
  recordModelCooldown,
  sanitizeThinkingLevel,
  shouldFallbackModelError,
} from './gemini.ts';
import {
  isAllowedMcpUrl,
  sanitizeSchemaForGemini,
  sanitizeServerForClient,
  selectRelevantMcpTools,
} from './mcp.ts';
import { getAutonomousMetaTools, normalizeContinuousParams } from './continuous.ts';
import { loadPersistedState, sanitizeStateForDisk, savePersistedState } from './persistence.ts';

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
  assert.equal(sanitizeThinkingLevel('gemini-3.1-pro-preview', 'xhigh'), 'high');
  assert.equal(sanitizeThinkingLevel('gemini-4-carbon', 'xhigh'), 'high');
  assert.equal(sanitizeThinkingLevel('gemini-4-hydrogen', 'xhigh'), 'xhigh');
  assert.equal(sanitizeThinkingLevel('gemini-4-neon', 'minimal'), 'low');
  assert.equal(sanitizeThinkingLevel('gemini-helium', 'minimal'), 'minimal');
  assert.equal(sanitizeThinkingLevel('gemini-3.5-flash-lite', 'minimal'), 'minimal');
  assert.equal(sanitizeThinkingLevel('gemini-3.8-flash-lite-tts', 'high'), undefined);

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

  const missingKeyMsg = formatGeminiError(new Error('GEMINI_API_KEY is not configured in the server environment.'), 'gemini-3.5-flash-lite');
  assert.ok(missingKeyMsg.includes('Settings > Secrets'));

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
  assert.equal(gemini.preview_ready, true);
  assert.equal(Array.isArray(gemini.catalog), true);
  assert.ok(gemini.effective.length >= 25);
  assert.ok(gemini.reasoning?.supported);
  assert.ok(gemini.labels['gemini-3.5-flash-lite']);

  const caps = buildCapabilitiesOverview('gemini-3.5-flash-lite', { tts: 'gemini-3.8-flash-tts' }, {
    chatFallback: { enabled: true, chain: DEFAULT_CHAT_FALLBACK_CHAIN },
    ttsVoice: 'Puck',
    voiceReplyMode: 'voice_if_voice',
  });
  assert.equal(caps.chat.model, 'gemini-3.5-flash-lite');
  assert.equal(caps.chat.preview_ready, true);
  assert.equal(caps.tts.current_provider, 'gemini');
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
    assert.equal(recoveredTask?.status, 'cancelled');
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

test('PWA manifest, PNG icons, service worker, and console HTML head tags are complete and compliant', () => {
  const staticRoot = path.resolve(process.cwd(), 'cowagent-web', 'static');
  const pwaDir = path.join(staticRoot, 'pwa');
  const publicDir = path.resolve(process.cwd(), 'public');

  const manifestRaw = fs.readFileSync(path.join(pwaDir, 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(typeof manifest.short_name === 'string' && manifest.short_name.length <= 12);
  assert.ok(manifest.icons.some((i: any) => i.sizes === '192x192' && i.purpose === 'any'));
  assert.ok(manifest.icons.some((i: any) => i.sizes === '512x512' && i.purpose === 'any'));
  assert.ok(manifest.icons.some((i: any) => i.sizes === '512x512' && i.purpose === 'maskable'));

  // Verify real PNG magic headers and dimensions on required icons
  const pngExpectations: Array<[string, number, number]> = [
    ['pwa-192x192.png', 192, 192],
    ['pwa-512x512.png', 512, 512],
    ['pwa-maskable-512x512.png', 512, 512],
    ['apple-touch-icon.png', 180, 180],
  ];
  for (const [name, expectedW, expectedH] of pngExpectations) {
    for (const dir of [pwaDir, publicDir]) {
      const buf = fs.readFileSync(path.join(dir, name));
      assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(buf.readUInt32BE(16), expectedW);
      assert.equal(buf.readUInt32BE(20), expectedH);
    }
  }

  const swSource = fs.readFileSync(path.join(staticRoot, 'sw.js'), 'utf8');
  assert.ok(swSource.includes("'/api/'"));
  assert.ok(swSource.includes("'/stream'"));
  assert.ok(swSource.includes("'/instance-sw.js'"));
  assert.ok(swSource.includes('cow-instance'));

  const html = renderConsoleHtml(path.resolve(process.cwd(), 'cowagent-web'), 'en');
  assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest">'));
  assert.ok(html.includes('<link rel="apple-touch-icon" href="/apple-touch-icon.png">'));
  assert.ok(html.includes('name="apple-mobile-web-app-capable" content="yes"'));
  assert.ok(html.includes('id="pwa-install-btn"'));
  assert.ok(html.includes('id="pwa-install-modal"'));
  assert.ok(html.includes('id="pwa-offline-banner"'));
  assert.ok(html.includes('/assets/js/core/pwa.js'));
});

