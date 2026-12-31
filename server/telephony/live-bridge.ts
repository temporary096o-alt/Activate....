import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { WebSocketServer, type WebSocketLike } from 'ws';
import { base64Mulaw8kToPcm16kBase64, base64Pcm24kToMulaw8kBase64 } from './audio.ts';
import type { CallingManager } from './manager.ts';
import type { CallRecord } from './types.ts';

// Dedicated module-scope v1beta Live API client (required for BidiGenerateContent / gemini-4-live)
let cachedLiveAi: GoogleGenAI | null = null;
function getLiveAiClient(): GoogleGenAI | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return null;
  if (!cachedLiveAi) {
    cachedLiveAi = new GoogleGenAI({
      apiKey: key,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedLiveAi;
}

interface ActiveLiveBridge {
  callId: string;
  session: any;
  carrierWs: WebSocketLike;
  streamSid: string;
  sendInstruction: (instruction: string) => void;
  interrupt: () => void;
  close: () => void;
}

export class TelephonyLiveBridgeHub {
  private bridges = new Map<string, ActiveLiveBridge>();
  private controlClients = new Set<WebSocketLike>();
  private manager: CallingManager;

  constructor(manager: CallingManager) {
    this.manager = manager;
  }

  broadcastControl(event: string, payload: any): void {
    const msg = JSON.stringify({ event, payload, timestamp: Math.floor(Date.now() / 1000) });
    for (const ws of this.controlClients) {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(msg);
        } catch {
          this.controlClients.delete(ws);
        }
      }
    }
  }

  sendLiveInstruction(callId: string, instruction: string): boolean {
    const bridge = this.bridges.get(callId);
    this.manager.appendTranscript(callId, 'user_instruction', instruction);
    if (!bridge) return false;
    bridge.sendInstruction(instruction);
    return true;
  }

  interruptCallAi(callId: string): boolean {
    const bridge = this.bridges.get(callId);
    if (!bridge) return false;
    bridge.interrupt();
    return true;
  }

  closeCallBridge(callId: string): void {
    const bridge = this.bridges.get(callId);
    if (bridge) {
      bridge.close();
      this.bridges.delete(callId);
    }
  }

  private buildSystemPrompt(call: CallRecord): string {
    return [
      `You are CowAgent, a helpful, calm, natural-sounding AI phone assistant.`,
      `MANDATORY IDENTITY DISCLOSURE: Immediately introduce yourself clearly as an AI assistant calling on the user's behalf. NEVER pretend to be a human or impersonate the user.`,
      call.recording_consent_enabled
        ? 'Notify the recipient politely that this call may be recorded/transcribed.'
        : 'Do not claim the call is being recorded.',
      `LANGUAGE: Speak naturally in ${call.language === 'hi-IN' ? 'Hindi' : call.language === 'hinglish' ? 'Hinglish (natural mix of Hindi and English)' : call.language}. Match the recipient’s natural pace.`,
      `CONVERSATION STYLE: Short, natural turns (1–2 sentences at a time). Pause naturally after questions. Handle interruptions gracefully and stop talking immediately when the recipient speaks.`,
      `OBJECTIVE: ${call.plan.objective}`,
      `OPENING LINE: ${call.plan.opening_disclosure}`,
      `KEY POINTS: ${call.plan.key_points.join(' | ')}`,
      `REQUIRED QUESTIONS: ${call.plan.required_questions.join(' | ')}`,
      `ALLOWED TO SHARE: ${call.plan.allowed_to_share.join(' | ')}`,
      `MUST NEVER DISCLOSE OR PROMISE: ${call.plan.must_not_disclose.join(' | ')}`,
      `FALLBACK: ${call.plan.fallback_behavior}`,
    ].join('\n');
  }

  attachToHttpServer(server: HttpServer): void {
    const mediaWss = new WebSocketServer({ noServer: true });
    const controlWss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req: IncomingMessage, socket, head) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        if (url.pathname === '/ws/telephony/media') {
          mediaWss.handleUpgrade(req, socket, head, (ws) => {
            mediaWss.emit('connection', ws, req);
          });
        } else if (url.pathname === '/ws/calling/control') {
          controlWss.handleUpgrade(req, socket, head, (ws) => {
            controlWss.emit('connection', ws, req);
          });
        } else {
          socket.destroy();
        }
      } catch {
        socket.destroy();
      }
    });

    controlWss.on('connection', (ws: WebSocketLike) => {
      this.controlClients.add(ws);
      ws.send(
        JSON.stringify({
          event: 'calling:init',
          payload: {
            active_calls: this.manager.getActiveCalls(),
            provider_configured: this.manager.getClientSafeConfig().configured,
          },
        }),
      );
      ws.on('close', () => this.controlClients.delete(ws));
      ws.on('error', () => this.controlClients.delete(ws));
    });

    mediaWss.on('connection', async (carrierWs: WebSocketLike, req: IncomingMessage) => {
      const url = new URL(req.url || '/', 'http://localhost');
      const callId = url.searchParams.get('call_id') || '';
      const token = url.searchParams.get('token') || '';
      if (!callId || !this.manager.verifyStreamToken(callId, token)) {
        carrierWs.close(1008, 'Unauthorized media stream');
        return;
      }

      const call = this.manager.calls.find((c) => c.id === callId);
      const liveAi = getLiveAiClient();
      if (!call || !liveAi) {
        this.manager.audit(
          'media_stream_error',
          !call ? `Unknown call_id ${callId}` : 'GEMINI_API_KEY missing for Gemini Live bridge',
          { call_id: callId, severity: 'error' },
        );
        carrierWs.close(1011, 'Live AI bridge unavailable');
        return;
      }

      let streamSid = '';
      let closed = false;
      let session: any = null;

      try {
        session = await liveAi.live.connect({
          model: call.live_model || 'gemini-4-live',
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: call.voice || 'Zephyr' } },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            systemInstruction: this.buildSystemPrompt(call),
          },
          callbacks: {
            onmessage: (message: LiveServerMessage) => {
              if (closed) return;
              const content = message.serverContent;
              if (content?.inputTranscription?.text) {
                this.manager.appendTranscript(callId, 'recipient', content.inputTranscription.text);
              }
              if (content?.outputTranscription?.text) {
                this.manager.appendTranscript(callId, 'ai', content.outputTranscription.text);
              }
              if (content?.interrupted && carrierWs.readyState === carrierWs.OPEN) {
                // Clear buffered carrier playback immediately for responsive barge-in
                if (call.provider === 'twilio' && streamSid) {
                  carrierWs.send(JSON.stringify({ event: 'clear', streamSid }));
                } else if (call.provider === 'plivo') {
                  carrierWs.send(JSON.stringify({ event: 'clearAudio' }));
                }
              }
              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data && carrierWs.readyState === carrierWs.OPEN && !call.paused) {
                  const mulaw8k = base64Pcm24kToMulaw8kBase64(part.inlineData.data);
                  if (call.provider === 'plivo') {
                    carrierWs.send(
                      JSON.stringify({
                        event: 'playAudio',
                        media: { contentType: 'audio/x-mulaw', sampleRate: 8000, payload: mulaw8k },
                      }),
                    );
                  } else {
                    carrierWs.send(
                      JSON.stringify({
                        event: 'media',
                        streamSid,
                        media: { payload: mulaw8k },
                      }),
                    );
                  }
                }
              }
            },
            onerror: (err: any) => {
              this.manager.audit('live_ai_error', String(err?.message || err), { call_id: callId, severity: 'error' });
            },
            onclose: () => {
              closed = true;
              this.bridges.delete(callId);
            },
          },
        });
      } catch (err: any) {
        this.manager.audit('live_connect_failed', String(err?.message || err), { call_id: callId, severity: 'error' });
        carrierWs.close(1011, 'Failed to connect Gemini Live');
        return;
      }

      const bridge: ActiveLiveBridge = {
        callId,
        session,
        carrierWs,
        streamSid,
        sendInstruction: (instruction: string) => {
          if (closed || !session) return;
          try {
            if (typeof session.sendContextUpdate === 'function') {
              session.sendContextUpdate({
                systemInstruction: `${this.buildSystemPrompt(call)}\n\nLIVE USER STEERING INSTRUCTION (apply smoothly in next response): ${instruction}`,
              });
            }
          } catch {
            // Non-fatal
          }
        },
        interrupt: () => {
          if (carrierWs.readyState === carrierWs.OPEN) {
            if (call.provider === 'twilio' && bridge.streamSid) {
              carrierWs.send(JSON.stringify({ event: 'clear', streamSid: bridge.streamSid }));
            } else if (call.provider === 'plivo') {
              carrierWs.send(JSON.stringify({ event: 'clearAudio' }));
            }
          }
        },
        close: () => {
          if (closed) return;
          closed = true;
          try {
            session?.close();
          } catch {
            // ignore
          }
          try {
            if (carrierWs.readyState === carrierWs.OPEN) carrierWs.close();
          } catch {
            // ignore
          }
        },
      };
      this.bridges.set(callId, bridge);
      this.manager.audit('live_bridge_open', `Connected Gemini Live (${call.live_model}) to ${call.provider} Media Stream`, { call_id: callId });

      carrierWs.on('message', (raw: Buffer | string) => {
        if (closed) return;
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.event === 'start') {
            streamSid = String(msg.start?.streamSid || msg.start?.streamId || '');
            bridge.streamSid = streamSid;
            if (call.status !== 'connected') {
              this.manager.handleWebhookStatus({ provider: call.provider, callId, rawStatus: 'connected' });
            }
          } else if (msg.event === 'media' && msg.media?.payload && !call.muted) {
            const pcm16k = base64Mulaw8kToPcm16kBase64(String(msg.media.payload));
            session.sendRealtimeInput({
              audio: { data: pcm16k, mimeType: 'audio/pcm;rate=16000' },
            });
          } else if (msg.event === 'stop') {
            bridge.close();
            this.bridges.delete(callId);
            void this.manager.generateSummaryReport(callId);
          }
        } catch {
          // Ignore malformed carrier packets
        }
      });

      carrierWs.on('close', () => {
        bridge.close();
        this.bridges.delete(callId);
        void this.manager.generateSummaryReport(callId);
      });
    });
  }
}
