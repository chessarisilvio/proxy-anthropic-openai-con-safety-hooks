/**
 * Test unitari e di integrazione per il Proxy Anthropic→OpenAI
 * Esegui con: node --test tests/proxy.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { execSync } = require('child_process');
const http = require('http');

const {
  anthropicToOpenAI,
  openAItoAnthropic,
  anthropicResponseToOpenAI,
  openAIResponseToAnthropic,
  anthropicStreamToOpenAI
} = require('../src/utils/normalizer');

const RateLimiter = require('../src/utils/rate-limiter');
const EncryptedLogger = require('../src/utils/encrypted-logger');
const { sanitizeResponse, executePostEdit } = require('../src/hooks/post-edit');
const { ChromaClient } = require('../src/hooks/memory');
const { executePreBash } = require('../src/hooks/pre-bash');

const NOOP_LOGGER = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

// ─── Normalizer Tests ─────────────────────────────────────────────

describe('Normalizer — Anthropic → OpenAI', () => {
  it('converte richiesta Anthropic in OpenAI', () => {
    const input = {
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2048,
      messages: [
        { role: 'user', content: 'Ciao come stai?' },
        { role: 'assistant', content: 'Bene, grazie!' }
      ],
      system: 'Sei un assistente utile.',
      temperature: 0.7,
      stream: false
    };

    const result = anthropicToOpenAI(input);

    assert.strictEqual(result.model, 'claude-sonnet-4-20250514');
    assert.strictEqual(result.max_tokens, 2048);
    assert.strictEqual(result.temperature, 0.7);
    assert.strictEqual(result.stream, false);
    assert.strictEqual(result.messages.length, 3); // system + 2 messages
    assert.strictEqual(result.messages[0].role, 'system');
    assert.strictEqual(result.messages[0].content, 'Sei un assistente utile.');
  });

  it('gestisce content blocks array', () => {
    const input = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Prima parte' },
            { type: 'text', text: 'Seconda parte' }
          ]
        }
      ]
    };

    const result = anthropicToOpenAI(input);
    assert.strictEqual(result.messages[0].content, 'Prima parte\n\nSeconda parte');
  });
});

describe('Normalizer — OpenAI → Anthropic', () => {
  it('converte richiesta OpenAI in Anthropic', () => {
    const input = {
      model: 'gpt-4',
      messages: [
        { role: 'system', content: 'Sei un assistente.' },
        { role: 'user', content: 'Domanda?' }
      ],
      max_tokens: 1024,
      temperature: 0.5
    };

    const result = openAItoAnthropic(input);

    assert.strictEqual(result.model, 'gpt-4');
    assert.strictEqual(result.max_tokens, 1024);
    assert.strictEqual(result.system, 'Sei un assistente.');
    assert.strictEqual(result.messages.length, 1);
    assert.strictEqual(result.messages[0].role, 'user');
  });
});

describe('Normalizer — Risposte', () => {
  it('converte risposta Anthropic in OpenAI', () => {
    const input = {
      id: 'msg_123',
      model: 'claude-sonnet-4-20250514',
      content: [{ type: 'text', text: 'Risposta testuale' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 25 }
    };

    const result = anthropicResponseToOpenAI(input);

    assert.strictEqual(result.object, 'chat.completion');
    assert.strictEqual(result.choices[0].message.content, 'Risposta testuale');
    assert.strictEqual(result.choices[0].finish_reason, 'end_turn');
    assert.strictEqual(result.usage.total_tokens, 35);
  });

  it('converte risposta OpenAI in Anthropic', () => {
    const input = {
      id: 'chatcmpl-123',
      object: 'chat.completion',
      created: 1234567890,
      model: 'gpt-4',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'Ciao mondo' },
        finish_reason: 'stop'
      }],
      usage: { prompt_tokens: 5, completion_tokens: 10 }
    };

    const result = openAIResponseToAnthropic(input);

    assert.strictEqual(result.content[0].text, 'Ciao mondo');
    assert.strictEqual(result.stop_reason, 'stop');
  });
});

describe('Normalizer — Stream', () => {
  it('converte chunk Anthropic stream in OpenAI stream', () => {
    const input = {
      id: 'msg_123',
      type: 'content_block_delta',
      model: 'claude-sonnet-4-20250514',
      delta: { type: 'text_delta', text: 'Hello' }
    };

    const result = anthropicStreamToOpenAI(input);
    assert.strictEqual(result.object, 'chat.completion.chunk');
    assert.strictEqual(result.choices[0].delta.content, 'Hello');
  });

  it('converte message_stop in OpenAI stream', () => {
    const input = {
      id: 'msg_123',
      type: 'message_stop',
      model: 'claude-sonnet-4-20250514',
      stop_reason: 'end_turn'
    };

    const result = anthropicStreamToOpenAI(input);
    assert.strictEqual(result.choices[0].finish_reason, 'end_turn');
  });
});

// ─── Rate Limiter Tests ───────────────────────────────────────────

describe('Rate Limiter', () => {
  it('consente richieste sotto la soglia', () => {
    const limiter = new RateLimiter({ maxPerMinute: 5, maxPerHour: 100 });

    for (let i = 0; i < 5; i++) {
      const { allowed } = limiter.check('192.168.1.1');
      assert.strictEqual(allowed, true);
      limiter.record('192.168.1.1');
    }
  });

  it('blocca richieste sopra la soglia', () => {
    const limiter = new RateLimiter({ maxPerMinute: 3, maxPerHour: 100 });

    limiter.record('10.0.0.1');
    limiter.record('10.0.0.1');
    limiter.record('10.0.0.1');

    const { allowed } = limiter.check('10.0.0.1');
    assert.strictEqual(allowed, false);
  });

  it('gestisce IP diversi in modo indipendente', () => {
    const limiter = new RateLimiter({ maxPerMinute: 2, maxPerHour: 100 });

    limiter.record('1.1.1.1');
    limiter.record('1.1.1.1');

    const { allowed: blocked } = limiter.check('1.1.1.1');
    const { allowed: otherAllowed } = limiter.check('2.2.2.2');

    assert.strictEqual(blocked, false);
    assert.strictEqual(otherAllowed, true);
  });

  it('reset manuale funziona', () => {
    const limiter = new RateLimiter({ maxPerMinute: 1 });
    limiter.record('1.1.1.1');

    const { allowed } = limiter.check('1.1.1.1');
    assert.strictEqual(allowed, false);

    limiter.reset('1.1.1.1');
    const { allowed: afterReset } = limiter.check('1.1.1.1');
    assert.strictEqual(afterReset, true);
  });
});

// ─── Encrypted Logger Tests ───────────────────────────────────────

describe('Encrypted Logger', () => {
  it('crittografa e decrittografa correttamente', () => {
    const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const logger = new EncryptedLogger({ encryptionKey: key, logDir: '/tmp/test-vault-logs' });

    const plaintext = '{"level":"INFO","message":"test"}';
    const encrypted = logger.encrypt(plaintext);
    const decrypted = logger.decrypt(encrypted);

    assert.strictEqual(JSON.parse(decrypted).message, 'test');
  });

  it('crea entry strutturate', () => {
    const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const logger = new EncryptedLogger({ encryptionKey: key, logDir: '/tmp/test-vault-logs' });

    const entry = logger._createEntry('WARN', 'test warning', { ip: '1.2.3.4' });
    const parsed = JSON.parse(entry);

    assert.strictEqual(parsed.level, 'WARN');
    assert.strictEqual(parsed.message, 'test warning');
    assert.strictEqual(parsed.ip, '1.2.3.4');
    assert.ok(parsed.ts);
  });
});

// ─── Post-Edit Tests ──────────────────────────────────────────────

describe('Post-Edit — Sanitizzazione', () => {
  it('rimuove caratteri di controllo', () => {
    const input = {
      content: [{ type: 'text', text: 'Ciao\x00Mondo\x01Test\x7FFine' }]
    };

    const result = sanitizeResponse(input);
    assert.strictEqual(result.content[0].text, 'CiaoMondoTestFine');
  });

  it('gestisce risposta senza content', () => {
    const input = { id: '123', model: 'test' };
    const result = sanitizeResponse(input);
    assert.deepStrictEqual(result, input);
  });
});

// ─── ChromaClient Tests ───────────────────────────────────────────

describe('ChromaClient', () => {
  it('istanzia correttamente', () => {
    const client = new ChromaClient('http://localhost:8100', 'test_collection');
    assert.strictEqual(client.baseUrl, 'http://localhost:8100');
    assert.strictEqual(client.collection, 'test_collection');
  });
});

// ─── Hook script execution (src/scripts/hooks/) ───────────────────

describe('Pre-Bash — esecuzione script reale', () => {
  it('trova ed esegue uno script autorizzato in src/scripts/hooks', async () => {
    const config = {
      hooks: {
        'pre-bash': {
          enabled: true,
          on_error: 'log_and_continue',
          allowed_scripts: ['validate_prompt']
        }
      }
    };

    const result = await executePreBash('validate_prompt', {
      request: { model: 'claude-sonnet-4-20250514' },
      model: 'claude-sonnet-4-20250514',
      prompt: 'test'
    }, config, NOOP_LOGGER);

    assert.strictEqual(result.success, true);
    assert.strictEqual(result.stdout, 'Validazione prompt completata');
  });
});

describe('Post-Edit — esecuzione script reale', () => {
  it('trova ed esegue uno script autorizzato in src/scripts/hooks', async () => {
    const config = {
      hooks: {
        'post-edit': {
          enabled: true,
          on_error: 'log_and_continue',
          allowed_scripts: ['sanitize_response']
        }
      }
    };

    const result = await executePostEdit('sanitize_response', {
      response: { content: [] },
      model: 'claude-sonnet-4-20250514',
      prompt: 'test'
    }, config, NOOP_LOGGER);

    assert.strictEqual(result.success, true);
    assert.strictEqual(result.stdout, 'Sanitizzazione completata');
  });
});

// ─── Integration Tests ────────────────────────────────────────────

describe('Integrazione — Caricamento modulo', () => {
  it('carica il server senza errori di sintassi', () => {
    // Verifica che tutti i moduli siano caricabili
    const normalizer = require('../src/utils/normalizer');
    const rateLimiter = require('../src/utils/rate-limiter');
    const logger = require('../src/utils/encrypted-logger');
    const preBash = require('../src/hooks/pre-bash');
    const postEdit = require('../src/hooks/post-edit');
    const memory = require('../src/hooks/memory');

    assert.ok(normalizer.anthropicToOpenAI);
    assert.ok(normalizer.openAItoAnthropic);
    assert.ok(normalizer.anthropicResponseToOpenAI);
    assert.ok(normalizer.openAIResponseToAnthropic);
    assert.ok(normalizer.anthropicStreamToOpenAI);
    assert.ok(rateLimiter.prototype.check);
    assert.ok(logger.prototype.encrypt);
    assert.ok(preBash.runPreBashPipeline);
    assert.ok(postEdit.runPostEditPipeline);
    assert.ok(postEdit.sanitizeResponse);
    assert.ok(memory.runMemoryPipeline);
    assert.ok(memory.ChromaClient);
  });
});
