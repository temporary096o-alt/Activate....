import {
  GEMINI_CHAT_MODELS,
  getDefaultFastThinkingLevel,
  isGeminiConfigured,
  markModelHealth,
  normalizeGeminiModel,
  runGeminiWithFallback,
} from './gemini.ts';
import {
  buildMcpOfflineGateMessage,
  callMcpTool,
  executeFastTypeAndSend,
  getPermanentlyAttachedMcpServers,
  reconnectMcpServers,
  summarizeToolSchema,
  toGeminiFunctionTools,
  type McpServerConfig,
  type McpToolDef,
} from './mcp.ts';
import {
  findMcpToolSchema,
  READ_ONLY_ANDROID_TOOLS,
  recordExecutionStep,
  recordModelInvocation,
  validateMcpToolArguments,
} from './orchestrator.ts';

export interface McpDiagnosticCheck {
  step: string;
  ok: boolean;
  latency_ms: number;
  detail: string;
}

export interface McpDiagnosticOptions {
  checkScreenshot?: boolean;
  runTypingTest?: boolean;
  typingTestText?: string;
}

export interface McpDiagnosticReport {
  ok: boolean;
  checked_at: number;
  mcp_connected: boolean;
  device_reachable: boolean;
  screenshot_supported: boolean;
  screenshot_verified: boolean;
  harmless_interaction_ok: boolean;
  typing_test_ran: boolean;
  typing_test_ok: boolean;
  total_latency_ms: number;
  init_latency_ms: number | null;
  discovery_latency_ms: number | null;
  server_count: number;
  ready_count: number;
  tool_count: number;
  valid_schema_count: number;
  probe_tool: string;
  probe_output_preview: string;
  error: string;
  checks: McpDiagnosticCheck[];
  tools: ReturnType<typeof summarizeToolSchema>[];
}

export interface ModelMcpDiagnosticRow {
  model_id: string;
  ok: boolean;
  mcp_connected: boolean;
  model_responded: boolean;
  mcp_tool_called: boolean;
  mcp_tool_succeeded: boolean;
  screen_inspected: boolean;
  harmless_action_ok: boolean;
  used_structured_fallback: boolean;
  tools_executed: string[];
  latency_ms: number;
  mcp_latency_ms: number;
  response_preview: string;
  error: string;
}

export interface MultiModelDiagnosticReport {
  checked_at: number;
  mcp_connected: boolean;
  tested_count: number;
  passed_count: number;
  failed_count: number;
  error: string;
  results: ModelMcpDiagnosticRow[];
}

function pickHarmlessReadOnlyTool(tools: McpToolDef[]): { name: string; args: Record<string, any> } | null {
  const byName = new Map(tools.map((t) => [t.name, t]));
  if (byName.has('android_get_screen_state')) {
    return {
      name: 'android_get_screen_state',
      args: { include_screenshot: false, include_offscreen: false, include_hierarchy: false },
    };
  }
  if (byName.has('android_list_apps')) {
    return {
      name: 'android_list_apps',
      args: { limit: 5 },
    };
  }
  for (const t of tools) {
    if (READ_ONLY_ANDROID_TOOLS.has(t.name)) {
      return { name: t.name, args: {} };
    }
  }
  return tools[0] ? { name: tools[0].name, args: {} } : null;
}

function pickSecondaryHarmlessTool(tools: McpToolDef[], primaryName: string): { name: string; args: Record<string, any> } | null {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const candidates: Array<{ name: string; args: Record<string, any> }> = [
    { name: 'android_list_apps', args: { limit: 5 } },
    { name: 'android_get_device_info', args: {} },
    { name: 'android_notification_list', args: { limit: 5 } },
    { name: 'android_get_clipboard', args: {} },
  ];
  for (const c of candidates) {
    if (c.name !== primaryName && byName.has(c.name)) return c;
  }
  for (const t of tools) {
    if (t.name !== primaryName && READ_ONLY_ANDROID_TOOLS.has(t.name)) {
      return { name: t.name, args: {} };
    }
  }
  return null;
}

