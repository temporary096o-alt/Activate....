/**
 * Real G.711 μ-law ↔ PCM16 transcoding and linear resampling for bridging
 * telephony provider Media Streams (8kHz μ-law) with Gemini Live API
 * (16kHz PCM16 input, 24kHz PCM16 output).
 */

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

export function decodeMulawSample(mulawByte: number): number {
  const b = (~mulawByte) & 0xff;
  const sign = b & 0x80;
  const exponent = (b >> 4) & 0x07;
  const mantissa = b & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  return sign ? -sample : sample;
}

export function encodeMulawSample(pcmSample: number): number {
  let sample = Math.max(-32768, Math.min(32767, Math.round(pcmSample)));
  const sign = sample < 0 ? 0x80 : 0x00;
  if (sample < 0) sample = -sample;
  if (sample > MULAW_CLIP) sample = MULAW_CLIP;
  sample += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; expMask >>= 1) {
    exponent--;
  }
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

export function mulawToPcm16(mulawBytes: Uint8Array): Int16Array {
  const pcm = new Int16Array(mulawBytes.length);
  for (let i = 0; i < mulawBytes.length; i++) {
    pcm[i] = decodeMulawSample(mulawBytes[i]);
  }
  return pcm;
}

export function pcm16ToMulaw(pcmSamples: Int16Array): Uint8Array {
  const out = new Uint8Array(pcmSamples.length);
  for (let i = 0; i < pcmSamples.length; i++) {
    out[i] = encodeMulawSample(pcmSamples[i]);
  }
  return out;
}

export function resamplePcm16(input: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[Math.min(idx, input.length - 1)];
    const b = input[Math.min(idx + 1, input.length - 1)];
    out[i] = Math.max(-32768, Math.min(32767, Math.round(a + (b - a) * frac)));
  }
  return out;
}

export function base64Mulaw8kToPcm16kBase64(mulawBase64: string): string {
  const buf = Buffer.from(mulawBase64, 'base64');
  const pcm8k = mulawToPcm16(buf);
  const pcm16k = resamplePcm16(pcm8k, 8000, 16000);
  const outBuf = Buffer.from(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength);
  return outBuf.toString('base64');
}

export function base64Pcm24kToMulaw8kBase64(pcm24kBase64: string): string {
  const buf = Buffer.from(pcm24kBase64, 'base64');
  const sampleCount = Math.floor(buf.length / 2);
  const pcm24k = new Int16Array(buf.buffer, buf.byteOffset, sampleCount);
  const pcm8k = resamplePcm16(pcm24k, 24000, 8000);
  const mulaw = pcm16ToMulaw(pcm8k);
  return Buffer.from(mulaw).toString('base64');
}
