// services/domainPaymentService.js
// Pagamentos de domínios (compra, renovação, transferência) com os mesmos gateways
// do resto da MozHost: SkyWallet (M-Pesa) e Debito Pay (e-Mola e cartão).
const database = require('../models/database');
const skywallet = require('./skywalletService');
const debito = require('./debitopayService');

const METHODS = ['mpesa', 'emola', 'visa_mastercard'];
const q = (sql, params) => database.query(sql, params);

// A execução na Dynadot vive em routes/registrar.js (evita dependência circular).
let executor = null;
function setExecutor(fn) { executor = fn; }

/** Valida o método e devolve o número normalizado (null para cartão). Lança erro 400 se inválido. */
function validateMethod(method, phone) {
  if (!METHODS.includes(method)) {
    const err = new Error('Método inválido. Use: mpesa, emola ou visa_mastercard');
    err.status = 400;
    throw err;
  }
  if (method === 'visa_mastercard') return null;
  const msisdn = method === 'emola' ? debito.normalizeEmolaPhone(phone) : skywallet.normalizeMsisdn(phone);
  if (!msisdn) {
    const err = new Error(method === 'emola'
      ? 'Número e-Mola inválido. Use um número Movitel que comece por 86 ou 87.'
      : 'Número M-Pesa inválido. Use um número Vodacom que comece por 84 ou 85.');
    err.status = 400;
    throw err;
  }
  return msisdn;
}

/**
 * Pede o pagamento ao gateway. `row` = linha de domain_payments (id, reference_code, amount, method).
 * Devolve { paymentUrl, paymentDetails }. Em recusa definitiva marca o pagamento como falhado e lança 502.
 */
async function startGatewayPayment({ row, user, msisdn, description, returnUrl, ip, userAgent }) {
  const { id, reference_code: orderId, method, amount } = row;
  let paymentUrl = null;
  try {
    if (method === 'visa_mastercard') {
      const card = await debito.requestCardPayment({
        amount, orderId, customerEmail: user.email, customerName: user.username,
        returnUrl, customerIp: ip, userAgent
      });
      paymentUrl = card.checkoutUrl;
      await q('UPDATE domain_payments SET transaction_id = ? WHERE id = ?', [card.paymentId, id]);
    } else if (method === 'emola') {
      const created = await debito.requestEmolaPayment({
        phone: msisdn, amount, orderId, customerEmail: user.email, customerName: user.username,
        customerIp: ip, userAgent
      });
      await q('UPDATE domain_payments SET transaction_id = ? WHERE id = ?', [created.paymentId, id]);
    } else {
      await skywallet.requestPayment({ msisdn, amount, description, orderId });
    }
    await q("UPDATE domain_payments SET status = 'processing' WHERE id = ? AND status = 'pending'", [id]);
  } catch (error) {
    console.error(`❌ Erro no pagamento ${method} (domínio ${id}):`, error.message);
    if (error.definitive || method === 'visa_mastercard' || ['SKYWALLET_NOT_CONFIGURED', 'DEBITOPAY_NOT_CONFIGURED'].includes(error.code)) {
      await q("UPDATE domain_payments SET status = 'failed', error_message = ? WHERE id = ?", ['Pedido de pagamento recusado pelo gateway', id]);
      const err = new Error('Não foi possível enviar o pedido de pagamento. Verifique o número e tente novamente.');
      err.status = 502;
      throw err;
    }
    // Timeout/rede/5xx: o push pode ter sido enviado. Fica em "processing" e o webhook decide.
    await q("UPDATE domain_payments SET status = 'processing' WHERE id = ? AND status = 'pending'", [id]);
  }
  const paymentDetails = method === 'visa_mastercard' ? {
    provider: 'Visa/Mastercard',
    reference: orderId,
    url: paymentUrl,
    instructions: [
      'Será redirecionado para a página segura de pagamento com cartão',
      `Valor: ${amount} MT`,
      'No extrato do cartão a cobrança aparece como EASYHOST (processadora de pagamentos)'
    ]
  } : {
    provider: method === 'emola' ? 'e-Mola (Movitel)' : 'M-Pesa (Vodacom)',
    phone: msisdn,
    reference: orderId,
    instructions: [
      'Aguarde a notificação no seu telemóvel',
      `Digite o seu PIN ${method === 'emola' ? 'e-Mola' : 'M-Pesa'} para confirmar`,
      `Valor: ${amount} MT`,
      `Referência: ${orderId}`
    ]
  };
  return { paymentUrl, paymentDetails };
}