function isMcpResultPayloadError(rawOutput: string): { isError: boolean; message: string } {
  try {
    const parsed = JSON.parse(rawOutput);
    if (parsed?.isError === true) {
      const msg = Array.isArray(parsed?.content)
        ? parsed.content.map((c: any) => c?.text || '').filter(Boolean).join(' ')
        : String(parsed?.error || rawOutput);
      return { isError: true, message: msg.slice(0, 240) };
    }
  } catch {
    // Non-JSON plain output
  }
  return { isError: false, message: '' };
}

function detectScreenshotInPayload(rawOutput: string): { found: boolean; detail: string } {
  try {
    const parsed = JSON.parse(rawOutput);
    const content = Array.isArray(parsed?.content) ? parsed.content : [];
    const imgItem = content.find((c: any) => c?.type === 'image' && typeof c?.data === 'string' && c.data.length > 0);
    if (imgItem) {
      const kb = Math.max(1, Math.round((imgItem.data.length * 0.75) / 1024));
      return { found: true, detail: `Image payload verified (${imgItem.mimeType || 'image/png'}, ~${kb} KB).` };
    }
    if (typeof parsed?.screenshot === 'string' && parsed.screenshot.length > 32) {
      const kb = Math.max(1, Math.round((parsed.screenshot.length * 0.75) / 1024));
      return { found: true, detail: `Base64 screenshot field verified (~${kb} KB).` };
    }
  } catch {
    // Fallback string check
  }
  if (/data:image\/(png|jpeg|webp);base64,/i.test(rawOutput)) {
    return { found: true, detail: 'Inline data-URL screenshot payload verified.' };
  }
  return { found: false, detail: 'Server response did not contain image/screenshot data.' };
}

