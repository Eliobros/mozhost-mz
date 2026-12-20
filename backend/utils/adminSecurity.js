// utils/adminSecurity.js
// Segurança do acesso de administrador: senha + 2FA (TOTP, RFC 6238) + sessões curtas.
//
// Variáveis de ambiente (backend/.env):
//   ADMIN_PASSWORD      senha do admin. SEM valor padrão: se faltar, o admin fica DESLIGADO.
//   ADMIN_TOTP_SECRET   segredo do Authenticator (base32). Gere com scripts/admin-2fa-setup.js.
//                       Definido => o código de 6 dígitos passa a ser OBRIGATÓRIO.
//                       Vazio    => (transição) só a senha, com aviso no log e na tela.
//   JWT_SECRET          já existente; dele se derivam as chaves das sessões do admin.
//
// Sessões (JWT HS256, chaves derivadas por HKDF de JWT_SECRET + impressão digital da senha e do
// segredo TOTP, por finalidade): trocar ADMIN_PASSWORD ou ADMIN_TOTP_SECRET derruba todas as
// sessões, e um token de uma finalidade nunca vale para outra:
//   challenge  5 min   prova que a senha foi aceita; só serve para enviar o código
//   session    2 h     acesso ao painel /admin
//   stepup     15 min  confirmação para ações destrutivas do painel /vps (preso ao usuário)
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const SESSION_TTL_S = 2 * 60 * 60;
const CHALLENGE_TTL_S = 5 * 60;
const STEP_UP_TTL_S = 15 * 60;
const TOTP_PERIOD_S = 30;
const TOTP_DIGITS = 6;
const TOTP_WINDOW = 1; // aceita o código anterior e o seguinte (relógios um pouco desencontrados)

