/**
 * Encrypted Logger — AES-256-GCM log rotation
 * Formattazione JSON strutturata, rotazione automatica
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class EncryptedLogger {
  /**
   * @param {Object} options
   * @param {string} options.encryptionKey - Chiave AES-256 (32 byte hex o Buffer)
   * @param {string} options.logDir - Directory log (default: ./logs)
   * @param {number} options.maxFileSize - Dimensione max file log in bytes (default 10MB)
   * @param {number} options.maxFiles - File di log da mantenere (default 5)
   */
  constructor(options = {}) {
    const keyHex = options.encryptionKey || process.env.ENCRYPTION_KEY || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    this.key = Buffer.from(keyHex.slice(0, 64), 'hex');
    if (this.key.length !== 32) {
      throw new Error('ENCRYPTION_KEY deve essere una chiave hex di 32 byte (64 char)');
    }

    this.logDir = options.logDir || process.env.LOG_PATH || './logs';
    this.maxFileSize = options.maxFileSize || 10 * 1024 * 1024; // 10MB
    this.maxFiles = options.maxFiles || 5;
    this.currentFile = null;
    this.currentLogPath = null;

    this._init();
  }

  /**
   * Inizializza la directory e il file di log corrente
   */
  _init() {
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
    } catch (err) {
      // Directory non creabile (es. permessi), log in memoria solo
      console.error(`[EncryptedLogger] Impossibile creare directory ${this.logDir}: ${err.message}`);
      this.logDir = null;
      return;
    }

    const today = new Date().toISOString().slice(0, 10);
    this.currentLogPath = path.join(this.logDir, `proxy-${today}.log.enc`);
    this._rotateIfNeeded();
  }

  /**
   * Ruota il file se supera la dimensione massima
   */
  _rotateIfNeeded() {
    if (!this.currentLogPath || !fs.existsSync(this.currentLogPath)) {
      return;
    }

    const stats = fs.statSync(this.currentLogPath);
    if (stats.size < this.maxFileSize) {
      return;
    }

    this._rotateFiles();
  }

  /**
   * Ruota i file di log (scambia i nomi mantenendo il più recente)
   */
  _rotateFiles() {
    // Sposta i file esistenti
    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const oldPath = path.join(this.logDir, `proxy-rotated-${i}.log.enc`);
      const newPath = path.join(this.logDir, `proxy-rotated-${i + 1}.log.enc`);
      if (fs.existsSync(oldPath)) {
        fs.renameSync(oldPath, newPath);
      }
    }

    // Sposta il file corrente in rotato-1
    if (fs.existsSync(this.currentLogPath)) {
      fs.renameSync(this.currentLogPath, path.join(this.logDir, 'proxy-rotated-1.log.enc'));
    }

    // Nuovo file per oggi
    const today = new Date().toISOString().slice(0, 10);
    this.currentLogPath = path.join(this.logDir, `proxy-${today}.log.enc`);
  }

  /**
   * Crittografa un payload con AES-256-GCM
   * @param {string} plaintext
   * @returns {string} Base64(iv + ciphertext + tag)
   */
  encrypt(plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);

    let encrypted = cipher.update(plaintext, 'utf8', 'base64');
    encrypted += cipher.final('base64');
    const tag = cipher.getAuthTag();

    return Buffer.concat([iv, tag, Buffer.from(encrypted, 'base64')]).toString('base64');
  }

  /**
   * Decrittografa un payload AES-256-GCM
   * @param {string} encryptedBase64
   * @returns {string} Plaintext
   */
  decrypt(encryptedBase64) {
    const data = Buffer.from(encryptedBase64, 'base64');
    const iv = data.slice(0, 12);
    const tag = data.slice(12, 28);
    const ciphertext = data.slice(28);

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);

    let decrypted = decipher.update(ciphertext, 'base64', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  }

  /**
   * Crea un log entry strutturato
   * @param {string} level - INFO, WARN, ERROR, DEBUG
   * @param {string} message - Messaggio
   * @param {Object} meta - Metadati aggiuntivi
   * @returns {string} JSON string crittografato
   */
  _createEntry(level, message, meta = {}) {
    const entry = {
      ts: new Date().toISOString(),
      level,
      message,
      ...meta
    };
    return JSON.stringify(entry);
  }

  /**
   * Scrive un log entry
   * @param {string} level
   * @param {string} message
   * @param {Object} meta
   */
  log(level, message, meta = {}) {
    const plaintext = this._createEntry(level, message, meta);
    const encrypted = this.encrypt(plaintext);

    const line = `${encrypted}\n`;

    if (!this.logDir) {
      // Directory non disponibile, log su stderr
      console.error(`[${level}] ${plaintext}`);
      return;
    }

    try {
      this._rotateIfNeeded();

      fs.appendFileSync(this.currentLogPath, line, 'utf8');
    } catch (err) {
      console.error(`[EncryptedLogger] Errore scrittura: ${err.message}`);
    }
  }

  /**
   * Alias per i livelli comuni
   */
  info(message, meta) { this.log('INFO', message, meta); }
  warn(message, meta) { this.log('WARN', message, meta); }
  error(message, meta) { this.log('ERROR', message, meta); }
  debug(message, meta) { this.log('DEBUG', message, meta); }

  /**
   * Legge e decrittografa un file di log
   * @param {string} filePath
   * @returns {Array<Object>} Array di entry decrittografate
   */
  readLogFile(filePath) {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.trim().split('\n').filter(l => l.trim());
    return lines.map(line => {
      try {
        return JSON.parse(this.decrypt(line.trim()));
      } catch {
        return { _error: 'decryption_failed', raw: line.slice(0, 80) };
      }
    });
  }

  /**
   * Lista i file di log disponibili
   * @returns {string[]} Array di path
   */
  listLogFiles() {
    if (!this.logDir || !fs.existsSync(this.logDir)) return [];
    return fs.readdirSync(this.logDir)
      .filter(f => f.endsWith('.log.enc'))
      .map(f => path.join(this.logDir, f));
  }
}

module.exports = EncryptedLogger;
