// routes/auth.js
const express = require('express');
const adminSecurity = require('../utils/adminSecurity');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { body, validationResult } = require('express-validator');
const database = require('../models/database');
const authMiddleware = require('../middleware/auth');
const passport = require('../utils/passport');
const userTotp = require('../utils/userTotp');

const router = express.Router();
const { sendEmail, sendWelcomeEmail, generateCode } = require('../utils/email');

// Verificação por WhatsApp/SMS está temporariamente indisponível (problemas no
// número que recebe os códigos). Toda verificação cai para EMAIL — os canais
// continuam no código para reativação futura via env WHATSAPP_SMS_ENABLED=true.
const PHONE_VERIFICATION_ENABLED = process.env.WHATSAPP_SMS_ENABLED === 'true';
const { sendVerificationCode, checkWhatsAppConnection } = require('../utils/whatsapp');
const { sendSMS, formatSMSVerificationMessage } = require('../utils/sms');

// Registro de usuário
router.post('/register', [
  body('username')
    .isLength({ min: 3, max: 50 })
    .matches(/^[a-zA-Z0-9_-]+$/)
    .withMessage('Username must be 3-50 characters and contain only letters, numbers, _ or -'),
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Valid email is required'),
  body('password')
    .isLength({ min: 6 })
    .withMessage('Password must be at least 6 characters'),
  body('phone')
    .optional()
    .isLength({ min: 8, max: 15 })
    .matches(/^[0-9]+$/)
    .withMessage('Phone number must contain only numbers (8-15 digits)'),
  body('countryCode')
    .optional()
    .isLength({ min: 1, max: 5 })
    .withMessage('Valid country code is required'),
  body('preferredVerificationMethod')
    .optional()
    .isIn(['email', 'whatsapp', 'sms'])
    .withMessage('Verification method must be email, whatsapp or sms')
], async (req, res) => {
  try {
    // Validar input
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        error: 'Validation failed',
        details: errors.array()
      });
    }

    const { username, email, password, phone, countryCode } = req.body;
    // WhatsApp/SMS indisponíveis: sempre verifica por email.
    const preferredVerificationMethod = 'email';

    // Verificar se usuário já existe
    const existingUser = await database.query(
  'SELECT id, username, email, email_verified, whatsapp_verified, sms_verified, preferred_verification_method FROM users WHERE username = ? OR email = ?',
  [username, email]
);

if (existingUser.length > 0) {
  const user = existingUser[0];
  const isVerified = user.email_verified || user.whatsapp_verified || user.sms_verified;

  // Cadastro começou mas não concluiu (aba fechada, navegador reiniciou,
  // app atualizou etc.): o email pode bater e o username vir duplicado, ou o
  // email/username coincide com essa conta pendente. Em vez de bloquear com
  // "já existe", retomamos o fluxo: gera novo código por email e devolve
  // redirect=verify para o frontend ir à tela de verificação.
  const samePendingEmail = user.email === email && !isVerified;
  const samePendingUsername = user.username === username && !isVerified;

  if (!isVerified && (samePendingEmail || samePendingUsername)) {
    const token = jwt.sign(
      { userId: user.id, username: user.username, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    // Novo código por email (único canal ativo)
    const code = generateCode(6);
    const expiresAt = new Date(Date.now() + (Number(process.env.EMAIL_CODE_TTL_MIN) || 15) * 60 * 1000);
    await database.query(
      'UPDATE users SET email_verification_code = ?, email_verification_expires = ?, preferred_verification_method = "email" WHERE id = ?',
      [code, expiresAt, user.id]
    );
    try {
      await sendWelcomeEmail({ toEmail: user.email, toName: user.username, code });
    } catch (e) {
      console.error('Erro ao reenviar email de verificação (cadastro pendente):', e.message);
    }

    return res.status(200).json({
      message: 'Este cadastro já existe mas ainda não foi concluído. Enviamos um novo código para o seu email — digite-o para continuar.',
      redirect: 'verify',
      incompleteRegistration: true,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        preferredVerificationMethod: 'email'
      },
      token
    });
  }

  if (!isVerified) {
    // Conta pendente com dados diferentes: orienta retomar o fluxo original.
    return res.status(409).json({
      error: 'User already exists',
      message: 'Já existe um cadastro em verificação com este username. Use o mesmo email para retomar, ou escolha outro username.',
      incompleteRegistration: true,
      redirect: 'verify',
      pendingEmail: user.email,
      pendingUsername: user.username
    });
  }

  return res.status(409).json({
    error: 'User already exists',
    message: 'Username or email already taken'
  });
}

    // Hash da senha
    const saltRounds = 12;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    // Criar usuário
    // Plano Free: 1 container de 512MB RAM / 0.5 vCPU por 7 dias de teste.
    // Coins continuam existindo para extras (databases, upgrade de storage), mas
    // a criação de container agora é limitada pelo plano, não por coins.
    const result = await database.query(
      `INSERT INTO users (username, email, password_hash, phone, country_code, preferred_verification_method, plan, max_containers, max_ram_mb, max_storage_mb, coins, free_trial_ends)
       VALUES (?, ?, ?, ?, ?, ?, 'free', 1, 512, 1024, 0, DATE_ADD(NOW(), INTERVAL 7 DAY))`,
      [username, email, passwordHash, phone || null, countryCode || null, preferredVerificationMethod || 'email']
    );

    const userId = result.insertId;

    // Gerar e enviar código de verificação
    let whatsappSendResult = null;
    try {
      const code = generateCode(6);
      const expiresAt = new Date(Date.now() + (Number(process.env.EMAIL_CODE_TTL_MIN) || 15) * 60 * 1000);

      const requestedMethod = preferredVerificationMethod || 'email';
      const verificationMethod =
        PHONE_VERIFICATION_ENABLED && (requestedMethod === 'whatsapp' || requestedMethod === 'sms') && phone && countryCode
          ? requestedMethod
          : 'email';

      if (verificationMethod === 'whatsapp' && phone && countryCode) {
        // Verificação via WhatsApp
        await database.query(
          'UPDATE users SET whatsapp_verification_code = ?, whatsapp_verification_expires = ? WHERE id = ?',
          [code, expiresAt, userId]
        );

        const fullPhone = countryCode + phone;
        whatsappSendResult = await sendVerificationCode({
          phone: fullPhone,
          code: code
        });
        if (whatsappSendResult.ok) {
          console.log(`📱 Código de verificação WhatsApp enviado para: ${fullPhone} (via ${whatsappSendResult.method})`);
        } else {
          console.warn(`⚠️ Código de verificação WhatsApp NÃO enviado para ${fullPhone}: ${whatsappSendResult.reason}`);
        }

      } else if (verificationMethod === 'sms' && phone && countryCode) {
        // Verificação via SMS
        await database.query(
          'UPDATE users SET sms_verification_code = ?, sms_verification_expires = ? WHERE id = ?',
          [code, expiresAt, userId]
        );

        const fullPhone = countryCode + phone;
        const message = formatSMSVerificationMessage(code, username);
        await sendSMS({
          phone: fullPhone,
          message: message
        });
        console.log(`📨 Código de verificação SMS enviado para: ${fullPhone}`);

      } else {
        // Verificação via Email (padrão)
        await database.query(
          'UPDATE users SET email_verification_code = ?, email_verification_expires = ? WHERE id = ?',
          [code, expiresAt, userId]
        );

        // Email de boas-vindas com código + apresentação dos planos.
        await sendWelcomeEmail({ toEmail: email, toName: username, code });
        console.log(`📧 Email de boas-vindas com código enviado para: ${email}`);
      }
    } catch (e) {
      console.error('Erro ao enviar código de verificação:', e.message);
    }

    // Gerar token JWT
    const token = jwt.sign(
      { userId, username, email },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    // Se a Meta bloqueou o envio (política 24h, sem template), informamos o
    // frontend para pedir ao usuário que inicie a conversa pelo link wa.me.
    // Assim que ele mandar a primeira mensagem, o webhook entrega o código.
    // Também expomos o resultado quando o WhatsApp não está configurado, para
    // o frontend não mostrar "código enviado" sem nada ter sido enviado.
    const verification =
      preferredVerificationMethod === 'whatsapp' && whatsappSendResult
        ? {
            method: 'whatsapp',
            delivered: whatsappSendResult.ok,
            requiresInitiation: !whatsappSendResult.ok && whatsappSendResult.reason === 'policy_24h',
            waLink: whatsappSendResult.waLink || null
          }
        : null;

    res.status(201).json({
      message: 'User registered successfully',
      user: {
        id: userId,
        username,
        email,
        phone: phone || null,
        countryCode: countryCode || null,
        plan: 'free',
        maxContainers: 1,
        maxRamMb: 512,
        maxStorageMb: 1024,
        coins: 0,
        emailVerified: preferredVerificationMethod === 'email' ? false : null,
        whatsappVerified: preferredVerificationMethod === 'whatsapp' ? false : null,
        smsVerified: preferredVerificationMethod === 'sms' ? false : null,
        preferredVerificationMethod: preferredVerificationMethod || 'email'
      },
      verification,
      token
    });

  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({
      error: 'Registration failed',
      message: 'Internal server error'
    });
  }
});

