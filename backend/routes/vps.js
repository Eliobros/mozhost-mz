// routes/vps.js
// API das VPS (AWS Lightsail). Montada em /api/vps.
//
// Cliente (login obrigatório; cada rota só enxerga as VPS do próprio usuário):
//   GET  /plans                  planos e preços
//   GET  /                       minhas VPS
//   GET  /:id                    detalhes de uma VPS
//   POST /:id/start|stop|reboot  controle
//   GET  /:id/firewall           portas abertas
//   PUT  /:id/firewall           define as portas (a 22 é sempre mantida; a 25 é recusada)
//   POST /purchase               compra uma VPS (cria a cobrança; a VPS só nasce depois de paga)
//   POST /:id/renew              renova a MESMA VPS (+30 dias)
//   GET  /payments/:pid          estado do pagamento (e se a chave .pem está disponível)
//   POST /payments/:pid/key      baixa a chave .pem UMA única vez
// Admin (ADMIN_USER_IDS):
//   GET    /admin/all            todas as VPS (?status=)
//   GET    /admin/orphans        recursos na AWS sem registro no banco
//   POST   /admin/lifecycle/run  roda agora a rotina de vencimento/carência/exclusão
//   GET    /admin/2fa/status     o 2FA está ativo? (para a tela saber se vai pedir o código)
//   POST   /admin/2fa            { code } troca o código do Authenticator por uma confirmação de 15 min
// As ações destrutivas (parar/bloquear, liberar, apagar, reembolso, rotina) exigem essa confirmação
// no cabeçalho X-Admin-2FA quando ADMIN_TOTP_SECRET está configurado.
//   GET    /admin/payments       pagamentos de VPS (?status=refund_required)
//   POST   /admin/payments/:pid/refunded   marca um reembolso como feito
//   POST   /admin/:id/stop       para na hora e bloqueia o cliente de iniciar (admin_hold)
//   POST   /admin/:id/release    remove o bloqueio (não inicia a VPS)
//   DELETE /admin/:id            apaga na hora (irreversível; exige { confirm: true })
const express = require('express');
const rateLimit = require('express-rate-limit');
const authMiddleware = require('../middleware/auth');
const database = require('../models/database');
const lightsail = require('../services/lightsailService');
const vpsPayments = require('../services/vpsPaymentService');
const vpsLifecycle = require('../services/vpsLifecycleService');
const { isAdminUser } = require('../utils/admin');
const adminSecurity = require('../utils/adminSecurity');
const { VPS_PLANS, VPS_RULES } = require('../config/vpsPlans');

const router = express.Router();
router.use(authMiddleware);

const DAY_MS = 24 * 60 * 60 * 1000;
const ID_PATTERN = '/:id(\\d+)';

// ===== Utilitários =====
const COLUMN_LIST = [
  'id', 'user_id', 'name', 'aws_name', 'key_pair_name', 'plan_id', 'bundle_id', 'region', 'public_ip', 'status',
  'admin_hold', 'admin_hold_reason', 'activated_at', 'expires_at', 'grace_ends_at', 'created_at'
];
// payment_id e key_pending (a chave .pem aguarda download?) só como booleano: o texto cifrado
// nunca sai do banco por estas consultas.
const COLUMNS = `${COLUMN_LIST.join(', ')}, payment_id, (pending_key_enc IS NOT NULL) AS key_pending`;
const V_COLUMNS = `${COLUMN_LIST.map((c) => `v.${c}`).join(', ')}, v.payment_id, (v.pending_key_enc IS NOT NULL) AS key_pending`;

// Limita ações que chamam a AWS: 10 por minuto por usuário.
const actionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user?.userId || req.ip),
  message: { error: 'Muitas ações seguidas. Aguarde um minuto e tente novamente.' }
});

// Compras/renovações chamam o gateway de pagamento: 5 por minuto por usuário.
const purchaseLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user?.userId || req.ip),
  message: { error: 'Muitas tentativas de pagamento. Aguarde um minuto e tente novamente.' }
});