// ===== Base32 (RFC 4648) =====
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text).replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error('Caractere inválido no segredo base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// ===== TOTP (RFC 6238) / HOTP (RFC 4226) =====
function hotp(key, counter, digits = TOTP_DIGITS) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hash = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hash[hash.length - 1] & 0x0f;
  const bin = ((hash[offset] & 0x7f) << 24) | (hash[offset + 1] << 16) | (hash[offset + 2] << 8) | hash[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

const stepAt = (timeMs) => Math.floor(timeMs / 1000 / TOTP_PERIOD_S);

/** Código TOTP de um instante (usado nos testes e pela verificação). */
function totpCode(secret, timeMs = Date.now(), digits = TOTP_DIGITS) {
  return hotp(base32Decode(secret), stepAt(timeMs), digits);
}

function generateSecret() {
  return base32Encode(crypto.randomBytes(20)); // 160 bits, o tamanho recomendado
}

function otpauthUri(secret, { issuer = 'MozHost', account = 'admin' } = {}) {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_S}`;
}

const safeEqual = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

/** Passo (step) do código se for válido, ou null. Não consome o código. */
function matchTotp(secret, code, nowMs = Date.now()) {
  const given = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const key = base32Decode(secret);
  const current = stepAt(nowMs);
  let matched = null;
  for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step += 1) {
    // Percorre todos os passos (sem sair no primeiro acerto) para não vazar informação pelo tempo.
    if (safeEqual(hotp(key, step), given) && matched === null) matched = step;
  }
  return matched;
}

// Cada código só vale UMA vez (e só para passos novos): um código visto por cima do ombro não se reaproveita.
let lastUsedStep = -1;
function verifyAndConsume(secret, code, nowMs = Date.now()) {
  const step = matchTotp(secret, code, nowMs);
  if (step === null || step <= lastUsedStep) return false;
  lastUsedStep = step;
  return true;
}
function _resetReplayGuard() { lastUsedStep = -1; } // só para testes

// ===== Configuração =====
const adminPassword = () => process.env.ADMIN_PASSWORD || '';
const rawTotpSecret = () => (process.env.ADMIN_TOTP_SECRET || '').replace(/\s+/g, '').toUpperCase();

/** O painel só funciona com ADMIN_PASSWORD definida (não existe senha padrão). */
const isEnabled = () => adminPassword().length > 0;

/** 'off' (sem 2FA), 'on' (2FA obrigatório) ou 'invalid' (segredo com erro: tudo bloqueado). */
function totpState() {
  const secret = rawTotpSecret();
  if (!secret) return 'off';
  try {
    return base32Decode(secret).length >= 10 ? 'on' : 'invalid';
  } catch (_e) {
    return 'invalid';
  }
}

const passwordMatches = (input) => typeof input === 'string' && input.length > 0 && isEnabled() && safeEqual(input, adminPassword());

// ===== Tokens =====
const fingerprint = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16);

function signingKey(purpose) {
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET não configurado');
  const info = `${purpose}|${fingerprint(adminPassword())}|${rawTotpSecret() ? fingerprint(rawTotpSecret()) : 'no2fa'}`;
  return Buffer.from(crypto.hkdfSync('sha256', process.env.JWT_SECRET, 'mozhost-admin-v1', info, 32));
}

function issue(purpose, claims, ttlSeconds) {
  return jwt.sign(claims, signingKey(purpose), { algorithm: 'HS256', expiresIn: ttlSeconds });
}

function verifyToken(purpose, token, scope) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 2048) return null;
  try {
    const payload = jwt.verify(token, signingKey(purpose), { algorithms: ['HS256'] });
    return payload.scope === scope ? payload : null;
  } catch (_e) {
    return null;
  }
}

const issueChallenge = () => issue('challenge', { scope: 'admin-2fa-pending', jti: crypto.randomBytes(12).toString('hex') }, CHALLENGE_TTL_S);
const verifyChallenge = (token) => verifyToken('challenge', token, 'admin-2fa-pending');
const issueSession = ({ mfa }) => issue('session', { scope: 'admin', mfa: !!mfa }, SESSION_TTL_S);
const verifySession = (token) => {
  const payload = verifyToken('session', token, 'admin');
  // Com 2FA ligado, só vale sessão que passou pelo código.
  if (payload && totpState() === 'on' && payload.mfa !== true) return null;
  return payload;
};
const issueStepUp = (userId) => issue('stepup', { scope: 'vps-admin-stepup', uid: Number(userId) }, STEP_UP_TTL_S);
const verifyStepUp = (token, userId) => {
  const payload = verifyToken('stepup', token, 'vps-admin-stepup');
  return !!payload && payload.uid === Number(userId);
};

/**
 * A requisição é de um admin? Aceita a sessão em `Authorization: Bearer`, `x-admin-token` ou no valor
 * herdado (`?password=`, corpo ou `x-admin-password`, que agora também carregam a sessão).
 * A senha pura só vale enquanto o 2FA NÃO estiver configurado (período de transição).
 */
function isAdminRequest(req, legacyValue) {
  if (!isEnabled() || totpState() === 'invalid') return false;
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers?.authorization || '');
  const candidates = [bearer && bearer[1], req.headers?.['x-admin-token'], legacyValue, req.headers?.['x-admin-password']]
    .filter((c) => typeof c === 'string' && c.length > 0);
  if (candidates.some((c) => verifySession(c))) return true;
  if (totpState() === 'off') return candidates.some((c) => passwordMatches(c));
  return false;
}

// ===== Limite de tentativas =====
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const failures = new Map(); // chave (ip) -> { count, first, lockUntil }

function lockStatus(key, nowMs = Date.now()) {
  const entry = failures.get(key);
  if (entry && entry.lockUntil > nowMs) return { locked: true, retryAfterS: Math.ceil((entry.lockUntil - nowMs) / 1000) };
  return { locked: false, retryAfterS: 0 };
}

function recordFailure(key, nowMs = Date.now()) {
  let entry = failures.get(key);
  if (!entry || nowMs - entry.first > FAILURE_WINDOW_MS) entry = { count: 0, first: nowMs, lockUntil: 0 };
  entry.count += 1;
  if (entry.count >= MAX_FAILURES) entry.lockUntil = nowMs + LOCK_MS;
  failures.set(key, entry);
  return lockStatus(key, nowMs);
}

const recordSuccess = (key) => { failures.delete(key); };
function _resetLimits() { failures.clear(); challengeAttempts.clear(); } // só para testes

// Cada desafio (senha aceita) permite poucas tentativas de código: um bot com a senha não testa 1 milhão de códigos.
const challengeAttempts = new Map(); // jti -> tentativas
const MAX_CODE_TRIES_PER_CHALLENGE = 5;
function consumeChallengeTry(jti) {
  const n = (challengeAttempts.get(jti) || 0) + 1;
  challengeAttempts.set(jti, n);
  if (challengeAttempts.size > 1000) challengeAttempts.delete(challengeAttempts.keys().next().value);
  return n <= MAX_CODE_TRIES_PER_CHALLENGE;
}

/** Resumo para o log na inicialização. */
function describeStatus() {
  if (!isEnabled()) return { level: 'error', text: '⛔ Admin DESATIVADO: ADMIN_PASSWORD não está definida no .env' };
  const state = totpState();
  if (state === 'invalid') return { level: 'error', text: '⛔ Admin BLOQUEADO: ADMIN_TOTP_SECRET inválido (base32 com 16+ caracteres). Regere com scripts/admin-2fa-setup.js' };
  if (state === 'off') return { level: 'warn', text: '⚠ Admin sem 2FA: só a senha protege o painel. Rode scripts/admin-2fa-setup.js e defina ADMIN_TOTP_SECRET' };
  return { level: 'info', text: '🔐 Admin com 2FA (Authenticator) ativo' };
}

module.exports = {
  SESSION_TTL_S, CHALLENGE_TTL_S, STEP_UP_TTL_S,
  base32Encode, base32Decode, generateSecret, otpauthUri, totpCode, matchTotp, verifyAndConsume,
  isEnabled, totpState, passwordMatches, rawTotpSecret,
  issueChallenge, verifyChallenge, issueSession, verifySession, issueStepUp, verifyStepUp,
  isAdminRequest, lockStatus, recordFailure, recordSuccess, consumeChallengeTry, describeStatus,
  _resetReplayGuard, _resetLimits
};
