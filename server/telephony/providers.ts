import crypto from 'node:crypto';
import type {
  CallStatus,
  ProviderComparisonRow,
  TelephonyProviderConfig,
  TelephonyProviderId,
} from './types.ts';

export const TELEPHONY_PROVIDER_COMPARISON: ProviderComparisonRow[] = [
  {
    provider: 'plivo',
    name: 'Plivo (Recommended for India)',
    india_outbound_per_min: '₹0.38/min (~$0.0045/min)',
    india_outbound_usd_est: 0.0045,
    media_stream_per_min: 'Included ($0.00/min)',
    media_stream_usd_est: 0,
    india_support: 'Dedicated India Data Region with local domestic routing',
    number_and_kyc: 'Individual or Business KYC mandatory; DLT applies for commercial calls',
    bidirectional_ws: true,
    sip_support: true,
    notes: 'Lowest India cost with native WebSocket audio streaming included.',
  },
  {
    provider: 'twilio',
    name: 'Twilio Programmable Voice',
    india_outbound_per_min: '$0.0496–$0.0699/min (global-to-India)',
    india_outbound_usd_est: 0.06,
    media_stream_per_min: '$0.0044/min',
    media_stream_usd_est: 0.0044,
    india_support: 'Routes via international caller IDs (local Indian outbound restricted on self-serve)',
    number_and_kyc: 'International number provisioning; Voice OTP/compliance restrictions apply',
    bidirectional_ws: true,
    sip_support: true,
    notes: 'Mature global API, strong TwiML ecosystem, highest India per-minute cost.',
  },
  {
    provider: 'telnyx',
    name: 'Telnyx Call Control v2',
    india_outbound_per_min: 'Variable carrier rate + $0.002/min API fee',
    india_outbound_usd_est: 0.035,
    media_stream_per_min: '$0.0035/min',
    media_stream_usd_est: 0.0035,
    india_support: 'Best for US/EU; India PSTN termination relies on partner/enterprise routing',
    number_and_kyc: 'Standard KYC; limited local India number inventory on self-serve',
    bidirectional_ws: true,
    sip_support: true,
    notes: 'Competitive private IP backbone for international calling and SIP trunks.',
  },
  {
    provider: 'sip_custom',
    name: 'Custom SIP / Voice Bridge',
    india_outbound_per_min: 'Depends on your SIP trunk',
    india_outbound_usd_est: 0.015,
    media_stream_per_min: 'Self-hosted',
    media_stream_usd_est: 0,
    india_support: 'Depends on carrier interconnect',
    number_and_kyc: 'Managed by your SIP provider / Exotel / Knowlarity / Asterisk',
    bidirectional_ws: true,
    sip_support: true,
    notes: 'Connect any compliant carrier bridge that supports HTTPS webhooks & WSS media.',
  },
];

export interface CountryDialRule {
  iso: string;
  dial_prefix: string;
  label: string;
  min_digits: number;
  max_digits: number;
  disclosure_required: boolean;
  recording_consent_required: boolean;
}

export const COUNTRY_DIAL_RULES: Record<string, CountryDialRule> = {
  IN: {
    iso: 'IN',
    dial_prefix: '+91',
    label: 'India (+91)',
    min_digits: 10,
    max_digits: 10,
    disclosure_required: true,
    recording_consent_required: true,
  },
  US: {
    iso: 'US',
    dial_prefix: '+1',
    label: 'United States (+1)',
    min_digits: 10,
    max_digits: 10,
    disclosure_required: true,
    recording_consent_required: true,
  },
  GB: {
    iso: 'GB',
    dial_prefix: '+44',
    label: 'United Kingdom (+44)',
    min_digits: 10,
    max_digits: 11,
    disclosure_required: true,
    recording_consent_required: true,
  },
  AE: {
    iso: 'AE',
    dial_prefix: '+971',
    label: 'UAE (+971)',
    min_digits: 9,
    max_digits: 9,
    disclosure_required: true,
    recording_consent_required: true,
  },
  SG: {
    iso: 'SG',
    dial_prefix: '+65',
    label: 'Singapore (+65)',
    min_digits: 8,
    max_digits: 8,
    disclosure_required: true,
    recording_consent_required: true,
  },
};

