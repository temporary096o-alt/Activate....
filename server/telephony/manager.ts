import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decryptSecret, encryptSecret, maskSecret, type CredentialCryptoOptions } from '../credentials.ts';
import { DEFAULT_GEMINI_MODEL, getGeminiClient, isGeminiConfigured } from '../gemini.ts';
import {
  COUNTRY_DIAL_RULES,
  estimateCallCostUsd,
  getProviderMissingFields,
  getTelephonyAdapter,
  mapProviderStatusToCallStatus,
  normalizePhoneE164,
  TELEPHONY_PROVIDER_COMPARISON,
} from './providers.ts';
import type {
  CallAuditEvent,
  CallContact,
  CallLanguage,
  CallPlan,
  CallRecord,
  CallStatus,
  CallSummaryReport,
  CallWorkflow,
  ClientSafeProviderConfig,
  TelephonyProviderConfig,
  TelephonyProviderId,
} from './types.ts';

const CALLING_DIR = path.resolve(process.cwd(), 'data');
const CALLING_FILE = path.join(CALLING_DIR, 'cowagent-calling.json');

export const LIVE_VOICE_PRESETS = [
  { id: 'Zephyr', label: 'Zephyr (Warm, balanced)' },
  { id: 'Kore', label: 'Kore (Calm, clear)' },
  { id: 'Puck', label: 'Puck (Friendly, energetic)' },
  { id: 'Charon', label: 'Charon (Deep, composed)' },
  { id: 'Fenrir', label: 'Fenrir (Direct, confident)' },
];

export const BUILT_IN_WORKFLOWS: CallWorkflow[] = [
  {
    id: 'wf_personal_meeting',
    name: 'Personal — Meeting Coordination',
    category: 'personal',
    specialist_agent_id: 'default',
    description: 'Coordinate tomorrow’s meeting time, agenda, and venue with a contact.',
    objective_template: 'Discuss and confirm the meeting timing, agenda, and location.',
    required_questions: [
      'Is the proposed date and time convenient?',
      'What are the top agenda items to prepare?',
      'Will we meet in person or online?',
    ],
    allowed_to_share: ['Your name', 'Proposed meeting times'],
    must_not_disclose: ['Passwords', 'Financial details', 'Private personal documents'],
    default_language: 'hinglish',
    max_duration_sec: 300,
    built_in: true,
  },
  {
    id: 'wf_business_support',
    name: 'Business — Customer Support / Order Status',
    category: 'business',
    specialist_agent_id: 'default',
    description: 'Call customer support or a delivery partner to resolve an issue or check order status.',
    objective_template: 'Explain the issue clearly, ask for status or ticket number, and confirm expected resolution.',
    required_questions: [
      'What is the current status?',
      'What is the reference/ticket number?',
      'When will the issue or delivery be resolved?',
    ],
    allowed_to_share: ['Order/ticket ID provided by user', 'Issue summary'],
    must_not_disclose: ['OTP codes', 'Card PIN/CVV', 'Passwords', 'Unauthorized commitments'],
    default_language: 'en-IN',
    max_duration_sec: 600,
    built_in: true,
  },
  {
    id: 'wf_business_booking',
    name: 'Business — Restaurant / Appointment Booking',
    category: 'business',
    specialist_agent_id: 'default',
    description: 'Check availability and negotiate an appointment or table reservation.',
    objective_template: 'Check availability for the requested date/time and request confirmation details.',
    required_questions: [
      'Is a slot or table available for the requested time and party size?',
      'What is the booking confirmation name/number?',
      'Are there any cancellation rules or charges?',
    ],
    allowed_to_share: ['Preferred date, time, and party size', 'User name for booking'],
    must_not_disclose: ['Payment card details without explicit approval', 'OTP codes'],
    default_language: 'hinglish',
    max_duration_sec: 300,
    built_in: true,
  },
  {
    id: 'wf_research_questions',
    name: 'Research — Structured 5-Question Survey',
    category: 'research',
    specialist_agent_id: 'default',
    description: 'Ask prepared questions, gather structured answers, and compile a comparison report.',
    objective_template: 'Politely ask each prepared question, confirm key numbers/facts, and thank the recipient.',
    required_questions: [
      'What is your pricing or rate structure?',
      'What is the typical delivery/turnaround time?',
      'What is included vs. charged extra?',
      'What warranty or cancellation terms apply?',
      'Who is the best point of contact for follow-up?',
    ],
    allowed_to_share: ['General inquiry scope'],
    must_not_disclose: ['Internal budget limits', 'Other vendors’ confidential quotes'],
    default_language: 'en-IN',
    max_duration_sec: 420,
    built_in: true,
  },
  {
    id: 'wf_followup_callback',
    name: 'Follow-up — Context-Aware Callback',
    category: 'followup',
    specialist_agent_id: 'default',
    description: 'Follow up on an earlier call or unanswered inquiry while preserving prior context.',
    objective_template: 'Reference the previous conversation or missed attempt and confirm next steps.',
    required_questions: [
      'Did you get a chance to review the earlier request?',
      'Is there any remaining blocker or document needed?',
      'What is the confirmed next step and deadline?',
    ],
    allowed_to_share: ['Summary of previous authorized call'],
    must_not_disclose: ['Financial commitments without explicit approval'],
    default_language: 'hinglish',
    max_duration_sec: 300,
    built_in: true,
  },
  {
    id: 'wf_customer_confirm',
    name: 'Customer — Appointment Confirmation',
    category: 'customer',
    specialist_agent_id: 'default',
    description: 'Confirm an authorized upcoming customer appointment or answer basic inquiry.',
    objective_template: 'Confirm the scheduled appointment details and capture any reschedule request.',
    required_questions: [
      'Does the scheduled date and time still work?',
      'Would you like to confirm or reschedule?',
    ],
    allowed_to_share: ['Authorized appointment date, time, and location'],
    must_not_disclose: ['Other customers’ information', 'Internal notes'],
    default_language: 'en-IN',
    max_duration_sec: 240,
    built_in: true,
  },
];

export interface PersistedCallingData {
  config: Record<string, any>;
  contacts: CallContact[];
  blockedNumbers: string[];
  workflows: CallWorkflow[];
  calls: CallRecord[];
  auditLogs: CallAuditEvent[];
  spentTodayUsd: number;
  spentDateKey: string;
}

