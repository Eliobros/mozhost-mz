// services/debitopayService.js
// Cliente da Debito Pay (usado para e-Mola). Docs: Emola.txt na raiz do repositório.
//
// Variáveis de ambiente:
//   DEBITOPAY_API_KEY         (Bearer sk_live_... / sk_sandbox_...)
//   DEBITOPAY_MERCHANT_ID     (UUID do merchant)
//   DEBITOPAY_WALLET_EMOLA    (código de 5 dígitos da carteira e-Mola)
//   DEBITOPAY_WALLET_CARD     (código de 5 dígitos da carteira Visa/Mastercard)
//   DEBITOPAY_WALLET_CODE     (opcional: usado se a carteira do método não estiver definida)
//   DEBITOPAY_WEBHOOK_SECRET  (Settings → Webhooks)
//   DEBITOPAY_API_BASE        (opcional)
const axios = require('axios');
const crypto = require('crypto');

const API_BASE = process.env.DEBITOPAY_API_BASE || 'https://gyqoaningqhurhvdugne.supabase.co/functions/v1';

// Cada carteira da Debito Pay tem um método e uma moeda próprios, por isso
// e-Mola e cartão usam códigos diferentes.
const WALLET_ENV = { emola: 'DEBITOPAY_WALLET_EMOLA', card: 'DEBITOPAY_WALLET_CARD' };

function config(method) {
  const apiKey = process.env.DEBITOPAY_API_KEY;
  const merchantId = process.env.DEBITOPAY_MERCHANT_ID;
  const walletCode = (method && process.env[WALLET_ENV[method]]) || process.env.DEBITOPAY_WALLET_CODE;
  const needsWallet = !!method;
  if (!apiKey || !merchantId || (needsWallet && !walletCode)) {
    const wallet = method ? WALLET_ENV[method] : 'wallet';
    const err = new Error(`Debito Pay não configurado (DEBITOPAY_API_KEY / MERCHANT_ID / ${wallet})`);
    err.code = 'DEBITOPAY_NOT_CONFIGURED';
    throw err;
  }
  return { apiKey, merchantId, walletCode };
}

function baseHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
}

// e-Mola (Movitel): prefixos 86/87. Devolve "258XXXXXXXXX" ou null.
function normalizeEmolaPhone(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('258')) digits = digits.slice(3);
  return /^8[67]\d{7}$/.test(digits) ? `258${digits}` : null;
}

/**
 * Cria a cobrança e-Mola (assíncrona; confirmação por webhook/consulta).
 * Devolve { paymentId, reference }. Em erro, `definitive=true` significa que o
 * pedido foi recusado e o pagamento NÃO começou; sem a flag, o resultado é incerto.
 */
async function requestEmolaPayment({ phone, amount, orderId, customerEmail, customerName, customerIp, userAgent }) {
  const { apiKey, merchantId, walletCode } = config('emola');
  const headers = baseHeaders(apiKey);
  if (customerIp) headers['X-Customer-IP'] = String(customerIp).slice(0, 64);
  if (userAgent) headers['X-Customer-User-Agent'] = String(userAgent).slice(0, 255);
  try {
    const res = await axios.post(
      `${API_BASE}/payment-orchestrator`,
      {
        action: 'process',
        payment_method: 'emola',
        merchant_id: merchantId,
        wallet_code: walletCode,
        amount: Number(amount),
        currency: 'MZN',
        phone,
        source: 'gateway',
        source_id: orderId,
        customer_email: customerEmail,
        customer_name: customerName
      },
      { headers, timeout: 50000 }
    );
    const data = res.data || {};
    if (!data.success || !data.payment_id) {
      const err = new Error(data.error || 'Debito Pay recusou o pedido');
      err.definitive = true;
      throw err;
    }
    return { paymentId: data.payment_id, reference: data.reference || null };
  } catch (e) {
    if (e.definitive) throw e;
    const status = e.response?.status;
    const err = new Error(e.response?.data?.error || e.message);
    err.definitive = !!status && status >= 400 && status < 500;
    err.httpStatus = status;
    throw err;
  }
}

/**
 * Cria a cobrança Visa/Mastercard (Hosted Checkout). Devolve { paymentId, checkoutUrl }.
 * O cliente é redirecionado para checkoutUrl e volta ao returnUrl com ?status=success|failed
 * (esse parâmetro NÃO é usado para ativar o plano; a confirmação vem do webhook/consulta).
 * Mínimo documentado para cartão: 50 MZN.
 */
async function requestCardPayment({ amount, orderId, customerEmail, customerName, returnUrl, customerIp, userAgent }) {
  const { apiKey, merchantId, walletCode } = config('card');
  const headers = baseHeaders(apiKey);
  if (customerIp) headers['X-Customer-IP'] = String(customerIp).slice(0, 64);
  if (userAgent) headers['X-Customer-User-Agent'] = String(userAgent).slice(0, 255);
  try {
    const res = await axios.post(
      `${API_BASE}/payment-orchestrator`,
      {
        action: 'process',
        payment_method: 'visa_mastercard',
        merchant_id: merchantId,
        wallet_code: walletCode,
        amount: Number(amount),
        currency: 'MZN',
        source: 'gateway',
        source_id: orderId,
        customer_email: customerEmail,
        customer_name: customerName,
        return_url: returnUrl
      },
      { headers, timeout: 30000 }
    );
    const data = res.data || {};
    if (!data.success || !data.payment_id || !data.checkout_url) {
      const err = new Error(data.error || 'Debito Pay não devolveu o checkout');
      err.definitive = true;
      throw err;
    }
    return { paymentId: data.payment_id, checkoutUrl: data.checkout_url };
  } catch (e) {
    if (e.definitive) throw e;
    const status = e.response?.status;
    const err = new Error(e.response?.data?.error || e.message);
    err.definitive = !!status && status >= 400 && status < 500;
    err.httpStatus = status;
    throw err;
  }
}

/** Estado normalizado: { status: 'pending'|'success'|'failed', amount, currency, error } */
async function getStatus(paymentId) {
  const { apiKey } = config();
  const res = await axios.post(
    `${API_BASE}/payment-orchestrator`,
    { action: 'check-status', payment_id: paymentId },
    { headers: baseHeaders(apiKey), timeout: 30000 }
  );
  const p = res.data?.payment;
  if (!p) throw new Error('Resposta inesperada da Debito Pay');
  let status = 'pending';
  if (p.status === 'success') status = 'success';
  else if (p.status === 'failed' || p.status === 'expired') status = 'failed';
  return {
    status,
    amount: p.amount,
    currency: p.currency,
    error: status === 'failed' ? 'Pagamento não realizado.' : null
  };
}

// HMAC-SHA256 do corpo bruto (header x-webhook-signature).
function verifyWebhookSignature(rawBody, signature) {
  const secret = process.env.DEBITOPAY_WEBHOOK_SECRET;
  if (!secret || !rawBody || !signature || typeof signature !== 'string') return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { normalizeEmolaPhone, requestEmolaPayment, requestCardPayment, getStatus, verifyWebhookSignature };