// ============================================
// OAUTH - Google & GitHub Login
// ============================================
// Google OAuth
router.get('/google', (req, res, next) => {
  const state = req.query.redirect_uri ? Buffer.from(JSON.stringify({ redirect_uri: req.query.redirect_uri })).toString('base64') : undefined;
  passport.authenticate('google', { 
    scope: ['profile', 'email'],
    session: false,
    state
  })(req, res, next);
});

router.get('/google/callback', (req, res, next) => {
  const frontendUrl = process.env.FRONTEND_URL || 'https://mozhost.shop';
  
  let mobileRedirectUri = null;
  if (req.query.state) {
    try {
      const stateData = JSON.parse(Buffer.from(req.query.state, 'base64').toString());
      mobileRedirectUri = stateData.redirect_uri;
    } catch (e) { /* ignore */ }
  }

  passport.authenticate('google', { session: false }, async (err, user, info) => {
    try {
      if (err || !user) {
        console.error('Google OAuth error:', err || info);
        if (mobileRedirectUri) return res.redirect(`${mobileRedirectUri}?error=google_failed`);
        return res.redirect(`${frontendUrl}/login#error=google_failed`);
      }

      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        { userId: user.id, username: user.username, email: user.email },
        process.env.JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
      );

      const needsProfile = !user.profile_completed;

      if (mobileRedirectUri) {
        return res.redirect(`${mobileRedirectUri}?token=${token}&needsProfile=${needsProfile}&provider=google`);
      }
      
      res.redirect(`${frontendUrl}/login#oauth-callback?token=${token}&needsProfile=${needsProfile}&provider=google`);
    } catch (error) {
      console.error('Google callback error:', error);
      if (mobileRedirectUri) return res.redirect(`${mobileRedirectUri}?error=google_failed`);
      res.redirect(`${frontendUrl}/login#error=google_failed`);
    }
  })(req, res, next);
});

// GitHub OAuth
router.get('/github', (req, res, next) => {
  // Sem GITHUB_CLIENT_ID o GitHub devolve 404 ao usuário; falhamos cedo com erro claro.
  if (!process.env.GITHUB_CLIENT_ID) {
    console.error('GitHub OAuth não configurado: GITHUB_CLIENT_ID ausente no backend');
    const frontendUrl = process.env.FRONTEND_URL || 'https://mozhost.shop';
    return res.redirect(`${frontendUrl}/login#error=github_not_configured`);
  }
  const state = req.query.redirect_uri ? Buffer.from(JSON.stringify({ redirect_uri: req.query.redirect_uri })).toString('base64') : undefined;
  passport.authenticate('github', { 
    scope: ['user:email'],
    session: false,
    state
  })(req, res, next);
});

router.get('/github/callback', async (req, res, next) => {
  const frontendUrl = process.env.FRONTEND_URL || 'https://mozhost.shop';

  // Fluxo de CONEXÃO (aba Connections) reaproveita este mesmo callback e o
  // mesmo OAuth App do login. A rota /api/github/auth assina um state com
  // prefixo "connect."; login continua usando o state em base64.
  const rawState = typeof req.query.state === 'string' ? req.query.state : '';
  if (rawState.startsWith('connect.')) {
    const redirectTo = (status, reason) => {
      const params = new URLSearchParams({ github: status });
      if (reason) params.set('reason', reason);
      return res.redirect(`${frontendUrl}/connections?${params.toString()}`);
    };

    let connectState;
    try {
      connectState = jwt.verify(rawState.slice('connect.'.length), process.env.JWT_SECRET);
    } catch (e) {
      return redirectTo('error', 'invalid_state');
    }

    const { code } = req.query;
    if (!code) return redirectTo('error', 'missing_code');
    if (!connectState.userId || !process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) {
      return redirectTo('error', 'not_configured');
    }

    try {
      const callbackUrl = process.env.GITHUB_CALLBACK_URL
        || `${process.env.BACKEND_URL || 'https://api.mozhost.shop'}/api/auth/github/callback`;

      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: process.env.GITHUB_CLIENT_ID,
          client_secret: process.env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: callbackUrl
        })
      });
      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) return redirectTo('error', 'no_token');

      const userRes = await fetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'MozHost'
        }
      });
      if (!userRes.ok) return redirectTo('error', 'server_error');
      const githubUser = await userRes.json();
      const userId = connectState.userId;

      const existing = await database.query('SELECT id FROM github_accounts WHERE user_id = ?', [userId]);
      if (existing.length) {
        await database.query(
          'UPDATE github_accounts SET access_token = ?, github_id = ?, github_username = ?, updated_at = NOW() WHERE user_id = ?',
          [tokenData.access_token, String(githubUser.id), githubUser.login, userId]
        );
      } else {
        await database.query(
          'INSERT INTO github_accounts (user_id, github_id, github_username, access_token) VALUES (?, ?, ?, ?)',
          [userId, String(githubUser.id), githubUser.login, tokenData.access_token]
        );
      }

      console.log(`✅ GitHub conectado: user ${userId} → @${githubUser.login}`);
      return redirectTo('success');
    } catch (error) {
      console.error('Erro ao conectar GitHub:', error);
      return redirectTo('error', 'server_error');
    }
  }

  let mobileRedirectUri = null;
  if (req.query.state) {
    try {
      const stateData = JSON.parse(Buffer.from(req.query.state, 'base64').toString());
      mobileRedirectUri = stateData.redirect_uri;
    } catch (e) { /* ignore */ }
  }

  passport.authenticate('github', { session: false }, async (err, user, info) => {
    try {
      if (err || !user) {
        console.error('GitHub OAuth error:', err || info);
        if (mobileRedirectUri) return res.redirect(`${mobileRedirectUri}?error=github_failed`);
        return res.redirect(`${frontendUrl}/login#error=github_failed`);
      }

      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        { userId: user.id, username: user.username, email: user.email },
        process.env.JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
      );

      const needsProfile = !user.profile_completed;

      if (mobileRedirectUri) {
        return res.redirect(`${mobileRedirectUri}?token=${token}&needsProfile=${needsProfile}&provider=github`);
      }
      
      res.redirect(`${frontendUrl}/login#oauth-callback?token=${token}&needsProfile=${needsProfile}&provider=github`);
    } catch (error) {
      console.error('GitHub callback error:', error);
      if (mobileRedirectUri) return res.redirect(`${mobileRedirectUri}?error=github_failed`);
      res.redirect(`${frontendUrl}/login#error=github_failed`);
    }
  })(req, res, next);
});
// Complete profile after OAuth signup
router.post('/complete-profile', [
  body('username')
    .isLength({ min: 3, max: 50 })
    .matches(/^[a-zA-Z0-9_-]+$/)
    .withMessage('Username must be 3-50 characters and contain only letters, numbers, _ or -')
], authMiddleware, async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Validation failed', details: errors.array() });
    }

    const { username } = req.body;
    const userId = req.user.userId;

    // Check if username is already taken
    const existing = await database.query('SELECT id FROM users WHERE username = ? AND id != ?', [username, userId]);
    if (existing.length > 0) {
      return res.status(409).json({ error: 'Username already taken', message: 'Este nome de usuário já está em uso' });
    }

    // Update username and mark profile as completed
    await database.query(
      'UPDATE users SET username = ?, profile_completed = true WHERE id = ?',
      [username, userId]
    );

    // Get updated user
    const users = await database.query(
      'SELECT id, username, email, plan, max_containers, coins, email_verified, whatsapp_verified, sms_verified, preferred_verification_method, oauth_provider, profile_completed FROM users WHERE id = ?',
      [userId]
    );

    const user = users[0];

    // Generate new token with updated username
    const jwtModule = require('jsonwebtoken');
    const newToken = jwtModule.sign(
      { userId: user.id, username: user.username, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    res.json({
      message: 'Profile completed successfully',
      token: newToken,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        plan: user.plan,
        maxContainers: user.max_containers,
        coins: user.coins,
        emailVerified: !!user.email_verified,
        whatsappVerified: !!user.whatsapp_verified,
        smsVerified: !!user.sms_verified,
        oauthProvider: user.oauth_provider,
        profileCompleted: !!user.profile_completed
      }
    });
  } catch (error) {
    console.error('Complete profile error:', error);
    res.status(500).json({ error: 'Failed to complete profile' });
  }
});

