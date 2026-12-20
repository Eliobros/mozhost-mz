// routes/billing.js - Pagamentos diretos com dinheiro real
// Integrado com Alauda API (M-Pesa, e-Mola, MercadoPago)
const express = require('express');
const router = express.Router();
const skywallet = require('../services/skywalletService');
const debito = require('../services/debitopayService');
const { isAdminUser } = require('../utils/admin');
const PDFDocument = require('pdfkit');
const database = require('../models/database');
const dockerManager = require('../utils/docker-manager');
const authenticateToken = require('../middleware/auth');
const { sendPlanActivatedEmail } = require('../utils/email');

// Dispara o email de plano ativado/renovado sem quebrar o fluxo de ativação
// se o envio falhar (ex: Resend fora do ar).
async function notifyPlanActivated(user, plan, { currency, amount, isScheduled, expiresAt }) {
  try {
    if (!user?.email) return;
    await sendPlanActivatedEmail({
      toEmail: user.email,
      toName: user.username,
      planName: plan.name,
      amount: parseFloat(amount).toFixed(2),
      currency: currency === 'BRL' ? 'R$' : 'MT',
      isRenewal: !isScheduled,
      isScheduled,
      expiresAt,
      pendingPlanName: isScheduled ? plan.name : null
    });
    console.log(`📧 Email de plano ${isScheduled ? 'agendado' : 'ativado'} enviado para ${user.email}`);
  } catch (e) {
    console.error('Erro ao enviar email de plano ativado:', e.message);
  }
}


// ===== PLANOS =====
const PLANS = [
  {
    id: 'starter',
    name: 'Starter',
    price_mt: 150,
    // Preço cobrado por método. SkyWallet (M-Pesa: 3% + 5%) e Debito Pay (e-Mola e cartão)
    // retêm 8% em todos os métodos, repassados ao cliente: o líquido cobre o preço do plano.
    price_by_method: { mpesa: 165, emola: 165, visa_mastercard: 165 },
    price_brl: 15,
    period: 'month',
    max_containers: 3,
    max_ram_mb: 512,
    max_storage_mb: 2048,
    features: ['3 containers', '512MB RAM', '2GB Storage', 'Subdomínio grátis', 'Terminal Web']
  },
  {
    id: 'basic',
    name: 'Basic',
    price_mt: 350,
    // Preço cobrado por método. SkyWallet (M-Pesa: 3% + 5%) e Debito Pay (e-Mola e cartão)
    // retêm 8% em todos os métodos, repassados ao cliente: o líquido cobre o preço do plano.
    price_by_method: { mpesa: 385, emola: 385, visa_mastercard: 385 },
    price_brl: 35,
    period: 'month',
    max_containers: 5,
    max_ram_mb: 1024,
    max_storage_mb: 5120,
    features: ['5 containers', '1GB RAM', '5GB Storage', 'Domínio customizado', 'Suporte prioritário'],
    popular: true
  },
  {
    id: 'pro',
    name: 'Pro',
    price_mt: 700,
    // Preço cobrado por método. SkyWallet (M-Pesa: 3% + 5%) e Debito Pay (e-Mola e cartão)
    // retêm 8% em todos os métodos, repassados ao cliente: o líquido cobre o preço do plano.
    price_by_method: { mpesa: 765, emola: 765, visa_mastercard: 765 },
    price_brl: 70,
    period: 'month',
    max_containers: 10,
    max_ram_mb: 2048,
    max_storage_mb: 10240,
    features: ['10 containers', '2GB RAM', '10GB Storage', 'SSL grátis', 'Suporte VIP', 'Backups diários']
  },
  {
    id: 'business',
    name: 'Business',
    price_mt: 1500,
    // Preço cobrado por método. SkyWallet (M-Pesa: 3% + 5%) e Debito Pay (e-Mola e cartão)
    // retêm 8% em todos os métodos, repassados ao cliente: o líquido cobre o preço do plano.
    price_by_method: { mpesa: 1635, emola: 1635, visa_mastercard: 1635 },
    price_brl: 150,
    period: 'month',
    max_containers: 25,
    max_ram_mb: 4096,
    max_storage_mb: 25600,
    features: ['25 containers', '4GB RAM', '25GB Storage', 'SSL grátis', 'Suporte 24/7', 'Backups diários', 'IP dedicado']
  }
];

const PLAN_RANK = { starter: 1, basic: 2, pro: 3, business: 4 };