function sendPurchaseError(res, error) {
  if (error instanceof vpsPayments.PurchaseError) {
    return res.status(error.httpStatus).json({ error: error.message, code: error.code });
  }
  console.error('[VPS] erro no pagamento:', error.code || '', error.message);
  return res.status(500).json({ error: 'Falha ao processar o pagamento' });
}

async function loadContact(userId) {
  const rows = await database.query('SELECT username, email FROM users WHERE id = ?', [userId]);
  return rows[0] || {};
}

function requireAdmin(req, res, next) {
  if (!isAdminUser(req.user.userId)) return res.status(403).json({ error: 'Apenas administradores' });
  next();
}

// Passo extra (código do Authenticator) para ações destrutivas do painel de VPS.
// Sem ADMIN_TOTP_SECRET (transição) não exige nada; com ele, só passa quem confirmou nos últimos 15 min.
function requireStepUp(req, res, next) {
  const state = adminSecurity.totpState();
  if (state === 'off') return next();
  if (state === 'invalid') return res.status(503).json({ error: 'ADMIN_TOTP_SECRET inválido no servidor.' });
  if (adminSecurity.verifyStepUp(req.get('x-admin-2fa'), req.user.userId)) return next();
  return res.status(403).json({ error: 'Confirme com o código do Authenticator para continuar.', code: 'ADMIN_2FA_REQUIRED' });
}

function sendError(res, error, fallback = 'Erro ao processar o pedido') {
  const map = {
    INVALID_PORT: [400, error.message],
    INVALID_INPUT: [400, error.message],
    NOT_FOUND: [404, 'VPS não encontrada no provedor'],
    GLOBAL_LIMIT: [503, 'Capacidade temporariamente esgotada. Tente mais tarde.'],
    AWS_TIMEOUT: [504, 'O provedor demorou a responder. Tente novamente.']
  };
  const [status, message] = map[error.code] || [502, fallback];
  if (status >= 500) console.error(`[VPS] ${fallback}:`, error.code || '', error.message);
  return res.status(status).json({ error: message });
}

// Mapa nome -> estado real na AWS, com cache curto para não consultar a cada clique.
let liveCache = { at: 0, map: null };
async function getLiveMap(force = false) {
  if (!force && liveCache.map && Date.now() - liveCache.at < 10 * 1000) return liveCache.map;
  try {
    const instances = await lightsail.listAllInstances();
    const map = new Map(instances.map((i) => [i.name, { state: i.state?.name || null, ip: i.publicIpAddress || null }]));
    liveCache = { at: Date.now(), map };
    return map;
  } catch (error) {
    console.error('[VPS] Não consegui ler o estado real na AWS:', error.message);
    return null;
  }
}

const isExpired = (row) => !!row.expires_at && new Date(row.expires_at).getTime() <= Date.now();

// O cliente não vê aws_name, chave nem o motivo interno do bloqueio.
function toPublic(row, live) {
  const expires = row.expires_at ? new Date(row.expires_at) : null;
  const plan = VPS_PLANS.find((p) => p.id === row.plan_id);
  return {
    id: row.id,
    name: row.name,
    plan: row.plan_id,
    planName: plan?.name || row.plan_id,
    specs: plan ? { vcpu: plan.vcpu, ramGb: plan.ramGb, diskGb: plan.diskGb, transferGb: plan.transferGb } : null,
    region: row.region,
    publicIp: row.public_ip,
    status: row.status,
    liveState: live ? live.state : null,
    expiresAt: row.expires_at,
    daysLeft: expires ? Math.max(0, Math.ceil((expires.getTime() - Date.now()) / DAY_MS)) : null,
    expired: isExpired(row),
    graceEndsAt: row.status === 'grace' ? row.grace_ends_at : null,
    blockedBySupport: !!row.admin_hold,
    paymentId: row.payment_id || null,
    keyAvailable: !!Number(row.key_pending),
    createdAt: row.created_at
  };
}

// Guarda o IP novo quando a AWS troca (ex.: depois de parar e iniciar).
async function syncIp(row, live) {
  if (live && live.state === 'running' && live.ip && live.ip !== row.public_ip) {
    await database.query('UPDATE vps_instances SET public_ip = ? WHERE id = ?', [live.ip, row.id]);
    row.public_ip = live.ip;
  }
}

