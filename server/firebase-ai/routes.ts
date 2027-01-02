/**
 * Isolated Express router for Firebase AI Logic (/api/firebase-gemini/*).
 * Zero dependency on existing AI provider routes or server/gemini.ts.
 */

import express from 'express';
import { firebaseAiService } from './service.ts';

export function createFirebaseGeminiRouter() {
  const router = express.Router();

  router.get('/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'success', ...firebaseAiService.getStatus() });
  });

  router.post('/settings', (req, res) => {
    try {
      const next = firebaseAiService.updateSettings(req.body || {});
      res.json({ status: 'success', ...next });
    } catch (err: any) {
      res.status(err?.httpStatus || 400).json({
        status: 'error',
        message: err?.message || 'Unable to update Firebase Gemini settings.',
      });
    }
  });

  router.post('/config/reload', (_req, res) => {
    const info = firebaseAiService.reloadConfig();
    res.json({ status: 'success', reload: info, ...firebaseAiService.getStatus() });
  });

  router.post('/config/import', async (req, res) => {
    try {
      const payload = req.body?.configJson !== undefined ? req.body.configJson : req.body;
      const next = await firebaseAiService.importConfigJson(payload);
      res.json({ status: 'success', ...next });
    } catch (err: any) {
      res.status(err?.httpStatus || 400).json({
        status: 'error',
        message: err?.message || 'Failed to import Firebase config JSON.',
      });
    }
  });

  router.post('/config/reset', async (_req, res) => {
    try {
      const next = await firebaseAiService.resetConfigToDefault();
      res.json({ status: 'success', ...next });
    } catch (err: any) {
      res.status(500).json({
        status: 'error',
        message: err?.message || 'Failed to reset Firebase config.',
      });
    }
  });

  router.post('/test', async (req, res) => {
    try {
      const modelId = String(req.body?.modelId || '').trim();
      if (!modelId) {
        return res.status(400).json({ status: 'error', message: 'modelId is required.' });
      }
      const result = await firebaseAiService.testModel(modelId);
      res.json({ status: 'success', result, snapshot: firebaseAiService.getStatus() });
    } catch (err: any) {
      res.status(err?.httpStatus || 400).json({
        status: 'error',
        message: err?.message || 'Failed to test Firebase Gemini model.',
      });
    }
  });

  router.post('/test-all', async (_req, res) => {
    try {
      const { results, status } = await firebaseAiService.testAllEligibleModels();
      res.json({ status: 'success', results, snapshot: status });
    } catch (err: any) {
      res.status(500).json({
        status: 'error',
        message: err?.message || 'Failed to probe Firebase Gemini models.',
      });
    }
  });

  router.post('/quota/reset', (_req, res) => {
    res.json({ status: 'success', ...firebaseAiService.resetQuotaCounter() });
  });

  router.post('/chat/clear', (_req, res) => {
    res.json({ status: 'success', ...firebaseAiService.clearChatHistory() });
  });

  router.post('/chat', async (req, res) => {
    const body = req.body || {};
    const prompt = String(body.prompt || '').trim();
    const modelId = body.modelId ? String(body.modelId).trim() : undefined;
    const thinkingLevel = body.thinkingLevel ? String(body.thinkingLevel).trim() : undefined;
    const wantStream = body.stream !== false;

    if (!prompt) {
      return res.status(400).json({ status: 'error', message: 'Prompt cannot be empty.' });
    }

    if (!wantStream) {
      try {
        const result = await firebaseAiService.chat({
          prompt,
          modelId,
          thinkingLevel,
          stream: false,
        });
        return res.json({
          status: 'success',
          reply: result.reply,
          modelId: result.modelId,
          usage: result.usage,
          snapshot: result.status,
        });
      } catch (err: any) {
        return res.status(err?.httpStatus || 502).json({
          status: 'error',
          kind: err?.kind || 'error',
          consoleUrl: err?.consoleUrl || null,
          message: err?.message || 'Firebase AI Logic request failed.',
          snapshot: firebaseAiService.getStatus(),
        });
      }
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    const writeEvent = (event: Record<string, any>) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      writeEvent({ type: 'start', modelId: modelId || firebaseAiService.getStatus().selectedModel });
      const result = await firebaseAiService.chat({
        prompt,
        modelId,
        thinkingLevel,
        stream: true,
        abortSignal: abortController.signal,
        onChunk: (delta) => writeEvent({ type: 'delta', text: delta }),
      });
      writeEvent({
        type: 'done',
        modelId: result.modelId,
        reply: result.reply,
        usage: result.usage,
        snapshot: result.status,
      });
    } catch (err: any) {
      writeEvent({
        type: 'error',
        kind: err?.kind || 'error',
        consoleUrl: err?.consoleUrl || null,
        message: err?.message || 'Firebase AI Logic streaming request failed.',
        snapshot: firebaseAiService.getStatus(),
      });
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  return router;
}