// OAuth login for mobile app (token exchange)
router.post('/oauth-login', async (req, res) => {
  try {
    const { provider, accessToken } = req.body;
    
    if (!provider || !accessToken) {
      return res.status(400).json({ error: 'Provider and accessToken are required' });
    }

    let email, name, providerId, avatarUrl;

    if (provider === 'google') {
      // Verify Google token
      const response = await fetch(`https://www.googleapis.com/oauth2/v3/userinfo`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!response.ok) return res.status(401).json({ error: 'Invalid Google token' });
      const profile = await response.json();
      email = profile.email;
      name = profile.name;
      providerId = profile.sub;
      avatarUrl = profile.picture;
    } else if (provider === 'github') {
      // Verify GitHub token
      const response = await fetch('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'MozHost' }
      });
      if (!response.ok) return res.status(401).json({ error: 'Invalid GitHub token' });
      const profile = await response.json();
      
      // Get email
      const emailResp = await fetch('https://api.github.com/user/emails', {
        headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'MozHost' }
      });
      const emails = await emailResp.json();
      const primaryEmail = emails.find(e => e.primary) || emails[0];
      
      email = primaryEmail ? primaryEmail.email : null;
      name = profile.login;
      providerId = profile.id.toString();
      avatarUrl = profile.avatar_url;
    } else {
      return res.status(400).json({ error: 'Invalid provider. Use google or github' });
    }

    // Find or create user (same logic as passport strategies)
    let users = await database.query(
      'SELECT * FROM users WHERE oauth_provider = ? AND oauth_provider_id = ?',
      [provider, providerId]
    );

    let user;
    let isNewUser = false;

    if (users.length > 0) {
      user = users[0];
    } else if (email) {
      users = await database.query('SELECT * FROM users WHERE email = ?', [email]);
      if (users.length > 0) {
        await database.query(
          'UPDATE users SET oauth_provider = ?, oauth_provider_id = ?, avatar_url = ?, email_verified = true WHERE id = ?',
          [provider, providerId, avatarUrl, users[0].id]
        );
        user = (await database.query('SELECT * FROM users WHERE id = ?', [users[0].id]))[0];
      }
    }

    if (!user) {
      isNewUser = true;
      const tempUsername = `${provider}_${providerId.substring(0, 10)}_${Date.now().toString(36)}`;
      const result = await database.query(
        `INSERT INTO users (username, email, password_hash, oauth_provider, oauth_provider_id, avatar_url, email_verified, profile_completed, plan, max_containers, max_ram_mb, max_storage_mb, coins, free_trial_ends)
         VALUES (?, ?, NULL, ?, ?, ?, true, false, 'free', 2, 0, 0, 0, DATE_ADD(NOW(), INTERVAL 30 DAY))`,
        [tempUsername, email || `${tempUsername}@oauth.temp`, provider, providerId, avatarUrl]
      );
      user = (await database.query('SELECT * FROM users WHERE id = ?', [result.insertId]))[0];
    }

    const token = jwt.sign(
      { userId: user.id, username: user.username, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    res.json({
      message: isNewUser ? 'Account created via OAuth' : 'Login successful',
      token,
      needsProfile: !user.profile_completed,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        plan: user.plan,
        maxContainers: user.max_containers,
        coins: user.coins,
        emailVerified: true,
        whatsappVerified: false,
        smsVerified: false,
        oauthProvider: user.oauth_provider,
        profileCompleted: !!user.profile_completed
      }
    });
  } catch (error) {
    console.error('OAuth login error:', error);
    res.status(500).json({ error: 'OAuth login failed' });
  }
});

// Login de usuário
router.post('/login', [
  body('login').notEmpty().withMessage('Username or email is required'),
  body('password').notEmpty().withMessage('Password is required')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        error: 'Validation failed',
        details: errors.array()
      });
    }

    const { login, password } = req.body;

    // Buscar usuário por username ou email
    const users = await database.query(
      'SELECT * FROM users WHERE (username = ? OR email = ?) AND is_active = true',
      [login, login]
    );

    if (users.length === 0) {
      return res.status(401).json({
        error: 'Invalid credentials',
        message: 'User not found or inactive'
      });
    }

    const user = users[0];

    // Verificar senha
    const isPasswordValid = await bcrypt.compare(password, user.password_hash);
    if (!isPasswordValid) {
      return res.status(401).json({
        error: 'Invalid credentials',
        message: 'Incorrect password'
      });
    }

    // Verificar se pelo menos um método está verificado
    const hasEmailVerified = user.email_verified;
    const hasWhatsAppVerified = user.whatsapp_verified;
    const hasSMSVerified = user.sms_verified;
    const preferredMethod = user.preferred_verification_method || 'email';

    if (!hasEmailVerified && !hasWhatsAppVerified && !hasSMSVerified) {
      const method = preferredMethod === 'whatsapp' && user.phone ? 'WhatsApp' : 
                     preferredMethod === 'sms' && user.phone ? 'SMS' : 'email';
      return res.status(403).json({
        error: 'Account not verified',
        message: `Verifique sua conta via ${method} para acessar.`,
        preferredMethod: preferredMethod
      });
    }

    // Se tem método preferido mas não verificado, sugerir verificação
    if (preferredMethod === 'whatsapp' && user.phone && !hasWhatsAppVerified && (hasEmailVerified || hasSMSVerified)) {
      console.log(`ℹ️ User ${user.username} logged in but has unverified WhatsApp`);
    }
    if (preferredMethod === 'sms' && user.phone && !hasSMSVerified && (hasEmailVerified || hasWhatsAppVerified)) {
      console.log(`ℹ️ User ${user.username} logged in but has unverified SMS`);
    }

    // 2FA do utilizador (TOTP): por agora só pedimos o código a quem entra pelo app
    // (header x-mozhost-client: app). A web ainda não tem ecrã de código, por isso
    // não pedimos lá — assim ninguém fica bloqueado fora da conta.
    if (Number(user.totp_enabled) === 1 && user.totp_secret && req.headers['x-mozhost-client'] === 'app') {
      return res.json({
        twoFactorRequired: true,
        challenge: userTotp.signChallenge(user),
        expiresIn: userTotp.CHALLENGE_TTL_S
      });
    }

    // Gerar token JWT
    const token = jwt.sign(
      { 
        userId: user.id, 
        username: user.username, 
        email: user.email,
        plan: user.plan 
      },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    // Atualizar último login
    await database.query(
      'UPDATE users SET updated_at = NOW() WHERE id = ?',
      [user.id]
    );

    res.json({
      message: 'Login successful',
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
      token
    });

  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({
      error: 'Login failed',
      message: 'Internal server error'
    });
  }
});