async function loadOwned(req, res) {
  const rows = await database.query(
    `SELECT ${COLUMNS} FROM vps_instances WHERE id = ? AND user_id = ? AND status <> 'deleted'`,
    [req.params.id, req.user.userId]
  );
  if (!rows.length) {
    res.status(404).json({ error: 'VPS não encontrada' });
    return null;
  }
  return rows[0];
}

// ===== Planos =====
router.get('/plans', (req, res) => {
  res.json({
    success: true,
    plans: VPS_PLANS.map(({ awsUsd, ...plan }) => plan), // custo da AWS não é público
    rules: { periodDays: VPS_RULES.periodDays, graceDays: VPS_RULES.graceDays, maxPerUser: VPS_RULES.maxPerUser }
  });
});

// ===== Admin (antes das rotas /:id) =====
router.get('/admin/2fa/status', requireAdmin, (req, res) => {
  const state = adminSecurity.totpState();
  res.json({ success: true, required: state === 'on', configured: state !== 'off' });
});

router.post('/admin/2fa', requireAdmin, async (req, res) => {
  try {
    if (adminSecurity.totpState() !== 'on') return res.status(409).json({ error: 'O 2FA não está configurado no servidor.' });
    const key = `vps:${req.user.userId}:${req.ip}`;
    const lock = adminSecurity.lockStatus(key);
    if (lock.locked) {
      res.set('Retry-After', String(lock.retryAfterS));
      return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.', retryAfter: lock.retryAfterS });
    }
    if (!adminSecurity.verifyAndConsume(adminSecurity.rawTotpSecret(), req.body?.code)) {
      adminSecurity.recordFailure(key);
      console.warn(`[VPS][ADMIN] código 2FA inválido (usuário ${req.user.userId}, ${req.ip})`);
      return res.status(401).json({ error: 'Código inválido ou já usado. Aguarde o próximo código do Authenticator.' });
    }
    adminSecurity.recordSuccess(key);
    console.log(`[VPS][ADMIN] 2FA confirmado (usuário ${req.user.userId})`);
    res.json({ success: true, token: adminSecurity.issueStepUp(req.user.userId), expiresIn: adminSecurity.STEP_UP_TTL_S });
  } catch (error) {
    sendError(res, error, 'Falha ao confirmar o código');
  }
});

router.get('/admin/all', requireAdmin, async (req, res) => {
  try {
    const status = req.query.status;
    const rows = status
      ? await database.query(
          `SELECT ${V_COLUMNS}, u.username, u.email
           FROM vps_instances v JOIN users u ON u.id = v.user_id WHERE v.status = ? ORDER BY v.created_at DESC LIMIT 200`,
          [String(status)]
        )
      : await database.query(
          `SELECT ${V_COLUMNS}, u.username, u.email
           FROM vps_instances v JOIN users u ON u.id = v.user_id ORDER BY v.created_at DESC LIMIT 200`
        );
    const live = await getLiveMap(true);
    res.json({
      success: true,
      vps: rows.map((r) => ({
        ...toPublic(r, live?.get(r.aws_name)),
        userId: r.user_id,
        username: r.username,
        email: r.email,
        awsName: r.aws_name,
        adminHoldReason: r.admin_hold_reason
      }))
    });
  } catch (error) {
    sendError(res, error, 'Falha ao listar VPS');
  }
});

router.get('/admin/payments', requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, payments: await vpsPayments.listPayments(req.query.status) });
  } catch (error) {
    sendError(res, error, 'Falha ao listar pagamentos');
  }
});

router.post('/admin/payments/:pid(\\d+)/refunded', requireAdmin, requireStepUp, async (req, res) => {
  try {
    const done = await vpsPayments.markRefunded(req.params.pid, req.body?.note);
    if (!done) return res.status(409).json({ error: 'Este pagamento não está a aguardar reembolso.' });
    console.log(`[VPS] admin ${req.user.userId} marcou o pagamento ${req.params.pid} como reembolsado`);
    res.json({ success: true });
  } catch (error) {
    sendError(res, error, 'Falha ao marcar o reembolso');
  }
});