export function normalizePhoneE164(raw: string, defaultCountry = 'IN'): { valid: boolean; e164: string; countryCode: string; error?: string } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { valid: false, e164: '', countryCode: defaultCountry, error: 'Phone number is required.' };
  const cleaned = trimmed.replace(/[\s\-().]/g, '');
  let candidate = cleaned;
  if (candidate.startsWith('00')) {
    candidate = `+${candidate.slice(2)}`;
  } else if (!candidate.startsWith('+')) {
    if (defaultCountry === 'IN' && /^\d{10}$/.test(candidate)) {
      candidate = `+91${candidate}`;
    } else if (defaultCountry === 'IN' && /^91\d{10}$/.test(candidate)) {
      candidate = `+${candidate}`;
    } else if (defaultCountry === 'US' && /^\d{10}$/.test(candidate)) {
      candidate = `+1${candidate}`;
    } else {
      const rule = COUNTRY_DIAL_RULES[defaultCountry] || COUNTRY_DIAL_RULES.IN;
      candidate = `${rule.dial_prefix}${candidate.replace(/^0+/, '')}`;
    }
  }
  if (!/^\+[1-9]\d{7,14}$/.test(candidate)) {
    return { valid: false, e164: candidate, countryCode: defaultCountry, error: 'Enter a valid phone number in E.164 format (e.g. +919876543210).' };
  }
  let countryCode = 'INTL';
  for (const rule of Object.values(COUNTRY_DIAL_RULES)) {
    if (candidate.startsWith(rule.dial_prefix)) {
      countryCode = rule.iso;
      const localDigits = candidate.slice(rule.dial_prefix.length);
      if (localDigits.length < rule.min_digits || localDigits.length > rule.max_digits) {
        return {
          valid: false,
          e164: candidate,
          countryCode,
          error: `${rule.label} numbers must have ${rule.min_digits}${rule.min_digits === rule.max_digits ? '' : `–${rule.max_digits}`} digits after ${rule.dial_prefix}.`,
        };
      }
      break;
    }
  }
  return { valid: true, e164: candidate, countryCode };
}

export function estimateCallCostUsd(provider: TelephonyProviderId, durationMinutes: number): number {
  const mins = Math.max(1, Math.ceil(durationMinutes));
  const row = TELEPHONY_PROVIDER_COMPARISON.find((r) => r.provider === provider) || TELEPHONY_PROVIDER_COMPARISON[0];
  // Estimate includes telephony + media stream + rough Gemini Live audio rate ($0.015/min estimate)
  const geminiLiveEstPerMin = 0.015;
  const total = mins * (row.india_outbound_usd_est + row.media_stream_usd_est + geminiLiveEstPerMin);
  return Number(total.toFixed(4));
}

export function getProviderMissingFields(cfg: TelephonyProviderConfig): string[] {
  const missing: string[] = [];
  if (!cfg.from_number?.trim()) missing.push('from_number');
  if (cfg.provider === 'plivo') {
    if (!cfg.plivo_auth_id?.trim()) missing.push('plivo_auth_id');
    if (!cfg.plivo_auth_token?.trim()) missing.push('plivo_auth_token');
  } else if (cfg.provider === 'twilio') {
    if (!cfg.twilio_account_sid?.trim()) missing.push('twilio_account_sid');
    if (!cfg.twilio_auth_token?.trim()) missing.push('twilio_auth_token');
  } else if (cfg.provider === 'telnyx') {
    if (!cfg.telnyx_api_key?.trim()) missing.push('telnyx_api_key');
    if (!cfg.telnyx_connection_id?.trim()) missing.push('telnyx_connection_id');
  } else if (cfg.provider === 'sip_custom') {
    if (!cfg.sip_server_url?.trim()) missing.push('sip_server_url');
  }
  return missing;
}

export function isAllowedPublicBridgeUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function escapeXml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildAnswerWebhookXml(
  provider: TelephonyProviderId,
  mediaWsUrl: string,
  callId: string,
  options?: { recordConsentNotice?: string; streamingToken?: string },
): string {
  const sep = mediaWsUrl.includes('?') ? '&' : '?';
  const signedWsUrl = `${mediaWsUrl}${sep}call_id=${encodeURIComponent(callId)}${
    options?.streamingToken ? `&token=${encodeURIComponent(options.streamingToken)}` : ''
  }`;
  const sayNotice = options?.recordConsentNotice
    ? options.recordConsentNotice
    : '';

  if (provider === 'plivo') {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Response>',
      sayNotice ? `  <Speak>${escapeXml(sayNotice)}</Speak>` : '',
      `  <Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-mulaw;rate=8000">${escapeXml(signedWsUrl)}</Stream>`,
      '</Response>',
    ].filter(Boolean).join('\n');
  }
  // Twilio & generic TwiML-compatible bridges
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    sayNotice ? `  <Say>${escapeXml(sayNotice)}</Say>` : '',
    '  <Connect>',
    `    <Stream url="${escapeXml(signedWsUrl)}">`,
    `      <Parameter name="call_id" value="${escapeXml(callId)}" />`,
    '    </Stream>',
    '  </Connect>',
    '</Response>',
  ].filter(Boolean).join('\n');
}