// Verificar token
router.get('/verify', authMiddleware, async (req, res) => {
  try {
    const user = await database.query(
      'SELECT id, username, email, phone, country_code, plan, max_containers, max_ram_mb, max_storage_mb, coins, email_verified, whatsapp_verified, sms_verified, preferred_verification_method, oauth_provider, profile_completed, free_trial_ends, created_at FROM users WHERE id = ?',
      [req.user.userId]
    );

    if (user.length === 0) {
      return res.status(404).json({
        error: 'User not found'
      });
    }

    res.json({
      valid: true,
      user: {
        id: user[0].id,
        username: user[0].username,
        email: user[0].email,
        phone: user[0].phone,
        countryCode: user[0].country_code,
        plan: user[0].plan,
        maxContainers: user[0].max_containers,
        maxRamMb: user[0].max_ram_mb,
        maxStorageMb: user[0].max_storage_mb,
        coins: user[0].coins,
        emailVerified: !!user[0].email_verified,
        whatsappVerified: !!user[0].whatsapp_verified,
        smsVerified: !!user[0].sms_verified,
        preferredVerificationMethod: user[0].preferred_verification_method,
        oauthProvider: user[0].oauth_provider || null,
        profileCompleted: user[0].profile_completed !== undefined ? !!user[0].profile_completed : true,
        freeTrialEnds: user[0].free_trial_ends,
        createdAt: user[0].created_at
      }
    });

  } catch (error) {
    console.error('Token verification error:', error);
    res.status(500).json({
      error: 'Token verification failed'
    });
  }
});

// Refresh token
router.post('/refresh', authMiddleware, async (req, res) => {
  try {
    const user = req.user;

    // Gerar novo token
    const newToken = jwt.sign(
      { 
        userId: user.userId, 
        username: user.username, 
        email: user.email,
        plan: user.plan 
      },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    res.json({
      message: 'Token refreshed',
      token: newToken
    });

  } catch (error) {
    console.error('Token refresh error:', error);
    res.status(500).json({
      error: 'Token refresh failed'
    });
  }
});

// Logout (opcional - principalmente para limpar no frontend)
router.post('/logout', authMiddleware, async (req, res) => {
  try {
    // Em uma implementação mais robusta, você poderia blacklist o token
    res.json({
      message: 'Logged out successfully'
    });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({
      error: 'Logout failed'
    });
  }
});

module.exports = router;

// Admin coin top-up (senha simples, provisório)
const expressAdmin = require('express');
const adminRouter = expressAdmin.Router();

module.exports.adminRouter = adminRouter;

// Email verification endpoints
router.post('/verify-email', [
  body('code').isLength({ min: 4, max: 10 }).withMessage('Código inválido')
], authMiddleware, async (req, res) => {
  try {
    const { code } = req.body;
    const users = await database.query('SELECT id, username, email, coins, email_verification_code, email_verification_expires, email_verified, verification_bonus_awarded FROM users WHERE id = ?', [req.user.userId]);
    if (!users.length) return res.status(404).json({ error: 'User not found' });
    const row = users[0];
    if (!row.email_verification_code || !row.email_verification_expires) {
      return res.status(400).json({ error: 'No verification pending' });
    }
    if (new Date(row.email_verification_expires) < new Date()) {
      return res.status(410).json({ error: 'Code expired' });
    }
    if (String(row.email_verification_code) !== String(code)) {
      return res.status(400).json({ error: 'Invalid code' });
    }
    // Marcar verificado
    await database.query('UPDATE users SET email_verified = true, email_verification_code = NULL, email_verification_expires = NULL WHERE id = ?', [req.user.userId]);

    // Bônus de coins removido — o plano é a única moeda agora.
    res.json({ message: 'Email verified successfully' });
  } catch (e) {
    console.error('verify-email error:', e);
    res.status(500).json({ error: 'Failed to verify email' });
  }
});

// WhatsApp verification endpoints
router.post('/verify-whatsapp', [
  body('code').isLength({ min: 4, max: 10 }).withMessage('Código inválido')
], authMiddleware, async (req, res) => {
  try {
    const { code } = req.body;
    const users = await database.query('SELECT id, username, phone, country_code, coins, whatsapp_verification_code, whatsapp_verification_expires, whatsapp_verified, verification_bonus_awarded FROM users WHERE id = ?', [req.user.userId]);
    if (!users.length) return res.status(404).json({ error: 'User not found' });
    const row = users[0];

    if (!row.whatsapp_verification_code || !row.whatsapp_verification_expires) {
      return res.status(400).json({ error: 'No WhatsApp verification pending' });
    }
    if (new Date(row.whatsapp_verification_expires) < new Date()) {
      return res.status(410).json({ error: 'Code expired' });
    }
    if (String(row.whatsapp_verification_code) !== String(code)) {
      return res.status(400).json({ error: 'Invalid code' });
    }

    // Marcar WhatsApp verificado
    await database.query('UPDATE users SET whatsapp_verified = true, whatsapp_verification_code = NULL, whatsapp_verification_expires = NULL WHERE id = ?', [req.user.userId]);

    // Bônus de coins removido — o plano é a única moeda agora.
    res.json({ message: 'WhatsApp verified successfully' });
  } catch (e) {
    console.error('verify-whatsapp error:', e);
    res.status(500).json({ error: 'Failed to verify WhatsApp' });
  }
});

// SMS verification endpoint
router.post('/verify-sms', [
  body('code').isLength({ min: 4, max: 10 }).withMessage('Código inválido')
], authMiddleware, async (req, res) => {
  try {
    const { code } = req.body;
    const users = await database.query(
      'SELECT id, username, phone, country_code, coins, sms_verification_code, sms_verification_expires, sms_verified, verification_bonus_awarded FROM users WHERE id = ?', 
      [req.user.userId]
    );
    
    if (!users.length) return res.status(404).json({ error: 'User not found' });
    const row = users[0];

    if (!row.sms_verification_code || !row.sms_verification_expires) {
      return res.status(400).json({ error: 'No SMS verification pending' });
    }
    if (new Date(row.sms_verification_expires) < new Date()) {
      return res.status(410).json({ error: 'Code expired' });
    }
    if (String(row.sms_verification_code) !== String(code)) {
      return res.status(400).json({ error: 'Invalid code' });
    }

    // Marcar SMS verificado
    await database.query(
      'UPDATE users SET sms_verified = true, sms_verification_code = NULL, sms_verification_expires = NULL WHERE id = ?', 
      [req.user.userId]
    );

    // Bônus de coins removido — o plano é a única moeda agora.
    res.json({ message: 'SMS verified successfully' });
  } catch (e) {
    console.error('verify-sms error:', e);
    res.status(500).json({ error: 'Failed to verify SMS' });
  }
});

router.post('/resend-code', [
  body('method').optional().isIn(['email', 'whatsapp', 'sms']).withMessage('Method must be email, whatsapp or sms')
], authMiddleware, async (req, res) => {
  try {
    const { method } = req.body;
    const info = await database.query('SELECT username, email, phone, country_code, email_verified, whatsapp_verified, sms_verified, preferred_verification_method FROM users WHERE id = ?', [req.user.userId]);
    if (!info.length) return res.status(404).json({ error: 'User not found' });

    let verificationMethod = method || info[0].preferred_verification_method || 'email';

    // WhatsApp/SMS indisponíveis: cai para email e já atualiza o método
    // preferido da conta, para o frontend seguir o fluxo de email de agora em diante.
    if (!PHONE_VERIFICATION_ENABLED && (verificationMethod === 'whatsapp' || verificationMethod === 'sms')) {
      verificationMethod = 'email';
      await database.query('UPDATE users SET preferred_verification_method = "email" WHERE id = ?', [req.user.userId]);
    }

    if (verificationMethod === 'sms') {
      if (!info[0].phone || !info[0].country_code) {
        return res.status(400).json({ error: 'Phone number not configured' });
      }
      if (info[0].sms_verified) {
        return res.status(400).json({ error: 'SMS already verified' });
      }

      const code = generateCode(6);
      const expiresAt = new Date(Date.now() + (Number(process.env.EMAIL_CODE_TTL_MIN) || 15) * 60 * 1000);
      await database.query(
        'UPDATE users SET sms_verification_code = ?, sms_verification_expires = ? WHERE id = ?', 
        [code, expiresAt, req.user.userId]
      );

      const fullPhone = info[0].country_code + info[0].phone;
      const message = formatSMSVerificationMessage(code, info[0].username);
      await sendSMS({
        phone: fullPhone,
        message: message
      });

      res.json({ message: 'SMS verification code sent' });
      
    } else if (verificationMethod === 'whatsapp') {
      if (!info[0].phone || !info[0].country_code) {
        return res.status(400).json({ error: 'Phone number not configured' });
      }
      if (info[0].whatsapp_verified) {
        return res.status(400).json({ error: 'WhatsApp already verified' });
      }

      const code = generateCode(6);
      const expiresAt = new Date(Date.now() + (Number(process.env.EMAIL_CODE_TTL_MIN) || 15) * 60 * 1000);
      await database.query('UPDATE users SET whatsapp_verification_code = ?, whatsapp_verification_expires = ? WHERE id = ?', [code, expiresAt, req.user.userId]);

      const fullPhone = info[0].country_code + info[0].phone;
      const sendResult = await sendVerificationCode({
        phone: fullPhone,
        code: code
      });

      if (!sendResult.ok && sendResult.reason === 'policy_24h') {
        // O usuário precisa iniciar a conversa no WhatsApp para receber o código
        return res.json({
          message: 'WhatsApp verification code pending — user must start the conversation',
          requiresInitiation: true,
          waLink: sendResult.waLink
        });
      }

      if (!sendResult.ok) {
        // WhatsApp não configurado ou erro de envio — avisa para o frontend não
        // mostrar "código enviado" quando nada foi entregue.
        return res.json({
          message: 'WhatsApp verification code not sent',
          requiresInitiation: false,
          delivered: false
        });
      }

      res.json({ message: 'WhatsApp verification code sent', delivered: true });
    } else {
      // Email (padrão)
      if (info[0].email_verified) return res.status(400).json({ error: 'Email already verified' });

      const code = generateCode(6);
      const expiresAt = new Date(Date.now() + (Number(process.env.EMAIL_CODE_TTL_MIN) || 15) * 60 * 1000);
      await database.query('UPDATE users SET email_verification_code = ?, email_verification_expires = ? WHERE id = ?', [code, expiresAt, req.user.userId]);

      // Sempre envia por Resend (sendEmail já lida com a ausência de chave).
      await sendEmail({
        toEmail: info[0].email,
        toName: info[0].username,
        subject: 'MozHost - Novo código de verificação',
        htmlContent: `<p>Seu novo código: <strong>${code}</strong></p><p>Válido por 15 minutos.</p>`,
        textContent: `Seu novo código: ${code} (válido por 15 minutos)`
      });

      res.json({ message: 'Email verification code sent' });
    }
  } catch (e) {
    console.error('resend-code error:', e);
    res.status(500).json({ error: 'Failed to resend code' });
  }
});

// Atualizar dados de telefone/método de verificação
router.post('/update-verification-method', [
  body('phone').optional().isLength({ min: 8, max: 15 }).matches(/^[0-9]+$/).withMessage('Phone number must contain only numbers (8-15 digits)'),
  body('countryCode').optional().isLength({ min: 1, max: 5 }).withMessage('Valid country code required'),
  body('preferredMethod').isIn(['email', 'whatsapp', 'sms']).withMessage('Method must be email, whatsapp or sms')
], authMiddleware, async (req, res) => {
  try {
    const { phone, countryCode, preferredMethod } = req.body;

    // Se escolheu WhatsApp ou SMS, telefone é obrigatório
    if ((preferredMethod === 'whatsapp' || preferredMethod === 'sms') && (!phone || !countryCode)) {
      return res.status(400).json({ error: 'Phone and country code required for WhatsApp/SMS verification' });
    }

    // Atualizar dados do usuário
    if (preferredMethod === 'whatsapp' || preferredMethod === 'sms') {
      await database.query(
        'UPDATE users SET phone = ?, country_code = ?, preferred_verification_method = ? WHERE id = ?',
        [phone, countryCode, preferredMethod, req.user.userId]
      );
    } else {
      await database.query(
        'UPDATE users SET preferred_verification_method = ? WHERE id = ?',
        [preferredMethod, req.user.userId]
      );
    }

    res.json({ message: 'Verification method updated successfully' });
  } catch (e) {
    console.error('update-verification-method error:', e);
    res.status(500).json({ error: 'Failed to update verification method' });
  }
});

// Status da conexão WhatsApp (para admin)
router.get('/whatsapp-status', authMiddleware, async (req, res) => {
  try {
    const isConnected = checkWhatsAppConnection();
    res.json({ 
      connected: isConnected,
      message: isConnected ? 'WhatsApp connected' : 'WhatsApp not connected'
    });
  } catch (e) {
    console.error('whatsapp-status error:', e);
    res.status(500).json({ error: 'Failed to check WhatsApp status' });
  }
});

// Forgot/Reset password
router.post('/forgot', [body('email').isEmail()], async (req, res) => {
  try {
    const { email } = req.body;
    const users = await database.query('SELECT id, username FROM users WHERE email = ?', [email]);
    if (!users.length) {
      return res.json({ message: 'If this email exists, a reset link was sent' });
    }
    const token = require('crypto').randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + (Number(process.env.RESET_TTL_MIN) || 15) * 60 * 1000);
    await database.query('UPDATE users SET reset_token = ?, reset_expires = ? WHERE id = ?', [token, expiresAt, users[0].id]);
    if (process.env.BREVO_API_KEY) {
      const link = `${process.env.FRONTEND_URL || 'https://mozhost.shop'}/#reset?token=${token}`;
      await sendEmail({
        toEmail: email,
        toName: users[0].username,
        subject: 'MozHost - Redefinição de senha',
        htmlContent: `<p>Use este link para redefinir sua senha (válido por 15 minutos): <a href="${link}">${link}</a></p>`,
        textContent: `Link de reset (15min): ${link}`
      });
    }
    res.json({ message: 'If this email exists, a reset link was sent' });
  } catch (e) {
    console.error('forgot error:', e);
    res.status(500).json({ error: 'Failed to process forgot password' });
  }
});

