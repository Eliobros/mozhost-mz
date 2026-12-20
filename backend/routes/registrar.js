// routes/registrar.js
// Gestão de domínios via Dynadot API

const express = require('express');
const router = express.Router();
const axios = require('axios');
const auth = require('../middleware/auth');
const database = require('../models/database');

// Pagamentos: SkyWallet (M-Pesa) e Debito Pay (e-Mola e cartão), como no resto da MozHost.
const domainPay = require('../services/domainPaymentService');
const skywallet = require('../services/skywalletService');
const { grossMt, usdToMt, GATEWAY_FEE_RATE } = require('../config/domainPricing');

// ===== CONFIGURAÇÕES DYNADOT =====
const DY_API_URL = 'https://api.dynadot.com/api3.json';
const DY_API_KEY = process.env.DYNADOT_API_KEY;

// ===== FUNÇÃO AUXILIAR DYNADOT =====
async function dynadotRequest(command, params = {}) {
  const queryParams = new URLSearchParams({
    key: DY_API_KEY,
    command,
    ...params
  });

  const response = await fetch(`${DY_API_URL}?${queryParams.toString()}`);
  const data = await response.json();

  // Dynadot retorna ResponseCode "0" para sucesso
  const responseKey = Object.keys(data)[0];
  const result = data[responseKey];

  if (result?.ResponseCode !== undefined && String(result.ResponseCode) !== '0') {
    throw new Error(result.Error || result.Message || 'Erro Dynadot');
  }

  return result;
}

// ===== FUNÇÃO CENTRAL: executar ação após pagamento =====
async function executeDomainAction(payment) {
  if (payment.action === 'buy') {
    await dynadotRequest('register', {
      domain: payment.domain,
      duration: String(payment.years || 1),
      registrant_first_name: payment.first_name,
      registrant_last_name: payment.last_name,
      registrant_email: payment.email_contact,
      registrant_phone_num: payment.phone_contact,
      registrant_address1: payment.address,
      registrant_city: payment.city,
      registrant_state: payment.state || 'Maputo',
      registrant_zip_code: payment.zip || '0000',
      registrant_country: payment.country || 'MZ',
    });

  } else if (payment.action === 'renew') {
    await dynadotRequest('renew', {
      domain: payment.domain,
      duration: String(payment.years || 1)
    });
  } else if (payment.action === 'transfer') {
  await dynadotRequest('transfer', {
    domain: payment.domain,
    auth_code: payment.auth_code,
    duration: String(payment.years || 1),
    registrant_first_name: payment.first_name,
    registrant_last_name: payment.last_name,
    registrant_email: payment.email_contact,
    registrant_phone_num: payment.phone_contact,
    registrant_address1: payment.address,
    registrant_city: payment.city,
    registrant_state: payment.state || 'Maputo',
    registrant_zip_code: payment.zip || '0000',
    registrant_country: payment.country || 'MZ',
  });
}
}

// ===== HELPERS DE PREÇO =====
// Extrai os vários preços do campo Price da Dynadot. Formato típico:
//   "Registration Price: $12.99, Renewal Price: $15.99, Transfer Price: $14.99"
//   "Premium Registration Price: $99.00"
function parseDynadotPrice(priceStr) {
  const get = (label) => {
    const m = priceStr && priceStr.match(new RegExp(`${label}\\s*:\\s*\\$?([\\d.]+)`));
    return m ? parseFloat(m[1]) : null;
  };

  // Extrair e remover o preço premium primeiro: 'Registration Price' é substring
  // de 'Premium Registration Price' — sem isso, o registro pegava o valor premium.
  const premiumMatch = priceStr && priceStr.match(/Premium Registration Price\s*:\s*\$?([\d.]+)/);
  const premiumReg = premiumMatch ? parseFloat(premiumMatch[1]) : null;
  const remaining = priceStr && premiumMatch ? priceStr.replace(/Premium Registration Price[^,]*/g, '') : priceStr;

  const regMatch = remaining && remaining.match(/Registration Price\s*:\s*\$?([\d.]+)/);
  const regPrice = regMatch ? parseFloat(regMatch[1]) : null;
  const promo = get('Promo Price');
  const renewal = get('Renewal Price');
  const transfer = get('Transfer Price');

  const premium = premiumReg != null;
  const regular = premium ? premiumReg : regPrice;
  const effective = premium ? premiumReg : (promo != null ? promo : regPrice);

  return {
    price: effective,
    regular_price: regular,
    renewal_price: renewal,
    transfer_price: transfer,
    premium,
    first_year_promo: promo != null && promo < (regPrice != null ? regPrice : promo)
  };
}