export function mapProviderStatusToCallStatus(provider: TelephonyProviderId, rawStatus: string): CallStatus {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'queued' || s === 'initiated' || s === 'initiating') return 'initiating';
  if (s === 'ringing' || s === 'early-media') return 'ringing';
  if (s === 'in-progress' || s === 'answered' || s === 'connected' || s === 'active') return 'connected';
  if (s === 'busy') return 'busy';
  if (s === 'no-answer' || s === 'no_answer' || s === 'timeout') return 'no_answer';
  if (s === 'rejected' || s === 'declined' || s === 'canceled' || s === 'cancelled') return 'rejected';
  if (s === 'completed' || s === 'hangup' || s === 'ended') return 'completed';
  if (s === 'voicemail' || s === 'machine') return 'voicemail';
  if (s === 'failed' || s === 'error') return 'failed';
  return 'initiating';
}

export function verifyWebhookSignature(
  provider: TelephonyProviderId,
  cfg: TelephonyProviderConfig,
  args: {
    url: string;
    params: Record<string, string>;
    rawBody: string;
    headers: Record<string, string | string[] | undefined>;
  },
): boolean {
  const headerVal = (name: string) => {
    const v = args.headers[name.toLowerCase()];
    return Array.isArray(v) ? String(v[0] || '') : String(v || '');
  };

  if (provider === 'twilio' && cfg.twilio_auth_token) {
    const sig = headerVal('x-twilio-signature');
    if (!sig) return false;
    const sortedKeys = Object.keys(args.params).sort();
    const data = args.url + sortedKeys.map((k) => `${k}${args.params[k]}`).join('');
    const expected = crypto.createHmac('sha1', cfg.twilio_auth_token).update(data, 'utf8').digest('base64');
    return safeTimingEqual(sig, expected);
  }

  if (provider === 'plivo' && cfg.plivo_auth_token) {
    const sig = headerVal('x-plivo-signature-v3');
    const nonce = headerVal('x-plivo-signature-v3-nonce');
    if (sig && nonce) {
      const base = `${args.url}${nonce}`;
      const expected = crypto.createHmac('sha256', cfg.plivo_auth_token).update(base, 'utf8').digest('base64');
      if (sig.split(',').some((candidate) => safeTimingEqual(candidate.trim(), expected))) return true;
    }
    const secret = cfg.webhook_secret || '';
    const customToken = headerVal('x-cowagent-webhook-secret');
    return Boolean(secret && customToken && safeTimingEqual(customToken, secret));
  }

  const secret = cfg.webhook_secret || '';
  if (secret) {
    const supplied = headerVal('x-cowagent-webhook-secret') || args.params.webhook_secret || '';
    return Boolean(supplied && safeTimingEqual(supplied, secret));
  }

  // Require an explicit webhook secret in production; disallow unauthenticated callbacks when configured
  return false;
}

function safeTimingEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export interface PlaceCallResult {
  ok: boolean;
  providerCallId?: string;
  status: CallStatus;
  error?: string;
}

export interface TelephonyProviderAdapter {
  id: TelephonyProviderId;
  placeOutboundCall(cfg: TelephonyProviderConfig, args: {
    callId: string;
    to: string;
    from: string;
    answerUrl: string;
    statusUrl: string;
    maxDurationSec: number;
    record: boolean;
  }): Promise<PlaceCallResult>;
  hangupCall(cfg: TelephonyProviderConfig, providerCallId: string): Promise<{ ok: boolean; error?: string }>;
  sendDtmf(cfg: TelephonyProviderConfig, providerCallId: string, digits: string): Promise<{ ok: boolean; error?: string }>;
  transferCall(cfg: TelephonyProviderConfig, providerCallId: string, targetNumber: string): Promise<{ ok: boolean; error?: string }>;
}