// ===== GET /api/billing/plans =====
router.get('/plans', (req, res) => {
  res.json({ success: true, plans: PLANS });
});

// ===== GET /api/billing/current =====
router.get('/current', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;

    const accountService = require('../services/accountService');
    const accountStatus = await accountService.getAccountStatus(userId);
    if (!accountStatus.found) return res.status(404).json({ error: 'Usuário não encontrado' });

    const users = await database.query(
      'SELECT plan, pending_plan, max_containers, max_ram_mb, max_storage_mb, coins, free_trial_ends FROM users WHERE id = ?',
      [userId]
    );

    if (!users.length) return res.status(404).json({ error: 'Usuário não encontrado' });

    const user = users[0];

    // Buscar última billing ativa
    const activeBilling = await database.query(
      `SELECT * FROM billing 
       WHERE user_id = ? AND status = 'active' AND expires_at > NOW()
       ORDER BY expires_at DESC LIMIT 1`,
      [userId]
    );

    // Contar containers ativos
    const containerCount = await database.query(
      'SELECT COUNT(*) as count FROM containers WHERE user_id = ?',
      [userId]
    );

    res.json({
      success: true,
      current: {
        plan: user.plan,
        pending_plan: user.pending_plan,
        max_containers: user.max_containers,
        max_ram_mb: user.max_ram_mb,
        max_storage_mb: user.max_storage_mb,
        containers_used: containerCount[0].count,
        free_trial_ends: user.free_trial_ends,
        active_subscription: activeBilling[0] || null,
        // Status da conta para a página de bloqueio
        suspended: accountStatus.suspended,
        suspended_at: accountStatus.suspendedAt,
        suspension_reason: accountStatus.reason
      }
    });
  } catch (error) {
    console.error('Erro ao buscar plano atual:', error);
    res.status(500).json({ error: 'Erro ao buscar informações do plano' });
  }
});

// ===== Confirmação de pagamento (SkyWallet) =====
// Webhook, polling do frontend e reconciliação periódica chegam todos aqui.
// O UPDATE condicional garante que só UM deles ativa o plano.
async function claimAndActivate(billing) {
  const claim = await database.query(
    `UPDATE billing SET status = 'activating' WHERE id = ? AND status IN ('pending', 'processing')`,
    [billing.id]
  );
  if (!claim.affectedRows) return false; // outro fluxo já tratou este pagamento
  try {
    await activatePlan(billing);
    return true;
  } catch (error) {
    await database.query(
      `UPDATE billing SET status = 'processing' WHERE id = ? AND status = 'activating'`,
      [billing.id]
    );
    throw error;
  }
}

// Estado remoto normalizado conforme o método (mpesa → SkyWallet, emola/cartão → Debito Pay).
async function getRemoteStatus(billing) {
  if (billing.method !== 'mpesa') {
    if (!billing.transaction_id) return { status: 'pending' };
    return debito.getStatus(billing.transaction_id);
  }
  return skywallet.getStatus(billing.reference_code);
}

// Aplica o estado devolvido pela SkyWallet (/payment/status) ao billing local.
async function applyRemoteStatus(billing, remote) {
  if (remote.status === 'success') {
    if (Number(remote.amount) !== Number(billing.amount) || remote.currency !== 'MZN') {
      console.error(`⚠ Billing ${billing.id}: valor/moeda não conferem (local ${billing.amount} MZN, SkyWallet ${remote.amount} ${remote.currency}). Não ativado.`);
      return 'mismatch';
    }
    await claimAndActivate(billing);
    return 'success';
  }
  if (remote.status === 'failed') {
    await database.query(
      `UPDATE billing SET status = 'failed' WHERE id = ? AND status IN ('pending', 'processing')`,
      [billing.id]
    );
    return 'failed';
  }
  return 'pending';
}

