// utils/userTotp.js
// 2FA (TOTP, RFC 6238) dos utilizadores comuns — activado no perfil do app.
// Reutiliza as primitivas já validadas do admin (base32/HOTP/janela ±1) e acrescenta
// anti-replay por utilizador: cada código (step de 30 s) só é aceite uma vez
// (users.totp_last_step, actualizado com UPDATE condicional).
//
// Colunas (models/database.js): totp_secret, totp_enabled, totp_last_step.
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const database = require('../models/database');
const adminSecurity = require('./adminSecurity');

const CHALLENGE_TTL_S = 5 * 60;

async function getState(userId) {
  const rows = await database.query(
    'SELECT totp_secret, totp_enabled FROM users WHERE id = ?',
    [userId]
  );
  if (!rows.length) return null;
  return {
    secret: rows[0].totp_secret || null,
    enabled: Number(rows[0].totp_enabled) === 1,
  };
}

/** Gera um segredo novo (pendente) para o utilizador configurar no Authenticator. */
async function startSetup(userId) {
  const state = await getState(userId);
  if (!state) return null;
  if (state.enabled) return { conflict: true };
  const secret = adminSecurity.generateSecret();
  await database.query(
    'UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = -1 WHERE id = ?',
    [secret, userId]
  );
  return { secret };
}

/** Verifica o código e consome o step (o mesmo código nunca passa duas vezes). */
async function consumeCode(userId, code) {
  const rows = await database.query(
    'SELECT totp_secret, totp_last_step FROM users WHERE id = ?',
    [userId]
  );
  if (!rows.length || !rows[0].totp_secret) return false;
  const step = adminSecurity.matchTotp(rows[0].totp_secret, code);
  if (step === null || step <= Number(rows[0].totp_last_step)) return false;
  const upd = await database.query(
    'UPDATE users SET totp_last_step = ? WHERE id = ? AND totp_last_step < ?',
    [step, userId, step]
  );
  return !!(upd && upd.affectedRows);
}

async function enable(userId, code) {
  if (!(await consumeCode(userId, code))) return false;
  await database.query('UPDATE users SET totp_enabled = 1 WHERE id = ?', [userId]);
  return true;
}

/** Desactiva com o código actual OU com a senha da conta (recuperação se perder o Authenticator). */
async function disable(userId, { code, password } = {}) {
  const state = await getState(userId);
  if (!state || !state.enabled) return { ok: false, reason: 'not-enabled' };
  let authorized = false;
  if (code && (await consumeCode(userId, code))) authorized = true;
  if (!authorized && password) {
    const rows = await database.query('SELECT password_hash FROM users WHERE id = ?', [userId]);
    if (rows.length && rows[0].password_hash) {
      authorized = await bcrypt.compare(String(password), rows[0].password_hash);
    }
  }
  if (!authorized) return { ok: false, reason: 'bad-proof' };
  await database.query(
    'UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_last_step = -1 WHERE id = ?',
    [userId]
  );
  return { ok: true };
}

// ===== Challenge de login (senha aceite, falta o código) =====
function signChallenge(user) {
  const crypto = require('crypto');
  return jwt.sign(
    { userId: user.id, scope: 'user-2fa', jti: crypto.randomBytes(8).toString('hex') },
    process.env.JWT_SECRET,
    { expiresIn: CHALLENGE_TTL_S }
  );
}

function verifyChallenge(token) {
  if (typeof token !== 'string' || !token) return null;
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    return payload.scope === 'user-2fa' ? payload : null;
  } catch (_e) {
    return null;
  }
}

/** Token + payload do utilizador exactamente como o POST /login devolve. */
function issueLogin(user) {
  const token = jwt.sign(
    { userId: user.id, username: user.username, email: user.email, plan: user.plan },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
  return {
    token,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      plan: user.plan,
      maxContainers: user.max_containers,
      maxRamMb: user.max_ram_mb,
      maxStorageMb: user.max_storage_mb,
      freeTrialEnds: user.free_trial_ends,
      createdAt: user.created_at,
      oauthProvider: user.oauth_provider || null,
      profileCompleted: user.profile_completed !== undefined ? !!user.profile_completed : true,
    },
  };
}

module.exports = {
  CHALLENGE_TTL_S,
  getState,
  startSetup,
  consumeCode,
  enable,
  disable,
  signChallenge,
  verifyChallenge,
  issueLogin,
};