export async function runMcpDiagnostics(
  servers: McpServerConfig[],
  opts: McpDiagnosticOptions = {},
): Promise<McpDiagnosticReport> {
  const startedAt = Date.now();
  const checkedAt = Math.floor(startedAt / 1000);
  const checks: McpDiagnosticCheck[] = [];

  const permServers = getPermanentlyAttachedMcpServers(servers);
  checks.push({
    step: 'Permanent MCP Binding',
    ok: servers.length > 0,
    latency_ms: 1,
    detail:
      servers.length > 0
        ? `${servers.length} server(s) configured (${permServers.length} permanently bound).`
        : 'No MCP servers configured. Add your MCP server URL and auth method in Settings/Skills > MCP.',
  });

  const connStart = Date.now();
  const recon = await reconnectMcpServers(servers, true);
  const primarySrv =
    recon.readyServers.find((s) => s.tools.some((t) => t.name.startsWith('android_'))) ||
    recon.readyServers[0];

  checks.push({
    step: 'MCP Initialization',
    ok: recon.ok,
    latency_ms: primarySrv?.initLatencyMs ?? Math.max(1, Date.now() - connStart),
    detail: recon.ok
      ? `Handshake OK (${primarySrv?.protocolVersion || '2024-11-05'}${primarySrv?.serverInfo?.name ? `, ${primarySrv.serverInfo.name}` : ''}).`
      : recon.errors.join(' | ') || 'MCP server unreachable.',
  });

  checks.push({
    step: 'Tool Discovery',
    ok: recon.ok && recon.totalTools > 0,
    latency_ms: primarySrv?.discoveryLatencyMs ?? Math.max(1, Date.now() - connStart),
    detail: recon.ok
      ? `Discovered ${recon.totalTools} live tool(s) across ${recon.readyServers.length} server(s).`
      : 'Skipped — MCP server offline.',
  });

  const allTools = recon.readyServers.flatMap((s) => s.tools);
  const summarizedTools = allTools.map(summarizeToolSchema);
  const validSchemaCount = summarizedTools.filter((t) => t.has_schema).length;
  checks.push({
    step: 'Tool Schema Validation',
    ok: allTools.length > 0 && validSchemaCount === allTools.length,
    latency_ms: 1,
    detail: `${validSchemaCount}/${allTools.length} tools expose valid input schemas.`,
  });

  let deviceReachable = false;
  let screenshotSupported = false;
  let screenshotVerified = false;
  let harmlessInteractionOk = false;
  let typingTestRan = false;
  let typingTestOk = false;
  let probeToolName = '';
  let probeOutputPreview = '';
  let probeError = recon.ok ? '' : recon.errors.join(' | ') || buildMcpOfflineGateMessage(permServers);

  const candidateProbe = primarySrv ? pickHarmlessReadOnlyTool(primarySrv.tools) : null;

  if (recon.ok && primarySrv && candidateProbe) {
    probeToolName = candidateProbe.name;
    const probeStart = Date.now();
    try {
      const schemaDef = findMcpToolSchema(recon.readyServers, probeToolName);
      const validation = validateMcpToolArguments(schemaDef?.inputSchema, candidateProbe.args);
      const rawOut = await callMcpTool(primarySrv, probeToolName, validation.coercedArgs);
      const errCheck = isMcpResultPayloadError(rawOut);
      probeOutputPreview = rawOut.slice(0, 600);
      deviceReachable = !errCheck.isError;
      if (errCheck.isError) {
        probeError = errCheck.message || `${probeToolName} returned MCP error payload.`;
      }
      const probeLat = Math.max(1, Date.now() - probeStart);
      checks.push({
        step: `Device Connectivity & Screen Read (${probeToolName})`,
        ok: deviceReachable,
        latency_ms: probeLat,
        detail: deviceReachable
          ? `Live device output received (${rawOut.length} chars).`
          : probeError,
      });
      recordExecutionStep({
        source: 'diagnostic',
        model: 'mcp-probe',
        phase: deviceReachable ? 'VERIFY' : 'ERROR',
        tool: probeToolName,
        args_preview: JSON.stringify(validation.coercedArgs),
        result_preview: probeOutputPreview.slice(0, 260),
        ok: deviceReachable,
        latency_ms: probeLat,
        note: 'MCP live diagnostic probe',
      });
    } catch (err: any) {
      probeError = String(err?.message || err || 'Probe call failed').slice(0, 240);
      checks.push({
        step: `Device Connectivity & Screen Read (${probeToolName})`,
        ok: false,
        latency_ms: Math.max(1, Date.now() - probeStart),
        detail: probeError,
      });
    }

    // Check screenshot support dynamically
    const screenDef = primarySrv.tools.find((t) => t.name === 'android_get_screen_state');
    const dedicatedScreenshot = primarySrv.tools.find((t) => /screenshot|capture_screen/i.test(t.name));
    screenshotSupported = Boolean(
      dedicatedScreenshot ||
        (screenDef?.inputSchema?.properties && 'include_screenshot' in screenDef.inputSchema.properties),
    );
    if (opts.checkScreenshot && screenshotSupported && deviceReachable) {
      const ssStart = Date.now();
      const ssTool = dedicatedScreenshot ? dedicatedScreenshot.name : 'android_get_screen_state';
      const ssArgs = dedicatedScreenshot
        ? {}
        : { include_screenshot: true, include_offscreen: false, include_hierarchy: false };
      try {
        const ssOut = await callMcpTool(primarySrv, ssTool, ssArgs);
        const errCheck = isMcpResultPayloadError(ssOut);
        const imgCheck = detectScreenshotInPayload(ssOut);
        screenshotVerified = !errCheck.isError && imgCheck.found;
        checks.push({
          step: `Screenshot Retrieval (${ssTool})`,
          ok: screenshotVerified,
          latency_ms: Math.max(1, Date.now() - ssStart),
          detail: errCheck.isError ? errCheck.message : imgCheck.detail,
        });
      } catch (err: any) {
        checks.push({
          step: `Screenshot Retrieval (${ssTool})`,
          ok: false,
          latency_ms: Math.max(1, Date.now() - ssStart),
          detail: String(err?.message || err || 'Screenshot call failed').slice(0, 220),
        });
      }
    } else if (screenshotSupported) {
      checks.push({
        step: 'Screenshot Retrieval',
        ok: true,
        latency_ms: 0,
        detail: `Supported via ${dedicatedScreenshot ? dedicatedScreenshot.name : 'android_get_screen_state(include_screenshot:true)'} (enable "Check Screenshot" to fetch image).`,
      });
    }

    // Harmless secondary Android interaction / metadata read
    const secondary = pickSecondaryHarmlessTool(primarySrv.tools, probeToolName);
    if (secondary && deviceReachable) {
      const hStart = Date.now();
      try {
        const schemaDef = findMcpToolSchema(recon.readyServers, secondary.name);
        const validation = validateMcpToolArguments(schemaDef?.inputSchema, secondary.args);
        const hOut = await callMcpTool(primarySrv, secondary.name, validation.coercedArgs);
        const errCheck = isMcpResultPayloadError(hOut);
        harmlessInteractionOk = !errCheck.isError;
        checks.push({
          step: `Harmless Android Check (${secondary.name})`,
          ok: harmlessInteractionOk,
          latency_ms: Math.max(1, Date.now() - hStart),
          detail: harmlessInteractionOk
            ? `Returned real response (${hOut.length} chars).`
            : errCheck.message,
        });
      } catch (err: any) {
        checks.push({
          step: `Harmless Android Check (${secondary.name})`,
          ok: false,
          latency_ms: Math.max(1, Date.now() - hStart),
          detail: String(err?.message || err || 'Harmless check failed').slice(0, 220),
        });
      }
    } else if (deviceReachable) {
      harmlessInteractionOk = true;
    }

    // Optional opt-in full-text typing test (only when user explicitly enables it)
    const hasTypingTool = primarySrv.tools.some((t) =>
      ['android_type_append_text', 'android_type_replace_text', 'android_set_clipboard'].includes(t.name),
    );
    if (opts.runTypingTest && hasTypingTool && deviceReachable) {
      typingTestRan = true;
      const tStart = Date.now();
      const testText = String(opts.typingTestText || 'CowAgent MCP Speed Test').trim();
      try {
        const typeOut = primarySrv.tools.some((t) => t.name === 'android_type_append_text')
          ? await executeFastTypeAndSend(primarySrv, { text: testText, press_enter: false })
          : await callMcpTool(primarySrv, 'android_set_clipboard', { text: testText });
        const errCheck = isMcpResultPayloadError(typeOut);
        typingTestOk = !errCheck.isError;
        checks.push({
          step: 'Full-Text Typing Test (Fast 1-Shot)',
          ok: typingTestOk,
          latency_ms: Math.max(1, Date.now() - tStart),
          detail: typingTestOk
            ? `Executed fast typing/clipboard test (${testText.length} chars).`
            : errCheck.message,
        });
      } catch (err: any) {
        checks.push({
          step: 'Full-Text Typing Test (Fast 1-Shot)',
          ok: false,
          latency_ms: Math.max(1, Date.now() - tStart),
          detail: String(err?.message || err || 'Typing test failed').slice(0, 220),
        });
      }
    }
  } else if (recon.ok) {
    checks.push({
      step: 'Device Connectivity & Screen Read',
      ok: false,
      latency_ms: 1,
      detail: 'No MCP tools available to probe.',
    });
    probeError = 'Connected MCP server reported 0 callable tools.';
  }

  return {
    ok: Boolean(recon.ok && deviceReachable),
    checked_at: checkedAt,
    mcp_connected: recon.ok,
    device_reachable: deviceReachable,
    screenshot_supported: screenshotSupported,
    screenshot_verified: screenshotVerified,
    harmless_interaction_ok: harmlessInteractionOk,
    typing_test_ran: typingTestRan,
    typing_test_ok: typingTestOk,
    total_latency_ms: Math.max(1, Date.now() - startedAt),
    init_latency_ms: primarySrv?.initLatencyMs ?? null,
    discovery_latency_ms: primarySrv?.discoveryLatencyMs ?? null,
    server_count: servers.length,
    ready_count: recon.readyServers.length,
    tool_count: allTools.length,
    valid_schema_count: validSchemaCount,
    probe_tool: probeToolName,
    probe_output_preview: probeOutputPreview,
    error: probeError,
    checks,
    tools: summarizedTools,
  };
}

