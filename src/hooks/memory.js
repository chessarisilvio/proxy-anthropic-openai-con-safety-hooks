/**
 * Hook Memory — Query/aggiornamento memoria semantica via ChromaDB
 * Contesto persistente tra le sessioni
 */

const https = require('https');
const http = require('http');

/**
 * Wrapper per richieste HTTP a ChromaDB
 */
class ChromaClient {
  constructor(baseUrl, collection) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.collection = collection || 'rag_memories';
  }

  _request(method, path, body) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, this.baseUrl);
      const client = url.protocol === 'https:' ? https : http;

      const options = {
        method,
        headers: { 'Content-Type': 'application/json' }
      };

      const req = client.request(url, options, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, body: data });
          }
        });
      });

      req.on('error', reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    });
  }

  /**
   * Query la collection con testo
   * @param {string} queryText - Testo da cercare
   * @param {number} maxResults - Max risultati (default 5)
   * @returns {Promise<Object>}
   */
  async query(queryText, maxResults = 5) {
    return this._request('POST', `/api/v1/collections/${this.collection}/query`, {
      query_texts: [queryText],
      n_results: maxResults
    });
  }

  /**
   * Aggiunge un documento alla collection
   * @param {string} text - Testo da memorizzare
   * @param {Object} metadata - Metadati
   * @returns {Promise<Object>}
   */
  async add(text, metadata = {}) {
    return this._request('POST', `/api/v1/collections/${this.collection}/add`, {
      ids: [`mem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`],
      documents: [text],
      metadatas: [metadata]
    });
  }

  /**
   * Aggiorna un documento esistente
   * @param {string} id - ID del documento
   * @param {string} text - Nuovo testo
   * @param {Object} metadata - Nuovi metadati
   * @returns {Promise<Object>}
   */
  async update(id, text, metadata = {}) {
    return this._request('POST', `/api/v1/collections/${this.collection}/update`, {
      ids: [id],
      documents: [text],
      metadatas: [metadata]
    });
  }

  /**
   * Ottiene i metadati della collection
   * @returns {Promise<Object>}
   */
  async getInfo() {
    return this._request('GET', `/api/v1/collections/${this.collection}`);
  }
}

/**
 * Esegue l'hook memory
 * @param {Object} context - Contesto della richiesta/risposta
 * @param {Object} config - Configurazione hook
 * @param {Object} logger - Logger instance
 * @returns {Promise<Object>}
 */
async function executeMemory(context, config, logger) {
  const hookConfig = config?.hooks?.['memory'] || {};

  if (!hookConfig.enabled) {
    return { skipped: true, reason: 'hook disabled' };
  }

  const dbUrl = hookConfig.chroma_db_url || process.env.HOOK_MEMORY_URL || 'http://localhost:8100';
  const collection = hookConfig.collection || process.env.HOOK_MEMORY_COLLECTION || 'rag_memories';

  const client = new ChromaClient(dbUrl, collection);

  // 1. Query contesto rilevante dalla memoria
  const queryText = context.prompt?.slice(0, 500) || '';
  let relevantContext = [];

  try {
    const queryResult = await client.query(queryText, 3);
    if (queryResult.status === 200 && queryResult.body?.ids?.[0]) {
      const docs = queryResult.body.documents[0] || [];
      const mets = queryResult.body.metadatas?.[0] || [];
      relevantContext = docs.map((doc, i) => ({
        document: doc,
        metadata: mets[i] || {}
      }));
    }
  } catch (err) {
    logger.debug('Memory query fallita (ChromaDB non disponibile)', { error: err.message });
  }

  // 2. Memorizza la richiesta corrente (solo se non vuota)
  if (queryText.length > 20) {
    try {
      await client.add(queryText, {
        type: 'request',
        model: context.model || '',
        timestamp: new Date().toISOString(),
        clientIp: context.clientIp || ''
      });
    } catch (err) {
      logger.debug('Memory add fallita', { error: err.message });
    }
  }

  return {
    success: true,
    relevantContext,
    contextLength: relevantContext.length
  };
}

/**
 * Pipeline memory completa
 * @param {Object} context
 * @param {Object} config
 * @param {Object} logger
 * @returns {Promise<Object>}
 */
async function runMemoryPipeline(context, config, logger) {
  return executeMemory(context, config, logger);
}

module.exports = { executeMemory, runMemoryPipeline, ChromaClient };
