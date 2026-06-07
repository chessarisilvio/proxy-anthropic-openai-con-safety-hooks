/**
 * Proxy Server — Express.js gateway Anthropic ↔ OpenAI
 * Porta 3000, normalizzazione formati, hook pipeline, rate limiting, logging crittografato
 */

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const RateLimiter = require('./utils/rate-limiter');
const {
  anthropicToOpenAI,
  openAItoAnthropic,
  anthropicResponseToOpenAI,
  openAIResponseToAnthropic,
  anthropicStreamToOpenAI
} = require('./utils/normalizer');
const { runPreBashPipeline } = require('./hooks/pre-bash');
const { runPostEditPipeline } = require('./hooks/post-edit');
const { runMemoryPipeline } = require('./hooks/memory');

const app = express();

// ─── Configurazione ───────────────────────────────────────────────

const PORT = parseInt(process.env.PROXY_PORT, 10) || 3000;
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '0123456789abcdef0123456789abcdef';
const LOG_PATH = process.env.LOG_PATH || './logs';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.openai.com';

const RATE_LIMIT_MINUTES = parseInt(process.env.RATE_LIMIT_MINUTES, 10) || 60;
const RATE_LIMIT_MAX_PER_MINUTE = parseInt(process.env.RATE_LIMIT_MAX_PER_MINUTE, 10) || 60;
const RATE_LIMIT_MAX_PER_HOUR = parseInt(process.env.RATE_LIMIT_MAX_PER_HOUR, 10) || 1000;

// ─── Carica configurazione hook ───────────────────────────────────

let hookConfig = { enabled: true, hooks: {}, endpoint_overrides: {} };
try {
  const configPath = path.join(__dirname, '..', 'config', 'hooks.json');
  hookConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (err) {
  console.error(`[Proxy] Impossibile caricare hooks.json: ${err.message}`);
}

// ─── Logger crittografato ─────────────────────────────────────────

const { encrypt } = require('./utils/encrypted-logger');
const logger = {
  _encrypt: (text) => encrypt(text),
  _write: (level, message, meta = {}) => {
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      message,
      ...meta
    });
    const encrypted = encrypt(entry);
    console.log(`[${level}] ${encrypted}`);
  },
  info: (msg, meta) => this._write('INFO', msg, meta),
  warn: (msg, meta) => this._write('WARN', msg, meta),
  error: (msg, meta) => this._write('ERROR', msg, meta),
  debug: (msg, meta) => this._write('DEBUG', msg, meta)
};

// ─── Rate Limiter ─────────────────────────────────────────────────

const rateLimiter = new RateLimiter({
  maxPerMinute: RATE_LIMIT_MAX_PER_MINUTE,
  maxPerHour: RATE_LIMIT_MAX_PER_HOUR
});
rateLimiter.start();

// ─── Middleware ────────────────────────────────────────────────────

app.use((req, res, next) => {
  // Rate limiting per IP
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
             req.socket.remoteAddress || 'unknown';
  const { allowed, headers } = rateLimiter.check(ip);

  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, value);
  }

  if (!allowed) {
    logger.warn('Rate limit superato', { ip, path: req.path });
    res.status(429).json({
      error: {
        type: 'rate_limit_exceeded',
        message: 'Troppe richieste. Riprova più tardi.'
      }
    });
    return;
  }

  rateLimiter.record(ip);
  req.clientIp = ip;
  next();
});

app.use(express.json({ limit: '1mb' }));

// ─── Health Check ─────────────────────────────────────────────────

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    hooks: hookConfig.enabled,
    rateLimiting: true
  });
});

// ─── Proxy Anthropic → /v1/messages ───────────────────────────────