// ===== DOMÍNIOS =====

// GET /api/registrar/check/:domain
// Retorna disponibilidade + todos os preços reais (registro, promo, renovação, transferência)
router.get('/check/:domain', auth, async (req, res) => {
  try {
    const { domain } = req.params;

    const data = await dynadotRequest('search', {
      domain0: domain,
      show_price: '1',
      currency: 'USD'
    });

    const result = data.SearchResults?.[0];
    const available = result?.Available === 'yes';

    const prices = parseDynadotPrice(result?.Price);

    // Taxa USD→MZN para o app mostrar o preço em moeda local

    res.json({
      success: true,
      domain,
      available,
      usd_to_mt: usdToMt(),
      gateway_fee_rate: GATEWAY_FEE_RATE,
      ...prices
    });

  } catch (error) {
    console.error('Erro ao verificar domínio:', error);
    res.status(500).json({ error: error.message });
  }
});

// ===== DOMÍNIOS DO USUÁRIO =====

// Helper: retorna os domínios da conta Dynadot que pertencem ao usuário
// (baseado nos pagamentos completados de buy/transfer na MozHost).
// Evita o vazamento da lista inteira da conta Dynadot para qualquer usuário.
async function getOwnedDomains(userId) {
  const rows = await database.query(
    `SELECT DISTINCT domain FROM domain_payments
     WHERE user_id = ? AND status = 'completed' AND action IN ('buy', 'transfer')`,
    [userId]
  );
  const owned = new Set(rows.map(r => String(r.domain).toLowerCase()));

  let dynadot = [];
  try {
    const data = await dynadotRequest('list_domain');
    dynadot = data.DomainInfoList || [];
  } catch (e) {
    console.error('⚠️ list_domain Dynadot:', e.message);
  }

  return dynadot
    .filter(d => owned.has(String(d.Domain?.Name || '').toLowerCase()))
    .map(d => ({
      name: d.Domain?.Name,
      domain: d.Domain?.Name,
      expires: d.Domain?.Expiration,
      expire_date: d.Domain?.Expiration,
      auto_renew: d.Domain?.RenewOption === 'auto',
      locked: d.Domain?.Locked === 'yes',
    }));
}

