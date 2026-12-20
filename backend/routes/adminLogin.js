// routes/adminLogin.js
// Login do painel /admin em dois passos (montado em /api/admin, antes das demais rotas de admin).
//   POST /login       { password }          -> { twoFactorRequired, challenge }   (com 2FA)
//                                             { token, twoFactorConfigured:false } (sem 2FA: transição)
//   POST /login/2fa   { challenge, code }   -> { token }
// O "token" é a sessão do admin (2 h) e substitui a senha nas demais chamadas, no cabeçalho
// `Authorization: Bearer <token>`. A senha nunca mais precisa viajar na URL.
const express = require('express');
const adminSecurity = require('../utils/adminSecurity');

const router = express.Router();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FAIL_DELAY_MS = process.env.NODE_ENV === 'test' ? 0 : 400; // atrasa levemente cada erro

const status = adminSecurity.describeStatus();
console[status.level === 'info' ? 'log' : status.level === 'warn' ? 'warn' : 'error'](`[ADMIN] ${status.text}`);

function guard(req, res) {
  if (!adminSecurity.isEnabled()) {
    res.status(503).json({ error: 'O acesso de administrador está desativado: defina ADMIN_PASSWORD no servidor.' });
    return false;
  }
  if (adminSecurity.totpState() === 'invalid') {
    res.status(503).json({ error: 'ADMIN_TOTP_SECRET inválido no servidor. Gere um novo com scripts/admin-2fa-setup.js.' });
    return false;
  }
  const lock = adminSecurity.lockStatus(req.ip);
  if (lock.locked) {
    res.set('Retry-After', String(lock.retryAfterS));
    res.status(429).json({ error: `Muitas tentativas. Tente de novo em ${Math.ceil(lock.retryAfterS / 60)} minuto(s).`, retryAfter: lock.retryAfterS });
    return false;
  }
  return true;
}

async function fail(req, res, message) {
  const lock = adminSecurity.recordFailure(req.ip);
  console.warn(`[ADMIN] tentativa de login inválida (${req.ip})${lock.locked ? ' — IP bloqueado por 15 min' : ''}`);
  await sleep(FAIL_DELAY_MS);
  if (lock.locked) {
    res.set('Retry-After', String(lock.retryAfterS));
    return res.status(429).json({ error: 'Muitas tentativas. Tente de novo em 15 minutos.', retryAfter: lock.retryAfterS });
  }
  return res.status(401).json({ error: message });
}

router.post('/login', async (req, res) => {
  try {
    if (!guard(req, res)) return;
    const password = req.body?.password;
    if (!adminSecurity.passwordMatches(password)) return await fail(req, res, 'Senha inválida');

    if (adminSecurity.totpState() === 'on') {
      return res.json({
        success: true,
        twoFactorRequired: true,
        challenge: adminSecurity.issueChallenge(),
        expiresIn: adminSecurity.CHALLENGE_TTL_S
      });
    }
    // Sem 2FA configurado (transição): entra só com a senha, mas avisa.
    adminSecurity.recordSuccess(req.ip);
    console.warn(`[ADMIN] login SEM 2FA (${req.ip}). Configure ADMIN_TOTP_SECRET.`);
    return res.json({
      success: true,
      twoFactorRequired: false,
      twoFactorConfigured: false,
      warning: 'O 2FA não está configurado: só a senha protege este painel.',
      token: adminSecurity.issueSession({ mfa: false }),
      expiresIn: adminSecurity.SESSION_TTL_S
    });
  } catch (error) {
    console.error('[ADMIN] erro no login:', error.message);
    return res.status(500).json({ error: 'Erro no login de administrador' });
  }
});

router.post('/login/2fa', async (req, res) => {
  try {
    if (!guard(req, res)) return;
    if (adminSecurity.totpState() !== 'on') return res.status(409).json({ error: 'O 2FA não está configurado.' });

    const challenge = adminSecurity.verifyChallenge(req.body?.challenge);
    if (!challenge) return res.status(401).json({ error: 'A confirmação expirou. Entre de novo com a senha.', expired: true });
    if (!adminSecurity.consumeChallengeTry(challenge.jti)) {
      return res.status(401).json({ error: 'Muitos códigos errados. Entre de novo com a senha.', expired: true });
    }

    if (!adminSecurity.verifyAndConsume(adminSecurity.rawTotpSecret(), req.body?.code)) {
      return await fail(req, res, 'Código inválido ou já usado. Aguarde o próximo código do Authenticator.');
    }
    adminSecurity.recordSuccess(req.ip);
    console.log(`[ADMIN] login com 2FA (${req.ip})`);
    return res.json({ success: true, token: adminSecurity.issueSession({ mfa: true }), expiresIn: adminSecurity.SESSION_TTL_S });
  } catch (error) {
    console.error('[ADMIN] erro no login 2FA:', error.message);
    return res.status(500).json({ error: 'Erro no login de administrador' });
  }
});

module.exports = router;
