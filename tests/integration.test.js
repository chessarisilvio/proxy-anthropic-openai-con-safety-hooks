/**
 * Test di integrazione — avvia il server Express reale e un provider mock in-process.
 * Copre il flusso end-to-end (rate limiter → hook Pre-Bash → forward al provider →
 * hook Post-Edit → normalizzazione risposta) che i test unitari non esercitano.
 * Esegui con: node --test tests/integration.test.js
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROXY_PORT = 34578;
const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-logs-'));

let mockProvider;
let mockProviderPort;
let proxyApp;
let baseUrl;

before(async () => {
  // Provider fittizio: risponde con un content block Anthropic contenente
  // un carattere di controllo, per verificare che il Post-Edit lo sanitizzi.
  mockProvider = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_mock_1',
        model: 'claude-mock',
        content: [{ type: 'text', text: 'Ciao\x00Mondo' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 3, output_tokens: 4 }
      }));
    });
  });
  await new Promise((resolve) => mockProvider.listen(0, '127.0.0.1', resolve));
  mockProviderPort = mockProvider.address().port;

  process.env.PROXY_PORT = String(PROXY_PORT);
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mockProviderPort}`;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${mockProviderPort}`;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.OPENAI_API_KEY = 'test-key';
  process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.LOG_PATH = LOG_DIR;
  process.env.RATE_LIMIT_MAX_PER_MINUTE = '1000';
  process.env.RATE_LIMIT_MAX_PER_HOUR = '10000';

  proxyApp = require('../src/server.js');
  baseUrl = `http://127.0.0.1:${PROXY_PORT}`;

  // Attende che il listener Express sia pronto.
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(`${baseUrl}/health`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
});

after(async () => {
  await new Promise((resolve) => mockProvider.close(resolve));
  await new Promise((resolve) => proxyApp.server.close(resolve));
  proxyApp.rateLimiter.stop();
  fs.rmSync(LOG_DIR, { recursive: true, force: true });
});

test('GET /health risponde ok', async () => {
  const res = await fetch(`${baseUrl}/health`);
  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.strictEqual(data.status, 'ok');
});

test('POST /v1/messages inoltra al provider, applica il Post-Edit e non va in crash', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 100,
      messages: [{ role: 'user', content: 'Ciao' }]
    })
  });

  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.strictEqual(data.object, 'chat.completion');
  // Il carattere di controllo \x00 deve essere stato rimosso dal Post-Edit
  // (prova che l'hook viene atteso/applicato e opera sul content block Anthropic).
  assert.strictEqual(data.choices[0].message.content, 'CiaoMondo');
  assert.strictEqual(data.usage.total_tokens, 7);
});

test('POST /v1/chat/completions con modello claude viene instradato tramite Anthropic e normalizzato', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      messages: [{ role: 'user', content: 'Ciao' }]
    })
  });

  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.strictEqual(data.choices[0].message.content, 'CiaoMondo');
});

test('il server rimane in piedi dopo più richieste consecutive', async () => {
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 10,
        messages: [{ role: 'user', content: `Richiesta ${i}` }]
      })
    });
    assert.strictEqual(res.status, 200);
  }

  const health = await fetch(`${baseUrl}/health`);
  assert.strictEqual(health.status, 200);
});
