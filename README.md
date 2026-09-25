# Anthropic ↔ OpenAI Proxy with Hooks

A small Node.js/Express gateway that sits in front of the Anthropic Messages
API and the OpenAI Chat Completions API. It normalizes requests/responses
between the two formats, applies a configurable rate limiter, writes
AES-256-GCM encrypted request logs, and runs a pluggable pipeline of shell
script "hooks" around each call.

This is a portfolio project. It has a real, working core proxy path backed
by an integration test that boots the server and drives a request through
it end-to-end — see [Testing](#testing) and [Limitations](#limitations)
below for exactly what is and isn't covered.

## What it actually does

```
Client (curl/SDK)
      │
      ▼
Express server (rate limiter, hook pipeline)
      │
      ├─ POST /v1/messages          → forwards to ANTHROPIC_BASE_URL, returns an
      │                               OpenAI-shaped chat.completion response
      ├─ POST /v1/chat/completions  → if "model" contains "claude", translates
      │                               the request to Anthropic format and forwards
      │                               to ANTHROPIC_BASE_URL; otherwise forwards
      │                               as-is to OPENAI_BASE_URL
      └─ GET  /health                → { status, uptime, timestamp, hooks, rateLimiting }
```

There is no `/hooks/status` or `/rate-limit/status` endpoint — an earlier
version of this README claimed both and they don't exist in the code.

### Request/response normalization (`src/utils/normalizer.js`)

- `openAItoAnthropic` — converts an OpenAI-style chat request into an
  Anthropic Messages request (used by `/v1/chat/completions` when the
  target is Anthropic).
- `anthropicResponseToOpenAI` — converts an Anthropic response into an
  OpenAI `chat.completion` object (used by both endpoints).
- `anthropicStreamToOpenAI` — converts individual Anthropic SSE stream
  events into OpenAI-style stream chunks (used when `stream: true`).
- `anthropicToOpenAI` and `openAIResponseToAnthropic` also exist and are
  unit-tested, but nothing in `src/server.js` currently calls them — they
  are dead code as far as the running server is concerned.

### Rate limiting (`src/utils/rate-limiter.js`)

A hand-written in-memory sliding-window counter, keyed by client IP
(`X-Forwarded-For` or socket address). Every response carries
`X-RateLimit-Limit-Minute`, `X-RateLimit-Limit-Hour`,
`X-RateLimit-Remaining-Minute`, `X-RateLimit-Remaining-Hour` and
`X-RateLimit-Reset`. State lives only in process memory: it resets on
restart and is not shared across multiple instances.

### Encrypted logging (`src/utils/encrypted-logger.js`)

Every request/response and hook step is logged as a JSON line, encrypted
with AES-256-GCM and appended to `<LOG_PATH>/proxy-<date>.log.enc`. Files
rotate once they pass 10MB (up to 5 rotated files kept). There is no
built-in CLI to read them back; you decrypt them with the same class,
using the same `ENCRYPTION_KEY`:

```js
const EncryptedLogger = require('./src/utils/encrypted-logger');
const logger = new EncryptedLogger({ logDir: './logs' });
for (const file of logger.listLogFiles()) {
  console.log(logger.readLogFile(file));
}
```

### Hook pipeline (`src/hooks/`, `config/hooks.json`, `src/scripts/hooks/`)

Three hook points, each independently toggleable per endpoint in
`config/hooks.json`:

| Hook | When | What actually runs |
|------|------|---------------------|
| `pre-bash` | Before forwarding the request | Runs each script listed in `allowed_scripts` (from `src/scripts/hooks/`) with the request as env vars (`PROMPT`, `MODEL`, `REQUEST_JSON`, `CLIENT_IP`). If a script prints JSON to stdout, it replaces the outgoing request. |
| `post-edit` | After the provider responds | First strips ASCII control characters from the raw Anthropic text blocks (real, unconditional, no external script needed). Then runs each script in `allowed_scripts` the same way, over `RESPONSE_JSON`. |
| `memory` | Alongside the request | Queries and writes to a ChromaDB-style HTTP API (`chroma_db_url`, default `http://localhost:8100`) for semantic context. **ChromaDB is not bundled or started by this project.** If nothing is listening on that URL, the hook fails silently (logged at debug level) and the request proceeds without it. |

The six shell scripts shipped in `src/scripts/hooks/` (`validate_prompt.sh`,
`log_request.sh`, `check_rate_limit.sh`, `sanitize_response.sh`,
`format_output.sh`, `extract_data.sh`) are **placeholder stubs**: each one
just prints a confirmation string and exits 0. They prove the pipeline
finds and executes scripts correctly (see the integration tests), but they
don't implement any real validation, sanitization or extraction logic —
that is left for you to add.

## Installation

```bash
npm install
cp .env.example .env
# edit .env with real ANTHROPIC_API_KEY / OPENAI_API_KEY if you want to
# reach the real providers
npm start
```

Verified in this environment: `npm install`, `npm start`, and a request to
`GET /health` returning `{"status":"ok", ...}`. With a placeholder API key
and the default `.env.example`, a `POST /v1/messages` to the real Anthropic
API returns the provider's own `401 Unauthorized` (forwarded as-is, see
[Limitations](#limitations) on error-body shape) rather than crashing the
process.

## Configuration

Environment variables (`.env`, see `.env.example`):

| Variable | Description | Default |
|----------|-------------|---------|
| `PROXY_PORT` | Port the proxy listens on | `3000` |
| `ENCRYPTION_KEY` | 64-char hex (32-byte) AES-256-GCM key for logs | built-in default (change it) |
| `LOG_PATH` | Directory for encrypted log files | `./logs` |
| `ANTHROPIC_API_KEY` | Anthropic API key | — |
| `OPENAI_API_KEY` | OpenAI API key | — |
| `ANTHROPIC_BASE_URL` | Anthropic-compatible endpoint (`http://` or `https://`) | `https://api.anthropic.com` |
| `OPENAI_BASE_URL` | OpenAI-compatible endpoint (`http://` or `https://`) | `https://api.openai.com` |
| `RATE_LIMIT_MAX_PER_MINUTE` | Max requests/minute per IP | `60` |
| `RATE_LIMIT_MAX_PER_HOUR` | Max requests/hour per IP | `1000` |
| `HOOK_MEMORY_URL` | ChromaDB-style endpoint for the `memory` hook | `http://localhost:8100` |
| `HOOK_MEMORY_COLLECTION` | Collection name for the `memory` hook | `rag_memories` |

Hook configuration (which hooks run, which scripts are allowed, timeouts,
error behavior) lives in `config/hooks.json`.

## Usage examples

```bash
# Health check
curl http://localhost:3000/health

# Anthropic-style request → OpenAI-shaped response
curl -X POST http://localhost:3000/v1/messages \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 100,
    "messages": [{"role": "user", "content": "Hello"}]
  }'

# OpenAI-style request, routed to Anthropic because the model name contains "claude"
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "messages": [{"role": "user", "content": "Hello"}]
  }'

# OpenAI-style request routed straight to OPENAI_BASE_URL
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4",
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```

Both endpoints support `"stream": true`, forwarding Server-Sent Events and
translating Anthropic stream chunks into OpenAI-style chunks. Streaming is
implemented in the code path but is **not** exercised by the automated
tests in this repo (see Limitations).

## Testing

```bash
npm test
```

Runs `node --test tests/*.test.js`:

- `tests/proxy.test.js` — unit tests for the normalizer, rate limiter,
  encrypted logger, response sanitizer, and the pre-bash/post-edit hook
  runners (including actually executing a real script from
  `src/scripts/hooks/`).
- `tests/integration.test.js` — boots the real Express server against an
  in-process mock HTTP provider (no network access, no API key needed) and
  drives full requests through `/v1/messages` and `/v1/chat/completions`,
  asserting the response is normalized and sanitized and that the server
  survives multiple consecutive requests without crashing.

23 tests, all passing, verified with `npm ci && npm test` from a clean
install (Node 18/20/22).

CI runs the same command on every push/PR via
`.github/workflows/ci.yml`.

## Limitations

- **Upstream error responses aren't translated.** If the provider returns
  a non-2xx status (e.g. an Anthropic `401`/`invalid_request_error`
  envelope), the proxy forwards the original HTTP status code but still
  runs the success-shape normalizer on the error body, producing an
  OpenAI-shaped response with empty `content`. The status code is correct;
  the body is not a proper OpenAI error object.
- **The `memory` hook needs an external ChromaDB-compatible server** that
  this project does not provide, run, or configure for you. Without it,
  the hook is a no-op (with a per-request network round-trip attempt).
- **The bundled hook scripts are stubs**, not real safety controls (see
  the hook table above).
- **Rate limiting is per-process, in-memory.** It does not survive a
  restart and does not coordinate across multiple instances.
- **Streaming (`stream: true`) is implemented but not covered by
  automated tests** in this repository.
- **No IP whitelist.** An earlier version of this README claimed one; the
  code has no such feature.
- **`express` is the only runtime dependency.** Earlier versions of
  `package.json` also declared `express-rate-limit` and `crypto-js`,
  neither of which was ever imported anywhere in the code.

## License

MIT — see [LICENSE](LICENSE).
