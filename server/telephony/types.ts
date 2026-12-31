export type TelephonyProviderId = 'plivo' | 'twilio' | 'telnyx' | 'sip_custom';

export type CallDirection = 'outbound' | 'inbound';

export type CallStatus =
  | 'draft'
  | 'awaiting_authorization'
  | 'queued'
  | 'initiating'
  | 'ringing'
  | 'connected'
  | 'paused'
  | 'voicemail'
  | 'busy'
  | 'no_answer'
  | 'rejected'
  | 'failed'
  | 'completed'
  | 'cancelled';

export type CallLanguage = 'en-IN' | 'hi-IN' | 'hinglish' | 'en-US';

export type CallWorkflowCategory = 'personal' | 'business' | 'research' | 'followup' | 'customer';

export interface ProviderComparisonRow {
  provider: TelephonyProviderId;
  name: string;
  india_outbound_per_min: string;
  india_outbound_usd_est: number;
  media_stream_per_min: string;
  media_stream_usd_est: number;
  india_support: string;
  number_and_kyc: string;
  bidirectional_ws: boolean;
  sip_support: boolean;
  notes: string;
}

export interface CallContact {
  id: string;
  name: string;
  phone: string; // E.164
  country_code: string;
  email?: string;
  company?: string;
  tags?: string[];
  notes?: string;
  source: 'manual' | 'android' | 'crm';
  do_not_call?: boolean;
  created_at: number;
  updated_at: number;
}

export interface CallWorkflow {
  id: string;
  name: string;
  category: CallWorkflowCategory;
  specialist_agent_id: string;
  description: string;
  objective_template: string;
  required_questions: string[];
  allowed_to_share: string[];
  must_not_disclose: string[];
  default_language: CallLanguage;
  max_duration_sec: number;
  built_in?: boolean;
}

export interface CallPlan {
  objective: string;
  recipient_name: string;
  recipient_phone: string;
  opening_disclosure: string;
  key_points: string[];
  required_questions: string[];
  allowed_to_share: string[];
  must_not_disclose: string[];
  fallback_behavior: string;
  specialist_agent_id: string;
  estimated_duration_min: number;
  estimated_cost_usd: number;
  language: CallLanguage;
  voice: string;
}

export interface TranscriptEntry {
  id: string;
  speaker: 'ai' | 'recipient' | 'user_instruction' | 'system';
  text: string;
  timestamp: number;
}

export interface CallSummaryReport {
  summary: string;
  outcome: 'goal_completed' | 'partial' | 'voicemail' | 'no_answer' | 'busy' | 'rejected' | 'failed' | 'cancelled';
  answers: Array<{ question: string; answer: string }>;
  commitments: string[];
  next_steps: string[];
  unresolved_questions: string[];
  important_facts: string[];
  generated_at: number;
  generated_by_model: string;
}

export interface CallRecord {
  id: string;
  idempotency_key?: string;
  provider: TelephonyProviderId;
  provider_call_id?: string;
  direction: CallDirection;
  status: CallStatus;
  recipient_name: string;
  recipient_phone: string;
  country_code: string;
  from_number: string;
  workflow_id?: string;
  specialist_agent_id: string;
  user_instruction: string;
  plan: CallPlan;
  authorized: boolean;
  authorized_at?: number;
  ai_disclosure_required: boolean;
  recording_consent_enabled: boolean;
  transcript_enabled: boolean;
  language: CallLanguage;
  voice: string;
  live_model: string;
  max_duration_sec: number;
  muted: boolean;
  speaker_on: boolean;
  paused: boolean;
  dtmf_sent: string[];
  user_steering_notes: Array<{ text: string; timestamp: number }>;
  transcript: TranscriptEntry[];
  summary_report?: CallSummaryReport;
  estimated_cost_usd: number;
  actual_cost_usd?: number;
  duration_sec: number;
  created_at: number;
  started_at?: number;
  answered_at?: number;
  ended_at?: number;
  end_reason?: string;
  error?: string;
  previous_call_id?: string;
  callback_scheduled_at?: number;
  retention_days: number;
}

export interface CallAuditEvent {
  id: string;
  timestamp: number;
  event: string;
  call_id?: string;
  actor: 'user' | 'agent' | 'webhook' | 'system';
  detail: string;
  severity: 'info' | 'warn' | 'error';
}

export interface TelephonyProviderConfig {
  provider: TelephonyProviderId;
  enabled: boolean;
  from_number: string;
  public_webhook_base_url: string;
  // Encrypted or env-backed credentials — never exposed to client JS
  plivo_auth_id?: string;
  plivo_auth_token?: string;
  twilio_account_sid?: string;
  twilio_auth_token?: string;
  telnyx_api_key?: string;
  telnyx_connection_id?: string;
  sip_server_url?: string;
  sip_auth_token?: string;
  webhook_secret?: string;
  live_model: string;
  voice: string;
  language: CallLanguage;
  audio_sample_rate: 8000 | 16000;
  max_call_duration_sec: number;
  max_simultaneous_calls: number;
  daily_budget_usd: number;
  max_calls_per_hour: number;
  allowed_countries: string[];
  recording_enabled_default: boolean;
  transcript_enabled_default: boolean;
  transcript_retention_days: number;
  require_explicit_authorization: boolean;
  require_ai_disclosure: boolean;
  inbound_enabled: boolean;
  inbound_greeting: string;
}

export interface ClientSafeProviderConfig {
  provider: TelephonyProviderId;
  enabled: boolean;
  configured: boolean;
  missing_fields: string[];
  from_number: string;
  public_webhook_base_url: string;
  webhook_urls: {
    answer: string;
    status: string;
    inbound: string;
    media_ws: string;
  };
  credentials_masked: Record<string, string>;
  live_model: string;
  voice: string;
  language: CallLanguage;
  audio_sample_rate: 8000 | 16000;
  max_call_duration_sec: number;
  max_simultaneous_calls: number;
  daily_budget_usd: number;
  max_calls_per_hour: number;
  allowed_countries: string[];
  recording_enabled_default: boolean;
  transcript_enabled_default: boolean;
  transcript_retention_days: number;
  require_explicit_authorization: boolean;
  require_ai_disclosure: boolean;
  inbound_enabled: boolean;
  inbound_greeting: string;
}