// ========================================
// ADMIN ENDPOINTS - Adicionar antes da rota /reset
// ========================================

// Middleware de autenticação admin (validação simples)
const adminAuth = async (req, res, next) => {
  try {
    const { password } = req.body || req.query;
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }
    next();
  } catch (error) {
    res.status(500).json({ error: 'Erro na autenticação admin' });
  }
};

// GET /api/admin/stats - Dashboard stats
adminRouter.get('/stats', async (req, res) => {
  try {
    const { password } = req.query;
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    // Total de usuários
    const totalUsers = await database.query('SELECT COUNT(*) as count FROM users');
    
    // Total de coins no sistema
    const totalCoins = await database.query('SELECT SUM(coins) as total FROM users');
    
    // Usuários ativos
    const activeUsers = await database.query('SELECT COUNT(*) as count FROM users WHERE is_active = 1');
    
    // Total de containers
    const totalContainers = await database.query('SELECT COUNT(*) as count FROM containers');
    
    // Containers por status
    const containersByStatus = await database.query(
      'SELECT status, COUNT(*) as count FROM containers GROUP BY status'
    );
    
    // Containers rodando
    const runningContainers = await database.query(
      'SELECT COUNT(*) as count FROM containers WHERE status = "running"'
    );
    
    // Usuários por plano
    const usersByPlan = await database.query(
      'SELECT plan, COUNT(*) as count FROM users GROUP BY plan'
    );
    
    // Usuários verificados
    const verifiedUsers = await database.query(
      'SELECT COUNT(*) as count FROM users WHERE email_verified = 1 OR whatsapp_verified = 1 OR sms_verified = 1'
    );

    // Recursos em uso
    const resourceUsage = await database.query(
      'SELECT SUM(cpu_limit) as totalCpu, SUM(memory_limit_mb) as totalRam, SUM(storage_used_mb) as totalStorage FROM containers WHERE status = "running"'
    );

    res.json({
      users: {
        total: totalUsers[0].count,
        active: activeUsers[0].count,
        verified: verifiedUsers[0].count,
        byPlan: usersByPlan
      },
      containers: {
        total: totalContainers[0].count,
        running: runningContainers[0].count,
        byStatus: containersByStatus
      },
      coins: {
        total: parseFloat(totalCoins[0].total || 0)
      },
      resources: {
        cpu: parseFloat(resourceUsage[0].totalCpu || 0),
        ram: parseInt(resourceUsage[0].totalRam || 0),
        storage: parseInt(resourceUsage[0].totalStorage || 0)
      }
    });
  } catch (error) {
    console.error('Admin stats error:', error);
    res.status(500).json({ error: 'Falha ao buscar estatísticas' });
  }
});

