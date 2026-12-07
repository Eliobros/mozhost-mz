// services/vpsPaymentService.js
// Pagamento da VPS (compra nova e renovação) com os gateways que já existem:
//   M-Pesa -> SkyWallet     e-Mola e cartão -> Debito Pay
// Os webhooks são os mesmos de /api/billing/webhook/*: quando o código do pedido
// não é de um plano de hospedagem, o billing.js entrega o evento a este serviço.
//
// Garantias:
//   - A VPS só é criada DEPOIS do pagamento confirmado, e UMA vez por pagamento:
//     a confirmação "reserva" o pagamento com um UPDATE condicional (status
//     pending/processing -> activating) e vps_instances.payment_id é UNIQUE.
//   - Se a AWS falhar depois do pagamento: até MAX_PROVISION_ATTEMPTS tentativas
//     automáticas (com espera crescente). Esgotadas, o pagamento vira
//     'refund_required', a VPS 'failed' e os admins são avisados.
//   - Renovação: estende o vencimento da MESMA VPS e marca o pagamento como pago
//     na mesma transação (nunca estende duas vezes).
//   - A chave privada (.pem) é guardada CRIPTOGRAFADA (AES-256-GCM, segredo VPS_KEY_SECRET)
//     em vps_instances.pending_key_enc até o cliente concluir o primeiro download; depois
//     é apagada do banco. Nunca vai para logs nem para respostas da API (exceto o download).
//     Sobrevive a reinícios do servidor. Chaves nunca baixadas são apagadas após
//     KEY_RETENTION_DAYS dias.
const crypto = require('crypto');
const database = require('../models/database');
const skywallet = require('./skywalletService');
const debito = require('./debitopayService');
const lightsail = require('./lightsailService');
const { getPlan, VPS_RULES } = require('../config/vpsPlans');
const vault = require('./vpsKeyVault');
const { notifyUser, alertAdmins } = require('./vpsNotify');
const { isOwner } = require('../utils/owner');

const METHODS = ['mpesa', 'emola', 'visa_mastercard'];
const MAX_PROVISION_ATTEMPTS = 3;
const RETRY_DELAYS_MIN = [2, 10]; // espera antes da 2ª e da 3ª tentativa
const LEASE_MIN = 10;             // tempo que uma tentativa "segura" o pagamento
const KEY_RETENTION_DAYS = 7;   // chave nunca baixada é apagada do banco depois disto
const KEY_LEASE_MIN = 2;        // enquanto um download está em andamento, outro pedido espera
const LIVE_STATUSES = "'provisioning','running','stopped','grace','deleting'"; // contam para o limite por cliente