app.post('/v1/messages', async (req, res) => {
  const startTime = Date.now();
  const ip = req.clientIp;
  const model = req.body?.model || 'claude-sonnet-4-20250514';

  logger.info('Richiesta Anthropic ricevuta', { ip, model, path: req.path });

  try {
    // 1. Hook Pre-Bash
    let processedRequest = req.body;
    if (hookConfig.endpoint_overrides?.['/v1/messages']?.['pre-bash']) {
      const preResult = await runPreBashPipeline(
        { request: processedRequest, model, prompt: JSON.stringify(req.body), clientIp: ip },
        hookConfig,
        logger
      );
      if (preResult.error) {
        logger.error('Pre-Bash abort', { ip, model, error: preResult.message });
        return res.status(400).json({ error: { message: preResult.message } });
      }
      processedRequest = preResult.modifiedRequest || processedRequest;
    }

    // 2. Hook Memory
    if (hookConfig.endpoint_overrides?.['/v1/messages']?.['memory']) {
      await runMemoryPipeline(
        { request: processedRequest, model, prompt: JSON.stringify(req.body), clientIp: ip },
        hookConfig,
        logger
      );
    }

    // 3. Inoltra ad Anthropic
    const isStream = processedRequest.stream === true;
    const http = require('https');

    const anthropicHeaders = {
      'content-type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    };

    const proxyReq = http.request(
      `${ANTHROPIC_BASE_URL}/v1/messages`,
      {
        method: 'POST',
        headers: anthropicHeaders,
        timeout: 60000
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode, proxyRes.headers);

        if (isStream) {
          proxyRes.on('data', (chunk) => {
            const lines = chunk.toString().split('\n');
            for (const line of lines) {
              if (!line.trim() || !line.startsWith('data:')) continue;
              const jsonStr = line.slice(5).trim();
              if (!jsonStr || jsonStr === '[DONE]') continue;

              try {
                const parsed = JSON.parse(jsonStr);
                const openaiChunk = anthropicStreamToOpenAI(parsed);
                if (openaiChunk) {
                  res.write(`data: ${JSON.stringify(openaiChunk)}\n\n`);
                }
              } catch {
                // Ignora chunk non parseabili
              }
            }
          });

          proxyRes.on('end', () => {
            res.write('data: [DONE]\n\n');
            res.end();
          });
        } else {
          let body = '';
          proxyRes.on('data', chunk => { body += chunk; });
          proxyRes.on('end', () => {
            try {
              const anthropicResponse = JSON.parse(body);
              const openaiResponse = anthropicResponseToOpenAI(anthropicResponse);

              // 4. Hook Post-Edit
              if (hookConfig.endpoint_overrides?.['/v1/messages']?.['post-edit']) {
                const postResult = runPostEditPipeline(
                  {
                    response: openaiResponse,
                    model,
                    prompt: JSON.stringify(processedRequest),
                    clientIp: ip
                  },
                  hookConfig,
                  logger
                );
                if (postResult.success && postResult.modifiedResponse) {
                  Object.assign(openaiResponse, postResult.modifiedResponse);
                }
              }

              logger.info('Risposta inoltrata', {
                ip, model, duration: Date.now() - startTime,
                tokens: openaiResponse.usage?.total_tokens || 0
              });

              res.json(openaiResponse);
            } catch (err) {
              logger.error('Errore parsing risposta Anthropic', { ip, error: err.message });
              res.status(502).json({
                error: {
                  type: 'provider_error',
                  message: 'Errore nel parsing della risposta dal provider'
                }
              });
            }
          });
        }
      }
    );

    proxyReq.on('error', (err) => {
      logger.error('Errore connessione Anthropic', { ip, error: err.message });
      if (!res.headersSent) {
        res.status(502).json({
          error: {
            type: 'provider_error',
            message: `Impossibile raggiungere Anthropic: ${err.message}`
          }
        });
      }
    });

    proxyReq.on('timeout', () => {
      proxyReq.destroy();
      logger.error('Timeout connessione Anthropic', { ip });
      if (!res.headersSent) {
        res.status(504).json({
          error: { type: 'timeout', message: 'Timeout connessione provider' }
        });
      }
    });

    proxyReq.write(JSON.stringify(processedRequest));
    proxyReq.end();

  } catch (err) {
    logger.error('Errore interno proxy', { ip, error: err.message });
    if (!res.headersSent) {
      res.status(500).json({
        error: { type: 'internal_error', message: 'Errore interno del proxy' }
      });
    }
  }
});

// ─── Proxy OpenAI → /v1/chat/completions ──────────────────────────

