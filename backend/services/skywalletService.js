// services/skywalletService.js
// Cliente da API SkyWallet (M-Pesa). Docs: erro.txt na raiz do repositório.
//
// Variáveis de ambiente:
//   SKYWALLET_SK_ID           (header X-SK-ID, começa por "Sk-")
//   SKYWALLET_API_KEY         (header X-API-Key, começa por "sk_")
//   SKYWALLET_WEBHOOK_SECRET  (definido no portal SkyWallet)
//   SKYWALLET_API_BASE        (opcional)
const axios = require('axios');
const crypto = require('crypto');

const API_BASE = process.env.SKYWALLET_API_BASE || 'https://skywallet-api.bluesparkmz.com';
const ORDER_PREFIX = 'MOZHOST'; // 7 chars + 13 aleatórios = 20 (limite do M-Pesa)

function credentials() {
  const skId = process.env.SKYWALLET_SK_ID;
  const apiKey = process.env.SKYWALLET_API_KEY;
  if (!skId || !apiKey) {
    const err = new Error('SkyWallet não configurado (SKYWALLET_SK_ID / SKYWALLET_API_KEY)');
    err.code = 'SKYWALLET_NOT_CONFIGURED';
    throw err;
  }
  return { 'X-SK-ID': skId, 'X-API-Key': apiKey, 'Content-Type': 'application/json' };
}

// order_id: máx. 20 caracteres alfanuméricos, sem hífen, único por transação.
function generateOrderId() {
  return ORDER_PREFIX + crypto.randomBytes(7).toString('hex').slice(0, 13).toUpperCase();
}

// Aceita "84xxxxxxx", "+258 84xxxxxxx", "25884xxxxxxx". Devolve string ou null.
// A SkyWallet exige string e só aceita prefixos M-Pesa 84/85.
function normalizeMsisdn(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('258')) digits = digits.slice(3);
  return /^8[45]\d{7}$/.test(digits) ? digits : null;
}

/**
 * Pede o pagamento M-Pesa (o cliente recebe o PIN no telemóvel).
 * Lança erro com `definitive=true` quando a SkyWallet recusou o pedido
 * (4xx): nesse caso o pagamento NÃO começou. Sem `definitive`, o resultado é
 * incerto (timeout, rede, 5xx) e o push pode ter sido enviado.
 */
async function requestPayment({ msisdn, amount, description, orderId }) {
  const headers = credentials();
  try {
    const res = await axios.post(
      `${API_BASE}/api/developer/payment/request`,
      {
        msisdn: String(msisdn),
        amount: Number(amount),
        currency: 'MZN',
        description: String(description || 'MozHost').slice(0, 100),
        order_id: orderId
      },
      { headers, timeout: 50000 }
    );
    return res.data;
  } catch (e) {
    const status = e.response?.status;
    const err = new Error(e.response?.data?.error || e.response?.data?.message || e.message);
    err.definitive = !!status && status >= 400 && status < 500;
    err.httpStatus = status;
    throw err;
  }
}

/** Consulta o estado: { status: 'pending'|'success'|'failed', error, amount, currency, order_id } */
async function getStatus(orderId) {
  const res = await axios.get(`${API_BASE}/api/developer/payment/status`, {
    headers: credentials(),
    params: { order_id: orderId },
    timeout: 30000
  });
  return res.data;
}

// JSON canónico igual ao da SkyWallet (Python: sort_keys=True, separators=(',',':'),
// ensure_ascii=True): chaves ordenadas recursivamente, sem espaços, não-ASCII em \uXXXX.
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((acc, k) => {
      acc[k] = sortKeys(value[k]);
      return acc;
    }, {});
  }
  return value;
}

function canonicalJson(payload) {
  return JSON.stringify(sortKeys(payload)).replace(
    /[\u007f-\uffff]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
  );
}

function verifyWebhookSignature(payload, signature) {
  const secret = process.env.SKYWALLET_WEBHOOK_SECRET;
  if (!secret || !signature || typeof signature !== 'string') return false;
  const expected = crypto.createHmac('sha256', secret).update(canonicalJson(payload)).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  generateOrderId,
  normalizeMsisdn,
  requestPayment,
  getStatus,
  verifyWebhookSignature,
  canonicalJson
};
