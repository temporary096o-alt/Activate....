export type ExecutionSpeedMode = 'fast' | 'standard' | 'human_like';

export interface ExecutionSpeedProfile {
  mode: ExecutionSpeedMode;
  label: string;
  description: string;
  cycleDelayMs: number;
  typingSpeedMs: number;
  typingVarianceMs: number;
  preferCompactScreen: boolean;
  verifyEveryAction: boolean;
  allowParallelReads: boolean;
  doctrinePrompt: string;
}

export const EXECUTION_SPEED_PROFILES: Record<ExecutionSpeedMode, ExecutionSpeedProfile> = {
  fast: {
    mode: 'fast',
    label: 'Fast',
    description: 'Default. No unnecessary pauses, 1-shot clipboard/10ms typing, compact screen XML, parallel safe reads.',
    cycleDelayMs: 0,
    typingSpeedMs: 10,
    typingVarianceMs: 0,
    preferCompactScreen: true,
    verifyEveryAction: false,
    allowParallelReads: true,
    doctrinePrompt: [
      'EXECUTION SPEED MODE: FAST (DEFAULT).',
      '- Zero unnecessary pauses between actions; proceed immediately once the previous tool result returns.',
      '- Always read compact screen state (`include_screenshot: false, include_offscreen: false, include_hierarchy: false`) unless text nodes are ambiguous.',
      '- Always use `android_fast_type_and_send` (1-shot paste or 10ms/char typing, 0 variance) for text input.',
      '- Batch independent read-only calls together, verify key outcomes, and continue immediately.',
    ].join('\n'),
  },
  standard: {
    mode: 'standard',
    label: 'Standard',
    description: 'Balanced speed and accuracy with brief settle pauses (1.2s) and screen verification after key steps.',
    cycleDelayMs: 1200,
    typingSpeedMs: 35,
    typingVarianceMs: 10,
    preferCompactScreen: true,
    verifyEveryAction: true,
    allowParallelReads: true,
    doctrinePrompt: [
      'EXECUTION SPEED MODE: STANDARD.',
      '- Balance execution speed with reliability. Pause briefly (~1s) after app switches or sends so UI settles.',
      '- Prefer compact screen reads first, and re-read the screen after navigation or sending messages to confirm success.',
      '- Use `android_fast_type_and_send` or ~35ms/char typing for reliable input.',
    ].join('\n'),
  },
  human_like: {
    mode: 'human_like',
    label: 'Human-like',
    description: 'Inspect screen before actions, natural pacing (2.5s between cycles), context-aware timing.',
    cycleDelayMs: 2500,
    typingSpeedMs: 120,
    typingVarianceMs: 35,
    preferCompactScreen: false,
    verifyEveryAction: true,
    allowParallelReads: false,
    doctrinePrompt: [
      'EXECUTION SPEED MODE: HUMAN-LIKE.',
      '- Always inspect the current screen before performing each action and verify state changes afterwards.',
      '- Use natural, measured interaction pacing (short settle waits between consecutive UI actions).',
      '- Prefer sequential step-by-step execution rather than parallel batching, maintaining full context awareness.',
    ].join('\n'),
  },
};

export function normalizeExecutionSpeed(raw?: unknown): ExecutionSpeedMode {
  const val = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (val === 'standard' || val === 'balanced' || val === 'normal') return 'standard';
  if (val === 'human_like' || val === 'humanlike' || val === 'human') return 'human_like';
  return 'fast';
}

export function getExecutionSpeedProfile(raw?: unknown): ExecutionSpeedProfile {
  return EXECUTION_SPEED_PROFILES[normalizeExecutionSpeed(raw)];
}

export interface CapsuleSettings {
  enabled: boolean;
  always_visible: boolean;
  idle_opacity: number;
  card_size: number;
  auto_hide_edge: boolean;
  hide_in_fullscreen: boolean;
  quick_settings_enabled: boolean;
  default_assistant_hint: boolean;
  shortcuts: string[];
  last_x_ratio: number;
  last_y_ratio: number;
}

export const DEFAULT_CAPSULE_SETTINGS: CapsuleSettings = {
  enabled: true,
  always_visible: true,
  idle_opacity: 0.92,
  card_size: 1.0,
  auto_hide_edge: false,
  hide_in_fullscreen: true,
  quick_settings_enabled: true,
  default_assistant_hint: false,
  shortcuts: ['ask', 'voice', 'tasks', 'speed'],
  last_x_ratio: 0.94,
  last_y_ratio: 0.58,
};

const ALLOWED_CAPSULE_SHORTCUTS = new Set([
  'ask_screen',
  'voice',
  'ask',
  'tasks',
  'hide',
  'speed',
  'models',
  'mcp',
  'history',
]);

const SHORTCUT_ALIASES: Record<string, string> = {
  talk: 'voice',
  type: 'ask',
  saved_tasks: 'tasks',
  saved: 'tasks',
  screen: 'ask_screen',
  ask_about_screen: 'ask_screen',
};

function normalizeCapsuleShortcut(raw: unknown): string {
  const key = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return SHORTCUT_ALIASES[key] || key;
}

function clampNum(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeCapsuleSettings(
  incoming?: Partial<CapsuleSettings> | Record<string, any> | null,
  current: CapsuleSettings = DEFAULT_CAPSULE_SETTINGS,
): CapsuleSettings {
  const src = incoming && typeof incoming === 'object' ? incoming : {};
  const shortcuts = Array.isArray(src.shortcuts)
    ? Array.from(
        new Set(
          src.shortcuts
            .map((s) => normalizeCapsuleShortcut(s))
            .filter((s) => ALLOWED_CAPSULE_SHORTCUTS.has(s)),
        ),
      ).slice(0, 6)
    : current.shortcuts;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : current.enabled,
    always_visible: typeof src.always_visible === 'boolean' ? src.always_visible : current.always_visible,
    idle_opacity: Number(clampNum(src.idle_opacity, 0.25, 1.0, current.idle_opacity).toFixed(2)),
    card_size: Number(clampNum(src.card_size, 0.75, 1.35, current.card_size).toFixed(2)),
    auto_hide_edge: typeof src.auto_hide_edge === 'boolean' ? src.auto_hide_edge : current.auto_hide_edge,
    hide_in_fullscreen: typeof src.hide_in_fullscreen === 'boolean' ? src.hide_in_fullscreen : current.hide_in_fullscreen,
    quick_settings_enabled: typeof src.quick_settings_enabled === 'boolean' ? src.quick_settings_enabled : current.quick_settings_enabled,
    default_assistant_hint: typeof src.default_assistant_hint === 'boolean' ? src.default_assistant_hint : current.default_assistant_hint,
    shortcuts: shortcuts.length > 0 ? shortcuts : [...DEFAULT_CAPSULE_SETTINGS.shortcuts],
    last_x_ratio: Number(clampNum(src.last_x_ratio, 0.0, 1.0, current.last_x_ratio).toFixed(3)),
    last_y_ratio: Number(clampNum(src.last_y_ratio, 0.05, 0.95, current.last_y_ratio).toFixed(3)),
  };
}
