# API Documentation — Proxy Anthropic→OpenAI

## Base URL

```
http://localhost:3000
```

## Endpoints

### GET /health

Health check del proxy.

**Risposta:**
```json
{
  "status": "ok",
  "uptime": 123.456,
  "timestamp": "2026-06-06T16:00:00.000Z",
  "hooks": true,
  "rateLimiting": true
}
```

### POST /v1/messages

Endpoint compatibilità Anthropic. Inoltra la richiesta ad Anthropic con hook pre/post.

**Richiesta:**
```json
{
  "model": "claude-sonnet-4-20250514",
  "max_tokens": 1024,
  "messages": [
    { "role": "user", "content": "Ciao, come stai?" }
  ],
  "system": "Sei un assistente utile.",
  "temperature": 0.7,
  "stream": false
}
```

**Risposta (non-streaming):**
```json
{
  "id": "msg_123",
  "object": "chat.completion",
  "created": 1234567890,
  "model": "claude-sonnet-4-20250514",
  "choices": [{
    "index": 0,
    "message": { "role": "assistant", "content": "Sto bene, grazie!" },
    "finish_reason": "end_turn"
  }],
  "usage": {
    "prompt_tokens": 10,
    "completion_tokens": 25,
    "total_tokens": 35
  }
}
```

**Risposta (streaming):**
```
data: {"id":"msg_123","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Sto"}}]}

data: {"id":"msg_123","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"end_turn"}]}

data: [DONE]
```

### POST /v1/chat/completions

Endpoint compatibilità OpenAI. Inoltra a Anthropic (se model contiene "claude") o OpenAI.

**Richiesta:**
```json
{
  "model": "gpt-4",
  "messages": [
    { "role": "system", "content": "Sei un assistente." },
    { "role": "user", "content": "Ciao!" }
  ],
  "max_tokens": 1024,
  "temperature": 0.7,
  "stream": false
}
```

**Risposta:**
```json
{
  "id": "chatcmpl-123",
  "object": "chat.completion",
  "created": 1234567890,
  "model": "gpt-4",
  "choices": [{
    "index": 0,
    "message": { "role": "assistant", "content": "Ciao! Come posso aiutarti?" },
    "finish_reason": "stop"
  }],
  "usage": {
    "prompt_tokens": 5,
    "completion_tokens": 15,
    "total_tokens": 20
  }
}
```

## Header Rate Limit

Ogni risposta include:
- `X-RateLimit-Limit-Minute`: Max richieste/minuto
- `X-RateLimit-Limit-Hour`: Max richieste/ora
- `X-RateLimit-Remaining-Minute`: Richieste rimanenti nel minuto
- `X-RateLimit-Remaining-Hour`: Richieste rimanenti nell'ora
- `X-RateLimit-Reset`: Orario di reset (ISO 8601)

## Errori

| Codice | Tipo | Descrizione |
|--------|------|-------------|
| 400 | `validation_error` | Richiesta non valida (es. Pre-Bash abort) |
| 429 | `rate_limit_exceeded` | Rate limit superato |
| 502 | `provider_error` | Errore dal provider (Anthropic/OpenAI) |
| 504 | `timeout` | Timeout connessione provider |
| 500 | `internal_error` | Errore interno del proxy |

**Formato errore:**
```json
{
  "error": {
    "type": "rate_limit_exceeded",
    "message": "Troppe richieste. Riprova più tardi."
  }
}
```

## Hook Pipeline

Per ogni richiesta, gli hook vengono eseguiti in ordine:

1. **Pre-Bash** → Validazione/modifica input
2. **Memory** → Query/aggiornamento ChromaDB
3. **Provider** → Inoltro ad Anthropic/OpenAI
4. **Post-Edit** → Sanitizzazione/modifica risposta

Configurazione in `config/hooks.json`.

## Esempi d'uso

### curl — Richiesta Anthropic
```bash
curl -X POST http://localhost:3000/v1/messages \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "Ciao!"}]
  }'
```

### curl — Richiesta OpenAI
```bash
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4",
    "messages": [{"role": "user", "content": "Ciao!"}]
  }'
```

### curl — Streaming
```bash
curl -X POST http://localhost:3000/v1/messages \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "Scrivi una poesia"}],
    "stream": true
  }'
```

### Python — SDK Anthropic
```python
import anthropic

client = anthropic.Anthropic(base_url="http://localhost:3000", api_key="proxy-key")
message = client.messages.create(
    model="claude-sonnet-4-20250514",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Ciao!"}]
)
print(message.content[0].text)
```

### Python — SDK OpenAI
```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:3000", api_key="proxy-key")
response = client.chat.completions.create(
    model="gpt-4",
    messages=[{"role": "user", "content": "Ciao!"}]
)
print(response.choices[0].message.content)
```
