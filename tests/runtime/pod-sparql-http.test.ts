import { describe, expect, it, vi } from 'vitest';
import { parseSparqlJson, readPodHttpDocument } from '../../src/pod-sparql/http';

const url = 'https://pod.example/data';
describe('authenticated Pod HTTP', () => {
  it('retries transient statuses through the same fetch', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('ok', { headers: { 'content-type': 'text/turtle' } }));
    expect(await readPodHttpDocument(url, { sources: [url], fetch, httpRetryDelay: 0 })).toMatchObject({ text: 'ok' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('does not retry forbidden responses', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 403 }));
    await expect(readPodHttpDocument(url, { sources: [url], fetch })).rejects.toThrow('(403)');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('bounds body reading even when the transport ignores cancellation', async () => {
    const fetch = vi.fn(async () => ({ ok: true, text: () => new Promise(() => {}) }) as Response);
    await expect(readPodHttpDocument(url, { sources: [url], fetch, httpTimeout: 10, httpRetryCount: 0 })).rejects.toMatchObject({ name: 'TimeoutError' });
  });
  it('honors caller cancellation without retries', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => { controller.abort(); return new Response('ignored'); });
    await expect(readPodHttpDocument(url, { sources: [url], fetch, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('validates retry policy before making network requests', async () => {
    const fetch = vi.fn();
    await expect(readPodHttpDocument(url, { sources: [url], fetch, httpRetryCount: -1 })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('SPARQL JSON bindings', () => {
  it('retains RDF terms and omits unbound cells', () => {
    const rows = parseSparqlJson(JSON.stringify({ head: { vars: ['name', 'age', 'other'] }, results: { bindings: [{
      name: { type: 'literal', value: '你好', 'xml:lang': 'zh' },
      age: { type: 'literal', value: '01', datatype: 'http://www.w3.org/2001/XMLSchema#integer' },
    }] } }), 'SELECT');
    expect(typeof rows).not.toBe('boolean');
    if (typeof rows === 'boolean') return;
    expect([...rows[0].keys()].map((key) => key.value)).toEqual(['name', 'age']);
    expect([...rows[0].values()][0]).toMatchObject({ value: '你好', language: 'zh' });
    expect([...rows[0].values()][1]).toMatchObject({ value: '01', datatype: { value: 'http://www.w3.org/2001/XMLSchema#integer' } });
    expect(parseSparqlJson('{"boolean":false}', 'ASK')).toBe(false);
  });
  it('rejects mismatched result shapes and unknown terms', () => {
    expect(() => parseSparqlJson('{"boolean":true}', 'SELECT')).toThrow();
    expect(() => parseSparqlJson('{"results":{"bindings":[]}}', 'ASK')).toThrow();
    expect(() => parseSparqlJson('{"head":{"vars":["x"]},"results":{"bindings":[{"x":{"type":"bad","value":"x"}}]}}', 'SELECT')).toThrow();
  });
});