export function createDefaultTelephonyConfig(): TelephonyProviderConfig {
  const envProvider = String(process.env.TELEPHONY_PROVIDER || '').toLowerCase();
  const provider: TelephonyProviderId =
    envProvider === 'twilio' || envProvider === 'telnyx' || envProvider === 'sip_custom' ? envProvider : 'plivo';

  return {
    provider,
    enabled: false,
    from_number:
      process.env.PLIVO_PHONE_NUMBER ||
      process.env.TWILIO_PHONE_NUMBER ||
      process.env.TELNYX_PHONE_NUMBER ||
      '',
    public_webhook_base_url: String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
    plivo_auth_id: process.env.PLIVO_AUTH_ID || '',
    plivo_auth_token: process.env.PLIVO_AUTH_TOKEN || '',
    twilio_account_sid: process.env.TWILIO_ACCOUNT_SID || '',
    twilio_auth_token: process.env.TWILIO_AUTH_TOKEN || '',
    telnyx_api_key: process.env.TELNYX_API_KEY || '',
    telnyx_connection_id: process.env.TELNYX_CONNECTION_ID || '',
    sip_server_url: process.env.CUSTOM_SIP_BRIDGE_URL || '',
    sip_auth_token: process.env.CUSTOM_SIP_AUTH_TOKEN || '',
    webhook_secret: process.env.CALLING_WEBHOOK_SECRET || '',
    live_model: 'gemini-4-live',
    voice: 'Zephyr',
    language: 'hinglish',
    audio_sample_rate: 8000,
    max_call_duration_sec: 300,
    max_simultaneous_calls: 2,
    daily_budget_usd: 5.0,
    max_calls_per_hour: 10,
    allowed_countries: ['IN', 'US', 'GB', 'AE', 'SG'],
    recording_enabled_default: false,
    transcript_enabled_default: true,
    transcript_retention_days: 30,
    require_explicit_authorization: true,
    require_ai_disclosure: true,
    inbound_enabled: true,
    inbound_greeting: 'Hello, you have reached CowAgent AI Assistant. How can I help you today?',
  };
}

export function buildAiIdentityDisclosure(language: CallLanguage, represents?: string): string {
  const rep = represents ? ` calling on behalf of ${represents}` : '';
  if (language === 'hi-IN') {
    return `नमस्ते, मैं CowAgent हूँ, एक AI असिस्टेंट${represents ? ` (${represents} की ओर से कॉल कर रहा हूँ)` : ''}। क्या अभी बात करने का सही समय है?`;
  }
  if (language === 'hinglish') {
    return `Namaste, main CowAgent hoon — ek AI assistant${represents ? `, ${represents} ki taraf se call kar raha hoon` : ''}. Kya abhi 2 minute baat kar sakte hain?`;
  }
  return `Hello, this is CowAgent, an AI assistant${rep}. Is this a good time for a quick call?`;
}

