// services/vpsKeyVault.js
// Criptografia da chave privada (.pem) da VPS enquanto ela espera o primeiro download.
//
// AES-256-GCM com uma chave derivada (HKDF-SHA256) do segredo VPS_KEY_SECRET do .env.
//   - IV aleatório de 12 bytes por registro.
//   - O contexto (ex.: "vps:12") entra como dado autenticado (AAD): um texto cifrado
//     copiado para a linha de outra VPS não decifra.
//   - Formato guardado: v1:<iv>:<tag>:<texto cifrado>, tudo em base64.
//
// O segredo NUNCA fica no banco. Se ele mudar, as chaves ainda não baixadas deixam de
// poder ser decifradas (o cliente precisaria de ajuda do suporte); por isso não o troque
// enquanto houver chaves pendentes.
const crypto = require('crypto');

const VERSION = 'v1';
const MIN_SECRET_LENGTH = 32;
const HKDF_SALT = 'mozhost-vps-key-salt-v1';
const HKDF_INFO = 'vps-private-key-aes-256-gcm';

function isConfigured() {
  const secret = process.env.VPS_KEY_SECRET;
  return typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH;
}

function deriveKey() {
  if (!isConfigured()) {
    throw new Error(`VPS_KEY_SECRET ausente ou curta (mínimo ${MIN_SECRET_LENGTH} caracteres)`);
  }
  return Buffer.from(crypto.hkdfSync('sha256', process.env.VPS_KEY_SECRET, HKDF_SALT, HKDF_INFO, 32));
}

function encrypt(plaintext, context) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(), iv);
  cipher.setAAD(Buffer.from(String(context), 'utf8'));
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':');
}

/** Lança erro se o texto foi alterado, se o contexto não bate ou se o segredo mudou. */
function decrypt(payload, context) {
  const parts = String(payload || '').split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('Formato de chave inválido');
  const [, iv, tag, encrypted] = parts.map((p, i) => (i === 0 ? p : Buffer.from(p, 'base64')));
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(), iv);
  decipher.setAAD(Buffer.from(String(context), 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

module.exports = { isConfigured, encrypt, decrypt, MIN_SECRET_LENGTH };
