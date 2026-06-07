/**
 * Hook Pre-Bash — Esegue script bash prima di inoltrare la richiesta
 * Validazione prompt, logging, modifica input
 */

const { execFile } = require('child_process');
const path = require('path');

const SCRIPTS_DIR = path.join(__dirname, '../../scripts/hooks');

/**
 * Esegue uno script pre-bash autorizzato
 * @param {string} scriptName - Nome dello script (deve essere in allowed_scripts)
 * @param {Object} context - Contesto della richiesta
 * @param {Object} config - Configurazione hook da hooks.json
 * @param {Object} logger - Logger instance
 * @returns {Promise<Object>} Risultato dell'esecuzione
 */
async function executePreBash(scriptName, context, config, logger) {
  const hookConfig = config?.hooks?.['pre-bash'] || {};

  if (!hookConfig.enabled) {
    return { skipped: true, reason: 'hook disabled' };
  }

  if (!hookConfig.allowed_scripts?.includes(scriptName)) {
    logger.warn('Pre-Bash script non autorizzato', { script: scriptName });
    return { skipped: true, reason: 'script not authorized' };
  }

  const scriptPath = path.join(SCRIPTS_DIR, `${scriptName}.sh`);

  // Verifica esistenza script
  const fs = require('fs');
  if (!fs.existsSync(scriptPath)) {
    logger.debug('Pre-Bash script non trovato, skip', { script: scriptName });
    return { skipped: true, reason: 'script not found' };
  }

  const timeout = hookConfig.timeout_ms || 10000;

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      logger.warn('Pre-Bash timeout', { script: scriptName, timeout_ms: timeout });
      if (hookConfig.on_error === 'abort') {
        resolve({ error: true, message: `Pre-Bash timeout: ${scriptName}` });
      } else {
        resolve({ skipped: true, reason: 'timeout', on_error: hookConfig.on_error });
      }
    }, timeout);

    execFile(scriptPath, [], {
      timeout,
      env: {
        ...process.env,
        PROMPT: context.prompt || '',
        MODEL: context.model || '',
        MAX_TOKENS: String(context.max_tokens || 1024),
        REQUEST_JSON: JSON.stringify(context.request || {}),
        CLIENT_IP: context.clientIp || ''
      }
    }, (error, stdout, stderr) => {
      clearTimeout(timer);

      if (error) {
        logger.error('Pre-Bash errore esecuzione', {
          script: scriptName,
          exitCode: error.code,
          stderr: stderr?.slice(0, 500)
        });

        if (hookConfig.on_error === 'abort') {
          resolve({ error: true, message: `Pre-Bash failed: ${scriptName}`, stderr: stderr?.slice(0, 200) });
        } else {
          resolve({ skipped: true, reason: 'execution_error', stderr: stderr?.slice(0, 200) });
        }
        return;
      }

      logger.debug('Pre-Bash eseguito', { script: scriptName, stdout: stdout?.slice(0, 200) });

      // Se lo script ha modificato la richiesta, parse il JSON di output
      let modifiedRequest = context.request;
      if (stdout?.trim()) {
        try {
          modifiedRequest = JSON.parse(stdout.trim());
        } catch {
          // stdout non è JSON, ignorato
        }
      }

      resolve({
        success: true,
        modifiedRequest,
        stdout: stdout?.trim()
      });
    });
  });
}

/**
 * Pipeline pre-bash completa — esegue tutti gli script autorizzati in ordine
 * @param {Object} context
 * @param {Object} config
 * @param {Object} logger
 * @returns {Promise<Object>}
 */
async function runPreBashPipeline(context, config, logger) {
  const hookConfig = config?.hooks?.['pre-bash'] || {};
  const scripts = hookConfig.allowed_scripts || [];

  let modifiedRequest = { ...context.request };

  for (const script of scripts) {
    const result = await executePreBash(script, {
      ...context,
      request: modifiedRequest
    }, config, logger);

    if (result.error) {
      return { error: true, message: result.message, modifiedRequest };
    }

    if (result.modifiedRequest) {
      modifiedRequest = result.modifiedRequest;
    }
  }

  return { success: true, modifiedRequest };
}

module.exports = { executePreBash, runPreBashPipeline };