const PlivoAdapter: TelephonyProviderAdapter = {
  id: 'plivo',
  async placeOutboundCall(cfg, args) {
    const authId = cfg.plivo_auth_id?.trim() || '';
    const authToken = cfg.plivo_auth_token?.trim() || '';
    if (!authId || !authToken) return { ok: false, status: 'failed', error: 'Plivo auth credentials missing.' };
    const url = `https://api.plivo.com/v1/Account/${encodeURIComponent(authId)}/Call/`;
    const auth = Buffer.from(`${authId}:${authToken}`).toString('base64');
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: args.from,
        to: args.to,
        answer_url: args.answerUrl,
        answer_method: 'POST',
        hangup_url: args.statusUrl,
        hangup_method: 'POST',
        time_limit: args.maxDurationSec,
        machine_detection: 'true',
      }),
    });
    const data: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, status: 'failed', error: data?.error || `Plivo HTTP ${resp.status}` };
    }
    return { ok: true, providerCallId: String(data?.request_uuid || ''), status: 'initiating' };
  },
  async hangupCall(cfg, providerCallId) {
    const authId = cfg.plivo_auth_id?.trim() || '';
    const authToken = cfg.plivo_auth_token?.trim() || '';
    const auth = Buffer.from(`${authId}:${authToken}`).toString('base64');
    const resp = await fetch(
      `https://api.plivo.com/v1/Account/${encodeURIComponent(authId)}/Call/${encodeURIComponent(providerCallId)}/`,
      { method: 'DELETE', headers: { Authorization: `Basic ${auth}` } },
    );
    return resp.ok ? { ok: true } : { ok: false, error: `Plivo hangup HTTP ${resp.status}` };
  },
  async sendDtmf(cfg, providerCallId, digits) {
    const authId = cfg.plivo_auth_id?.trim() || '';
    const authToken = cfg.plivo_auth_token?.trim() || '';
    const auth = Buffer.from(`${authId}:${authToken}`).toString('base64');
    const resp = await fetch(
      `https://api.plivo.com/v1/Account/${encodeURIComponent(authId)}/Call/${encodeURIComponent(providerCallId)}/DTMF/`,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ digits }),
      },
    );
    return resp.ok ? { ok: true } : { ok: false, error: `Plivo DTMF HTTP ${resp.status}` };
  },
  async transferCall(cfg, providerCallId, targetNumber) {
    const authId = cfg.plivo_auth_id?.trim() || '';
    const authToken = cfg.plivo_auth_token?.trim() || '';
    const auth = Buffer.from(`${authId}:${authToken}`).toString('base64');
    const resp = await fetch(
      `https://api.plivo.com/v1/Account/${encodeURIComponent(authId)}/Call/${encodeURIComponent(providerCallId)}/`,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ legs: 'aleg', aleg_url: `${cfg.public_webhook_base_url}/api/calling/webhooks/transfer?target=${encodeURIComponent(targetNumber)}` }),
      },
    );
    return resp.ok ? { ok: true } : { ok: false, error: `Plivo transfer HTTP ${resp.status}` };
  },
};

const TwilioAdapter: TelephonyProviderAdapter = {
  id: 'twilio',
  async placeOutboundCall(cfg, args) {
    const sid = cfg.twilio_account_sid?.trim() || '';
    const token = cfg.twilio_auth_token?.trim() || '';
    if (!sid || !token) return { ok: false, status: 'failed', error: 'Twilio credentials missing.' };
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const body = new URLSearchParams({
      To: args.to,
      From: args.from,
      Url: args.answerUrl,
      StatusCallback: args.statusUrl,
      StatusCallbackMethod: 'POST',
      TimeLimit: String(args.maxDurationSec),
      MachineDetection: 'Enable',
      ...(args.record ? { Record: 'true' } : {}),
    });
    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const data: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, status: 'failed', error: data?.message || `Twilio HTTP ${resp.status}` };
    }
    return { ok: true, providerCallId: String(data?.sid || ''), status: 'initiating' };
  },
  async hangupCall(cfg, providerCallId) {
    const sid = cfg.twilio_account_sid?.trim() || '';
    const token = cfg.twilio_auth_token?.trim() || '';
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ Status: 'completed' }),
      },
    );
    return resp.ok ? { ok: true } : { ok: false, error: `Twilio hangup HTTP ${resp.status}` };
  },
  async sendDtmf(cfg, providerCallId, digits) {
    const sid = cfg.twilio_account_sid?.trim() || '';
    const token = cfg.twilio_auth_token?.trim() || '';
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const safeDigits = digits.replace(/[^0-9*#wW]/g, '').slice(0, 16);
    const twiml = `<Response><Play digits="${escapeXml(safeDigits)}"/></Response>`;
    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ Twiml: twiml }),
      },
    );
    return resp.ok ? { ok: true } : { ok: false, error: `Twilio DTMF HTTP ${resp.status}` };
  },
  async transferCall(cfg, providerCallId, targetNumber) {
    const sid = cfg.twilio_account_sid?.trim() || '';
    const token = cfg.twilio_auth_token?.trim() || '';
    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const twiml = `<Response><Dial>${escapeXml(targetNumber)}</Dial></Response>`;
    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ Twiml: twiml }),
      },
    );
    return resp.ok ? { ok: true } : { ok: false, error: `Twilio transfer HTTP ${resp.status}` };
  },
};