async function getRemote(payment) {
  if (payment.method === 'mpesa') return skywallet.getStatus(payment.reference_code);
  if (!payment.transaction_id) return { status: 'pending' };
  return debito.getStatus(payment.transaction_id);
}

/**
 * Aplica o estado do gateway. Só UM fluxo (webhook, polling, reconciliação) executa a ação
 * na Dynadot: o UPDATE condicional "reserva" o pagamento (status 'activating').
 */
async function applyRemoteStatus(payment, remote) {
  if (remote.status === 'success') {
    if (Number(remote.amount) !== Number(payment.amount) || remote.currency !== 'MZN') {
      console.error(`⚠ Domínio ${payment.id}: valor/moeda não conferem (local ${payment.amount} MZN, gateway ${remote.amount} ${remote.currency}). Não executado.`);
      return 'mismatch';
    }
    const claim = await q("UPDATE domain_payments SET status = 'activating' WHERE id = ? AND status IN ('pending', 'processing')", [payment.id]);
    if (!claim.affectedRows) return 'handled';
    try {
      if (!executor) throw new Error('Executor de domínios não registrado');
      await executor(payment);
      await q("UPDATE domain_payments SET status = 'completed', completed_at = NOW() WHERE id = ?", [payment.id]);
      console.log(`✅ Domínio ${payment.action} concluído: ${payment.domain}`);
      return 'success';
    } catch (err) {
      // Dinheiro recebido mas a Dynadot recusou: fica "failed" com o motivo para o suporte reembolsar.
      console.error(`❌ Dynadot após pagamento (${payment.domain}): ${err.message}`);
      await q("UPDATE domain_payments SET status = 'failed', error_message = ? WHERE id = ?", [String(err.message).slice(0, 500), payment.id]);
      return 'failed';
    }
  }
  if (remote.status === 'failed') {
    await q("UPDATE domain_payments SET status = 'failed', error_message = COALESCE(error_message, 'Pagamento não realizado') WHERE id = ? AND status IN ('pending', 'processing')", [payment.id]);
    return 'failed';
  }
  return 'pending';
}

/** Consulta o gateway e aplica (usado pelo polling do cliente e pela reconciliação). */
async function refreshPayment(payment) {
  if (!['pending', 'processing'].includes(payment.status)) return payment.status;
  return applyRemoteStatus(payment, await getRemote(payment));
}

async function handleSkywalletWebhook(orderId) {
  const rows = await q("SELECT * FROM domain_payments WHERE reference_code = ? AND method = 'mpesa' AND status IN ('pending', 'processing')", [orderId]);
  if (!rows.length) return false;
  await applyRemoteStatus(rows[0], await skywallet.getStatus(orderId));
  return true;
}

async function handleDebitoWebhook(paymentId) {
  const rows = await q("SELECT * FROM domain_payments WHERE transaction_id = ? AND method IN ('emola', 'visa_mastercard') AND status IN ('pending', 'processing')", [paymentId]);
  if (!rows.length) return false;
  await applyRemoteStatus(rows[0], await debito.getStatus(paymentId));
  return true;
}

/** Rede de segurança para webhooks perdidos. */
async function reconcilePending() {
  try {
    const rows = await q(
      `SELECT * FROM domain_payments WHERE status = 'processing' AND method IN ('mpesa', 'emola', 'visa_mastercard')
         AND created_at > NOW() - INTERVAL 6 HOUR AND created_at < NOW() - INTERVAL 1 MINUTE
       ORDER BY created_at ASC LIMIT 20`
    );
    for (const payment of rows) {
      try { await refreshPayment(payment); } catch (e) { console.warn(`⚠ Reconciliação domínio ${payment.id}: ${e.message}`); }
    }
  } catch (error) {
    console.error('Erro na reconciliação de domínios:', error.message);
  }
}

module.exports = {
  METHODS, setExecutor, validateMethod, startGatewayPayment, applyRemoteStatus,
  refreshPayment, handleSkywalletWebhook, handleDebitoWebhook, reconcilePending
};