// GET /api/admin/users - Lista todos os usuários
adminRouter.get('/users', async (req, res) => {
  try {
    const { password, search, plan, verified } = req.query;
    
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    let query = `
      SELECT 
        u.id, u.username, u.email, u.phone, u.country_code,
        u.plan, u.coins, u.max_containers, u.max_ram_mb, u.max_storage_mb,
        u.is_active, u.email_verified, u.whatsapp_verified, u.sms_verified,
        u.created_at, u.updated_at,
        COUNT(c.id) as container_count
      FROM users u
      LEFT JOIN containers c ON c.user_id = u.id
      WHERE 1=1
    `;
    
    const params = [];

    // Filtro de busca
    if (search) {
      query += ' AND (u.username LIKE ? OR u.email LIKE ?)';
      params.push(`%${search}%`, `%${search}%`);
    }

    // Filtro por plano
    if (plan && ['free', 'basic', 'pro'].includes(plan)) {
      query += ' AND u.plan = ?';
      params.push(plan);
    }

    // Filtro por verificação
    if (verified === 'true') {
      query += ' AND (u.email_verified = 1 OR u.whatsapp_verified = 1 OR u.sms_verified = 1)';
    } else if (verified === 'false') {
      query += ' AND u.email_verified = 0 AND u.whatsapp_verified = 0 AND u.sms_verified = 0';
    }

    query += ' GROUP BY u.id ORDER BY u.created_at DESC';

    const users = await database.query(query, params);

    res.json({
      total: users.length,
      users: users.map(u => ({
        id: u.id,
        username: u.username,
        email: u.email,
        phone: u.phone,
        countryCode: u.country_code,
        plan: u.plan,
        coins: parseFloat(u.coins),
        maxContainers: u.max_containers,
        maxRamMb: u.max_ram_mb,
        maxStorageMb: u.max_storage_mb,
        isActive: !!u.is_active,
        emailVerified: !!u.email_verified,
        whatsappVerified: !!u.whatsapp_verified,
        smsVerified: !!u.sms_verified,
        containerCount: u.container_count,
        createdAt: u.created_at,
        updatedAt: u.updated_at
      }))
    });
  } catch (error) {
    console.error('Admin users list error:', error);
    res.status(500).json({ error: 'Falha ao listar usuários' });
  }
});

// GET /api/admin/users/:id - Buscar usuário específico
adminRouter.get('/users/:id', async (req, res) => {
  try {
    const { password } = req.query;
    const { id } = req.params;
    
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    const users = await database.query(
      'SELECT * FROM users WHERE id = ?',
      [id]
    );

    if (!users.length) {
      return res.status(404).json({ error: 'Usuário não encontrado' });
    }

    const containers = await database.query(
      'SELECT id, name, type, status, cpu_limit, memory_limit_mb, storage_used_mb, domain, created_at FROM containers WHERE user_id = ?',
      [id]
    );

    const user = users[0];
    res.json({
      id: user.id,
      username: user.username,
      email: user.email,
      phone: user.phone,
      countryCode: user.country_code,
      plan: user.plan,
      coins: parseFloat(user.coins),
      maxContainers: user.max_containers,
      maxRamMb: user.max_ram_mb,
      maxStorageMb: user.max_storage_mb,
      isActive: !!user.is_active,
      emailVerified: !!user.email_verified,
      whatsappVerified: !!user.whatsapp_verified,
      smsVerified: !!user.sms_verified,
      verificationBonusAwarded: !!user.verification_bonus_awarded,
      preferredVerificationMethod: user.preferred_verification_method,
      createdAt: user.created_at,
      updatedAt: user.updated_at,
      containers: containers
    });
  } catch (error) {
    console.error('Admin user detail error:', error);
    res.status(500).json({ error: 'Falha ao buscar usuário' });
  }
});

// GET /api/admin/containers - Lista todos os containers
adminRouter.get('/containers', async (req, res) => {
  try {
    const { password, status, type, userId } = req.query;
    
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    let query = `
      SELECT 
        c.*,
        u.username, u.email, u.plan
      FROM containers c
      JOIN users u ON c.user_id = u.id
      WHERE 1=1
    `;
    
    const params = [];

    // Filtro por status
    if (status && ['stopped', 'running', 'error', 'building'].includes(status)) {
      query += ' AND c.status = ?';
      params.push(status);
    }

    // Filtro por tipo
    if (type && ['nodejs', 'python'].includes(type)) {
      query += ' AND c.type = ?';
      params.push(type);
    }

    // Filtro por usuário
    if (userId) {
      query += ' AND c.user_id = ?';
      params.push(userId);
    }

    query += ' ORDER BY c.created_at DESC';

    const containers = await database.query(query, params);

    res.json({
      total: containers.length,
      containers: containers.map(c => ({
        id: c.id,
        name: c.name,
        type: c.type,
        status: c.status,
        dockerContainerId: c.docker_container_id,
        port: c.port,
        domain: c.domain,
        cpuLimit: parseFloat(c.cpu_limit),
        memoryLimitMb: c.memory_limit_mb,
        storageUsedMb: c.storage_used_mb,
        autoRestart: !!c.auto_restart,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
        user: {
          id: c.user_id,
          username: c.username,
          email: c.email,
          plan: c.plan
        }
      }))
    });
  } catch (error) {
    console.error('Admin containers list error:', error);
    res.status(500).json({ error: 'Falha ao listar containers' });
  }
});

// GET /api/admin/support/agents/reports
// Devolve relatórios por agente de suporte: totais de tickets por estado,
// classificação média e últimas avaliações. Usado pela aba "Support Agents"
// em /admin. Autenticação via ?password= ou header x-admin-password.