const TelnyxAdapter: TelephonyProviderAdapter = {
  id: 'telnyx',
  async placeOutboundCall(cfg, args) {
    const apiKey = cfg.telnyx_api_key?.trim() || '';
    const connectionId = cfg.telnyx_connection_id?.trim() || '';
    if (!apiKey || !connectionId) return { ok: false, status: 'failed', error: 'Telnyx credentials missing.' };
    const wsUrl = args.answerUrl.replace(/^https:/i, 'wss:').replace(/\/webhooks\/answer.*/, '/ws/telephony/media');
    const resp = await fetch('https://api.telnyx.com/v2/calls', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        connection_id: connectionId,
        to: args.to,
        from: args.from,
        webhook_url: args.statusUrl,
        answering_machine_detection: 'detect',
        stream_url: `${wsUrl}?call_id=${encodeURIComponent(args.callId)}`,
        stream_track: 'both_tracks',
        timeout_secs: 45,
      }),
    });
    const data: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, status: 'failed', error: data?.errors?.[0]?.detail || `Telnyx HTTP ${resp.status}` };
    }
    return { ok: true, providerCallId: String(data?.data?.call_control_id || ''), status: 'initiating' };
  },
  async hangupCall(cfg, providerCallId) {
    const resp = await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/hangup`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.telnyx_api_key?.trim() || ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    return resp.ok ? { ok: true } : { ok: false, error: `Telnyx hangup HTTP ${resp.status}` };
  },
  async sendDtmf(cfg, providerCallId, digits) {
    const resp = await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/send_dtmf`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.telnyx_api_key?.trim() || ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ digits }),
    });
    return resp.ok ? { ok: true } : { ok: false, error: `Telnyx DTMF HTTP ${resp.status}` };
  },
  async transferCall(cfg, providerCallId, targetNumber) {
    const resp = await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.telnyx_api_key?.trim() || ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: targetNumber }),
    });
    return resp.ok ? { ok: true } : { ok: false, error: `Telnyx transfer HTTP ${resp.status}` };
  },
};

const SipCustomAdapter: TelephonyProviderAdapter = {
  id: 'sip_custom',
  async placeOutboundCall(cfg, args) {
    const endpoint = cfg.sip_server_url?.trim() || '';
    if (!endpoint || !isAllowedPublicBridgeUrl(endpoint)) {
      return { ok: false, status: 'failed', error: 'Custom SIP bridge URL must be a valid public HTTPS/WSS URL.' };
    }
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.sip_auth_token ? { Authorization: `Bearer ${cfg.sip_auth_token}` } : {}),
      },
      body: JSON.stringify(args),
    });
    const data: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, status: 'failed', error: data?.error || `SIP bridge HTTP ${resp.status}` };
    }
    return { ok: true, providerCallId: String(data?.call_id || args.callId), status: 'initiating' };
  },
  async hangupCall() {
    return { ok: true };
  },
  async sendDtmf() {
    return { ok: false, error: 'Custom SIP bridge DTMF depends on your bridge implementation.' };
  },
  async transferCall() {
    return { ok: false, error: 'Custom SIP bridge transfer depends on your bridge implementation.' };
  },
};

export function getTelephonyAdapter(provider: TelephonyProviderId): TelephonyProviderAdapter {
  switch (provider) {
    case 'plivo':
      return PlivoAdapter;
    case 'twilio':
      return TwilioAdapter;
    case 'telnyx':
      return TelnyxAdapter;
    case 'sip_custom':
      return SipCustomAdapter;
  }
}
