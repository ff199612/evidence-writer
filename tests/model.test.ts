import { describe, it, expect } from 'vitest';
import { chatComplete, chatJson, checkModelConfig, parseJsonLoose, probeModels, ModelError } from '../src/model.js';
import { startMockModel, makeConfig, completion } from './mock-model.js';

describe('model layer', () => {
  it('reports missing configuration', () => {
    const status = checkModelConfig(makeConfig());
    expect(status.available).toBe(false);
    expect(status.message).toContain('OPENAI_BASE_URL');
  });

  it('posts an OpenAI-compatible payload and returns content', async () => {
    const mock = await startMockModel(() => completion('hello from mock'));
    try {
      const config = makeConfig({
        model: { baseUrl: mock.baseUrl, apiKey: 'sk-test', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 },
      });
      const result = await chatComplete(config, [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ]);
      expect(result.content).toBe('hello from mock');
      expect(result.model).toBe('mock-model');
      expect(result.usage?.totalTokens).toBe(15);
      expect(mock.requests[0].body.model).toBe('mock-model');
      expect(mock.requests[0].body.messages).toHaveLength(2);
      expect(mock.requests[0].headers.authorization).toBe('Bearer sk-test');
    } finally {
      await mock.close();
    }
  });

  it('parses JSON from fenced or noisy output', () => {
    expect(parseJsonLoose<{ a: number }>('```json\n{"a": 1}\n```').a).toBe(1);
    expect(parseJsonLoose<{ a: number }>('result: {"a": 2} done').a).toBe(2);
    expect(() => parseJsonLoose('not json')).toThrow(ModelError);
  });

  it('retries without response_format when the provider rejects it', async () => {
    let call = 0;
    const mock = await startMockModel((req) => {
      call += 1;
      if (call === 1) {
        return { status: 400, payload: { error: { message: 'response_format json_object is not supported' } } };
      }
      expect(req.body.response_format).toBeUndefined();
      return completion('{"ok":true}');
    });
    try {
      const config = makeConfig({
        model: { baseUrl: mock.baseUrl, apiKey: '', model: 'mock-model', timeoutMs: 5000, maxRetries: 2 },
      });
      const { data, result } = await chatJson<{ ok: boolean }>(config, [
        { role: 'user', content: 'return json' },
      ]);
      expect(data.ok).toBe(true);
      expect(result.jsonModeFallback).toBe(true);
      expect(mock.requests).toHaveLength(2);
      expect(mock.requests[0].body.response_format).toEqual({ type: 'json_object' });
    } finally {
      await mock.close();
    }
  });

  it('does not retry on authentication errors', async () => {
    const mock = await startMockModel(() => ({
      status: 401,
      payload: { error: { message: 'invalid api key' } },
    }));
    try {
      const config = makeConfig({
        model: { baseUrl: mock.baseUrl, apiKey: 'bad', model: 'mock-model', timeoutMs: 5000, maxRetries: 3 },
      });
      await expect(chatComplete(config, [{ role: 'user', content: 'hi' }])).rejects.toThrow('invalid api key');
      expect(mock.requests).toHaveLength(1);
    } finally {
      await mock.close();
    }
  });

  it('sends reasoning effort when configured and retries without it if rejected', async () => {
    let call = 0;
    const mock = await startMockModel((req) => {
      call += 1;
      if (call === 1) {
        expect(req.body.reasoning).toEqual({ effort: 'low' });
        return { status: 400, payload: { error: { message: 'reasoning effort is not supported' } } };
      }
      expect(req.body.reasoning).toBeUndefined();
      return completion('ok');
    });
    try {
      const config = makeConfig({
        model: { baseUrl: mock.baseUrl, apiKey: '', model: 'mock-model', timeoutMs: 5000, maxRetries: 2, reasoningEffort: 'low' },
      });
      const result = await chatComplete(config, [{ role: 'user', content: 'hi' }]);
      expect(result.content).toBe('ok');
      expect(mock.requests).toHaveLength(2);
    } finally {
      await mock.close();
    }
  });

  it('retries a truncated completion with a larger token budget', async () => {
    let call = 0;
    const mock = await startMockModel((req) => {
      call += 1;
      if (call === 1) {
        expect(req.body.max_tokens).toBe(64);
        return {
          payload: {
            choices: [{ message: { role: 'assistant', content: '{"text":' }, finish_reason: 'length' }],
          },
        };
      }
      expect(req.body.max_tokens).toBe(128);
      return completion('{"ok":true}');
    });
    try {
      const config = makeConfig({
        model: { baseUrl: mock.baseUrl, apiKey: '', model: 'mock-model', timeoutMs: 5000, maxRetries: 2 },
      });
      const { data } = await chatJson<{ ok: boolean }>(config, [{ role: 'user', content: 'return json' }], { maxTokens: 64 });
      expect(data.ok).toBe(true);
      expect(mock.requests).toHaveLength(2);
    } finally {
      await mock.close();
    }
  });

  it('retries when reasoning consumes the whole token budget before any content', async () => {
    let call = 0;
    const mock = await startMockModel((req) => {
      call += 1;
      if (call === 1) {
        expect(req.body.max_tokens).toBe(64);
        return {
          payload: {
            choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }],
            usage: { completion_tokens: 64, total_tokens: 64 },
          },
        };
      }
      expect(req.body.max_tokens).toBe(128);
      return completion('{"ok":true}');
    });
    try {
      const config = makeConfig({
        model: { baseUrl: mock.baseUrl, apiKey: '', model: 'mock-model', timeoutMs: 5000, maxRetries: 2 },
      });
      const { data } = await chatJson<{ ok: boolean }>(config, [{ role: 'user', content: 'return json' }], { maxTokens: 64 });
      expect(data.ok).toBe(true);
      expect(mock.requests).toHaveLength(2);
    } finally {
      await mock.close();
    }
  });

  it('probes /models without spending a completion', async () => {
    const mock = await startMockModel(() => completion('should not be called'));
    try {
      const config = makeConfig({
        model: { baseUrl: mock.baseUrl, apiKey: '', model: 'mock-model', timeoutMs: 5000, maxRetries: 0 },
      });
      const probe = await probeModels(config);
      expect(probe.ok).toBe(true);
      expect(probe.models).toContain('mock-model');
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0].url).toBe('/v1/models');
    } finally {
      await mock.close();
    }
  });
});