app.post('/v1/chat/completions', async (req, res) => {
  const startTime = Date.now();
  const ip = req.clientIp;
  const model = req.body?.model || 'gpt-4';

  logger.info('Richiesta OpenAI ricevuta', { ip, model, path: req.path });

  try {
    // 1. Hook Pre-Bash
    let processedRequest = req.body;
    if (hookConfig.endpoint_overrides?.['/v1/chat/completions']?.['pre-bash']) {
      const preResult = await runPreBashPipeline(
        { request: processedRequest, model, prompt: JSON.stringify(req.body), clientIp: ip },
        hookConfig,
        logger
      );
      if (preResult.error) {
        logger.error('Pre-Bash abort', { ip, model, error: preResult.message });
        return res.status(400).json({ error: { message: preResult.message } });
      }
      processedRequest = preResult.modifiedRequest || processedRequest;
    }

    // 2. Hook Memory
    if (hookConfig.endpoint_overrides?.['/v1/chat/completions']?.['memory']) {
      await runMemoryPipeline(
        { request: processedRequest, model, prompt: JSON.stringify(req.body), clientIp: ip },
        hookConfig,
        logger
      );
    }

    // 3. Determina il provider target
    const isAnthropicModel = model.includes('claude');
    const targetUrl = isAnthropicModel ? ANTHROPIC_BASE_URL : OPENAI_BASE_URL;
    const apiKey = isAnthropicModel ? ANTHROPIC_API_KEY : OPENAI_API_KEY;
    const isStream = processedRequest.stream === true;

    // 4. Normalizza se necessario
    let requestBody = processedRequest;
    let toAnthropic = isAnthropicModel;

    if (isAnthropicModel) {
      requestBody = openAItoAnthropic({ body: processedRequest });
    }

    const http = require('https');
    const providerHeaders = {
      'content-type': 'application/json',
      'authorization': `Bearer ${apiKey}`
    };

    if (toAnthropic) {
      providerHeaders['x-api-key'] = apiKey;
      providerHeaders['anthropic-version'] = '2023-06-01';
      delete providerHeaders['authorization'];
    }

    const proxyPath = toAnthropic ? '/v1/messages' : '/v1/chat/completions';

    const proxyReq = http.request(
      `${targetUrl}${proxyPath}`,
      {
        method: 'POST',
        headers: providerHeaders,
        timeout: 60000
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode, proxyRes.headers);

        if (isStream) {
          proxyRes.on('data', (chunk) => {
            const lines = chunk.toString().split('\n');
            for (const line of lines) {
              if (!line.trim() || !line.startsWith('data:')) continue;
              const jsonStr = line.slice(5).trim();
              if (!jsonStr || jsonStr === '[DONE]') continue;

              try {
                const parsed = JSON.parse(jsonStr);

                if (toAnthropic) {
                  const openaiChunk = anthropicStreamToOpenAI(parsed);
                  if (openaiChunk) {
                    res.write(`data: ${JSON.stringify(openaiChunk)}\n\n`);
                  }
                } else {
                  res.write(`data: ${JSON.stringify(parsed)}\n\n`);
                }
              } catch {
                // Ignora chunk non parseabili
              }
            }
          });

          proxyRes.on('end', () => {
            res.write('data: [DONE]\n\n');
            res.end();
          });
        } else {
          let body = '';
          proxyRes.on('data', chunk => { body += chunk; });
          proxyRes.on('end', () => {
            try {
              let providerResponse = JSON.parse(body);

              // Normalizza risposta
              if (toAnthropic) {
                providerResponse = anthropicResponseToOpenAI(providerResponse);
              }

              // 5. Hook Post-Edit
              if (hookConfig.endpoint_overrides?.['/v1/chat/completions']?.['post-edit']) {
                const postResult = runPostEditPipeline(
                  {
                    response: providerResponse,
                    model,
                    prompt: JSON.stringify(processedRequest),
                    clientIp: ip
                  },
                  hookConfig,
                  logger
                );
                if (postResult.success && postResult.modifiedResponse) {
                  Object.assign(providerResponse, postResult.modifiedResponse);
                }
              }

              logger.info('Risposta inoltrata', {
                ip, model, duration: Date.now() - startTime,
                provider: toAnthropic ? 'anthropic' : 'openai',
                tokens: providerResponse.usage?.total_tokens || 0
              });

              res.json(providerResponse);
            } catch (err) {
              logger.error('Errore parsing risposta provider', { ip, error: err.message });
              res.status(502).json({
                error: {
                  type: 'provider_error',
                  message: 'Errore nel parsing della risposta dal provider'
                }
              });
            }
          });
        }
      }
    );

    proxyReq.on('error', (err) => {
      logger.error('Errore connessione provider', { ip, error: err.message });
      if (!res.headersSent) {
        res.status(502).json({
          error: {
            type: 'provider_error',
            message: `Impossibile raggiungere il provider: ${err.message}`
          }
        });
      }
    });

    proxyReq.on('timeout', () => {
      proxyReq.destroy();
      logger.error('Timeout connessione provider', { ip });
      if (!res.headersSent) {
        res.status(504).json({
          error: { type: 'timeout', message: 'Timeout connessione provider' }
        });
      }
    });

    proxyReq.write(JSON.stringify(requestBody));
    proxyReq.end();

  } catch (err) {
    logger.error('Errore interno proxy', { ip, error: err.message });
    if (!res.headersSent) {
      res.status(500).json({
        error: { type: 'internal_error', message: 'Errore interno del proxy' }
      });
    }
  }
});

// ─── Error Handler ────────────────────────────────────────────────

app.use((err, req, res, next) => {
  logger.error('Errore middleware', { error: err.message, stack: err.stack });
  if (!res.headersSent) {
    res.status(500).json({
      error: { type: 'internal_error', message: 'Errore interno del server' }
    });
  }
});

// ─── Avvio ────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`[Proxy] Server avviato su porta ${PORT}`);
  console.log(`[Proxy] Endpoints: POST /v1/messages (Anthropic), POST /v1/chat/completions (OpenAI)`);
  console.log(`[Proxy] Health: GET /health`);
  console.log(`[Proxy] Hooks: ${hookConfig.enabled ? 'ATTIVI' : 'DISATTIVI'}`);
  console.log(`[Proxy] Rate Limit: ${RATE_LIMIT_MAX_PER_MINUTE} req/min, ${RATE_LIMIT_MAX_PER_HOUR} req/ora`);
});

// ─── Cleanup ──────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  console.log('[Proxy] SIGTERM ricevuto, arresto...');
  rateLimiter.stop();
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('[Proxy] SIGINT ricevuto, arresto...');
  rateLimiter.stop();
  process.exit(0);
});

module.exports = app;