router.post('/admin/lifecycle/run', requireAdmin, requireStepUp, actionLimiter, async (req, res) => {
  try {
    console.log(`[VPS] admin ${req.user.userId} rodou a rotina de ciclo de vida manualmente`);
    res.json({ success: true, summary: await vpsLifecycle.runLifecycle({ forceOrphanCheck: true }) });
  } catch (error) {
    sendError(res, error, 'Falha ao rodar a rotina');
  }
});

router.get('/admin/orphans', requireAdmin, async (req, res) => {
  try {
    res.json({ success: true, ...(await lightsail.findOrphans()) });
  } catch (error) {
    sendError(res, error, 'Falha ao procurar órfãos');
  }
});

async function loadAnyById(req, res) {
  const rows = await database.query(`SELECT ${COLUMNS} FROM vps_instances WHERE id = ?`, [req.params.id]);
  if (!rows.length) {
    res.status(404).json({ error: 'VPS não encontrada' });
    return null;
  }
  return rows[0];
}

router.post(`/admin/:id(\\d+)/stop`, requireAdmin, requireStepUp, actionLimiter, async (req, res) => {
  try {
    const row = await loadAnyById(req, res);
    if (!row) return;
    if (['deleted', 'deleting'].includes(row.status)) return res.status(409).json({ error: 'VPS já apagada' });
    const reason = String(req.body?.reason || 'Parada pelo administrador').slice(0, 255);
    // Primeiro bloqueia (o cliente deixa de poder iniciar), depois para na AWS.
    await database.query(
      "UPDATE vps_instances SET admin_hold = 1, admin_hold_reason = ?, status = IF(status = 'running', 'stopped', status) WHERE id = ?",
      [reason, row.id]
    );
    await lightsail.stopInstance(row.aws_name);
    console.log(`[VPS] admin ${req.user.userId} parou a VPS ${row.id}: ${reason}`);
    res.json({ success: true, message: 'VPS parada e bloqueada.' });
  } catch (error) {
    sendError(res, error, 'Falha ao parar a VPS');
  }
});

router.post(`/admin/:id(\\d+)/release`, requireAdmin, requireStepUp, async (req, res) => {
  try {
    const row = await loadAnyById(req, res);
    if (!row) return;
    await database.query('UPDATE vps_instances SET admin_hold = 0, admin_hold_reason = NULL WHERE id = ?', [row.id]);
    console.log(`[VPS] admin ${req.user.userId} liberou a VPS ${row.id}`);
    res.json({ success: true, message: 'Bloqueio removido. A VPS continua parada até o cliente iniciar.' });
  } catch (error) {
    sendError(res, error, 'Falha ao liberar a VPS');
  }
});

router.delete(`/admin/:id(\\d+)`, requireAdmin, requireStepUp, actionLimiter, async (req, res) => {
  try {
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: 'Apagar é irreversível. Envie { "confirm": true } para confirmar.' });
    }
    const row = await loadAnyById(req, res);
    if (!row) return;
    // Só um pedido consegue "reservar" a exclusão; 'provisioning' não pode (compra em andamento).
    const claim = await database.query(
      "UPDATE vps_instances SET status = 'deleting' WHERE id = ? AND status IN ('running', 'stopped', 'grace', 'failed', 'deleting')",
      [row.id]
    );
    if (!claim.affectedRows) {
      return res.status(409).json({ error: 'Esta VPS não pode ser apagada agora (em criação ou já apagada).' });
    }
    await lightsail.deleteInstance(row.aws_name, row.key_pair_name);
    await database.query("UPDATE vps_instances SET status = 'deleted', deleted_at = NOW(), public_ip = NULL, pending_key_enc = NULL, pending_key_lease_at = NULL WHERE id = ?", [row.id]);
    console.log(`[VPS] admin ${req.user.userId} APAGOU a VPS ${row.id} (${row.aws_name})`);
    res.json({ success: true, message: 'VPS apagada.' });
  } catch (error) {
    sendError(res, error, 'Falha ao apagar a VPS (pode tentar de novo)');
  }
});

