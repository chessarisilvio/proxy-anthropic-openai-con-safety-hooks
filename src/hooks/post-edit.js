/**
 * Hook Post-Edit — Modifica/analizza la risposta del provider
 * Sanitizzazione, formattazione, estrazione dati
 */

const { execFile } = require('child_process');
const path = require('path');

const SCRIPTS_DIR = path.join(__dirname, '../../scripts/hooks');

/**
 * Esegue uno script post-edit autorizzato
 * @param {string} scriptName - Nome dello script
 * @param {Object} context - Contesto della risposta
 * @param {Object} config - Configurazione hook
 * @param {Object} logger - Logger instance
 * @returns {Promise<Object>}
 */
async function executePostEdit(scriptName, context, config, logger) {
  const hookConfig = config?.hooks?.['post-edit'] || {};

  if (!hookConfig.enabled) {
    return { skipped: true, reason: 'hook disabled' };
  }

  if (!hookConfig.allowed_scripts?.includes(scriptName)) {
    logger.warn('Post-Edit script non autorizzato', { script: scriptName });
    return { skipped: true, reason: 'script not authorized' };
  }

  const scriptPath = path.join(SCRIPTS_DIR, `${scriptName}.sh`);
  const fs = require('fs');

  if (!fs.existsSync(scriptPath)) {
    logger.debug('Post-Edit script non trovato, skip', { script: scriptName });
    return { skipped: true, reason: 'script not found' };
  }

  const timeout = hookConfig.timeout_ms || 15000;

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      logger.warn('Post-Edit timeout', { script: scriptName, timeout_ms: timeout });
      if (hookConfig.on_error === 'abort') {
        resolve({ error: true, message: `Post-Edit timeout: ${scriptName}` });
      } else {
        resolve({ skipped: true, reason: 'timeout' });
      }
    }, timeout);

    execFile(scriptPath, [], {
      timeout,
      env: {
        ...process.env,
        RESPONSE_JSON: JSON.stringify(context.response || {}),
        MODEL: context.model || '',
        PROMPT: context.prompt || '',
        CLIENT_IP: context.clientIp || ''
      }
    }, (error, stdout, stderr) => {
      clearTimeout(timer);

      if (error) {
        logger.error('Post-Edit errore esecuzione', {
          script: scriptName,
          exitCode: error.code,
          stderr: stderr?.slice(0, 500)
        });

        if (hookConfig.on_error === 'abort') {
          resolve({ error: true, message: `Post-Edit failed: ${scriptName}` });
        } else {
          resolve({ skipped: true, reason: 'execution_error' });
        }
        return;
      }

      logger.debug('Post-Edit eseguito', { script: scriptName });

      let modifiedResponse = context.response;
      if (stdout?.trim()) {
        try {
          modifiedResponse = JSON.parse(stdout.trim());
        } catch {
          // stdout non è JSON, ignorato
        }
      }

      resolve({
        success: true,
        modifiedResponse,
        stdout: stdout?.trim()
      });
    });
  });
}

/**
 * Sanitizzazione base della risposta (senza script esterno)
 * Rimuove contenuti potenzialmente problematici
 * @param {Object} response
 * @returns {Object}
 */
function sanitizeResponse(response) {
  if (!response?.content) return response;

  const sanitized = { ...response };
  if (Array.isArray(sanitized.content)) {
    sanitized.content = sanitized.content.map(block => {
      if (block.type === 'text' && block.text) {
        // Rimuove sequenze di controllo non stampabili
        block.text = block.text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
      }
      return block;
    });
  }

  return sanitized;
}

/**
 * Pipeline post-edit completa
 * @param {Object} context
 * @param {Object} config
 * @param {Object} logger
 * @returns {Promise<Object>}
 */
async function runPostEditPipeline(context, config, logger) {
  const hookConfig = config?.hooks?.['post-edit'] || {};
  const scripts = hookConfig.allowed_scripts || [];

  let modifiedResponse = { ...context.response };

  // Prima sanitizzazione base
  modifiedResponse = sanitizeResponse(modifiedResponse);

  // Poi esegue gli script autorizzati
  for (const script of scripts) {
    const result = await executePostEdit(script, {
      ...context,
      response: modifiedResponse
    }, config, logger);

    if (result.error) {
      return { error: true, message: result.message, response: modifiedResponse };
    }

    if (result.modifiedResponse) {
      modifiedResponse = result.modifiedResponse;
    }
  }

  return { success: true, modifiedResponse };
}

module.exports = { executePostEdit, runPostEditPipeline, sanitizeResponse };