adminRouter.get('/support/agents/reports', async (req, res) => {
  try {
    const { password } = req.query;
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    // 1. Stats agregados por agente (com base no suporte_tickets.agent_phone).
    const stats = await database.query(
      `SELECT
         agent_phone,
         COUNT(*) AS tickets_total,
         SUM(CASE WHEN status = 'waiting'   THEN 1 ELSE 0 END) AS tickets_waiting,
         SUM(CASE WHEN status = 'active'    THEN 1 ELSE 0 END) AS tickets_active,
         SUM(CASE WHEN status = 'closed'    THEN 1 ELSE 0 END) AS tickets_closed,
         SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS tickets_cancelled,
         ROUND(AVG(CASE WHEN rating IS NOT NULL THEN rating END), 2) AS avg_rating,
         SUM(CASE WHEN rating IS NOT NULL THEN 1 ELSE 0 END) AS rating_count
       FROM support_tickets
       WHERE agent_phone IS NOT NULL AND agent_phone <> ''
       GROUP BY agent_phone`
    );

    // 2. Nomes dos agentes configurados em support_agents.
    const dbAgents = await database.query(
      `SELECT phone, agent_name FROM support_agents WHERE active = 1`
    );

    // 3. Últimas 5 avaliações por agente (top-N). Usa N+1 queries em vez
    // de `ROW_NUMBER() OVER (PARTITION BY ...)` para não exigir MySQL 8.0+.
    // Para 3 agentes isto são 3 queries — aceitável.
    const phoneList = stats.map(s => s.agent_phone);
    const feedbackByPhone = {};
    for (const phone of phoneList) {
      const rows = await database.query(
        `SELECT id AS ticket_id, agent_phone, user_id, rating,
                feedback_summary, feedback_sentiment, feedback_text, feedback_at
         FROM support_tickets
         WHERE rating IS NOT NULL AND agent_phone = ?
         ORDER BY feedback_at DESC
         LIMIT 5`,
        [phone]
      );
      feedbackByPhone[phone] = rows.map(f => ({
        ticket_id: f.ticket_id,
        user_id: f.user_id,
        rating: f.rating,
        sentiment: f.feedback_sentiment,
        summary: f.feedback_summary,
        text: f.feedback_text,
        at: f.feedback_at,
      }));
    }

    // 4. Merge: stats + nomes de support_agents (agentes geridos no painel admin).
    const normalize = (p) => (p || '').replace(/\D/g, '');

    const reports = stats.map(s => {
      const normalized = normalize(s.agent_phone);
      const dbMatch = dbAgents.find(a => normalize(a.phone) === normalized);
      return {
        agent_phone: s.agent_phone,
        agent_name: dbMatch?.agent_name || `Agente (${(s.agent_phone || '').slice(-4) || '????'})`,
        tickets_total: Number(s.tickets_total) || 0,
        tickets_waiting: Number(s.tickets_waiting) || 0,
        tickets_active: Number(s.tickets_active) || 0,
        tickets_closed: Number(s.tickets_closed) || 0,
        tickets_cancelled: Number(s.tickets_cancelled) || 0,
        avg_rating: s.avg_rating != null ? Number(s.avg_rating) : null,
        rating_count: Number(s.rating_count) || 0,
        recent_feedback: feedbackByPhone[s.agent_phone] || [],
      };
    });

    const seenNorm = new Set(reports.map(r => normalize(r.agent_phone)));
    const addFrom = (phone, name) => {
      const n = normalize(phone);
      if (!n || seenNorm.has(n)) return;
      seenNorm.add(n);
      reports.push({
        agent_phone: phone,
        agent_name: name || `Agente (${n.slice(-4)})`,
        tickets_total: 0,
        tickets_waiting: 0,
        tickets_active: 0,
        tickets_closed: 0,
        tickets_cancelled: 0,
        avg_rating: null,
        rating_count: 0,
        recent_feedback: [],
      });
    };
    for (const a of dbAgents) addFrom(a.phone, a.agent_name);

    // 5. Tickets em fila sem agente (queue stats).
    const unclaimed = await database.query(
      `SELECT COUNT(*) AS total FROM support_tickets
         WHERE status = 'waiting' AND (agent_phone IS NULL OR agent_phone = '')`
    );
    const unclaimedCount = Number(unclaimed[0]?.total) || 0;

    const summary = {
      total_agents: reports.length,
      tickets_waiting_total: reports.reduce((a, b) => a + b.tickets_waiting, 0) + unclaimedCount,
      tickets_active_total: reports.reduce((a, b) => a + b.tickets_active, 0),
      tickets_closed_total: reports.reduce((a, b) => a + b.tickets_closed, 0),
      tickets_cancelled_total: reports.reduce((a, b) => a + b.tickets_cancelled, 0),
      tickets_in_queue: unclaimedCount,
    };

    res.json({ agents: reports, summary });
  } catch (error) {
    console.error('Admin support agents reports error:', error);
    res.status(500).json({ error: 'Falha ao buscar relatórios de suporte' });
  }
});

// PATCH /api/admin/users/:id/plan - Atualizar plano do usuário
adminRouter.patch('/users/:id/plan', async (req, res) => {
  try {
    const { password, plan } = req.body;
    const { id } = req.params;
    
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    if (!plan || !['free', 'basic', 'pro'].includes(plan)) {
      return res.status(400).json({ error: 'Plano inválido. Use: free, basic ou pro' });
    }

    const users = await database.query('SELECT id FROM users WHERE id = ?', [id]);
    if (!users.length) {
      return res.status(404).json({ error: 'Usuário não encontrado' });
    }

    // Define limites por plano
    const planLimits = {
      free: { maxContainers: 2, maxRamMb: 512, maxStorageMb: 1024 },
      basic: { maxContainers: 5, maxRamMb: 1024, maxStorageMb: 5120 },
      pro: { maxContainers: 10, maxRamMb: 2048, maxStorageMb: 10240 }
    };

    const limits = planLimits[plan];

    await database.query(
      'UPDATE users SET plan = ?, max_containers = ?, max_ram_mb = ?, max_storage_mb = ? WHERE id = ?',
      [plan, limits.maxContainers, limits.maxRamMb, limits.maxStorageMb, id]
    );

    const updated = await database.query(
      'SELECT id, username, email, plan, max_containers, max_ram_mb, max_storage_mb FROM users WHERE id = ?',
      [id]
    );

    res.json({
      message: 'Plano atualizado com sucesso',
      user: updated[0]
    });
  } catch (error) {
    console.error('Admin update plan error:', error);
    res.status(500).json({ error: 'Falha ao atualizar plano' });
  }
});

// POST /api/admin/users/:id/renew - Renovar/ativar plano pago manualmente (billing + limites + reativa conta)
adminRouter.post('/users/:id/renew', async (req, res) => {
  try {
    const { password, plan, days, amount } = req.body;
    const { id } = req.params;

    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    if (!plan || !['starter', 'basic', 'pro', 'business'].includes(plan)) {
      return res.status(400).json({ error: 'Plano inválido. Use: starter, basic, pro ou business' });
    }

    const durationDays = Math.min(Math.max(parseInt(days, 10) || 30, 1), 365);
    const paidAmount = amount === undefined || amount === null || String(amount).trim() === '' ? 0 : Number(amount);
    if (Number.isNaN(paidAmount) || paidAmount < 0) {
      return res.status(400).json({ error: 'Valor inválido' });
    }

    const users = await database.query('SELECT id, username, email, suspended_at FROM users WHERE id = ?', [id]);
    if (!users.length) {
      return res.status(404).json({ error: 'Usuário não encontrado' });
    }
    const user = users[0];

    // Limites por plano (mesmos do migrateUserToPlan.js)
    const planLimits = {
      starter: { maxContainers: 3, maxRamMb: 512, maxStorageMb: 2048 },
      basic: { maxContainers: 5, maxRamMb: 1024, maxStorageMb: 5120 },
      pro: { maxContainers: 10, maxRamMb: 2048, maxStorageMb: 10240 },
      business: { maxContainers: 25, maxRamMb: 4096, maxStorageMb: 25600 }
    };
    const limits = planLimits[plan];

    // Expira cobranças ativas anteriores
    await database.query(
      "UPDATE billing SET status = 'expired' WHERE user_id = ? AND status = 'active'",
      [id]
    );

    const referenceCode = `MAN${Date.now()}`;
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + durationDays);

    await database.query(
      `INSERT INTO billing (user_id, plan_id, amount, currency, method, reference_code, status, activated_at, expires_at, created_at)
       VALUES (?, ?, ?, 'MZN', 'manual', ?, 'active', NOW(), ?, NOW())`,
      [id, plan, paidAmount, referenceCode, expiresAt]
    );

    await database.query(
      'UPDATE users SET plan = ?, max_containers = ?, max_ram_mb = ?, max_storage_mb = ?, suspended_at = NULL WHERE id = ?',
      [plan, limits.maxContainers, limits.maxRamMb, limits.maxStorageMb, id]
    );

    console.log(`✅ [ADMIN] Plano ${plan} renovado para ${user.username} até ${expiresAt.toISOString()} (${durationDays} dias, MZN ${paidAmount})`);

    res.json({
      message: `Plano ${plan.toUpperCase()} ativado para ${user.username} até ${expiresAt.toLocaleDateString('pt-BR')} (${durationDays} dias)`,
      user: { id: Number(id), username: user.username, plan, expires_at: expiresAt }
    });
  } catch (error) {
    console.error('Admin renew plan error:', error);
    res.status(500).json({ error: 'Falha ao renovar plano' });
  }
});

// PATCH /api/admin/users/:id/status - Ativar/desativar usuário
adminRouter.patch('/users/:id/status', async (req, res) => {
  try {
    const { password, isActive } = req.body;
    const { id } = req.params;
    
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ error: 'isActive deve ser true ou false' });
    }

    const users = await database.query('SELECT id FROM users WHERE id = ?', [id]);
    if (!users.length) {
      return res.status(404).json({ error: 'Usuário não encontrado' });
    }

    await database.query(
      'UPDATE users SET is_active = ? WHERE id = ?',
      [isActive ? 1 : 0, id]
    );

    const updated = await database.query(
      'SELECT id, username, email, is_active FROM users WHERE id = ?',
      [id]
    );

    res.json({
      message: `Usuário ${isActive ? 'ativado' : 'desativado'} com sucesso`,
      user: updated[0]
    });
  } catch (error) {
    console.error('Admin update status error:', error);
    res.status(500).json({ error: 'Falha ao atualizar status' });
  }
});