// GET /api/registrar/list — só os domínios do usuário logado
router.get('/list', auth, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const domains = await getOwnedDomains(userId);
    res.json({ success: true, domains });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/registrar/my-domains — usado pelo app mobile
router.get('/my-domains', auth, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const domains = await getOwnedDomains(userId);
    res.json({ success: true, domains });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/registrar/my-payments — histórico de pagamentos do usuário
router.get('/my-payments', auth, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    const payments = await database.query(
      `SELECT id, domain, action, price_usd, amount, currency, method, status,
              created_at, completed_at, error_message
       FROM domain_payments
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
      [userId]
    );
    res.json({ success: true, payments });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===== NAMESERVERS =====

// GET /api/registrar/ns/:domain
router.get('/ns/:domain', auth, async (req, res) => {
  try {
    const { domain } = req.params;

    const data = await dynadotRequest('get_ns', { domain });

    const ns = data.GetNsResponse?.NameServerList || [];
    res.json({ success: true, nameservers: Array.isArray(ns) ? ns : [ns] });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/registrar/ns/:domain
router.put('/ns/:domain', auth, async (req, res) => {
  try {
    const { domain } = req.params;
    const { nameservers } = req.body;

    if (!nameservers || !Array.isArray(nameservers) || nameservers.length === 0) {
      return res.status(400).json({ error: 'Nameservers inválidos' });
    }

    const nsParams = {};
    nameservers.forEach((ns, i) => {
      nsParams[`ns${i}`] = ns;
    });

    await dynadotRequest('set_ns', { domain, ...nsParams });

    res.json({ success: true, domain, nameservers });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===== DNS =====

// Helper: busca registros DNS atuais (normalizados). id = índice na lista.
async function getDnsRecords(domain) {
  const data = await dynadotRequest('get_dns', { domain });
  const raw = data.GetDnsResponse?.RecordList || [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .filter(r => r && (r.Value || r.value))
    .map((r, i) => {
      const type = r.RecordType || r.type;
      const rawContent = r.Value || r.content;
      let content = rawContent;
      let prio = '';
      // MX: separar a prioridade do valor ("10 mail.exemplo.com" → prio 10, content mail.exemplo.com)
      // para a UI exibir/editar em campos próprios (evita "10 10 mail.x.com" no round-trip).
      if (type === 'MX') {
        const prioMatch = String(rawContent || '').match(/^(\d+)\s+(.*)$/);
        if (prioMatch) {
          prio = prioMatch[1];
          content = prioMatch[2];
        } else if (r.Priority != null) {
          prio = String(r.Priority);
        }
      }
      return {
        id: i,
        name: r.Subdomain || r.subdomain || '@',
        type,
        content,
        ttl: parseInt(r.Ttl || r.ttl, 10) || 1800,
        prio,
        // Mantém os campos originais da Dynadot p/ compatibilidade
        Subdomain: r.Subdomain,
        RecordType: r.RecordType,
        Value: r.Value,
        Ttl: r.Ttl
      };
    });
}

// Helper: monta o valor do registro. Para MX, a prioridade vai no início do valor
// ("10 mail.exemplo.com"). Evita duplicar prioridade quando o conteúdo já a contém
// (round-trip GET → editar → PUT): "10 10 mail.exemplo.com" nunca deve acontecer.
function buildDnsContent(type, content, prio) {
  if (type !== 'MX') return content;
  const contentHasPrio = /^\d+\s+/.test(String(content));
  if (prio) return `${prio} ${String(content).replace(/^\d+\s+/, '')}`;
  return contentHasPrio ? String(content) : content;
}

// Helper: substitui TODOS os registros DNS (set_dns2 recebe a lista completa).
// Usado para adicionar/editar/remover sem perder os registros existentes
// (o POST antigo com set_dns2 de um único registro apagava o resto).
async function setDnsRecords(domain, records) {
  const params = { domain };
  records.forEach((r, i) => {
    params[`main_record_type${i}`] = r.type;
    params[`main_record${i}`] = r.content;
    params[`main_subdomain${i}`] = r.name || '@';
    params[`main_ttl${i}`] = String(r.ttl || 1800);
  });
  return dynadotRequest('set_dns2', params);
}

// GET /api/registrar/dns/:domain
router.get('/dns/:domain', auth, async (req, res) => {
  try {
    const { domain } = req.params;
    const records = await getDnsRecords(domain);
    res.json({ success: true, records });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/registrar/dns/:domain — adiciona UM registro (anexa aos existentes)
router.post('/dns/:domain', auth, async (req, res) => {
  try {
    const { domain } = req.params;
    const { name, type, content, ttl = 1800, prio } = req.body;
    if (!type || !content) return res.status(400).json({ error: 'type e content são obrigatórios' });

    const records = await getDnsRecords(domain);
    records.push({
      name: name || '@',
      type,
      content: buildDnsContent(type, content, prio),
      ttl: parseInt(ttl, 10) || 1800
    });
    await setDnsRecords(domain, records);

    res.status(201).json({ success: true, domain, records });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/registrar/dns/:domain/:id — atualiza o registro no índice :id
router.put('/dns/:domain/:id', auth, async (req, res) => {
  try {
    const { domain, id } = req.params;
    const index = parseInt(id, 10);
    const { name, type, content, ttl = 1800, prio } = req.body;
    if (!type || !content) return res.status(400).json({ error: 'type e content são obrigatórios' });

    const records = await getDnsRecords(domain);
    if (!records[index]) return res.status(404).json({ error: 'Registro não encontrado' });

    records[index] = {
      name: name || '@',
      type,
      content: buildDnsContent(type, content, prio),
      ttl: parseInt(ttl, 10) || 1800
    };
    await setDnsRecords(domain, records);

    res.json({ success: true, domain, records });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/registrar/dns/:domain/:id — remove o registro no índice :id
router.delete('/dns/:domain/:id', auth, async (req, res) => {
  try {
    const { domain, id } = req.params;
    const index = parseInt(id, 10);

    const records = await getDnsRecords(domain);
    if (!records[index]) return res.status(404).json({ error: 'Registro não encontrado' });

    records.splice(index, 1);
    await setDnsRecords(domain, records);

    res.json({ success: true, domain, records });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===== PAGAMENTOS =====
const FRONT = () => process.env.FRONTEND_URL || 'https://mozhost.shop';

/** Preço real (USD) na Dynadot. O valor enviado pelo cliente NUNCA é usado para cobrar. */
async function serverPriceUsd(action, domain, years) {
  const data = await dynadotRequest('search', { domain0: domain, show_price: '1', currency: 'USD' });
  const result = data.SearchResults?.[0];
  if (!result) throw Object.assign(new Error('Não foi possível obter o preço deste domínio.'), { status: 502 });
  const prices = parseDynadotPrice(result.Price);
  let unit;
  if (action === 'buy') {
    if (result.Available !== 'yes') throw Object.assign(new Error('Este domínio não está disponível para registro.'), { status: 409 });
    const first = prices.price;
    const renewal = prices.renewal_price ?? prices.regular_price ?? first;
    if (first == null) throw Object.assign(new Error('Não foi possível obter o preço deste domínio.'), { status: 502 });
    return Math.round((first + (years - 1) * renewal) * 100) / 100;
  }
  if (action === 'renew') unit = prices.renewal_price || prices.price;
  else unit = prices.transfer_price || prices.regular_price;
  if (!unit) throw Object.assign(new Error('Não foi possível obter o preço real. Tente novamente.'), { status: 502 });
  return Math.round(unit * years * 100) / 100;
}

/** Cria o pagamento (linha em domain_payments + pedido ao gateway). Usado por /pay e /transfer/in. */
async function createDomainPayment(req, { action, domain, method, phone, years, authCode, contact }) {
  const userId = req.user.userId || req.user.id;
  const msisdn = domainPay.validateMethod(method, phone);
  const users = await database.query('SELECT id, email, username FROM users WHERE id = ?', [userId]);
  if (!users.length) throw Object.assign(new Error('Usuário não encontrado'), { status: 404 });
  const open = await database.query(
    `SELECT id FROM domain_payments WHERE user_id = ? AND domain = ? AND status IN ('pending', 'processing', 'activating')
       AND created_at > NOW() - INTERVAL 3 MINUTE LIMIT 1`,
    [userId, domain]
  );
  if (open.length) {
    throw Object.assign(new Error('Já existe um pagamento a aguardar confirmação para este domínio. Confirme o PIN no telemóvel ou aguarde alguns minutos.'), { status: 409 });
  }
  const priceUsd = await serverPriceUsd(action, domain, years);
  const amount = grossMt(priceUsd);
  const orderId = skywallet.generateOrderId(); // também é o reference_code
  const c = contact || {};
  const insert = await database.query(
    `INSERT INTO domain_payments
      (user_id, domain, action, price_usd, amount, currency, method, phone, years,
       reference_code, status, auth_code,
       first_name, last_name, organization, email_contact,
       address, city, state, zip, country, phone_contact, created_at)
     VALUES (?, ?, ?, ?, ?, 'MZN', ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      userId, domain, action, priceUsd, amount, method, msisdn, years, orderId, authCode || null,
      c.first_name || null, c.last_name || null, c.organization || null, c.email_contact || null,
      c.address || null, c.city || null, c.state || 'Maputo', c.zip || '0000', c.country || 'MZ', c.phone_contact || null
    ]
  );
  const paymentId = insert.insertId;
  const label = { buy: 'Registro', renew: 'Renovação', transfer: 'Transferência' }[action];
  const { paymentUrl, paymentDetails } = await domainPay.startGatewayPayment({
    row: { id: paymentId, reference_code: orderId, method, amount },
    user: users[0],
    msisdn,
    description: `MozHost - ${label} de domínio ${domain}`.slice(0, 100),
    returnUrl: `${FRONT()}/domains?payment=return&payment_id=${paymentId}`,
    ip: req.ip,
    userAgent: req.get('User-Agent')
  });
  console.log(`💳 Domain payment: ID ${paymentId} | ${action} ${domain} | $${priceUsd} → ${amount} MZN | ${method}`);
  return {
    success: true,
    payment_id: paymentId,
    reference_code: orderId,
    domain,
    action,
    price_usd: priceUsd,
    amount,
    currency: 'MZN',
    payment_details: paymentDetails,
    payment_url: paymentUrl,
    status: 'processing'
  };
}

const sendPayError = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ error: error.message });
  console.error(fallback, error);
  return res.status(500).json({ error: 'Falha ao processar pagamento' });
};