class PurchaseError extends Error {
  constructor(code, httpStatus, message) {
    super(message);
    this.name = 'PurchaseError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const q = (sql, params) => database.query(sql, params);
const short = (text, n = 480) => String(text || '').replace(/\s+/g, ' ').slice(0, n);

// ===== Transação =====
async function withTransaction(fn) {
  const conn = await database.pool.getConnection();
  try {
    await conn.beginTransaction();
    const tx = { query: async (sql, params = []) => (await conn.execute(sql, params))[0] };
    const result = await fn(tx);
    await conn.commit();
    return result;
  } catch (error) {
    try { await conn.rollback(); } catch (_e) { /* já fechada */ }
    throw error;
  } finally {
    conn.release();
  }
}

// ===== Elegibilidade e limites (dentro da transação, com o usuário bloqueado) =====
async function assertEligibleToBuy(tx, userId) {
  if (isOwner(userId)) return;
  const rows = await tx.query(
    `SELECT u.plan, u.suspended_at,
            (SELECT b.expires_at FROM billing b
             WHERE b.user_id = u.id AND b.status = 'active' AND b.expires_at > NOW()
             ORDER BY b.expires_at DESC LIMIT 1) AS billing_expires
     FROM users u WHERE u.id = ?`,
    [userId]
  );
  const u = rows[0];
  if (!u) throw new PurchaseError('NOT_FOUND', 404, 'Usuário não encontrado');
  if (u.suspended_at) throw new PurchaseError('SUSPENDED', 402, 'A sua conta está suspensa. Renove o plano de hospedagem.');
  if (u.plan === 'free' || !u.billing_expires) {
    throw new PurchaseError('PAID_PLAN_REQUIRED', 403, 'Para comprar uma VPS é preciso ter um plano de hospedagem pago ativo.');
  }
}

async function assertUnderUserLimit(tx, userId) {
  const rows = await tx.query(
    `SELECT
       (SELECT COUNT(*) FROM vps_instances WHERE user_id = ? AND status IN (${LIVE_STATUSES})) AS live,
       (SELECT COUNT(*) FROM vps_payments WHERE user_id = ? AND kind = 'new' AND vps_id IS NULL
          AND status IN ('pending','processing','activating')) AS pending`,
    [userId, userId]
  );
  const total = Number(rows[0].live) + Number(rows[0].pending);
  if (total >= VPS_RULES.maxPerUser) {
    throw new PurchaseError('USER_LIMIT', 403, `Limite de ${VPS_RULES.maxPerUser} VPS por cliente atingido.`);
  }
}

function newOrderId() {
  // 5 + 15 = 20 caracteres alfanuméricos (limite do M-Pesa), sem hífen.
  return 'MZVPS' + crypto.randomBytes(8).toString('hex').slice(0, 15).toUpperCase();
}

function validateLabel(label) {
  const clean = String(label || '').trim();
  if (clean.length < 3 || clean.length > 60 || !/^[\p{L}\p{N} _.-]+$/u.test(clean)) {
    throw new PurchaseError('INVALID_NAME', 400, 'Dê um nome à VPS com 3 a 60 caracteres (letras, números, espaço, _ . -).');
  }
  return clean;
}

// ===== Criar a cobrança =====
/**
 * kind 'new': { userId, kind, planId, method, phone, label, user, ip, userAgent }
 * kind 'renewal': { userId, kind, vpsId, method, phone, user, ip, userAgent }
 * `user` = { email, username }
 */
async function createPayment(opts) {
  const { userId, kind = 'new', method, phone, user = {}, ip, userAgent } = opts;
  if (!['new', 'renewal'].includes(kind)) throw new PurchaseError('INVALID_INPUT', 400, 'Tipo inválido');
  if (!METHODS.includes(method)) throw new PurchaseError('INVALID_METHOD', 400, 'Método de pagamento inválido. Use mpesa, emola ou visa_mastercard.');
  const isCard = method === 'visa_mastercard';

  let msisdn = null;
  if (!isCard) {
    msisdn = method === 'emola' ? debito.normalizeEmolaPhone(phone) : skywallet.normalizeMsisdn(phone);
    if (!msisdn) {
      throw new PurchaseError('INVALID_PHONE', 400, method === 'emola'
        ? 'Número e-Mola inválido. Use um número Movitel que comece por 86 ou 87.'
        : 'Número M-Pesa inválido. Use um número Vodacom que comece por 84 ou 85.');
    }
  }
  let label = null;
  if (kind === 'new') {
    if (!getPlan(opts.planId)) throw new PurchaseError('INVALID_PLAN', 400, 'Plano de VPS inválido');
    label = validateLabel(opts.label);
    if (!vault.isConfigured()) {
      console.error('[VPS] VPS_KEY_SECRET ausente ou curta: vendas de VPS desativadas até configurar.');
      throw new PurchaseError('UNAVAILABLE', 503, 'Vendas de VPS indisponíveis neste momento. Tente mais tarde.');
    }
    // Não cobra se a AWS não tem espaço (limite de instâncias ou cota de IPs estáticos da região).
    let capacity;
    try {
      capacity = await lightsail.checkCapacity();
    } catch (error) {
      console.error('[VPS] não consegui verificar a capacidade na AWS:', error.message);
      throw new PurchaseError('UNAVAILABLE', 503, 'Vendas de VPS indisponíveis neste momento. Tente mais tarde.');
    }
    if (!capacity.ok) {
      console.error(`[VPS] SEM CAPACIDADE (${capacity.region}): ${capacity.reason}`);
      throw new PurchaseError('NO_CAPACITY', 503, 'Sem capacidade disponível neste momento. Tente mais tarde.');
    }
  }

  const orderId = newOrderId();
  const created = await withTransaction(async (tx) => {
    // Bloqueia a linha do usuário: duas compras simultâneas não passam juntas pelo limite.
    await tx.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
    let plan;
    let vpsId = null;
    if (kind === 'new') {
      await assertEligibleToBuy(tx, userId);
      await assertUnderUserLimit(tx, userId);
      const recent = await tx.query(
        `SELECT id FROM vps_payments WHERE user_id = ? AND kind = 'new' AND status IN ('pending','processing')
           AND created_at > NOW() - INTERVAL 3 MINUTE LIMIT 1`,
        [userId]
      );
      if (recent.length) throw new PurchaseError('DUPLICATE', 409, 'Já existe um pagamento a aguardar confirmação. Confirme o PIN ou aguarde alguns minutos.');
      plan = getPlan(opts.planId);
    } else {
      const rows = await tx.query(
        "SELECT id, plan_id, admin_hold FROM vps_instances WHERE id = ? AND user_id = ? AND status IN ('running','stopped','grace')",
        [opts.vpsId, userId]
      );
      if (!rows.length) throw new PurchaseError('NOT_FOUND', 404, 'VPS não encontrada ou não renovável.');
      if (rows[0].admin_hold) throw new PurchaseError('BLOCKED', 403, 'Esta VPS está bloqueada. Contacte o suporte.');
      plan = getPlan(rows[0].plan_id);
      vpsId = rows[0].id;
      const open = await tx.query(
        "SELECT id FROM vps_payments WHERE vps_id = ? AND kind = 'renewal' AND status IN ('pending','processing','activating') LIMIT 1",
        [vpsId]
      );
      if (open.length) throw new PurchaseError('DUPLICATE', 409, 'Já existe uma renovação a aguardar confirmação para esta VPS.');
    }
    const amount = plan.price_by_method[method];
    const result = await tx.query(
      `INSERT INTO vps_payments (user_id, vps_id, kind, plan_id, bundle_id, vps_label, amount, currency, method, reference_code, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'MZN', ?, ?, 'pending')`,
      [userId, vpsId, kind, plan.id, plan.bundleId, label, amount, method, orderId]
    );
    return { paymentId: result.insertId, plan, amount };
  });

  const { paymentId, plan, amount } = created;
  let checkoutUrl = null;
  try {
    if (method === 'mpesa') {
      await skywallet.requestPayment({ msisdn, amount, description: `MozHost ${plan.name}`, orderId });
    } else if (method === 'emola') {
      const r = await debito.requestEmolaPayment({
        phone: msisdn, amount, orderId, customerEmail: user.email, customerName: user.username, customerIp: ip, userAgent
      });
      await q('UPDATE vps_payments SET transaction_id = ? WHERE id = ?', [r.paymentId, paymentId]);
    } else {
      const r = await debito.requestCardPayment({
        amount, orderId, customerEmail: user.email, customerName: user.username, customerIp: ip, userAgent,
        returnUrl: `${process.env.FRONTEND_URL || 'https://mozhost.shop'}/vps?payment=${paymentId}`
      });
      checkoutUrl = r.checkoutUrl;
      await q('UPDATE vps_payments SET transaction_id = ? WHERE id = ?', [r.paymentId, paymentId]);
    }
    await q("UPDATE vps_payments SET status = 'processing' WHERE id = ? AND status = 'pending'", [paymentId]);
  } catch (error) {
    console.error(`[VPS] erro ao pedir o pagamento ${paymentId} (${method}):`, error.message);
    const notConfigured = ['SKYWALLET_NOT_CONFIGURED', 'DEBITOPAY_NOT_CONFIGURED'].includes(error.code);
    if (error.definitive || isCard || notConfigured) {
      await q("UPDATE vps_payments SET status = 'failed', last_error = ? WHERE id = ?", [short(error.message), paymentId]);
      throw new PurchaseError('GATEWAY', 502, 'Não foi possível enviar o pedido de pagamento. Verifique o número e tente novamente.');
    }
    // Timeout/rede/5xx: o pedido pode ter sido enviado. Fica em processamento; webhook e reconciliação decidem.
    await q("UPDATE vps_payments SET status = 'processing' WHERE id = ? AND status = 'pending'", [paymentId]);
  }

  console.log(`[VPS] pagamento ${paymentId} criado: ${kind} ${plan.id} ${amount} MZN ${method} (${orderId})`);
  const instructions = isCard
    ? ['Será redirecionado para a página segura de pagamento com cartão',
       `Valor: ${amount} MT`,
       'No extrato do cartão a cobrança aparece como EASYHOST (processadora de pagamentos)']
    : ['Aguarde a notificação no seu telemóvel',
       `Digite o seu PIN ${method === 'emola' ? 'e-Mola' : 'M-Pesa'} para confirmar`,
       `Valor: ${amount} MT`];
  return { paymentId, referenceCode: orderId, kind, plan: plan.id, planName: plan.name, amount, currency: 'MZN', method, status: 'processing', paymentUrl: checkoutUrl, instructions };
}

// ===== Confirmação =====
async function getRemote(payment) {
  if (payment.method === 'mpesa') return skywallet.getStatus(payment.reference_code);
  if (!payment.transaction_id) return { status: 'pending' };
  return debito.getStatus(payment.transaction_id);
}

/** Aplica o estado do gateway ao pagamento. Devolve 'success' | 'failed' | 'pending' | 'mismatch'. */
async function applyRemoteStatus(payment, remote) {
  if (remote.status === 'success') {
    if (Number(remote.amount) !== Number(payment.amount) || remote.currency !== 'MZN') {
      console.error(`[VPS] pagamento ${payment.id}: valor/moeda não conferem (local ${payment.amount} MZN, gateway ${remote.amount} ${remote.currency}). Não ativado.`);
      if (!payment.admin_notified_at) {
        await q('UPDATE vps_payments SET admin_notified_at = NOW() WHERE id = ? AND admin_notified_at IS NULL', [payment.id]);
        await alertAdmins('Pagamento de VPS com valor diferente', `Pagamento ${payment.id} (${payment.reference_code}): esperado ${payment.amount} MZN, o gateway confirmou ${remote.amount} ${remote.currency}. A VPS NÃO foi ativada; verifique no portal do gateway.`);
      }
      return 'mismatch';
    }
    await claimAndFulfill(payment.id);
    return 'success';
  }
  if (remote.status === 'failed') {
    await q(
      "UPDATE vps_payments SET status = 'failed', last_error = ? WHERE id = ? AND status IN ('pending','processing')",
      [short(remote.error || 'Pagamento não realizado'), payment.id]
    );
    return 'failed';
  }
  return 'pending';
}

const inFlight = new Set();

/** Reserva o pagamento (só um fluxo consegue) e cumpre o pedido em segundo plano. */
async function claimAndFulfill(paymentId, { background = true } = {}) {
  const claim = await q(
    `UPDATE vps_payments SET status = 'activating', paid_at = NOW(), next_retry_at = DATE_ADD(NOW(), INTERVAL ${LEASE_MIN} MINUTE)
     WHERE id = ? AND status IN ('pending','processing')`,
    [paymentId]
  );
  if (!claim.affectedRows) return false; // outro fluxo já tratou este pagamento
  const run = () => fulfill(paymentId).catch((e) => console.error(`[VPS] erro ao cumprir o pagamento ${paymentId}:`, e.message));
  if (background) setImmediate(run); else await run();
  return true;
}

class FatalFulfillError extends Error {}

async function fulfill(paymentId) {
  if (inFlight.has(paymentId)) return;
  inFlight.add(paymentId);
  try {
    const rows = await q("SELECT * FROM vps_payments WHERE id = ? AND status = 'activating'", [paymentId]);
    const payment = rows[0];
    if (!payment) return;
    await q(
      `UPDATE vps_payments SET provision_attempts = provision_attempts + 1, next_retry_at = DATE_ADD(NOW(), INTERVAL ${LEASE_MIN} MINUTE) WHERE id = ?`,
      [paymentId]
    );
    const attempt = payment.provision_attempts + 1;
    try {
      if (payment.kind === 'new') await fulfillNew(payment);
      else await fulfillRenewal(payment);
    } catch (error) {
      await handleFulfillFailure(payment, attempt, error);
    }
  } finally {
    inFlight.delete(paymentId);
  }
}

async function fulfillNew(p) {
  // Sem o segredo não dá para guardar a chave com segurança: nem começa (vai para reembolso).
  if (!vault.isConfigured()) throw new FatalFulfillError('VPS_KEY_SECRET não configurada');

  // Limite por cliente também no momento de criar (defesa extra).
  const others = await q(
    `SELECT COUNT(*) AS n FROM vps_instances WHERE user_id = ? AND status IN (${LIVE_STATUSES}) AND (payment_id IS NULL OR payment_id <> ?)`,
    [p.user_id, p.id]
  );
  if (Number(others[0].n) >= VPS_RULES.maxPerUser) throw new FatalFulfillError('Limite de VPS por cliente atingido');

  // Linha da VPS (única por pagamento: payment_id é UNIQUE).
  let row = (await q('SELECT * FROM vps_instances WHERE payment_id = ?', [p.id]))[0];
  if (!row) {
    try {
      const ins = await q(
        `INSERT INTO vps_instances (user_id, payment_id, name, aws_name, plan_id, bundle_id, status)
         VALUES (?, ?, ?, ?, ?, ?, 'provisioning')`,
        [p.user_id, p.id, p.vps_label || 'VPS', `tmp-${p.id}`, p.plan_id, p.bundle_id]
      );
      row = { id: ins.insertId, aws_name: `tmp-${p.id}`, key_pair_name: null };
    } catch (error) {
      if (error.code !== 'ER_DUP_ENTRY') throw error;
      row = (await q('SELECT * FROM vps_instances WHERE payment_id = ?', [p.id]))[0];
    }
  } else if (row.status === 'running') {
    // Já criada numa tentativa anterior; só falta fechar o pagamento.
    await q("UPDATE vps_payments SET status = 'paid', next_retry_at = NULL, last_error = NULL WHERE id = ? AND status = 'activating'", [p.id]);
    return;
  } else if (String(row.aws_name).startsWith('mozhost-vps-')) {
    // Tentativa anterior pode ter deixado recursos na AWS: limpa antes de repetir.
    await lightsail.deleteInstance(row.aws_name, row.key_pair_name).catch((e) => console.error(`[VPS] limpeza de ${row.aws_name} falhou:`, e.message));
  }

  // Grava os nomes ANTES de falar com a AWS: assim o detector de órfãos os reconhece.
  const names = lightsail.buildNames(row.id);
  await q('UPDATE vps_instances SET aws_name = ?, key_pair_name = ?, status = ? WHERE id = ?', [names.awsName, names.keyPairName, 'provisioning', row.id]);
  await q('UPDATE vps_payments SET vps_id = ? WHERE id = ?', [row.id, p.id]);

  const result = await lightsail.provision({ vpsId: row.id, userId: p.user_id, planId: p.plan_id, names });
  // Cifra ANTES de gravar; o contexto "vps:<id>" amarra o texto cifrado a esta VPS.
  const encryptedKey = vault.encrypt(result.privateKeyPem, `vps:${row.id}`);

  await withTransaction(async (tx) => {
    const done = await tx.query(
      `UPDATE vps_instances SET status = 'running', public_ip = ?, activated_at = NOW(),
         expires_at = DATE_ADD(NOW(), INTERVAL ${Number(VPS_RULES.periodDays)} DAY),
         pending_key_enc = ?, pending_key_lease_at = NULL
       WHERE id = ? AND status = 'provisioning'`,
      [result.publicIp, encryptedKey, row.id]
    );
    if (!done.affectedRows) throw new Error('Estado da VPS mudou durante a criação');
    await tx.query("UPDATE vps_payments SET status = 'paid', next_retry_at = NULL, last_error = NULL WHERE id = ? AND status = 'activating'", [p.id]);
  });
  console.log(`[VPS] VPS ${row.id} criada para o usuário ${p.user_id} (pagamento ${p.id})`);
  await notifyUser(p.user_id, {
    type: 'success',
    title: 'A sua VPS está pronta',
    message: `A VPS "${p.vps_label}" foi criada. Baixe agora a chave de acesso (.pem): ela só pode ser baixada uma vez.`
  });
}

async function fulfillRenewal(p) {
  const rows = await q('SELECT * FROM vps_instances WHERE id = ?', [p.vps_id]);
  const vps = rows[0];
  if (!vps || !['running', 'stopped', 'grace'].includes(vps.status)) {
    throw new FatalFulfillError('A VPS já não existe ou não pode ser renovada');
  }
  const wasGrace = vps.status === 'grace';
  // Atômico: marca o pagamento como pago E estende o vencimento, ou nada. Não estende duas vezes.
  await withTransaction(async (tx) => {
    const paid = await tx.query("UPDATE vps_payments SET status = 'paid', next_retry_at = NULL, last_error = NULL WHERE id = ? AND status = 'activating'", [p.id]);
    if (!paid.affectedRows) return;
    const ext = await tx.query(
      `UPDATE vps_instances SET
         expires_at = DATE_ADD(GREATEST(NOW(), COALESCE(expires_at, NOW())), INTERVAL ${Number(VPS_RULES.periodDays)} DAY),
         grace_ends_at = NULL, delete_warning_sent_at = NULL,
         status = IF(status = 'grace', 'stopped', status)
       WHERE id = ? AND status IN ('running','stopped','grace')`,
      [p.vps_id]
    );
    if (!ext.affectedRows) throw new FatalFulfillError('A VPS mudou de estado durante a renovação');
  });
  console.log(`[VPS] VPS ${p.vps_id} renovada (pagamento ${p.id})`);
  if (wasGrace) {
    // Estava parada por vencimento: volta a ligar. Se falhar, fica 'stopped' e o cliente pode iniciar.
    try {
      await lightsail.startInstance(vps.aws_name);
      await q("UPDATE vps_instances SET status = 'running' WHERE id = ? AND status = 'stopped'", [vps.id]);
    } catch (error) {
      console.error(`[VPS] renovada, mas não consegui ligar a VPS ${vps.id}:`, error.message);
    }
  }
  await notifyUser(p.user_id, { type: 'success', title: 'VPS renovada', message: `A VPS "${vps.name}" foi renovada por mais ${VPS_RULES.periodDays} dias.` });
}

async function handleFulfillFailure(p, attempt, error) {
  const fatal = error instanceof FatalFulfillError;
  console.error(`[VPS] falha ao cumprir o pagamento ${p.id} (tentativa ${attempt}/${MAX_PROVISION_ATTEMPTS}):`, error.code || '', error.message);
  if (!fatal && attempt < MAX_PROVISION_ATTEMPTS) {
    const delay = RETRY_DELAYS_MIN[Math.min(attempt - 1, RETRY_DELAYS_MIN.length - 1)];
    await q(
      `UPDATE vps_payments SET next_retry_at = DATE_ADD(NOW(), INTERVAL ${Number(delay)} MINUTE), last_error = ? WHERE id = ? AND status = 'activating'`,
      [short(error.message), p.id]
    );
    return;
  }
  // Sem mais tentativas: dinheiro recebido, serviço não entregue -> reembolso.
  const upd = await q(
    "UPDATE vps_payments SET status = 'refund_required', next_retry_at = NULL, last_error = ?, admin_notified_at = NOW() WHERE id = ? AND status = 'activating'",
    [short(error.message), p.id]
  );
  if (!upd.affectedRows) return;
  if (p.kind === 'new') {
    await q("UPDATE vps_instances SET status = 'failed', pending_key_enc = NULL, pending_key_lease_at = NULL WHERE payment_id = ? AND status = 'provisioning'", [p.id]);
    const inst = (await q('SELECT aws_name, key_pair_name FROM vps_instances WHERE payment_id = ?', [p.id]))[0];
    if (inst && String(inst.aws_name).startsWith('mozhost-vps-')) {
      await lightsail.deleteInstance(inst.aws_name, inst.key_pair_name).catch(() => {});
    }
  }
  await alertAdmins(
    'REEMBOLSO necessário: VPS paga e não entregue',
    `Pagamento ${p.id} (${p.reference_code}, ${p.amount} MZN via ${p.method}, usuário ${p.user_id}, ${p.kind}) foi confirmado mas a VPS não pôde ser entregue. Motivo: ${short(error.message, 200)}. Reembolse manualmente e marque como reembolsado.`
  );
  await notifyUser(p.user_id, {
    type: 'error',
    title: 'Não conseguimos criar a sua VPS',
    message: 'O pagamento foi confirmado, mas não foi possível entregar a VPS. A nossa equipa vai reembolsar o valor.'
  });
}

// ===== Entrada dos webhooks existentes (já validados pelo billing.js) =====
async function handleSkywalletWebhook(orderId) {
  const rows = await q("SELECT * FROM vps_payments WHERE reference_code = ? AND method = 'mpesa' AND status IN ('pending','processing')", [orderId]);
  if (!rows.length) return false;
  await applyRemoteStatus(rows[0], await skywallet.getStatus(orderId));
  return true;
}

async function handleDebitoWebhook(paymentId) {
  const rows = await q("SELECT * FROM vps_payments WHERE transaction_id = ? AND method IN ('emola','visa_mastercard') AND status IN ('pending','processing')", [paymentId]);
  if (!rows.length) return false;
  await applyRemoteStatus(rows[0], await debito.getStatus(paymentId));
  return true;
}

// ===== Rotinas periódicas =====
/** Rede de segurança para webhooks perdidos. */
async function reconcilePending() {
  try {
    const rows = await q(
      `SELECT * FROM vps_payments WHERE status = 'processing' AND created_at > NOW() - INTERVAL 6 HOUR
         AND created_at < NOW() - INTERVAL 1 MINUTE ORDER BY created_at ASC LIMIT 20`
    );
    for (const payment of rows) {
      try {
        await applyRemoteStatus(payment, await getRemote(payment));
      } catch (error) {
        console.warn(`[VPS] reconciliação do pagamento ${payment.id}: ${error.message}`);
      }
    }
  } catch (error) {
    console.error('[VPS] erro na reconciliação:', error.message);
  }
}

/** Repete as criações que falharam ou ficaram a meio (processo caiu). */
async function processProvisionRetries() {
  try {
    const due = await q("SELECT id FROM vps_payments WHERE status = 'activating' AND next_retry_at IS NOT NULL AND next_retry_at <= NOW() ORDER BY next_retry_at ASC LIMIT 5");
    for (const { id } of due) {
      const lease = await q(
        `UPDATE vps_payments SET next_retry_at = DATE_ADD(NOW(), INTERVAL ${LEASE_MIN} MINUTE)
         WHERE id = ? AND status = 'activating' AND next_retry_at <= NOW()`,
        [id]
      );
      if (lease.affectedRows) await fulfill(id);
    }
  } catch (error) {
    console.error('[VPS] erro nas tentativas de criação:', error.message);
  }
}

// ===== Consulta do cliente =====
const lastCheck = new Map();
const MESSAGES = {
  pending: 'A aguardar a confirmação do pagamento.',
  processing: 'A aguardar a confirmação do pagamento.',
  activating: 'Pagamento confirmado. A preparar a sua VPS...',
  paid: 'Concluído.',
  failed: 'O pagamento não foi concluído.',
  refund_required: 'O pagamento foi confirmado, mas não conseguimos entregar a VPS. Vamos reembolsar o valor.',
  refunded: 'Pagamento reembolsado.'
};

async function getPaymentForUser(userId, paymentId) {
  const rows = await q('SELECT * FROM vps_payments WHERE id = ? AND user_id = ?', [paymentId, userId]);
  let payment = rows[0];
  if (!payment) return null;
  // Não depende só do webhook: consulta o gateway (no máximo a cada 4 s por pagamento).
  if (['pending', 'processing'].includes(payment.status) && Date.now() - (lastCheck.get(payment.id) || 0) >= 4000) {
    lastCheck.set(payment.id, Date.now());
    try {
      await applyRemoteStatus(payment, await getRemote(payment));
      payment = (await q('SELECT * FROM vps_payments WHERE id = ?', [payment.id]))[0];
    } catch (_e) { /* gateway indisponível: mantém o estado local */ }
  }
  return {
    id: payment.id,
    kind: payment.kind,
    status: payment.status,
    message: MESSAGES[payment.status] || '',
    plan: payment.plan_id,
    amount: Number(payment.amount),
    currency: payment.currency,
    method: payment.method,
    referenceCode: payment.reference_code,
    vpsId: payment.vps_id,
    keyAvailable: payment.kind === 'new' && payment.status === 'paid' && await hasPendingKey(payment.id),
    createdAt: payment.created_at
  };
}

async function hasPendingKey(paymentId) {
  const rows = await q('SELECT pending_key_enc IS NOT NULL AS has FROM vps_instances WHERE payment_id = ?', [paymentId]);
  return !!(rows[0] && Number(rows[0].has));
}

/**
 * Entrega da chave: só o dono, de um pagamento 'new' já pago.
 * Devolve null (não há chave), { busy: true } (outro download em andamento),
 * { unreadable: true } (não foi possível decifrar) ou { pem, vpsId, complete, abort }.
 * A chave só é apagada do banco quando o download TERMINA (complete); se a conexão cair
 * antes (abort), ela continua disponível para uma nova tentativa. Um "lease" de
 * KEY_LEASE_MIN minutos garante que dois downloads simultâneos não saiam juntos.
 */
async function beginKeyDelivery(userId, paymentId) {
  const rows = await q("SELECT id, vps_id FROM vps_payments WHERE id = ? AND user_id = ? AND kind = 'new' AND status = 'paid'", [paymentId, userId]);
  if (!rows.length || !rows[0].vps_id) return null;
  const vpsId = rows[0].vps_id;

  const lease = await q(
    `UPDATE vps_instances SET pending_key_lease_at = NOW()
     WHERE id = ? AND pending_key_enc IS NOT NULL
       AND (pending_key_lease_at IS NULL OR pending_key_lease_at < DATE_SUB(NOW(), INTERVAL ${KEY_LEASE_MIN} MINUTE))`,
    [vpsId]
  );
  if (!lease.affectedRows) {
    const has = await q('SELECT 1 AS x FROM vps_instances WHERE id = ? AND pending_key_enc IS NOT NULL', [vpsId]);
    return has.length ? { busy: true } : null;
  }
  const release = () => q('UPDATE vps_instances SET pending_key_lease_at = NULL WHERE id = ? AND pending_key_enc IS NOT NULL', [vpsId]);

  let pem;
  try {
    const enc = (await q('SELECT pending_key_enc FROM vps_instances WHERE id = ?', [vpsId]))[0].pending_key_enc;
    pem = vault.decrypt(enc, `vps:${vpsId}`);
  } catch (error) {
    console.error(`[VPS] não consegui decifrar a chave da VPS ${vpsId}:`, error.message);
    await release();
    return { unreadable: true };
  }
  return {
    pem,
    vpsId,
    complete: () => q('UPDATE vps_instances SET pending_key_enc = NULL, pending_key_lease_at = NULL WHERE id = ?', [vpsId]),
    abort: release
  };
}

/** Apaga as chaves que ninguém baixou em KEY_RETENTION_DAYS dias. Devolve quantas apagou. */
async function purgeStaleKeys() {
  const res = await q(
    `UPDATE vps_instances SET pending_key_enc = NULL, pending_key_lease_at = NULL
     WHERE pending_key_enc IS NOT NULL AND activated_at IS NOT NULL
       AND activated_at < DATE_SUB(NOW(), INTERVAL ${KEY_RETENTION_DAYS} DAY)`
  );
  return res.affectedRows || 0;
}

// ===== Admin =====
async function listPayments(status) {
  const base = `SELECT p.id, p.user_id, p.vps_id, p.kind, p.plan_id, p.amount, p.currency, p.method, p.reference_code,
                       p.transaction_id, p.status, p.provision_attempts, p.last_error, p.admin_notified_at,
                       p.created_at, p.paid_at, p.refunded_at, u.username, u.email
                FROM vps_payments p JOIN users u ON u.id = p.user_id`;
  return status
    ? q(`${base} WHERE p.status = ? ORDER BY p.created_at DESC LIMIT 200`, [String(status)])
    : q(`${base} ORDER BY p.created_at DESC LIMIT 200`);
}

async function markRefunded(paymentId, note) {
  const res = await q(
    "UPDATE vps_payments SET status = 'refunded', refunded_at = NOW(), last_error = ? WHERE id = ? AND status = 'refund_required'",
    [short(note || 'Reembolsado manualmente'), paymentId]
  );
  return res.affectedRows > 0;
}

module.exports = {
  PurchaseError,
  METHODS,
  createPayment,
  handleSkywalletWebhook,
  handleDebitoWebhook,
  reconcilePending,
  processProvisionRetries,
  getPaymentForUser,
  beginKeyDelivery,
  purgeStaleKeys,
  KEY_RETENTION_DAYS,
  listPayments,
  markRefunded,
  // usados nos testes
  applyRemoteStatus,
  claimAndFulfill,
  fulfill,
  MAX_PROVISION_ATTEMPTS
};