export async function runMultiModelMcpDiagnostics(
  servers: McpServerConfig[],
  models?: string[],
): Promise<MultiModelDiagnosticReport> {
  const checkedAt = Math.floor(Date.now() / 1000);
  const targetModels = Array.from(
    new Set(
      (models?.length ? models : [...GEMINI_CHAT_MODELS]).map((m) => normalizeGeminiModel(m)),
    ),
  );

  if (!isGeminiConfigured()) {
    return {
      checked_at: checkedAt,
      mcp_connected: false,
      tested_count: targetModels.length,
      passed_count: 0,
      failed_count: targetModels.length,
      error: 'GEMINI_API_KEY is missing on server.',
      results: targetModels.map((modelId) => ({
        model_id: modelId,
        ok: false,
        mcp_connected: false,
        model_responded: false,
        mcp_tool_called: false,
        mcp_tool_succeeded: false,
        screen_inspected: false,
        harmless_action_ok: false,
        used_structured_fallback: false,
        tools_executed: [],
        latency_ms: 0,
        mcp_latency_ms: 0,
        response_preview: '',
        error: 'GEMINI_API_KEY is missing on server.',
      })),
    };
  }

  const recon = await reconnectMcpServers(servers, false);
  const permServers = getPermanentlyAttachedMcpServers(servers);
  if (!recon.ok || recon.readyServers.length === 0) {
    const offlineMsg = recon.errors.join(' | ') || buildMcpOfflineGateMessage(permServers);
    return {
      checked_at: checkedAt,
      mcp_connected: false,
      tested_count: targetModels.length,
      passed_count: 0,
      failed_count: targetModels.length,
      error: offlineMsg,
      results: targetModels.map((modelId) => ({
        model_id: modelId,
        ok: false,
        mcp_connected: false,
        model_responded: false,
        mcp_tool_called: false,
        mcp_tool_succeeded: false,
        screen_inspected: false,
        harmless_action_ok: false,
        used_structured_fallback: false,
        tools_executed: [],
        latency_ms: recon.latencyMs,
        mcp_latency_ms: recon.latencyMs,
        response_preview: '',
        error: offlineMsg,
      })),
    };
  }

  const primarySrv =
    recon.readyServers.find((s) => s.tools.some((t) => t.name.startsWith('android_'))) ||
    recon.readyServers[0];
  const probeChoice = pickHarmlessReadOnlyTool(primarySrv.tools);
  const secondaryChoice = probeChoice ? pickSecondaryHarmlessTool(primarySrv.tools, probeChoice.name) : null;
  const candidateDefs = [probeChoice?.name, secondaryChoice?.name]
    .filter((n): n is string => Boolean(n))
    .map((n) => primarySrv.tools.find((t) => t.name === n))
    .filter((t): t is McpToolDef => Boolean(t));
  const geminiTools = toGeminiFunctionTools(candidateDefs);

  const results: ModelMcpDiagnosticRow[] = [];

  for (let i = 0; i < targetModels.length; i += 2) {
    const batch = targetModels.slice(i, i + 2);
    const batchRows = await Promise.all(
      batch.map(async (modelId): Promise<ModelMcpDiagnosticRow> => {
        const startedAt = Date.now();
        let mcpSucceeded = false;
        let screenInspected = false;
        let harmlessActionOk = false;
        let mcpLatencyMs = 0;
        let mcpLastErr = '';
        const calledTools: string[] = [];
        try {
          if (!probeChoice || geminiTools.length === 0) {
            throw new Error('No harmless read-only MCP tool available to test.');
          }
          const instructions = [
            `1. Call \`${probeChoice.name}\` with ${JSON.stringify(probeChoice.args)} to inspect the live Android screen/device state.`,
            secondaryChoice
              ? `2. Also call \`${secondaryChoice.name}\` with ${JSON.stringify(secondaryChoice.args)} as a harmless verification check.`
              : '',
            'If native function calling is unavailable, emit `<mcp_call>{"name":"' + probeChoice.name + '","arguments":' + JSON.stringify(probeChoice.args) + '}</mcp_call>`.',
            'After receiving the real device output, reply in one concise sentence citing real data returned.',
          ]
            .filter(Boolean)
            .join(' ');

          const res = await runGeminiWithFallback({
            model: modelId,
            thinkingLevel: getDefaultFastThinkingLevel(modelId),
            prompt: instructions,
            systemInstruction:
              'You are running a live Android MCP hardware compatibility diagnostic. Execute the requested harmless MCP tool(s) and report the real result concisely without fabricating output.',
            history: [],
            tools: geminiTools,
            maxToolRounds: 4,
            fallbackEnabled: false,
            validateToolArgs: (name, args) => {
              const schemaDef = findMcpToolSchema(recon.readyServers, name);
              return validateMcpToolArguments(schemaDef?.inputSchema, args);
            },
            executeTool: async (toolName, args) => {
              calledTools.push(toolName);
              const tStart = Date.now();
              const rawOut = await callMcpTool(primarySrv, toolName, args);
              mcpLatencyMs += Math.max(1, Date.now() - tStart);
              const errCheck = isMcpResultPayloadError(rawOut);
              if (errCheck.isError) {
                mcpLastErr = errCheck.message || `${toolName} failed.`;
              } else {
                mcpSucceeded = true;
                if (toolName === probeChoice.name) screenInspected = true;
                if (secondaryChoice && toolName === secondaryChoice.name) harmlessActionOk = true;
              }
              return rawOut;
            },
            onDelta: () => {},
          });

          const latencyMs = Math.max(1, Date.now() - startedAt);
          if (!secondaryChoice && screenInspected) harmlessActionOk = true;
          const ok = calledTools.length > 0 && mcpSucceeded;
          markModelHealth(modelId, ok, ok ? undefined : (mcpLastErr || 'Model did not call MCP tool'), latencyMs);
          recordModelInvocation({
            modelId,
            ok,
            latencyMs,
            mcpCalls: calledTools.length,
            error: ok ? undefined : (mcpLastErr || 'No MCP tool executed'),
          });
          recordExecutionStep({
            source: 'diagnostic',
            model: modelId,
            phase: ok ? 'VERIFY' : 'ERROR',
            tool: calledTools[0] || probeChoice.name,
            result_preview: (res.text || mcpLastErr).slice(0, 220),
            ok,
            latency_ms: latencyMs,
            note: ok ? `Model -> MCP PASS (MCP ${mcpLatencyMs}ms)` : 'Model did not complete live MCP execution',
          });

          return {
            model_id: res.model || modelId,
            ok,
            mcp_connected: true,
            model_responded: true,
            mcp_tool_called: calledTools.length > 0,
            mcp_tool_succeeded: mcpSucceeded,
            screen_inspected: screenInspected,
            harmless_action_ok: harmlessActionOk,
            used_structured_fallback: res.usedStructuredFallback,
            tools_executed: calledTools,
            latency_ms: latencyMs,
            mcp_latency_ms: mcpLatencyMs,
            response_preview: (res.text || '').slice(0, 220),
            error: ok
              ? ''
              : mcpLastErr || 'Model responded without executing an MCP tool call.',
          };
        } catch (err: any) {
          const latencyMs = Math.max(1, Date.now() - startedAt);
          const msg = String(err?.message || err || 'Model error').replace(/\s+/g, ' ').trim().slice(0, 240);
          markModelHealth(modelId, false, err, latencyMs);
          recordModelInvocation({
            modelId,
            ok: false,
            latencyMs,
            mcpCalls: calledTools.length,
            error: msg,
          });
          return {
            model_id: modelId,
            ok: false,
            mcp_connected: true,
            model_responded: false,
            mcp_tool_called: calledTools.length > 0,
            mcp_tool_succeeded: mcpSucceeded,
            screen_inspected: screenInspected,
            harmless_action_ok: harmlessActionOk,
            used_structured_fallback: false,
            tools_executed: calledTools,
            latency_ms: latencyMs,
            mcp_latency_ms: mcpLatencyMs,
            response_preview: '',
            error: msg,
          };
        }
      }),
    );
    results.push(...batchRows);
  }

  const passedCount = results.filter((r) => r.ok).length;
  return {
    checked_at: checkedAt,
    mcp_connected: true,
    tested_count: results.length,
    passed_count: passedCount,
    failed_count: results.length - passedCount,
    error: '',
    results,
  };
}