// GET /api/registrar/pricing — câmbio e taxa usados na cobrança (fonte única para o frontend)
router.get('/pricing', auth, (req, res) => {
  res.json({ success: true, usd_to_mt: usdToMt(), gateway_fee_rate: GATEWAY_FEE_RATE });
});

// POST /api/registrar/pay (compra e renovação)
router.post('/pay', auth, async (req, res) => {
  try {
    const { domain, action, method, phone } = req.body;
    if (!domain || !action || !method) {
      return res.status(400).json({ error: 'domain, action e method são obrigatórios' });
    }
    if (!['buy', 'renew'].includes(action)) {
      return res.status(400).json({ error: 'action deve ser "buy" ou "renew"' });
    }
    const years = Math.min(10, Math.max(1, parseInt(req.body.years, 10) || 1));
    if (action === 'buy') {
      const { first_name, last_name, email_contact, address, city, phone_contact } = req.body;
      if (!first_name || !last_name || !email_contact || !address || !city || !phone_contact) {
        return res.status(400).json({ error: 'Dados de contato obrigatórios para registrar domínio' });
      }
    }
    res.json(await createDomainPayment(req, { action, domain, method, phone, years, contact: req.body }));
  } catch (error) {
    sendPayError(res, error, 'Erro domain payment:');
  }
});