export function parseCallingCommand(rawText: string): {
  isCallCommand: boolean;
  recipientQuery?: string;
  phoneNumber?: string;
  objective?: string;
  languageHint?: CallLanguage;
} {
  const text = String(rawText || '').trim();
  const callVerb = /\b(?:call|phone|dial|ring|k[ao]l\s+kar[oe]?)\b/i;
  if (!callVerb.test(text)) return { isCallCommand: false };

  const phoneMatch = text.match(/(\+?\d[\d\s\-()]{7,16}\d)/);
  const phoneNumber = phoneMatch ? phoneMatch[1].trim() : undefined;

  let recipientQuery: string | undefined;
  let objective = text;

  const patterns = [
    /(?:cowagent[,:\s]+)?call\s+(?:my\s+)?(.+?)\s+(?:and|to|about|regarding|for)\s+(.+)$/i,
    /(?:cowagent[,:\s]+)?call\s+(?:my\s+)?([a-zA-Z0-9\s.'-]{2,40})$/i,
    /(.+?)\s+ko\s+call\s+kar[oe]?(?:\s+aur\s+(.+))?$/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      recipientQuery = m[1].replace(/\b(this|number|phone)\b/gi, '').trim() || undefined;
      objective = (m[2] || `Complete the user's request regarding ${m[1]}`).trim();
      break;
    }
  }

  const languageHint: CallLanguage | undefined =
    /[\u0900-\u097F]/.test(text) ? 'hi-IN' :
    /\b(karo|baat|batao|aur|ko|hai|hindi|hinglish)\b/i.test(text) ? 'hinglish' :
    undefined;

  return {
    isCallCommand: true,
    recipientQuery: phoneNumber ? undefined : recipientQuery,
    phoneNumber,
    objective,
    languageHint,
  };
}

export class CallingManager {
  config: TelephonyProviderConfig;
  contacts: CallContact[] = [];
  blockedNumbers = new Set<string>();
  workflows: CallWorkflow[] = [...BUILT_IN_WORKFLOWS];
  calls: CallRecord[] = [];
  auditLogs: CallAuditEvent[] = [];
  spentTodayUsd = 0;
  spentDateKey = new Date().toISOString().slice(0, 10);

  private filePath: string;
  private cryptoOpts?: CredentialCryptoOptions;
  private onEvent?: (event: string, payload: any) => void;
  private streamTokens = new Map<string, string>();

  constructor(opts?: {
    filePath?: string;
    cryptoOpts?: CredentialCryptoOptions;
    onEvent?: (event: string, payload: any) => void;
  }) {
    this.filePath = opts?.filePath || CALLING_FILE;
    this.cryptoOpts = opts?.cryptoOpts;
    this.onEvent = opts?.onEvent;
    this.config = createDefaultTelephonyConfig();
    this.load();
  }

  private todayKey(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private rollDailyBudgetIfNeeded(): void {
    const today = this.todayKey();
    if (this.spentDateKey !== today) {
      this.spentDateKey = today;
      this.spentTodayUsd = 0;
    }
  }

  private emit(event: string, payload: any): void {
    this.onEvent?.(event, payload);
  }

  audit(event: string, detail: string, opts?: { call_id?: string; actor?: CallAuditEvent['actor']; severity?: CallAuditEvent['severity'] }): void {
    const entry: CallAuditEvent = {
      id: `aud_${crypto.randomBytes(4).toString('hex')}`,
      timestamp: Math.floor(Date.now() / 1000),
      event,
      call_id: opts?.call_id,
      actor: opts?.actor || 'system',
      detail: String(detail || '').slice(0, 400),
      severity: opts?.severity || 'info',
    };
    this.auditLogs.unshift(entry);
    if (this.auditLogs.length > 250) this.auditLogs = this.auditLogs.slice(0, 250);
  }

  pruneExpiredTranscripts(): number {
    const now = Math.floor(Date.now() / 1000);
    let pruned = 0;
    for (const c of this.calls) {
      if (!c.ended_at || c.transcript.length === 0) continue;
      const days = Math.max(1, c.retention_days || this.config.transcript_retention_days || 30);
      if (now - c.ended_at > days * 86_400) {
        c.transcript = [];
        pruned++;
      }
    }
    if (pruned > 0) this.save();
    return pruned;
  }

  save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const encryptedSecrets: Record<string, string> = {};
      const secretKeys: Array<keyof TelephonyProviderConfig> = [
        'plivo_auth_id',
        'plivo_auth_token',
        'twilio_account_sid',
        'twilio_auth_token',
        'telnyx_api_key',
        'telnyx_connection_id',
        'sip_auth_token',
        'webhook_secret',
      ];
      for (const k of secretKeys) {
        const val = String(this.config[k] || '').trim();
        if (val) encryptedSecrets[k] = encryptSecret(val, this.cryptoOpts);
      }

      const payload: PersistedCallingData = {
        config: {
          provider: this.config.provider,
          enabled: this.config.enabled,
          from_number: this.config.from_number,
          public_webhook_base_url: this.config.public_webhook_base_url,
          sip_server_url: this.config.sip_server_url,
          encrypted_secrets: encryptedSecrets,
          live_model: this.config.live_model,
          voice: this.config.voice,
          language: this.config.language,
          audio_sample_rate: this.config.audio_sample_rate,
          max_call_duration_sec: this.config.max_call_duration_sec,
          max_simultaneous_calls: this.config.max_simultaneous_calls,
          daily_budget_usd: this.config.daily_budget_usd,
          max_calls_per_hour: this.config.max_calls_per_hour,
          allowed_countries: this.config.allowed_countries,
          recording_enabled_default: this.config.recording_enabled_default,
          transcript_enabled_default: this.config.transcript_enabled_default,
          transcript_retention_days: this.config.transcript_retention_days,
          require_explicit_authorization: this.config.require_explicit_authorization,
          require_ai_disclosure: this.config.require_ai_disclosure,
          inbound_enabled: this.config.inbound_enabled,
          inbound_greeting: this.config.inbound_greeting,
        },
        contacts: this.contacts,
        blockedNumbers: Array.from(this.blockedNumbers),
        workflows: this.workflows.filter((w) => !w.built_in),
        calls: this.calls.slice(0, 120),
        auditLogs: this.auditLogs.slice(0, 250),
        spentTodayUsd: this.spentTodayUsd,
        spentDateKey: this.spentDateKey,
      };
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Non-fatal persistence error
    }
  }

  load(): boolean {
    if (!fs.existsSync(this.filePath)) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as PersistedCallingData;
      const c = raw.config || {};
      const enc = (c.encrypted_secrets || {}) as Record<string, string>;
      const dec = (k: string, envFallback = '') => {
        const decrypted = enc[k] ? decryptSecret(enc[k], this.cryptoOpts) : '';
        return decrypted || envFallback;
      };
      this.config = {
        ...this.config,
        provider: c.provider || this.config.provider,
        enabled: typeof c.enabled === 'boolean' ? c.enabled : this.config.enabled,
        from_number: c.from_number ?? this.config.from_number,
        public_webhook_base_url: c.public_webhook_base_url ?? this.config.public_webhook_base_url,
        sip_server_url: c.sip_server_url ?? this.config.sip_server_url,
        plivo_auth_id: dec('plivo_auth_id', this.config.plivo_auth_id),
        plivo_auth_token: dec('plivo_auth_token', this.config.plivo_auth_token),
        twilio_account_sid: dec('twilio_account_sid', this.config.twilio_account_sid),
        twilio_auth_token: dec('twilio_auth_token', this.config.twilio_auth_token),
        telnyx_api_key: dec('telnyx_api_key', this.config.telnyx_api_key),
        telnyx_connection_id: dec('telnyx_connection_id', this.config.telnyx_connection_id),
        sip_auth_token: dec('sip_auth_token', this.config.sip_auth_token),
        webhook_secret: dec('webhook_secret', this.config.webhook_secret),
        live_model: c.live_model || 'gemini-4-live',
        voice: c.voice || 'Zephyr',
        language: c.language || 'hinglish',
        audio_sample_rate: c.audio_sample_rate === 16000 ? 16000 : 8000,
        max_call_duration_sec: Math.max(60, Math.min(3600, Number(c.max_call_duration_sec || 300))),
        max_simultaneous_calls: Math.max(1, Math.min(10, Number(c.max_simultaneous_calls || 2))),
        daily_budget_usd: Math.max(0.5, Math.min(500, Number(c.daily_budget_usd || 5))),
        max_calls_per_hour: Math.max(1, Math.min(60, Number(c.max_calls_per_hour || 10))),
        allowed_countries: Array.isArray(c.allowed_countries) && c.allowed_countries.length ? c.allowed_countries : ['IN', 'US', 'GB', 'AE', 'SG'],
        recording_enabled_default: Boolean(c.recording_enabled_default),
        transcript_enabled_default: typeof c.transcript_enabled_default === 'boolean' ? c.transcript_enabled_default : true,
        transcript_retention_days: Math.max(1, Math.min(365, Number(c.transcript_retention_days || 30))),
        require_explicit_authorization: true, // Enforced safeguard
        require_ai_disclosure: true, // Enforced safeguard
        inbound_enabled: typeof c.inbound_enabled === 'boolean' ? c.inbound_enabled : true,
        inbound_greeting: c.inbound_greeting || this.config.inbound_greeting,
      };
      this.contacts = Array.isArray(raw.contacts) ? raw.contacts : [];
      this.blockedNumbers = new Set(Array.isArray(raw.blockedNumbers) ? raw.blockedNumbers : []);
      const customWf = Array.isArray(raw.workflows) ? raw.workflows.filter((w) => !w.built_in) : [];
      this.workflows = [...BUILT_IN_WORKFLOWS, ...customWf];
      this.calls = Array.isArray(raw.calls) ? raw.calls : [];
      this.auditLogs = Array.isArray(raw.auditLogs) ? raw.auditLogs : [];
      this.spentTodayUsd = Number(raw.spentTodayUsd || 0);
      this.spentDateKey = raw.spentDateKey || this.todayKey();
      this.pruneExpiredTranscripts();
      return true;
    } catch {
      return false;
    }
  }

  getClientSafeConfig(fallbackOrigin = ''): ClientSafeProviderConfig {
    const missing = getProviderMissingFields(this.config);
    const base = (this.config.public_webhook_base_url || fallbackOrigin || '').replace(/\/+$/, '');
    const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    return {
      provider: this.config.provider,
      enabled: this.config.enabled,
      configured: missing.length === 0,
      missing_fields: missing,
      from_number: this.config.from_number,
      public_webhook_base_url: this.config.public_webhook_base_url,
      webhook_urls: {
        answer: `${base}/api/calling/webhooks/${this.config.provider}/answer`,
        status: `${base}/api/calling/webhooks/${this.config.provider}/status`,
        inbound: `${base}/api/calling/webhooks/${this.config.provider}/inbound`,
        media_ws: `${wsBase}/ws/telephony/media`,
      },
      credentials_masked: {
        plivo_auth_id: this.config.plivo_auth_id ? maskSecret(this.config.plivo_auth_id) : '',
        plivo_auth_token: this.config.plivo_auth_token ? maskSecret(this.config.plivo_auth_token) : '',
        twilio_account_sid: this.config.twilio_account_sid ? maskSecret(this.config.twilio_account_sid) : '',
        twilio_auth_token: this.config.twilio_auth_token ? maskSecret(this.config.twilio_auth_token) : '',
        telnyx_api_key: this.config.telnyx_api_key ? maskSecret(this.config.telnyx_api_key) : '',
        telnyx_connection_id: this.config.telnyx_connection_id ? maskSecret(this.config.telnyx_connection_id) : '',
        sip_auth_token: this.config.sip_auth_token ? maskSecret(this.config.sip_auth_token) : '',
        webhook_secret: this.config.webhook_secret ? maskSecret(this.config.webhook_secret) : '',
      },
      live_model: this.config.live_model,
      voice: this.config.voice,
      language: this.config.language,
      audio_sample_rate: this.config.audio_sample_rate,
      max_call_duration_sec: this.config.max_call_duration_sec,
      max_simultaneous_calls: this.config.max_simultaneous_calls,
      daily_budget_usd: this.config.daily_budget_usd,
      max_calls_per_hour: this.config.max_calls_per_hour,
      allowed_countries: this.config.allowed_countries,
      recording_enabled_default: this.config.recording_enabled_default,
      transcript_enabled_default: this.config.transcript_enabled_default,
      transcript_retention_days: this.config.transcript_retention_days,
      require_explicit_authorization: true,
      require_ai_disclosure: true,
      inbound_enabled: this.config.inbound_enabled,
      inbound_greeting: this.config.inbound_greeting,
    };
  }

  updateConfig(incoming: Partial<TelephonyProviderConfig>): ClientSafeProviderConfig {
    const keepIfBlank = (next: any, current?: string) =>
      typeof next === 'string' && next.trim() ? next.trim() : current || '';

    if (incoming.provider && ['plivo', 'twilio', 'telnyx', 'sip_custom'].includes(incoming.provider)) {
      this.config.provider = incoming.provider;
    }
    if (typeof incoming.enabled === 'boolean') this.config.enabled = incoming.enabled;
    if (typeof incoming.from_number === 'string') this.config.from_number = incoming.from_number.trim();
    if (typeof incoming.public_webhook_base_url === 'string') {
      this.config.public_webhook_base_url = incoming.public_webhook_base_url.trim().replace(/\/+$/, '');
    }
    if (typeof incoming.sip_server_url === 'string') this.config.sip_server_url = incoming.sip_server_url.trim();
    this.config.plivo_auth_id = keepIfBlank(incoming.plivo_auth_id, this.config.plivo_auth_id);
    this.config.plivo_auth_token = keepIfBlank(incoming.plivo_auth_token, this.config.plivo_auth_token);
    this.config.twilio_account_sid = keepIfBlank(incoming.twilio_account_sid, this.config.twilio_account_sid);
    this.config.twilio_auth_token = keepIfBlank(incoming.twilio_auth_token, this.config.twilio_auth_token);
    this.config.telnyx_api_key = keepIfBlank(incoming.telnyx_api_key, this.config.telnyx_api_key);
    this.config.telnyx_connection_id = keepIfBlank(incoming.telnyx_connection_id, this.config.telnyx_connection_id);
    this.config.sip_auth_token = keepIfBlank(incoming.sip_auth_token, this.config.sip_auth_token);
    this.config.webhook_secret = keepIfBlank(incoming.webhook_secret, this.config.webhook_secret);
    if (typeof incoming.live_model === 'string' && incoming.live_model.trim()) this.config.live_model = incoming.live_model.trim();
    if (typeof incoming.voice === 'string' && incoming.voice.trim()) this.config.voice = incoming.voice.trim();
    if (incoming.language && ['en-IN', 'hi-IN', 'hinglish', 'en-US'].includes(incoming.language)) {
      this.config.language = incoming.language;
    }
    if (incoming.audio_sample_rate === 8000 || incoming.audio_sample_rate === 16000) {
      this.config.audio_sample_rate = incoming.audio_sample_rate;
    }
    if (incoming.max_call_duration_sec !== undefined) {
      this.config.max_call_duration_sec = Math.max(60, Math.min(3600, Number(incoming.max_call_duration_sec) || 300));
    }
    if (incoming.max_simultaneous_calls !== undefined) {
      this.config.max_simultaneous_calls = Math.max(1, Math.min(10, Number(incoming.max_simultaneous_calls) || 2));
    }
    if (incoming.daily_budget_usd !== undefined) {
      this.config.daily_budget_usd = Math.max(0.5, Math.min(500, Number(incoming.daily_budget_usd) || 5));
    }
    if (incoming.max_calls_per_hour !== undefined) {
      this.config.max_calls_per_hour = Math.max(1, Math.min(60, Number(incoming.max_calls_per_hour) || 10));
    }
    if (Array.isArray(incoming.allowed_countries)) {
      this.config.allowed_countries = incoming.allowed_countries.map((x) => String(x).toUpperCase()).filter(Boolean);
    }
    if (typeof incoming.recording_enabled_default === 'boolean') {
      this.config.recording_enabled_default = incoming.recording_enabled_default;
    }
    if (typeof incoming.transcript_enabled_default === 'boolean') {
      this.config.transcript_enabled_default = incoming.transcript_enabled_default;
    }
    if (incoming.transcript_retention_days !== undefined) {
      this.config.transcript_retention_days = Math.max(1, Math.min(365, Number(incoming.transcript_retention_days) || 30));
    }
    if (typeof incoming.inbound_enabled === 'boolean') this.config.inbound_enabled = incoming.inbound_enabled;
    if (typeof incoming.inbound_greeting === 'string' && incoming.inbound_greeting.trim()) {
      this.config.inbound_greeting = incoming.inbound_greeting.trim();
    }
    this.audit('config_updated', `Updated telephony provider config (${this.config.provider})`, { actor: 'user' });
    this.save();
    return this.getClientSafeConfig();
  }

  getActiveCalls(): CallRecord[] {
    const activeStatuses = new Set<CallStatus>(['initiating', 'ringing', 'connected', 'paused']);
    return this.calls.filter((c) => activeStatuses.has(c.status));
  }

  searchContacts(query: string): CallContact[] {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return this.contacts;
    return this.contacts.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.phone.includes(q) ||
        (c.company || '').toLowerCase().includes(q),
    );
  }

  upsertContact(input: { name: string; phone: string; country?: string; email?: string; company?: string; notes?: string; source?: CallContact['source']; do_not_call?: boolean }): { ok: boolean; contact?: CallContact; error?: string } {
    const name = String(input.name || '').trim();
    if (!name) return { ok: false, error: 'Contact name is required.' };
    const norm = normalizePhoneE164(input.phone, input.country || 'IN');
    if (!norm.valid) return { ok: false, error: norm.error || 'Invalid phone number.' };
    const now = Math.floor(Date.now() / 1000);
    const existing = this.contacts.find((c) => c.phone === norm.e164);
    if (existing) {
      existing.name = name;
      existing.country_code = norm.countryCode;
      if (input.email !== undefined) existing.email = input.email;
      if (input.company !== undefined) existing.company = input.company;
      if (input.notes !== undefined) existing.notes = input.notes;
      if (typeof input.do_not_call === 'boolean') existing.do_not_call = input.do_not_call;
      existing.updated_at = now;
      this.save();
      return { ok: true, contact: existing };
    }
    const contact: CallContact = {
      id: `ct_${crypto.randomBytes(4).toString('hex')}`,
      name,
      phone: norm.e164,
      country_code: norm.countryCode,
      email: input.email,
      company: input.company,
      notes: input.notes,
      source: input.source || 'manual',
      do_not_call: Boolean(input.do_not_call),
      created_at: now,
      updated_at: now,
    };
    this.contacts.unshift(contact);
    this.save();
    return { ok: true, contact };
  }

  deleteContact(id: string): boolean {
    const before = this.contacts.length;
    this.contacts = this.contacts.filter((c) => c.id !== id);
    if (this.contacts.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  setBlockedNumber(rawPhone: string, block: boolean): { ok: boolean; phone?: string; error?: string } {
    const norm = normalizePhoneE164(rawPhone, 'IN');
    if (!norm.valid) return { ok: false, error: norm.error };
    if (block) this.blockedNumbers.add(norm.e164);
    else this.blockedNumbers.delete(norm.e164);
    const contact = this.contacts.find((c) => c.phone === norm.e164);
    if (contact) contact.do_not_call = block;
    this.audit(block ? 'number_blocked' : 'number_unblocked', `${block ? 'Blocked' : 'Unblocked'} ${norm.e164}`, { actor: 'user' });
    this.save();
    return { ok: true, phone: norm.e164 };
  }

  resolveRecipient(args: { phone?: string; recipientQuery?: string; defaultCountry?: string }):
    | { status: 'resolved'; name: string; phone: string; country_code: string }
    | { status: 'ambiguous'; matches: CallContact[]; message: string }
    | { status: 'not_found'; message: string }
    | { status: 'invalid'; message: string } {
    if (args.phone?.trim()) {
      const norm = normalizePhoneE164(args.phone, args.defaultCountry || 'IN');
      if (!norm.valid) return { status: 'invalid', message: norm.error || 'Invalid phone number.' };
      const match = this.contacts.find((c) => c.phone === norm.e164);
      return {
        status: 'resolved',
        name: args.recipientQuery?.trim() || match?.name || norm.e164,
        phone: norm.e164,
        country_code: norm.countryCode,
      };
    }
    const q = String(args.recipientQuery || '').trim();
    if (!q) return { status: 'not_found', message: 'Provide a phone number or contact name.' };
    const matches = this.searchContacts(q);
    if (matches.length === 0) {
      return { status: 'not_found', message: `No authorized contact matched "${q}". Add the contact or enter a phone number.` };
    }
    if (matches.length > 1) {
      return {
        status: 'ambiguous',
        matches,
        message: `Multiple contacts match "${q}". Select the exact recipient before calling — CowAgent never guesses.`,
      };
    }
    return {
      status: 'resolved',
      name: matches[0].name,
      phone: matches[0].phone,
      country_code: matches[0].country_code,
    };
  }

  checkComplianceAndLimits(phoneE164: string, countryCode: string, estCostUsd: number): { allowed: boolean; reasons: string[] } {
    this.rollDailyBudgetIfNeeded();
    const reasons: string[] = [];
    if (this.blockedNumbers.has(phoneE164)) {
      reasons.push(`Number ${phoneE164} is on your Blocked / Do-Not-Call list.`);
    }
    const ct = this.contacts.find((c) => c.phone === phoneE164);
    if (ct?.do_not_call) {
      reasons.push(`Contact "${ct.name}" is marked Do-Not-Call.`);
    }
    if (this.config.allowed_countries.length > 0 && countryCode !== 'INTL' && !this.config.allowed_countries.includes(countryCode)) {
      reasons.push(`Country "${countryCode}" is restricted in your Calling Compliance settings.`);
    }
    const activeCount = this.getActiveCalls().length;
    if (activeCount >= this.config.max_simultaneous_calls) {
      reasons.push(`Simultaneous call limit reached (${activeCount}/${this.config.max_simultaneous_calls}).`);
    }
    const oneHourAgo = Math.floor(Date.now() / 1000) - 3600;
    const recentHourCalls = this.calls.filter((c) => (c.started_at || c.created_at) >= oneHourAgo && c.status !== 'draft' && c.status !== 'awaiting_authorization').length;
    if (recentHourCalls >= this.config.max_calls_per_hour) {
      reasons.push(`Hourly rate limit reached (${recentHourCalls}/${this.config.max_calls_per_hour} calls/hr).`);
    }
    if (this.spentTodayUsd + estCostUsd > this.config.daily_budget_usd) {
      reasons.push(`Estimated call cost ($${estCostUsd.toFixed(4)}) would exceed daily budget ($${this.config.daily_budget_usd.toFixed(2)}, spent $${this.spentTodayUsd.toFixed(4)}).`);
    }
    // Duplicate active call prevention
    if (this.getActiveCalls().some((c) => c.recipient_phone === phoneE164)) {
      reasons.push(`An active call to ${phoneE164} is already in progress.`);
    }
    return { allowed: reasons.length === 0, reasons };
  }

  async prepareCallDraft(input: {
    user_instruction: string;
    recipient_name?: string;
    phone?: string;
    workflow_id?: string;
    language?: CallLanguage;
    voice?: string;
    max_duration_sec?: number;
    recording_consent?: boolean;
    previous_call_id?: string;
    idempotency_key?: string;
    represents?: string;
  }): Promise<{ ok: boolean; call?: CallRecord; ambiguous?: CallContact[]; error?: string }> {
    const parsed = parseCallingCommand(input.user_instruction);
    const resolved = this.resolveRecipient({
      phone: input.phone || parsed.phoneNumber,
      recipientQuery: input.recipient_name || parsed.recipientQuery,
    });
    if (resolved.status === 'ambiguous') {
      return { ok: false, ambiguous: resolved.matches, error: resolved.message };
    }
    if (resolved.status !== 'resolved') {
      return { ok: false, error: resolved.message };
    }

    const wf = this.workflows.find((w) => w.id === input.workflow_id) || undefined;
    const language: CallLanguage = input.language || wf?.default_language || parsed.languageHint || this.config.language;
    const voice = input.voice || this.config.voice;
    const maxDurationSec = Math.max(60, Math.min(this.config.max_call_duration_sec, Number(input.max_duration_sec || wf?.max_duration_sec || this.config.max_call_duration_sec)));
    const estMinutes = Math.max(2, Math.ceil(maxDurationSec / 60));
    const estCost = estimateCallCostUsd(this.config.provider, estMinutes);

    const prevCall = input.previous_call_id ? this.calls.find((c) => c.id === input.previous_call_id) : undefined;
    const opening = buildAiIdentityDisclosure(language, input.represents);

    const plan: CallPlan = {
      objective: (parsed.objective || input.user_instruction).trim(),
      recipient_name: resolved.name,
      recipient_phone: resolved.phone,
      opening_disclosure: opening,
      key_points: [
        `Introduce transparently as CowAgent AI assistant`,
        `State the objective: ${(parsed.objective || input.user_instruction).slice(0, 140)}`,
        ...(prevCall?.summary_report?.summary ? [`Prior call context: ${prevCall.summary_report.summary.slice(0, 160)}`] : []),
      ],
      required_questions: wf?.required_questions ? [...wf.required_questions] : ['Confirm key details and next steps.'],
      allowed_to_share: wf?.allowed_to_share ? [...wf.allowed_to_share] : ['Objective summary', 'User-provided non-sensitive context'],
      must_not_disclose: wf?.must_not_disclose ? [...wf.must_not_disclose] : ['Passwords', 'OTP codes', 'Payment card details', 'Unauthorized legal/financial commitments'],
      fallback_behavior: 'If unavailable, voicemail, or busy, leave no sensitive info, end politely, and report back to the user.',
      specialist_agent_id: wf?.specialist_agent_id || 'default',
      estimated_duration_min: estMinutes,
      estimated_cost_usd: estCost,
      language,
      voice,
    };

    // Enrich plan using real Gemini if configured
    if (isGeminiConfigured()) {
      try {
        const ai = getGeminiClient();
        if (ai) {
          const resp: any = await ai.interactions.create(
            {
              model: DEFAULT_GEMINI_MODEL,
              input: `Create a concise structured pre-call conversation plan for this instruction: "${input.user_instruction}". Recipient: ${resolved.name}. Language: ${language}. Return JSON with keys: objective, key_points (string[]), required_questions (string[]), fallback_behavior.`,
              system_instruction: 'You are CowAgent’s call planner. Always disclose AI identity. Never share passwords, OTPs, or make financial promises.',
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: {
                  type: 'object',
                  properties: {
                    objective: { type: 'string' },
                    key_points: { type: 'array', items: { type: 'string' } },
                    required_questions: { type: 'array', items: { type: 'string' } },
                    fallback_behavior: { type: 'string' },
                  },
                  required: ['objective', 'key_points', 'required_questions', 'fallback_behavior'],
                },
              },
              store: false,
            } as any,
            { maxRetries: 0, timeout: 12_000 },
          );
          const aiPlan = JSON.parse(String(resp?.output_text || '{}'));
          if (aiPlan.objective) plan.objective = String(aiPlan.objective);
          if (Array.isArray(aiPlan.key_points) && aiPlan.key_points.length) plan.key_points = aiPlan.key_points.map(String).slice(0, 6);
          if (Array.isArray(aiPlan.required_questions) && aiPlan.required_questions.length) plan.required_questions = aiPlan.required_questions.map(String).slice(0, 6);
          if (aiPlan.fallback_behavior) plan.fallback_behavior = String(aiPlan.fallback_behavior);
        }
      } catch {
        // Keep deterministic plan cleanly when Gemini quota/timeout hits
      }
    }

    const now = Math.floor(Date.now() / 1000);
    const call: CallRecord = {
      id: `call_${crypto.randomBytes(5).toString('hex')}`,
      idempotency_key: input.idempotency_key,
      provider: this.config.provider,
      direction: 'outbound',
      status: 'awaiting_authorization',
      recipient_name: resolved.name,
      recipient_phone: resolved.phone,
      country_code: resolved.country_code,
      from_number: this.config.from_number,
      workflow_id: wf?.id,
      specialist_agent_id: plan.specialist_agent_id,
      user_instruction: input.user_instruction,
      plan,
      authorized: false,
      ai_disclosure_required: true,
      recording_consent_enabled: Boolean(input.recording_consent ?? this.config.recording_enabled_default),
      transcript_enabled: this.config.transcript_enabled_default,
      language,
      voice,
      live_model: this.config.live_model,
      max_duration_sec: maxDurationSec,
      muted: false,
      speaker_on: true,
      paused: false,
      dtmf_sent: [],
      user_steering_notes: [],
      transcript: [],
      estimated_cost_usd: estCost,
      duration_sec: 0,
      created_at: now,
      previous_call_id: prevCall?.id,
      retention_days: this.config.transcript_retention_days,
    };
    this.calls.unshift(call);
    this.audit('call_prepared', `Prepared draft call to ${resolved.name} (${resolved.phone}) awaiting authorization`, { call_id: call.id, actor: 'agent' });
    this.save();
    this.emit('call:updated', call);
    return { ok: true, call };
  }

  async authorizeAndDialCall(callId: string, opts: {
    authorized: boolean;
    idempotency_key?: string;
    fallbackOrigin?: string;
    _adapterOverride?: ReturnType<typeof getTelephonyAdapter>;
  }): Promise<{ ok: boolean; call?: CallRecord; error?: string; missing_fields?: string[] }> {
    const call = this.calls.find((c) => c.id === callId);
    if (!call) return { ok: false, error: 'Call record not found.' };

    if (!opts.authorized) {
      return { ok: false, error: 'Explicit user authorization is required before placing a real telephone call.' };
    }
    if (['initiating', 'ringing', 'connected'].includes(call.status)) {
      return { ok: true, call }; // Idempotent: do not place duplicate call
    }

    const compliance = this.checkComplianceAndLimits(call.recipient_phone, call.country_code, call.estimated_cost_usd);
    if (!compliance.allowed) {
      this.audit('call_blocked', compliance.reasons.join(' | '), { call_id: call.id, severity: 'warn' });
      this.save();
      return { ok: false, error: compliance.reasons.join(' ') };
    }

    const missing = getProviderMissingFields(this.config);
    if (missing.length > 0 && !opts._adapterOverride) {
      const msg = `Telephony provider "${this.config.provider}" is not configured yet (missing: ${missing.join(', ')}). Configure credentials under Calling > Provider & Compliance before placing real calls.`;
      call.status = 'failed';
      call.error = msg;
      this.audit('call_unconfigured', msg, { call_id: call.id, severity: 'error' });
      this.save();
      this.emit('call:updated', call);
      return { ok: false, call, error: msg, missing_fields: missing };
    }

    const base = (this.config.public_webhook_base_url || opts.fallbackOrigin || '').replace(/\/+$/, '');
    if (!base.startsWith('https://') && !opts._adapterOverride) {
      const msg = 'A public HTTPS Webhook Base URL is required for real telephony provider answer/status callbacks and Media Streams.';
      call.status = 'failed';
      call.error = msg;
      this.audit('call_webhook_missing', msg, { call_id: call.id, severity: 'error' });
      this.save();
      return { ok: false, call, error: msg };
    }

    const streamToken = crypto.randomBytes(18).toString('base64url');
    this.streamTokens.set(call.id, streamToken);

    call.authorized = true;
    call.authorized_at = Math.floor(Date.now() / 1000);
    call.started_at = call.authorized_at;
    call.status = 'initiating';
    call.error = undefined;

    const adapter = opts._adapterOverride || getTelephonyAdapter(this.config.provider);
    const res = await adapter.placeOutboundCall(this.config, {
      callId: call.id,
      to: call.recipient_phone,
      from: this.config.from_number,
      answerUrl: `${base}/api/calling/webhooks/${this.config.provider}/answer?call_id=${encodeURIComponent(call.id)}`,
      statusUrl: `${base}/api/calling/webhooks/${this.config.provider}/status?call_id=${encodeURIComponent(call.id)}`,
      maxDurationSec: call.max_duration_sec,
      record: call.recording_consent_enabled,
    });

    if (!res.ok) {
      call.status = 'failed';
      call.error = res.error || 'Provider rejected call initiation.';
      call.ended_at = Math.floor(Date.now() / 1000);
      this.audit('call_dial_failed', call.error, { call_id: call.id, severity: 'error' });
      this.save();
      this.emit('call:updated', call);
      return { ok: false, call, error: call.error };
    }

    call.provider_call_id = res.providerCallId;
    call.status = res.status || 'initiating';
    this.audit('call_initiated', `Initiated ${call.provider} outbound call to ${call.recipient_phone} (provider_id=${call.provider_call_id || 'pending'})`, { call_id: call.id, actor: 'user' });
    this.save();
    this.emit('call:updated', call);
    return { ok: true, call };
  }

  verifyStreamToken(callId: string, token: string): boolean {
    const expected = this.streamTokens.get(callId);
    if (!expected || !token) return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(token);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  getStreamToken(callId: string): string | undefined {
    return this.streamTokens.get(callId);
  }

  mintStreamToken(callId: string): string {
    const token = crypto.randomBytes(18).toString('base64url');
    this.streamTokens.set(callId, token);
    return token;
  }

  handleWebhookStatus(args: {
    provider: TelephonyProviderId;
    callId?: string;
    providerCallId?: string;
    rawStatus: string;
    durationSec?: number;
    answeredBy?: string;
  }): CallRecord | null {
    const call =
      (args.callId ? this.calls.find((c) => c.id === args.callId) : undefined) ||
      (args.providerCallId ? this.calls.find((c) => c.provider_call_id === args.providerCallId) : undefined);
    if (!call) return null;

    let nextStatus = mapProviderStatusToCallStatus(args.provider, args.rawStatus);
    if (args.answeredBy && /machine|voicemail/i.test(args.answeredBy)) {
      nextStatus = 'voicemail';
    }
    const now = Math.floor(Date.now() / 1000);
    call.status = nextStatus;
    if (nextStatus === 'connected' && !call.answered_at) call.answered_at = now;
    if (typeof args.durationSec === 'number' && args.durationSec >= 0) call.duration_sec = Math.round(args.durationSec);
    if (['completed', 'busy', 'no_answer', 'rejected', 'failed', 'voicemail', 'cancelled'].includes(nextStatus)) {
      call.ended_at = now;
      if (!call.duration_sec && call.answered_at) call.duration_sec = Math.max(0, now - call.answered_at);
      this.rollDailyBudgetIfNeeded();
      const mins = Math.max(0, call.duration_sec / 60);
      call.actual_cost_usd = mins > 0 ? estimateCallCostUsd(call.provider, mins) : 0;
      this.spentTodayUsd = Number((this.spentTodayUsd + call.actual_cost_usd).toFixed(4));
      this.streamTokens.delete(call.id);
    }
    this.audit('webhook_status', `Provider ${args.provider} reported "${args.rawStatus}" -> ${nextStatus}`, { call_id: call.id, actor: 'webhook' });
    this.save();
    this.emit('call:updated', call);
    return call;
  }

  appendTranscript(callId: string, speaker: 'ai' | 'recipient' | 'user_instruction' | 'system', text: string): void {
    const call = this.calls.find((c) => c.id === callId);
    if (!call || !text.trim()) return;
    if (!call.transcript_enabled && speaker !== 'system' && speaker !== 'user_instruction') return;
    call.transcript.push({
      id: `tr_${crypto.randomBytes(3).toString('hex')}`,
      speaker,
      text: text.trim().slice(0, 1200),
      timestamp: Math.floor(Date.now() / 1000),
    });
    if (call.transcript.length > 400) call.transcript = call.transcript.slice(-400);
    this.emit('call:transcript', { call_id: callId, entry: call.transcript[call.transcript.length - 1] });
  }

  async generateSummaryReport(callId: string): Promise<CallSummaryReport | null> {
    const call = this.calls.find((c) => c.id === callId);
    if (!call) return null;

    const fallbackOutcome: CallSummaryReport['outcome'] =
      call.status === 'voicemail' ? 'voicemail' :
      call.status === 'no_answer' ? 'no_answer' :
      call.status === 'busy' ? 'busy' :
      call.status === 'rejected' ? 'rejected' :
      call.status === 'cancelled' ? 'cancelled' :
      call.status === 'failed' ? 'failed' :
      call.transcript.length > 0 ? 'goal_completed' : 'partial';

    const baseReport: CallSummaryReport = {
      summary: call.transcript.length > 0
        ? `Call to ${call.recipient_name} (${call.recipient_phone}) ended with status "${call.status}" after ${call.duration_sec}s (${call.transcript.length} transcript turns).`
        : `Call to ${call.recipient_name} (${call.recipient_phone}) ended with status "${call.status}" (${call.error || 'no transcript captured'}).`,
      outcome: fallbackOutcome,
      answers: call.plan.required_questions.map((q) => ({ question: q, answer: 'Not confirmed in transcript.' })),
      commitments: [],
      next_steps: call.status === 'no_answer' || call.status === 'busy' ? ['Schedule a follow-up callback when authorized.'] : [],
      unresolved_questions: [...call.plan.required_questions],
      important_facts: [],
      generated_at: Math.floor(Date.now() / 1000),
      generated_by_model: 'deterministic-fallback',
    };

    if (call.transcript.length > 0 && isGeminiConfigured()) {
      try {
        const ai = getGeminiClient();
        if (ai) {
          const transcriptText = call.transcript.map((t) => `[${t.speaker}] ${t.text}`).join('\n');
          const resp: any = await ai.interactions.create(
            {
              model: DEFAULT_GEMINI_MODEL,
              input: `Objective: ${call.plan.objective}\nRequired questions: ${call.plan.required_questions.join('; ')}\nTranscript:\n${transcriptText}\n\nProduce a structured call summary report JSON.`,
              system_instruction: 'Extract only facts actually stated in the transcript. Never invent answers.',
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: {
                  type: 'object',
                  properties: {
                    summary: { type: 'string' },
                    answers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: { question: { type: 'string' }, answer: { type: 'string' } },
                        required: ['question', 'answer'],
                      },
                    },
                    commitments: { type: 'array', items: { type: 'string' } },
                    next_steps: { type: 'array', items: { type: 'string' } },
                    unresolved_questions: { type: 'array', items: { type: 'string' } },
                    important_facts: { type: 'array', items: { type: 'string' } },
                  },
                  required: ['summary', 'answers', 'commitments', 'next_steps', 'unresolved_questions', 'important_facts'],
                },
              },
              store: false,
            } as any,
            { maxRetries: 0, timeout: 15_000 },
          );
          const parsed = JSON.parse(String(resp?.output_text || '{}'));
          if (parsed.summary) {
            call.summary_report = {
              summary: String(parsed.summary),
              outcome: fallbackOutcome,
              answers: Array.isArray(parsed.answers) ? parsed.answers : baseReport.answers,
              commitments: Array.isArray(parsed.commitments) ? parsed.commitments.map(String) : [],
              next_steps: Array.isArray(parsed.next_steps) ? parsed.next_steps.map(String) : [],
              unresolved_questions: Array.isArray(parsed.unresolved_questions) ? parsed.unresolved_questions.map(String) : [],
              important_facts: Array.isArray(parsed.important_facts) ? parsed.important_facts.map(String) : [],
              generated_at: Math.floor(Date.now() / 1000),
              generated_by_model: DEFAULT_GEMINI_MODEL,
            };
            this.save();
            this.emit('call:updated', call);
            return call.summary_report;
          }
        }
      } catch {
        // Fall through to deterministic summary
      }
    }

    call.summary_report = baseReport;
    this.save();
    this.emit('call:updated', call);
    return baseReport;
  }

  deleteCallTranscript(callId: string): boolean {
    const call = this.calls.find((c) => c.id === callId);
    if (!call) return false;
    call.transcript = [];
    this.audit('transcript_deleted', `Deleted transcript for call ${callId}`, { call_id: callId, actor: 'user' });
    this.save();
    this.emit('call:updated', call);
    return true;
  }

  getSnapshot(fallbackOrigin = '') {
    this.rollDailyBudgetIfNeeded();
    return {
      provider_config: this.getClientSafeConfig(fallbackOrigin),
      provider_comparison: TELEPHONY_PROVIDER_COMPARISON,
      countries: Object.values(COUNTRY_DIAL_RULES),
      voices: LIVE_VOICE_PRESETS,
      active_calls: this.getActiveCalls(),
      calls: this.calls.slice(0, 60),
      contacts: this.contacts,
      blocked_numbers: Array.from(this.blockedNumbers),
      workflows: this.workflows,
      audit_logs: this.auditLogs.slice(0, 80),
      usage: {
        spent_today_usd: this.spentTodayUsd,
        daily_budget_usd: this.config.daily_budget_usd,
        total_calls: this.calls.length,
        active_count: this.getActiveCalls().length,
      },
    };
  }
}