// ===== POST /api/billing/subscribe =====
router.post('/subscribe', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const { planId, method, phone } = req.body;
    if (!planId || !method) {
      return res.status(400).json({ error: 'Plano e método de pagamento são obrigatórios' });
    }
    if (!['mpesa', 'emola', 'visa_mastercard'].includes(method)) {
      return res.status(400).json({ error: 'Método de pagamento inválido. Use mpesa, emola ou visa_mastercard.' });
    }
    const plan = PLANS.find(p => p.id === planId);
    if (!plan) {
      return res.status(400).json({ error: 'Plano inválido' });
    }
    const isCard = method === 'visa_mastercard';
    const msisdn = isCard ? null : (method === 'emola' ? debito.normalizeEmolaPhone(phone) : skywallet.normalizeMsisdn(phone));
    if (!isCard && !msisdn) {
      return res.status(400).json({
        error: method === 'emola'
          ? 'Número e-Mola inválido. Use um número Movitel que comece por 86 ou 87.'
          : 'Número M-Pesa inválido. Use um número Vodacom que comece por 84 ou 85.'
      });
    }
    const users = await database.query('SELECT id, email, username, plan FROM users WHERE id = ?', [userId]);
    const user = users[0];
    if (!users.length) return res.status(404).json({ error: 'Usuário não encontrado' });

    // Evita pedidos duplicados enquanto o cliente ainda está a confirmar o PIN.
    const open = await database.query(
      `SELECT id, reference_code FROM billing
       WHERE user_id = ? AND method IN ('mpesa', 'emola', 'visa_mastercard') AND status IN ('pending', 'processing')
         AND created_at > NOW() - INTERVAL 3 MINUTE
       ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    if (open.length) {
      return res.status(409).json({
        error: 'Já existe um pagamento a aguardar confirmação. Confirme o PIN no telemóvel ou aguarde alguns minutos.',
        billing_id: open[0].id
      });
    }

    const amount = plan.price_by_method?.[method] ?? plan.price_mt;
    const currency = 'MZN';
    const orderId = skywallet.generateOrderId(); // também é o reference_code
    const insert = await database.query(
      `INSERT INTO billing (user_id, plan_id, amount, currency, method, reference_code, transaction_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NOW())`,
      [userId, planId, amount, currency, method, orderId, method === 'mpesa' ? orderId : null]
    );
    const billingId = insert.insertId;

    let checkoutUrl = null;
    try {
      if (isCard) {
        const card = await debito.requestCardPayment({
          amount,
          orderId,
          customerEmail: user.email,
          customerName: user.username,
          returnUrl: `${process.env.FRONTEND_URL || 'https://mozhost.shop'}/billing?status=return&billing_id=${billingId}`,
          customerIp: req.ip,
          userAgent: req.get('User-Agent')
        });
        checkoutUrl = card.checkoutUrl;
        await database.query('UPDATE billing SET transaction_id = ? WHERE id = ?', [card.paymentId, billingId]);
      } else if (method === 'emola') {
        const created = await debito.requestEmolaPayment({
          phone: msisdn,
          amount,
          orderId,
          customerEmail: user.email,
          customerName: user.username,
          customerIp: req.ip,
          userAgent: req.get('User-Agent')
        });
        // O webhook e a consulta de estado identificam o pagamento pelo payment_id.
        await database.query('UPDATE billing SET transaction_id = ? WHERE id = ?', [created.paymentId, billingId]);
      } else {
        await skywallet.requestPayment({
          msisdn,
          amount,
          description: `MozHost - Plano ${plan.name} (mensal)`,
          orderId
        });
      }
      await database.query(`UPDATE billing SET status = 'processing' WHERE id = ? AND status = 'pending'`, [billingId]);
    } catch (error) {
      console.error(`❌ Erro no pagamento ${method} (billing ${billingId}):`, error.message);
      if (error.definitive || isCard || ['SKYWALLET_NOT_CONFIGURED', 'DEBITOPAY_NOT_CONFIGURED'].includes(error.code)) {
        // Pedido recusado: o pagamento não começou.
        await database.query(`UPDATE billing SET status = 'failed' WHERE id = ?`, [billingId]);
        return res.status(502).json({
          error: 'Não foi possível enviar o pedido de pagamento.',
          detail: 'Verifique o número e tente novamente. Se o problema persistir, contacte o suporte.'
        });
      }
      // Timeout, rede ou 5xx: o push pode ter sido enviado. Fica em "processing"
      // e o webhook / polling / reconciliação decidem.
      await database.query(`UPDATE billing SET status = 'processing' WHERE id = ? AND status = 'pending'`, [billingId]);
    }

    console.log(`💳 Billing criado: ID ${billingId} | Plano ${planId} | ${amount} ${currency} | ${method} | ${orderId}`);
    res.json({
      success: true,
      billing_id: billingId,
      reference_code: orderId,
      plan: plan.name,
      amount,
      currency,
      payment_url: checkoutUrl,
      payment_details: isCard ? {
        provider: 'Visa/Mastercard',
        reference: orderId,
        url: checkoutUrl,
        instructions: [
          'Será redirecionado para a página segura de pagamento com cartão',
          `Valor: ${amount} MT`,
          'No extrato do cartão a cobrança aparece como EASYHOST (processadora de pagamentos)',
          'Assim que o pagamento for aprovado, o plano é ativado automaticamente'
        ]
      } : {
        provider: method === 'emola' ? 'e-Mola (Movitel)' : 'M-Pesa (Vodacom)',
        phone: msisdn,
        reference: orderId,
        instructions: [
          'Aguarde a notificação no seu telemóvel',
          `Digite o seu PIN ${method === 'emola' ? 'e-Mola' : 'M-Pesa'} para confirmar`,
          `Valor: ${amount} MT`,
          'Assim que confirmar, o plano é ativado automaticamente'
        ]
      },
      status: 'processing'
    });
  } catch (error) {
    console.error('Erro ao criar billing:', error);
    res.status(500).json({ error: 'Falha ao processar pagamento' });
  }
});

// ===== POST /api/billing/webhook/skywallet =====
router.post('/webhook/skywallet', async (req, res) => {
  try {
    if (!process.env.SKYWALLET_WEBHOOK_SECRET) {
      console.error('❌ SKYWALLET_WEBHOOK_SECRET não configurado; webhook ignorado.');
      return res.status(503).json({ error: 'Webhook não configurado' });
    }
    const signature = req.get('X-Webhook-Signature');
    if (!skywallet.verifyWebhookSignature(req.body, signature)) {
      console.warn('⚠ Webhook SkyWallet com assinatura inválida');
      return res.status(401).json({ error: 'Assinatura inválida' });
    }
    const orderId = String(req.body?.order_id || '');
    if (!/^[A-Za-z0-9]{1,20}$/.test(orderId)) {
      return res.status(400).json({ error: 'order_id inválido' });
    }
    const billings = await database.query(
      `SELECT id, user_id, plan_id, amount, currency FROM billing
       WHERE reference_code = ? AND method = 'mpesa' AND status IN ('pending', 'processing')`,
      [orderId]
    );
    if (billings.length) {
      // Não confiamos só no corpo do webhook: confirmamos o estado na API.
      const remote = await skywallet.getStatus(orderId);
      await applyRemoteStatus(billings[0], remote);
    } else {
      // Não é um plano de hospedagem: pode ser uma VPS
      const handledVps = await require('../services/vpsPaymentService').handleSkywalletWebhook(orderId);
      // ... ou de um domínio.
      if (!handledVps) await require('../services/domainPaymentService').handleSkywalletWebhook(orderId);
    }
    // 200 também para pedidos desconhecidos/já tratados, para a SkyWallet não repetir.
    res.json({ ok: true });
  } catch (error) {
    console.error('Erro webhook SkyWallet:', error.message);
    // 500 → a SkyWallet pode reenviar; a ativação é idempotente.
    res.status(500).json({ error: 'Erro no webhook' });
  }
});

// ===== POST /api/billing/webhook/debitopay (e-Mola e cartão) =====
router.post('/webhook/debitopay', async (req, res) => {
  try {
    console.log(`📥 Webhook Debito Pay recebido (evento: ${req.body?.event || 'desconhecido'})`);
    if (!process.env.DEBITOPAY_WEBHOOK_SECRET) {
      console.error('❌ DEBITOPAY_WEBHOOK_SECRET não configurado; webhook ignorado.');
      return res.status(503).json({ error: 'Webhook não configurado' });
    }
    if (!debito.verifyWebhookSignature(req.rawBody, req.get('x-webhook-signature'))) {
      // Diagnóstico sem segredos: ajuda a ver se o problema é o formato da assinatura,
      // o content-type (rawBody só existe com JSON) ou o segredo configurado.
      const sig = req.get('x-webhook-signature') || '';
      console.warn('⚠ Webhook Debito Pay com assinatura inválida', {
        contentType: req.get('content-type') || null,
        hasRawBody: !!req.rawBody,
        rawBodyLength: req.rawBody ? req.rawBody.length : 0,
        signatureHeaderPresent: !!sig,
        signatureLength: sig.length,
        signatureHasPrefix: /^[a-z0-9]+=/i.test(sig),
        signatureHeaders: Object.keys(req.headers).filter(h => /sign|hmac|webhook/i.test(h))
      });
      return res.status(401).json({ error: 'Assinatura inválida' });
    }
    const event = req.body?.event;
    const paymentId = String(req.body?.data?.payment_id || '');
    if (!['payment.completed', 'payment.failed'].includes(event) || !/^[A-Za-z0-9-]{8,64}$/.test(paymentId)) {
      return res.json({ ok: true }); // eventos que não tratamos (refund, chargeback...)
    }
    const billings = await database.query(
      `SELECT id, user_id, plan_id, amount, currency, method, reference_code, transaction_id FROM billing
       WHERE transaction_id = ? AND method IN ('emola', 'visa_mastercard') AND status IN ('pending', 'processing')`,
      [paymentId]
    );
    if (billings.length) {
      // Não confiamos só no corpo do webhook: confirmamos o estado na API.
      const remote = await debito.getStatus(paymentId);
      await applyRemoteStatus(billings[0], remote);
    } else {
      // Não é um plano de hospedagem: pode ser uma VPS
      const handledVps = await require('../services/vpsPaymentService').handleDebitoWebhook(paymentId);
      // ... ou de um domínio.
      if (!handledVps) await require('../services/domainPaymentService').handleDebitoWebhook(paymentId);
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Erro webhook Debito Pay:', error.message);
    res.status(500).json({ error: 'Erro no webhook' });
  }
});

// ===== GET /api/billing/:id/status =====
const lastRemoteCheck = new Map(); // billingId -> timestamp (limite de 60 req/min da SkyWallet)
router.get('/:id/status', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const billings = await database.query(
      `SELECT id, user_id, plan_id, amount, currency, method, status, reference_code, transaction_id, created_at, activated_at, expires_at
       FROM billing WHERE id = ? AND user_id = ?`,
      [req.params.id, userId]
    );
    if (!billings.length) return res.status(404).json({ error: 'Billing não encontrado' });
    const billing = billings[0];
    let errorMessage = null;

    if (['pending', 'processing'].includes(billing.status) && ['mpesa', 'emola', 'visa_mastercard'].includes(billing.method)) {
      const last = lastRemoteCheck.get(billing.id) || 0;
      if (Date.now() - last >= 4000) {
        lastRemoteCheck.set(billing.id, Date.now());
        try {
          const remote = await getRemoteStatus(billing);
          const result = await applyRemoteStatus(billing, remote);
          if (result === 'success') billing.status = 'active';
          if (result === 'failed') {
            billing.status = 'failed';
            errorMessage = remote.error || 'Pagamento não realizado.';
          }
        } catch (e) {
          // SkyWallet indisponível: mantém o estado local.
        }
      }
    }
    delete billing.user_id;
    delete billing.transaction_id;
    res.json({ success: true, billing, error: errorMessage });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao verificar status' });
  }
});

// Rede de segurança: confirma pagamentos que ficaram pendentes (webhook perdido,
// cliente fechou o browser). Chamado periodicamente pelo server.js.
async function reconcilePending() {
  try {
    const rows = await database.query(
      `SELECT id, user_id, plan_id, amount, currency, method, reference_code, transaction_id FROM billing
       WHERE method IN ('mpesa', 'emola', 'visa_mastercard') AND status = 'processing'
         AND created_at > NOW() - INTERVAL 6 HOUR
         AND created_at < NOW() - INTERVAL 1 MINUTE
       ORDER BY created_at ASC LIMIT 20`
    );
    for (const billing of rows) {
      try {
        const remote = await getRemoteStatus(billing);
        await applyRemoteStatus(billing, remote);
      } catch (e) {
        console.warn(`⚠ Reconciliação billing ${billing.id}: ${e.message}`);
      }
    }
  } catch (error) {
    console.error('Erro na reconciliação de billing:', error.message);
  }
}

// ===== GET /api/billing/receipt/:billingId — Recibo PDF do pagamento do plano =====
// Modelo de assinatura: o recibo cobre a compra inicial do plano e também as
// renovações (toda ativação de billing gera linha nesta tabela).
router.get('/receipt/:billingId', authenticateToken, async (req, res) => {
  try {
    const { billingId } = req.params;
    const userId = req.user.userId || req.user.id;

    const billings = await database.query(
      `SELECT b.*, u.username, u.email
       FROM billing b
       LEFT JOIN users u ON b.user_id = u.id
       WHERE b.id = ? AND b.user_id = ?`,
      [billingId, userId]
    );

    if (!billings.length) return res.status(404).json({ error: 'Pagamento não encontrado' });
    const billing = billings[0];

    if (!['active', 'scheduled', 'expired'].includes(billing.status)) {
      return res.status(400).json({ error: 'Só é possível emitir recibo de pagamentos confirmados' });
    }

    const plan = PLANS.find(p => p.id === billing.plan_id);
    const planName = plan?.name || billing.plan_id;
    const isRenewal = ['active', 'expired'].includes(billing.status) &&
      billing.activated_at &&
      new Date(billing.created_at).getTime() !== new Date(billing.activated_at).getTime();

    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const filename = `recibo_plano_${billingId}_${Date.now()}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    doc.pipe(res);

    // === HEADER ===
    doc
      .fontSize(28)
      .fillColor('#1e40af')
      .text('MOZHOST', 50, 50, { align: 'center' })
      .fontSize(10)
      .fillColor('#6b7280')
      .text('Hospedagem de Bots & APIs', { align: 'center' })
      .moveDown(0.5)
      .text('mozhost.shop', { align: 'center' });

    doc.moveTo(50, 120).lineTo(545, 120).stroke('#e5e7eb');

    // === STATUS ===
    doc
      .fontSize(20)
      .fillColor('#16a34a')
      .text('✓ PAGO', 50, 140, { align: 'center' })
      .moveDown(1);

    doc
      .fontSize(16)
      .fillColor('#111827')
      .text(isRenewal ? 'RECIBO DE RENOVAÇÃO DE PLANO' : 'RECIBO DE ASSINATURA DE PLANO', { align: 'center' })
      .moveDown(2);

    // === DADOS ===
    const startY = 220;
    const lineHeight = 25;

    const info = [
      { label: 'Nº do Recibo:', value: `BIL-${billing.id}` },
      { label: 'Referência:', value: billing.reference_code || 'N/A' },
      { label: 'ID da Transação:', value: billing.transaction_id || 'N/A' },
      { label: 'Nome:', value: billing.username || 'N/A' },
      { label: 'Email:', value: billing.email || 'N/A' },
      { label: 'Plano:', value: `${planName} (mensal)` },
      { label: 'Valor Pago:', value: billing.method === 'manual' ? 'Ativação Manual' : `${billing.currency === 'BRL' ? 'R$' : 'MT'} ${parseFloat(billing.amount).toFixed(2)}` },
      { label: 'Método:', value: billing.method === 'manual' ? 'ATIVAÇÃO MANUAL' : (billing.method || '').toUpperCase() },
      { label: 'Data do Pagamento:', value: new Date(billing.activated_at || billing.created_at).toLocaleString('pt-BR') },
      { label: 'Status:', value: 'Confirmado' }
    ];

    info.forEach((item, index) => {
      const y = startY + (index * lineHeight);
      doc
        .fontSize(11)
        .fillColor('#6b7280')
        .text(item.label, 80, y, { width: 160, align: 'left' })
        .fontSize(12)
        .fillColor('#111827')
        .text(item.value, 250, y, { width: 250, align: 'left' });
    });

    // === BOX DE VIGÊNCIA ===
    const boxY = startY + (info.length * lineHeight) + 30;

    doc
      .rect(50, boxY, 495, 60)
      .fillAndStroke('#f3f4f6', '#e5e7eb');

    doc
      .fontSize(10)
      .fillColor('#374151')
      .text('Vigência do Plano:', 60, boxY + 15)
      .fontSize(12)
      .fillColor('#1e40af')
      .text(
        billing.activated_at && billing.expires_at
          ? `${new Date(billing.activated_at).toLocaleDateString('pt-BR')} até ${new Date(billing.expires_at).toLocaleDateString('pt-BR')}`
          : '30 dias a partir da data do pagamento',
        60,
        boxY + 32
      );

    // === RODAPÉ ===
    doc
      .moveTo(50, 740)
      .lineTo(545, 740)
      .stroke('#e5e7eb');

    doc
      .fontSize(8)
      .fillColor('#9ca3af')
      .text(
        'Este documento é um comprovante válido de pagamento.\nGuarde-o para controle e referência futura.',
        50,
        750,
        { align: 'center', width: 495 }
      );

    doc
      .fontSize(7)
      .fillColor('#d1d5db')
      .text(
        `Gerado em: ${new Date().toLocaleString('pt-BR')} | MozHost © ${new Date().getFullYear()}`,
        50,
        770,
        { align: 'center' }
      );

    doc.end();
  } catch (error) {
    console.error('Erro ao gerar recibo do plano:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Erro ao gerar recibo' });
  }
});