// GET /api/registrar/pay/:id/status
router.get('/pay/:id/status', auth, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;
    // Restringe ao dono do pagamento
    const payments = await database.query('SELECT * FROM domain_payments WHERE id = ? AND user_id = ?', [req.params.id, userId]);
    if (!payments.length) return res.status(404).json({ error: 'Pagamento não encontrado' });
    let payment = payments[0];
    if (['pending', 'processing'].includes(payment.status)) {
      try {
        await domainPay.refreshPayment(payment);
        payment = (await database.query('SELECT * FROM domain_payments WHERE id = ?', [payment.id]))[0];
      } catch (statusError) {
        console.error('Erro ao verificar status do gateway:', statusError.message);
      }
    }
    // Não expõe o auth code da transferência nem dados de contato
    const { auth_code, first_name, last_name, email_contact, address, phone_contact, ...safe } = payment;
    res.json({ success: true, payment: safe });
  } catch (error) {
    res.status(500).json({ error: 'Erro ao verificar status' });
  }
});

// POST /api/registrar/webhook/dynadot
router.post('/webhook/dynadot', async (req, res) => {
  try {
    const webhookKey = process.env.DYNADOT_WEBHOOK_KEY;
    const authHeader = req.headers['authorization'];

    if (authHeader !== `Bearer ${webhookKey}`) {
      console.warn('⚠️ Webhook Dynadot: autorização inválida');
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { event, data } = req.body;
    console.log(`📥 Dynadot webhook [${event}]:`, data);

    if (event === 'order_completed') {
      const domainName = data?.DomainName;
      if (domainName) {
        await database.query(
          'UPDATE domain_payments SET status = "completed", completed_at = NOW() WHERE domain = ? AND status IN ("pending", "processing")',
          [domainName]
        );
        console.log(`✅ Domínio completado via webhook: ${domainName}`);
      }
    } else if (event === 'domain_expiring') {
      console.log(`⚠️ Domínio a expirar: ${data?.DomainName}`);
    } else if (event === 'account_balance_reminder') {
      console.log('💰 Saldo Dynadot baixo!');
    }

    res.json({ Status: '200' });

  } catch (error) {
    console.error('Erro webhook Dynadot:', error);
    res.status(500).json({ error: 'Erro no webhook' });
  }
});

// Os webhooks de pagamento (SkyWallet e Debito Pay) chegam em /api/billing/webhook/*,
// que encaminha para services/domainPaymentService quando o pedido é de um domínio.

// ===== TRANSFERÊNCIAS =====

// POST /api/registrar/transfer/check
// Verifica disponibilidade e preço de transferência para o app mobile.
// Usado pelo mozhost-app TransferModal (step 1 → step 2).
router.post('/transfer/check', auth, async (req, res) => {
  try {
    const { domain } = req.body;
    if (!domain) return res.status(400).json({ error: 'domain é obrigatório' });

    const data = await dynadotRequest('search', {
      domain0: domain,
      show_price: '1',
      currency: 'USD'
    });

    const result = data.SearchResults?.[0];
    if (!result) {
      return res.status(404).json({ error: 'Domínio não retornou resultado da Dynadot' });
    }

    const available = result?.Available === 'yes';
    const prices = parseDynadotPrice(result?.Price);
    const transferPrice = prices.transfer_price;
    const registrationPrice = prices.regular_price;

    // Se nem preço de transferência nem de registro vierem da Dynadot,
    // NÃO adivinhar — retornar erro para a UI explicar (não repetir o bug do cost=10).
    if (transferPrice == null && registrationPrice == null) {
      return res.status(404).json({
        success: false,
        error: `Não foi possível obter o preço para ${domain}. Tente novamente ou verifique o domínio.`,
        domain,
        available
      });
    }

    res.json({
      success: true,
      domain,
      available,
      // Só é transferível se não estiver disponível para registro novo
      can_transfer: !available,
      transfer_price: transferPrice || registrationPrice,
      registration_price: registrationPrice,
      renewal_price: prices.renewal_price,
      // Taxa USD→MZN para o app mostrar o preço em moeda local
      usd_to_mt: usdToMt(),
      gateway_fee_rate: GATEWAY_FEE_RATE
    });
  } catch (error) {
    console.error('Erro transfer check:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/registrar/transfer/out/:domain
// Gera EPP/auth code e desbloqueia o domínio para transferência saída (gratuito)
router.post('/transfer/out/:domain', auth, async (req, res) => {
  try {
    const { domain } = req.params;
    const userId = req.user.userId || req.user.id;

    // Verifica se o domínio pertence ao usuário
    const payments = await database.query(
      `SELECT * FROM domain_payments 
       WHERE domain = ? AND user_id = ? AND status = 'completed' AND action IN ('buy', 'transfer')
       LIMIT 1`,
      [domain, userId]
    );
    if (!payments.length) {
      return res.status(403).json({ error: 'Domínio não encontrado ou não pertence ao usuário' });
    }

    // 1. Desbloquear o domínio na Dynadot
    await dynadotRequest('set_option', {
      domain,
      option: 'locked',
      value: 'no'
    });

    // 2. Obter o auth code (EPP code)
    const data = await dynadotRequest('get_transfer_auth_code', { domain });

    const authCode = data.AuthCode || data.GetTransferAuthCodeResponse?.AuthCode;
    if (!authCode) {
      throw new Error('Não foi possível obter o auth code. Tente novamente em alguns minutos.');
    }

    console.log(`🔓 Transfer out: ${domain} desbloqueado | user ${userId}`);

    res.json({
      success: true,
      domain,
      auth_code: authCode,
      message: 'Domínio desbloqueado. Use o auth code no seu novo registrar para concluir a transferência.',
      warning: 'Após iniciar a transferência no novo registrar, você tem 5 dias para confirmar por email.'
    });

  } catch (error) {
    console.error('Erro transfer out:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/registrar/transfer/in
// Inicia transferência de domínio externo para MozHost (com pagamento)
router.post('/transfer/in', auth, async (req, res) => {
  try {
    const { domain, auth_code, method, phone } = req.body;
    if (!domain || !auth_code || !method) {
      return res.status(400).json({ error: 'domain, auth_code e method são obrigatórios' });
    }
    const { first_name, last_name, email_contact, address, city, phone_contact } = req.body;
    if (!first_name || !last_name || !email_contact || !address || !city || !phone_contact) {
      return res.status(400).json({ error: 'Dados de contato são obrigatórios para transferência' });
    }
    const result = await createDomainPayment(req, {
      action: 'transfer', domain, method, phone, years: 1, authCode: auth_code, contact: req.body
    });
    res.json(result);
  } catch (error) {
    sendPayError(res, error, 'Erro transfer in:');
  }
});
// GET /api/registrar/transfer/status/:domain
// Verifica status de uma transferência em andamento
router.get('/transfer/status/:domain', auth, async (req, res) => {
  try {
    const { domain } = req.params;
    const userId = req.user.userId || req.user.id;

    const payments = await database.query(
      `SELECT id, domain, status, created_at, completed_at, error_message 
       FROM domain_payments 
       WHERE domain = ? AND user_id = ? AND action = 'transfer' 
       ORDER BY created_at DESC LIMIT 1`,
      [domain, userId]
    );

    if (!payments.length) {
      return res.status(404).json({ error: 'Nenhuma transferência encontrada para este domínio' });
    }

    const payment = payments[0];

    // Se ainda pendente/processing, consulta status na Dynadot também
    let dynadotStatus = null;
    if (['pending', 'processing'].includes(payment.status)) {
      try {
        const data = await dynadotRequest('check_transfer', { domain });
        dynadotStatus = data.TransferStatus || null;
      } catch (_) {
        // silencia — nem sempre disponível
      }
    }

    res.json({
      success: true,
      domain,
      status: payment.status,
      dynadot_status: dynadotStatus,
      created_at: payment.created_at,
      completed_at: payment.completed_at,
      error_message: payment.error_message || null
    });

  } catch (error) {
    res.status(500).json({ error: 'Erro ao verificar status da transferência' });
  }
});



router.executeDomainAction = executeDomainAction;
domainPay.setExecutor(executeDomainAction);
module.exports = router;