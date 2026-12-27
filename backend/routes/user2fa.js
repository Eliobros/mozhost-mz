// routes/user2fa.js
// 2FA (TOTP) dos utilizadores — montado em /api/auth ao lado de routes/auth.js.
//   GET  /2fa/status   (auth)  -> { enabled }
//   POST /2fa/setup    (auth)  -> { secret, otpauthUri, qrDataUrl } (QR pronto para o app mostrar)
//   POST /2fa/enable   (auth)  -> { enabled: true }   { code }
//   POST /2fa/disable  (auth)  -> { enabled: false }  { code } ou { password }
//   POST /2fa/verify   (auth)  -> { verified: true }  { code }  (gate ao abrir o app com sessão salva)
//   POST /login/2fa            -> { token, user }     { challenge, code }
const express = require('express');
const authMiddleware = require('../middleware/auth');
const database = require('../models/database');
const userTotp = require('../utils/userTotp');
const adminSecurity = require('../utils/adminSecurity');
const { qrPngDataUrl } = require('../utils/qrImage');

const router = express.Router();

router.get('/2fa/status', authMiddleware, async (req, res) => {
  try {
    const state = await userTotp.getState(req.user.userId);
    if (!state) return res.status(404).json({ error: 'User not found' });
    return res.json({ enabled: state.enabled });
  } catch (error) {
    console.error('[2FA] status error:', error.message);
    return res.status(500).json({ error: 'Failed to load 2FA status' });
  }
});

router.post('/2fa/setup', authMiddleware, async (req, res) => {
  try {
    const result = await userTotp.startSetup(req.user.userId);
    if (!result) return res.status(404).json({ error: 'User not found' });
    if (result.conflict) {
      return res.status(409).json({ error: 'O 2FA já está ativo. Desactive-o antes de reconfigurar.' });
    }
    const account = req.user.email || req.user.username || 'utilizador';
    const otpauthUri = adminSecurity.otpauthUri(result.secret, { issuer: 'MozHost', account });
    let qrDataUrl = null;
    try {
      qrDataUrl = qrPngDataUrl(otpauthUri);
    } catch (_e) {
      // Sem QR, o app continua com o código de configuração para copiar.
    }
    return res.json({ secret: result.secret, otpauthUri, qrDataUrl });
  } catch (error) {
    console.error('[2FA] setup error:', error.message);
    return res.status(500).json({ error: 'Failed to start 2FA setup' });
  }
});

router.post('/2fa/enable', authMiddleware, async (req, res) => {
  try {
    const ok = await userTotp.enable(req.user.userId, req.body?.code);
    if (!ok) return res.status(401).json({ error: 'Código inválido. Confira o Authenticator e tente de novo.' });
    return res.json({ enabled: true });
  } catch (error) {
    console.error('[2FA] enable error:', error.message);
    return res.status(500).json({ error: 'Failed to enable 2FA' });
  }
});

router.post('/2fa/disable', authMiddleware, async (req, res) => {
  try {
    const result = await userTotp.disable(req.user.userId, {
      code: req.body?.code,
      password: req.body?.password,
    });
    if (!result.ok) {
      if (result.reason === 'not-enabled') return res.status(409).json({ error: 'O 2FA não está ativo.' });
      return res.status(401).json({ error: 'Confirmação inválida. Use o código actual ou a senha da conta.' });
    }
    return res.json({ enabled: false });
  } catch (error) {
    console.error('[2FA] disable error:', error.message);
    return res.status(500).json({ error: 'Failed to disable 2FA' });
  }
});

// Gate do app ao reabrir com a sessão salva: prova de posse do Authenticator.
router.post('/2fa/verify', authMiddleware, async (req, res) => {
  try {
    const state = await userTotp.getState(req.user.userId);
    if (!state) return res.status(404).json({ error: 'User not found' });
    if (!state.enabled) return res.status(409).json({ error: 'O 2FA não está ativo.' });
    const ok = await userTotp.consumeCode(req.user.userId, req.body?.code);
    if (!ok) return res.status(401).json({ error: 'Código inválido ou já usado. Aguarde o próximo código.' });
    return res.json({ verified: true });
  } catch (error) {
    console.error('[2FA] verify error:', error.message);
    return res.status(500).json({ error: 'Failed to verify 2FA code' });
  }
});

// Passo 2 do login (o passo 1, com a senha, está em routes/auth.js POST /login).
router.post('/login/2fa', async (req, res) => {
  try {
    const payload = userTotp.verifyChallenge(req.body?.challenge);
    if (!payload) {
      return res.status(401).json({ error: 'A confirmação expirou. Entre de novo com a senha.', expired: true });
    }
    if (!adminSecurity.consumeChallengeTry(payload.jti)) {
      return res.status(401).json({ error: 'Muitos códigos errados. Entre de novo com a senha.', expired: true });
    }
    const users = await database.query(
      'SELECT * FROM users WHERE id = ? AND is_active = true',
      [payload.userId]
    );
    if (!users.length) return res.status(401).json({ error: 'Invalid credentials' });
    const user = users[0];
    if (Number(user.totp_enabled) !== 1 || !user.totp_secret) {
      return res.status(409).json({ error: 'O 2FA não está ativo nesta conta.' });
    }
    const ok = await userTotp.consumeCode(user.id, req.body?.code);
    if (!ok) return res.status(401).json({ error: 'Código inválido ou já usado. Aguarde o próximo código.' });

    await database.query('UPDATE users SET updated_at = NOW() WHERE id = ?', [user.id]);
    const { token, user: publicUser } = userTotp.issueLogin(user);
    return res.json({ message: 'Login successful', user: publicUser, token });
  } catch (error) {
    console.error('[2FA] login error:', error.message);
    return res.status(500).json({ error: 'Login failed', message: 'Internal server error' });
  }
});

module.exports = router;