// ===== GET /api/billing/history =====
router.get('/history', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;

    const billings = await database.query(
      `SELECT id, plan_id, amount, currency, method, status, reference_code, 
              created_at, activated_at, expires_at
       FROM billing
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
      [userId]
    );

    res.json({ success: true, billings });
  } catch (error) {
    console.error('Erro histórico billing:', error);
    res.status(500).json({ error: 'Erro ao buscar histórico' });
  }
});

// ===== POST /api/billing/manual-confirm =====
router.post('/manual-confirm', authenticateToken, async (req, res) => {
  try {
    if (!isAdminUser(req.user.userId || req.user.id)) {
      return res.status(403).json({ error: 'Apenas administradores podem confirmar pagamentos manualmente' });
    }
    const { referenceCode, transactionId } = req.body;

    const billings = await database.query(
      'SELECT id, user_id, plan_id, amount, currency FROM billing WHERE reference_code = ? AND status IN ("pending", "processing")',
      [referenceCode]
    );

    if (!billings.length) return res.status(404).json({ error: 'Pagamento não encontrado' });

    await claimAndActivate(billings[0]);

    if (transactionId) {
      await database.query('UPDATE billing SET transaction_id = ? WHERE id = ?', [transactionId, billings[0].id]);
    }

    const plan = PLANS.find(p => p.id === billings[0].plan_id);
    res.json({ success: true, message: `Plano ${plan?.name || billings[0].plan_id} ativado!` });
  } catch (error) {
    console.error('Erro confirmação manual billing:', error);
    res.status(500).json({ error: 'Erro na confirmação' });
  }
});

// ===== Ativar plano após pagamento =====
async function activatePlan(billing) {
  try {
    const plan = PLANS.find(p => p.id === billing.plan_id);
    if (!plan) throw new Error('Plano não encontrado');

    const users = await database.query(
      'SELECT plan, suspended_at, pending_plan FROM users WHERE id = ?',
      [billing.user_id]
    );
    const user = users[0];
    if (!user) throw new Error('Usuário não encontrado');

    const currentRank = PLAN_RANK[user.plan] || 0;
    const targetRank = PLAN_RANK[plan.id] || 0;
    const isActivePaidPlanChange = user.suspended_at === null &&
      user.plan !== 'free' && user.plan !== plan.id;

    if (isActivePaidPlanChange && targetRank > currentRank) {
      // O pagamento é registrado, mas o upgrade só muda na renovação do ciclo atual.
      const active = await database.query(
        `SELECT expires_at FROM billing WHERE user_id = ? AND status = 'active'
         ORDER BY expires_at DESC LIMIT 1`,
        [billing.user_id]
      );
      const currentExpires = active[0]?.expires_at;
      await database.query(
        `UPDATE billing SET status = 'scheduled', activated_at = NOW(), expires_at = ? WHERE id = ?`,
        [currentExpires || new Date(), billing.id]
      );
      await database.query('UPDATE users SET pending_plan = ? WHERE id = ?', [plan.id, billing.user_id]);

      const notificationManager = require('../utils/notification-manager');
      await notificationManager.notify(billing.user_id, {
        type: 'success',
        category: 'billing',
        title: `Upgrade para ${plan.name} agendado`,
        message: `O pagamento foi confirmado. O plano ${plan.name} será aplicado na renovação do seu ciclo atual.`
      });
      const scheduledExpires = active[0]?.expires_at
        ? new Date(active[0].expires_at).toLocaleDateString('pt-BR')
        : new Date().toLocaleDateString('pt-BR');
      await notifyPlanActivated(user, plan, {
        currency: billing.currency,
        amount: billing.amount,
        isScheduled: true,
        expiresAt: scheduledExpires
      });
      return;
    }

    if (isActivePaidPlanChange && targetRank < currentRank) {
      // Downgrade aplica limites imediatamente, sem apagar containers excedentes.
      const active = await database.query(
        `SELECT expires_at FROM billing WHERE user_id = ? AND status = 'active'
         ORDER BY expires_at DESC LIMIT 1`,
        [billing.user_id]
      );
      const currentExpires = active[0]?.expires_at || new Date();
      await database.query(
        `UPDATE billing SET status = 'expired' WHERE user_id = ? AND status = 'active'`,
        [billing.user_id]
      );
      await database.query(
        `UPDATE billing SET status = 'active', activated_at = NOW(), expires_at = ? WHERE id = ?`,
        [currentExpires, billing.id]
      );
      await database.query(
        `UPDATE users SET plan = ?, max_containers = ?, max_ram_mb = ?, max_storage_mb = ?, pending_plan = NULL WHERE id = ?`,
        [plan.id, plan.max_containers, plan.max_ram_mb, plan.max_storage_mb, billing.user_id]
      );
      await database.query(
        `UPDATE containers SET plan_blocked = CASE
           WHEN id IN (
             SELECT id FROM (
               SELECT id FROM containers WHERE user_id = ? ORDER BY created_at ASC LIMIT ?
             ) AS selected_containers
           ) THEN false ELSE true END
         WHERE user_id = ?`,
        [billing.user_id, plan.max_containers, billing.user_id]
      );
      const blockedRunning = await database.query(
        `SELECT id FROM containers WHERE user_id = ? AND plan_blocked = true AND status = 'running'`,
        [billing.user_id]
      );
      for (const container of blockedRunning) {
        try {
          await dockerManager.stopContainer(container.id);
        } catch (error) {
          console.warn(`⚠️ Não consegui parar container excedente ${container.id}:`, error.message);
        }
      }

      const notificationManager = require('../utils/notification-manager');
      await notificationManager.notify(billing.user_id, {
        type: 'warning',
        category: 'billing',
        title: `Downgrade para ${plan.name} aplicado`,
        message: `Os limites do plano ${plan.name} já estão ativos. Containers excedentes foram preservados, mas não poderão ser iniciados.`
      });
      const downExpires = currentExpires
        ? new Date(currentExpires).toLocaleDateString('pt-BR')
        : new Date().toLocaleDateString('pt-BR');
      await notifyPlanActivated(user, plan, {
        currency: billing.currency,
        amount: billing.amount,
        isScheduled: false,
        expiresAt: downExpires
      });
      return;
    }

    // Renovação do mesmo plano antes de expirar: os 30 dias somam-se ao fim atual,
    // para o cliente não perder os dias que ainda tinha.
    const expiresAt = new Date();
    if (user.plan === plan.id && user.suspended_at === null) {
      const running = await database.query(
        `SELECT expires_at FROM billing
         WHERE user_id = ? AND status = 'active' AND id <> ? AND expires_at > NOW()
         ORDER BY expires_at DESC LIMIT 1`,
        [billing.user_id, billing.id]
      );
      if (running.length) expiresAt.setTime(new Date(running[0].expires_at).getTime());
    }
    expiresAt.setDate(expiresAt.getDate() + 30);

    await database.query(
      `UPDATE billing SET status = 'expired'
       WHERE user_id = ? AND status = 'active' AND id <> ?`,
      [billing.user_id, billing.id]
    );
    await database.query(
      `UPDATE billing SET status = 'active', activated_at = NOW(), expires_at = ? WHERE id = ?`,
      [expiresAt, billing.id]
    );
    await database.query(
      `UPDATE users SET plan = ?, max_containers = ?, max_ram_mb = ?, max_storage_mb = ?,
       pending_plan = NULL, suspended_at = NULL, free_trial_ends = ? WHERE id = ?`,
      [plan.id, plan.max_containers, plan.max_ram_mb, plan.max_storage_mb, expiresAt, billing.user_id]
    );
    await database.query('UPDATE containers SET plan_blocked = false WHERE user_id = ?', [billing.user_id]);
    const accountService = require('../services/accountService');
    await accountService.reactivateUserContainers(billing.user_id);

    console.log(`✅ Plano ${plan.name} ativado para usuário ${billing.user_id} até ${expiresAt.toISOString()}`);

    const notificationManager = require('../utils/notification-manager');
    await notificationManager.notify(billing.user_id, {
      type: 'success',
      category: 'billing',
      title: `Plano ${plan.name} ativado! 🎉`,
      message: `Seu plano foi ativado com sucesso e expira em ${expiresAt.toLocaleDateString('pt-BR')}.`
    });
    await notifyPlanActivated(user, plan, {
      currency: billing.currency,
      amount: billing.amount,
      isScheduled: false,
      expiresAt: expiresAt.toLocaleDateString('pt-BR')
    });
  } catch (error) {
    console.error('Erro ao ativar plano:', error);
    throw error;
  }
}

router.reconcilePending = reconcilePending;
module.exports = router;