// ===== Cliente =====
router.get('/', async (req, res) => {
  try {
    const rows = await database.query(
      `SELECT ${COLUMNS} FROM vps_instances WHERE user_id = ? AND status <> 'deleted' ORDER BY created_at DESC`,
      [req.user.userId]
    );
    const live = await getLiveMap();
    for (const row of rows) await syncIp(row, live?.get(row.aws_name));
    res.json({ success: true, vps: rows.map((r) => toPublic(r, live?.get(r.aws_name))) });
  } catch (error) {
    sendError(res, error, 'Falha ao listar as VPS');
  }
});

// ===== Compra e pagamento =====
router.post('/purchase', purchaseLimiter, async (req, res) => {
  try {
    const { planId, method, phone, name } = req.body || {};
    const user = await loadContact(req.user.userId);
    const result = await vpsPayments.createPayment({
      userId: req.user.userId, kind: 'new', planId, method, phone, label: name,
      user, ip: req.ip, userAgent: req.get('User-Agent')
    });
    res.status(201).json({ success: true, ...result });
  } catch (error) {
    sendPurchaseError(res, error);
  }
});

router.post(`${ID_PATTERN}/renew`, purchaseLimiter, async (req, res) => {
  try {
    const { method, phone } = req.body || {};
    const user = await loadContact(req.user.userId);
    const result = await vpsPayments.createPayment({
      userId: req.user.userId, kind: 'renewal', vpsId: Number(req.params.id), method, phone,
      user, ip: req.ip, userAgent: req.get('User-Agent')
    });
    res.status(201).json({ success: true, ...result });
  } catch (error) {
    sendPurchaseError(res, error);
  }
});

router.get('/payments/:pid(\\d+)', async (req, res) => {
  try {
    const payment = await vpsPayments.getPaymentForUser(req.user.userId, Number(req.params.pid));
    if (!payment) return res.status(404).json({ error: 'Pagamento não encontrado' });
    res.json({ success: true, payment });
  } catch (error) {
    sendError(res, error, 'Falha ao consultar o pagamento');
  }
});

// POST (e não GET) para o navegador não pré-carregar nem guardar em cache.
// A chave só é apagada do banco quando o download TERMINA; se a conexão cair antes, continua
// disponível para outra tentativa. Dois downloads ao mesmo tempo: só um sai.
router.post('/payments/:pid(\\d+)/key', async (req, res) => {
  try {
    const key = await vpsPayments.beginKeyDelivery(req.user.userId, Number(req.params.pid));
    if (!key) {
      return res.status(404).json({ error: 'A chave já foi baixada ou expirou. Contacte o suporte se precisar de ajuda.' });
    }
    if (key.busy) return res.status(409).json({ error: 'Já existe um download em andamento. Aguarde um instante.' });
    if (key.unreadable) return res.status(500).json({ error: 'Não foi possível recuperar a chave. Contacte o suporte.' });
    let finished = false;
    res.on('finish', () => {
      finished = true;
      key.complete().catch((e) => console.error(`[VPS] ATENÇÃO: não consegui apagar a chave da VPS ${key.vpsId} após o download:`, e.message));
    });
    res.on('close', () => {
      if (!finished) key.abort().catch((e) => console.error('[VPS] não consegui liberar a chave após download interrompido:', e.message));
    });
    res.set({
      'Content-Type': 'application/x-pem-file',
      'Content-Disposition': `attachment; filename="mozhost-vps-${key.vpsId}.pem"`,
      'Cache-Control': 'no-store'
    });
    res.send(key.pem);
  } catch (error) {
    sendError(res, error, 'Falha ao entregar a chave');
  }
});

router.get(ID_PATTERN, async (req, res) => {
  try {
    const row = await loadOwned(req, res);
    if (!row) return;
    const live = await getLiveMap();
    const state = live?.get(row.aws_name);
    await syncIp(row, state);
    res.json({ success: true, vps: toPublic(row, state) });
  } catch (error) {
    sendError(res, error, 'Falha ao ler a VPS');
  }
});

