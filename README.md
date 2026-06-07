# Proxy Anthropic → OpenAI con Safety Hooks

Gateway Node.js che intercetta chiamate API, applica hook configurabili pre/post-richiesta (Pre-Bash, Post-Edit, Memory) e reindirizza al provider AI scelto (Anthropic, OpenAI, Mistral). Include logging crittografato su file e rate limiting.

## Architettura

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  Client      │────▶│  Proxy       │────▶│  Hook Engine │────▶│  Provider    │
│  (curl/SDK)  │     │  Server      │     │              │     │              │
└─────────────┘     │              │     │  ┌─────────┐ │     │  Anthropic   │
                    │  Express.js  │     │  │Pre-Bash │ │     │  OpenAI      │
                    │  :3000       │     │  └─────────┘ │     │  (Mistral,   │
                    │              │     │  ┌─────────┐ │     │   Gemini,…)  │
                    │  Rate        │────▶│  │Post-Edit│ │     └──────────────┘
                    │  Limiter     │     │  └─────────┘ │
                    └──────────────┘     │  ┌─────────┐ │
                                         │  │ Memory  │ │
                                         │  └─────────┘ │
                                         └──────────────┘
                                               │
                                               ▼
                                         ┌──────────────┐
                                         │  Encrypted   │
                                         │  Logger      │
                                         │  → Vault     │
                                         └──────────────┘
```

## Componenti

### 1. Proxy Server (`src/server.js`)
- Express.js server su porta 3000
- Endpoints compatibili Anthropic (`/v1/messages`) e OpenAI (`/v1/chat/completions`)
- Normalizzazione automatica dei formati di richiesta/risposta
- Health check su `/health`

### 2. Hook Engine (`src/hooks/`)
Pipeline di hook eseguiti in sequenza:

| Hook | Fase | Descrizione |
|------|------|-------------|
| **Pre-Bash** | Prima della chiamata | Esegue script bash prima di inoltrare la richiesta (es. validazione prompt, logging, modifica input) |
| **Post-Edit** | Dopo la risposta | Modifica/analizza la risposta del provider (es. sanitizzazione, formattazione, estrazione dati) |
| **Memory** | Trasversale | Query/aggiornamento memoria semantica (ChromaDB locale) per contesto persistente |

Configurazione hook in `config/hooks.json` — abilita/disabilita per endpoint.

### 3. Rate Limiter (`src/utils/rate-limiter.js`)
- Sliding window counter per IP
- Configurabile per endpoint (default: 60 req/min, 1000 req/ora)
- Header `X-RateLimit-*` nella risposta
- Blocco temporaneo su superamento soglia

### 4. Encrypted Logger (`src/utils/encrypted-logger.js`)
- Scrittura su file configurabile via `LOG_PATH` (env var)
- Crittografia AES-256-GCM dei log sensibili
- Rotazione automatica dei file
- Formattazione JSON strutturata

## Struttura progetto

```
proxy-anthropicopenai-con-safety-hooks/
├── src/
│   ├── server.js              # Entry point Express.js
│   ├── hooks/
│   │   ├── pre-bash.js        # Hook pre-chiamata (bash)
│   │   ├── post-edit.js       # Hook post-risposta (modifica)
│   │   └── memory.js          # Hook memoria semantica
│   └── utils/
│       ├── rate-limiter.js    # Rate limiting sliding window
│       ├── encrypted-logger.js# Logger crittografato AES-256
│       └── normalizer.js      # Normalizzatore formati API
├── tests/
│   └── *.test.js              # Test unitari e integration
├── config/
│   └── hooks.json             # Configurazione hook
├── docs/
│   └── API.md                 # Documentazione API
├── package.json
├── .env.example               # Variabili d'ambiente
└── README.md
```

## Configurazione

Variabili d'ambiente (`.env`):

| Variabile | Descrizione | Default |
|-----------|-------------|---------|
| `PORT` | Porta del proxy | `3000` |
| `ANTHROPIC_API_KEY` | Chiave Anthropic | — |
| `OPENAI_API_KEY` | Chiave OpenAI | — |
| `HOOKS_ENABLED` | Hook abilitati | `true` |
| `RATE_LIMIT_MIN` | Max richieste/min | `60` |
| `RATE_LIMIT_HOUR` | Max richieste/ora | `1000` |
| `LOG_PATH` | Cartella log crittografati | `./logs` |
| `ENCRYPTION_KEY` | Chiave crittografia log | generata automaticamente |

## Quick Start

```bash
# Installazione
npm install

# Configurazione
cp .env.example .env
# Modificare .env con le chiavi API

# Avvio
npm start
```

## Endpoints

| Metodo | Path | Descrizione |
|--------|------|-------------|
| POST | `/v1/messages` | Endpoint Anthropic compatibile |
| POST | `/v1/chat/completions` | Endpoint OpenAI compatibile |
| GET | `/health` | Health check |
| GET | `/hooks/status` | Stato hook attivi |
| GET | `/rate-limit/status` | Stato rate limiter |

## Sicurezza

- Chiavi API mai esposte nei log (masking automatico)
- Crittografia AES-256-GCM per log sensibili
- Rate limiting per prevenire abusi
- Whitelist IP configurabile
- Validazione input su tutti gli endpoint