// DELETE /api/admin/users/:id - Deletar usuário (cuidado!)
adminRouter.delete('/users/:id', async (req, res) => {
  try {
    const { password } = req.body;
    const { id } = req.params;
    
    if (!adminSecurity.isAdminRequest(req, password)) {
      return res.status(401).json({ error: 'Senha de administrador inválida' });
    }

    const users = await database.query('SELECT id, username FROM users WHERE id = ?', [id]);
    if (!users.length) {
      return res.status(404).json({ error: 'Usuário não encontrado' });
    }

    // Deletar containers primeiro (cascade)
    await database.query('DELETE FROM containers WHERE user_id = ?', [id]);
    
    // Deletar usuário
    await database.query('DELETE FROM users WHERE id = ?', [id]);

    res.json({
      message: 'Usuário deletado com sucesso',
      username: users[0].username
    });
  } catch (error) {
    console.error('Admin delete user error:', error);
    res.status(500).json({ error: 'Falha ao deletar usuário' });
  }
});

router.post('/reset', [
  body('token').isString(),
  body('newPassword').isLength({ min: 6 })
], async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    const users = await database.query('SELECT id FROM users WHERE reset_token = ? AND reset_expires > NOW()', [token]);
    if (!users.length) return res.status(400).json({ error: 'Invalid or expired token' });
    const bcrypt = require('bcryptjs');
    const hash = await bcrypt.hash(newPassword, 12);
    await database.query('UPDATE users SET password_hash = ?, reset_token = NULL, reset_expires = NULL WHERE id = ?', [hash, users[0].id]);
    res.json({ message: 'Password reset successfully' });
  } catch (e) {
    console.error('reset error:', e);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// Alterar senha (usuário autenticado)
router.put('/change-password', authMiddleware, [
  body('currentPassword').notEmpty(),
  body('newPassword').isLength({ min: 6 })
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'Validation failed', details: errors.array() });
    }

    const userId = req.user.userId || req.user.id;
    const { currentPassword, newPassword } = req.body;

    const users = await database.query('SELECT password_hash FROM users WHERE id = ?', [userId]);
    if (!users.length) return res.status(404).json({ error: 'Usuário não encontrado' });

    const isValid = await bcrypt.compare(currentPassword, users[0].password_hash);
    if (!isValid) return res.status(401).json({ error: 'Senha atual incorreta', message: 'Senha atual incorreta' });

    const hash = await bcrypt.hash(newPassword, 12);
    await database.query('UPDATE users SET password_hash = ? WHERE id = ?', [hash, userId]);

    res.json({ message: 'Senha alterada com sucesso' });
  } catch (e) {
    console.error('change-password error:', e);
    res.status(500).json({ error: 'Falha ao alterar senha' });
  }
});

// Gerar token temporário para WhatsApp Bot
router.post('/whatsapp-token', async (req, res) => {
  try {
    const { userId } = req.body;
    
    if (!userId) {
      return res.status(400).json({ error: 'userId required' });
    }
    
    const users = await database.query('SELECT * FROM users WHERE id = ?', [userId]);
    if (!users.length) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    const user = users[0];
    
    // Gerar token JWT
    const token = jwt.sign(
      { userId: user.id, username: user.username, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: '1h' } // Token expira em 1 hora
    );
    
    res.json({ token });
    
  } catch (error) {
    console.error('WhatsApp token error:', error);
    res.status(500).json({ error: 'Failed to generate token' });
  }
});


// ============================================
// CLI DEVICE FLOW - Auth para CLI via OAuth
// ============================================

// POST /api/auth/cli-device - Gerar token temporário
router.post('/cli-device', async (req, res) => {
  try {
    const token = require('crypto').randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 min

    await database.query(
      'INSERT INTO cli_auth_tokens (token, expires_at, used) VALUES (?, ?, 0)',
      [token, expiresAt]
    );

    res.json({
      token,
      url: `${process.env.FRONTEND_URL}/cli-auth?token=${token}`,
      expiresIn: 600
    });
  } catch (error) {
    console.error('CLI device error:', error);
    res.status(500).json({ error: 'Failed to generate CLI auth token' });
  }
});

// GET /api/auth/cli-poll/:token - CLI faz polling aqui
router.get('/cli-poll/:token', async (req, res) => {
  try {
    const rows = await database.query(
      'SELECT * FROM cli_auth_tokens WHERE token = ? AND expires_at > NOW() AND used = 0',
      [req.params.token]
    );

    if (!rows.length) return res.status(404).json({ status: 'expired' });
    if (!rows[0].user_id) return res.json({ status: 'pending' });

    const users = await database.query('SELECT * FROM users WHERE id = ?', [rows[0].user_id]);
    if (!users.length) return res.status(404).json({ status: 'expired' });

    const user = users[0];
    const jwtToken = jwt.sign(
      { userId: user.id, username: user.username, email: user.email },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    await database.query(
      'UPDATE cli_auth_tokens SET used = 1 WHERE token = ?',
      [req.params.token]
    );

    res.json({
      status: 'authorized',
      token: jwtToken,
      username: user.username
    });
  } catch (error) {
    console.error('CLI poll error:', error);
    res.status(500).json({ error: 'Failed to poll CLI auth' });
  }
});

// PUT /api/auth/cli-device/:token - Frontend chama após OAuth
router.put('/cli-device/:token', authMiddleware, async (req, res) => {
  try {
    const rows = await database.query(
      'SELECT * FROM cli_auth_tokens WHERE token = ? AND expires_at > NOW() AND used = 0',
      [req.params.token]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Token inválido ou expirado' });
    }

    await database.query(
      'UPDATE cli_auth_tokens SET user_id = ? WHERE token = ?',
      [req.user.userId, req.params.token]
    );

    res.json({ message: 'Authorized successfully' });
  } catch (error) {
    console.error('CLI device authorize error:', error);
    res.status(500).json({ error: 'Failed to authorize CLI token' });
  }
});

// ============================================
// STARTUP COMMANDS - Comandos personalizados
// ============================================

// GET /api/auth/startup-commands - Obter comandos atuais
router.get('/startup-commands', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;

    const users = await database.query(
      'SELECT startup_command_nodejs, startup_command_python FROM users WHERE id = ?',
      [userId]
    );

    if (users.length === 0) {
      return res.status(404).json({ error: 'Usuário não encontrado' });
    }

    res.json({
      nodejs: users[0].startup_command_nodejs || 'npm install && npm start',
      python: users[0].startup_command_python || 'pip install -r requirements.txt && python main.py'
    });

  } catch (error) {
    console.error('Erro ao buscar comandos de inicialização:', error);
    res.status(500).json({ error: 'Erro ao buscar comandos' });
  }
});

// PUT /api/auth/startup-commands - Atualizar comandos
router.put('/startup-commands', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const { nodejs, python } = req.body;

    // Validação básica
    if (!nodejs || !python) {
      return res.status(400).json({ 
        error: 'Comandos para Node.js e Python são obrigatórios' 
      });
    }

    // Validação de tamanho (evitar comandos gigantes)
    if (nodejs.length > 1000 || python.length > 1000) {
      return res.status(400).json({ 
        error: 'Comandos muito longos (máximo 1000 caracteres cada)' 
      });
    }

    // Atualizar no banco
    await database.query(
      'UPDATE users SET startup_command_nodejs = ?, startup_command_python = ? WHERE id = ?',
      [nodejs.trim(), python.trim(), userId]
    );

    console.log(`✅ Comandos de inicialização atualizados para usuário ${userId}`);

    res.json({ 
      message: 'Comandos atualizados com sucesso',
      nodejs: nodejs.trim(),
      python: python.trim()
    });

  } catch (error) {
    console.error('Erro ao atualizar comandos de inicialização:', error);
    res.status(500).json({ error: 'Erro ao atualizar comandos' });
  }
});

// POST /api/auth/upgrade-plan - Removido: planos são pagos e gerenciados
// exclusivamente por /api/billing (sem coins).
router.post('/upgrade-plan', authMiddleware, (req, res) => {
  return res.status(410).json({
    error: 'Legacy coin plan upgrade removed',
    message: 'O upgrade por coins foi descontinuado. Escolha e pague um plano em /billing.'
  });
});

module.exports = router;