// Controle. A AWS aplica o comando de forma assíncrona: o estado real aparece em liveState.
async function control(req, res, action) {
  try {
    const row = await loadOwned(req, res);
    if (!row) return;
    if (['provisioning', 'failed', 'deleting'].includes(row.status)) {
      return res.status(409).json({ error: 'Esta VPS não está disponível para essa ação.' });
    }
    if (action === 'start') {
      if (row.admin_hold) return res.status(403).json({ error: 'Esta VPS está bloqueada. Contacte o suporte.' });
      if (row.status === 'grace' || isExpired(row)) {
        return res.status(402).json({ error: 'A VPS venceu. Renove para voltar a usá-la.', expired: true });
      }
    }
    if (action === 'reboot' && row.status !== 'running') {
      return res.status(409).json({ error: 'Só é possível reiniciar uma VPS ligada.' });
    }
    if (action === 'stop' && row.status === 'grace') {
      return res.status(409).json({ error: 'A VPS já está parada por vencimento.' });
    }

    if (action === 'start') {
      await lightsail.startInstance(row.aws_name);
      await database.query("UPDATE vps_instances SET status = 'running' WHERE id = ? AND status = 'stopped'", [row.id]);
    } else if (action === 'stop') {
      await lightsail.stopInstance(row.aws_name);
      await database.query("UPDATE vps_instances SET status = 'stopped' WHERE id = ? AND status = 'running'", [row.id]);
    } else {
      await lightsail.rebootInstance(row.aws_name);
    }
    liveCache = { at: 0, map: null };
    console.log(`[VPS] usuário ${req.user.userId}: ${action} na VPS ${row.id}`);
    const messages = {
      start: 'A iniciar. O IP público continua o mesmo.',
      stop: 'A parar.',
      reboot: 'A reiniciar.'
    };
    res.status(202).json({ success: true, message: messages[action] });
  } catch (error) {
    sendError(res, error, `Falha ao executar ${action}`);
  }
}
router.post(`${ID_PATTERN}/start`, actionLimiter, (req, res) => control(req, res, 'start'));
router.post(`${ID_PATTERN}/stop`, actionLimiter, (req, res) => control(req, res, 'stop'));
router.post(`${ID_PATTERN}/reboot`, actionLimiter, (req, res) => control(req, res, 'reboot'));

// ===== Firewall =====
router.get(`${ID_PATTERN}/firewall`, async (req, res) => {
  try {
    const row = await loadOwned(req, res);
    if (!row) return;
    if (['provisioning', 'failed', 'deleting'].includes(row.status)) {
      return res.status(409).json({ error: 'Esta VPS não está disponível.' });
    }
    const ports = await lightsail.getOpenPorts(row.aws_name);
    res.json({ success: true, ports, alwaysOpen: [22], neverAllowed: [25], maxExtraRules: 20 });
  } catch (error) {
    sendError(res, error, 'Falha ao ler o firewall');
  }
});

router.put(`${ID_PATTERN}/firewall`, actionLimiter, async (req, res) => {
  try {
    const row = await loadOwned(req, res);
    if (!row) return;
    if (!['running', 'stopped'].includes(row.status)) {
      return res.status(409).json({ error: 'Não é possível alterar o firewall nesta VPS.' });
    }
    if (row.admin_hold) return res.status(403).json({ error: 'Esta VPS está bloqueada. Contacte o suporte.' });
    if (!Array.isArray(req.body?.ports)) {
      return res.status(400).json({ error: 'Envie { "ports": [ { "port": 80, "protocol": "tcp" } ] }' });
    }
    // Valida tudo (inclusive a porta 25) antes de falar com a AWS.
    const applied = await lightsail.setFirewall(row.aws_name, req.body.ports);
    console.log(`[VPS] usuário ${req.user.userId}: firewall da VPS ${row.id} -> ${applied.map((p) => `${p.protocol}/${p.fromPort}${p.toPort !== p.fromPort ? '-' + p.toPort : ''}`).join(', ')}`);
    res.json({ success: true, ports: applied });
  } catch (error) {
    sendError(res, error, 'Falha ao alterar o firewall');
  }
});

module.exports = router;
