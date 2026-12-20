// Testa pagamentos de domínios (SkyWallet / Debito Pay) com banco e gateways simulados.
// Uso: node backend/scripts/test-domain-payments.js
const assert = require('assert');
const path = require('path');
const root = path.join(__dirname, '..');
let passed = 0;
const ok = (m) => { passed++; console.log(`  ✅ ${m}`); };

// ---- banco falso (só o que o serviço usa)
const rows = new Map(); // id -> payment
const dbStub = {
  async query(sql, params = []) {
    if (/^UPDATE domain_payments SET status = 'activating'/.test(sql)) {
      const r = rows.get(params[0]);
      if (r && ['pending', 'processing'].includes(r.status)) { r.status = 'activating'; return { affectedRows: 1 }; }
      return { affectedRows: 0 };
    }
    if (/SET status = 'completed'/.test(sql)) { rows.get(params[0]).status = 'completed'; return { affectedRows: 1 }; }
    if (/SET status = 'failed', error_message = \?/.test(sql)) { const r = rows.get(params[1]); r.status = 'failed'; r.error = params[0]; return { affectedRows: 1 }; }
    if (/SET status = 'failed', error_message = COALESCE/.test(sql)) { const r = rows.get(params[0]); if (['pending', 'processing'].includes(r.status)) r.status = 'failed'; return { affectedRows: 1 }; }
    if (/SET status = 'processing'/.test(sql)) { const r = rows.get(params[0]); if (r.status === 'pending') r.status = 'processing'; return { affectedRows: 1 }; }
    if (/SET transaction_id = \?/.test(sql)) { rows.get(params[1]).transaction_id = params[0]; return { affectedRows: 1 }; }
    if (/FROM domain_payments WHERE reference_code/.test(sql)) return [...rows.values()].filter((r) => r.reference_code === params[0] && r.method === 'mpesa' && ['pending', 'processing'].includes(r.status));
    if (/FROM domain_payments WHERE transaction_id/.test(sql)) return [...rows.values()].filter((r) => r.transaction_id === params[0] && r.method !== 'mpesa' && ['pending', 'processing'].includes(r.status));
    throw new Error(`SQL inesperado: ${sql}`);
  }
};
require.cache[require.resolve(path.join(root, 'models/database'))] = { id: 'db', filename: 'db', loaded: true, exports: dbStub };

// ---- gateways falsos
const sky = require(path.join(root, 'services/skywalletService'));
const deb = require(path.join(root, 'services/debitopayService'));
const calls = [];
let remote = { status: 'pending' };
sky.requestPayment = async (a) => { calls.push(['sky', a]); };
sky.getStatus = async () => remote;
deb.requestEmolaPayment = async (a) => { calls.push(['emola', a]); return { paymentId: 'PAY-EMOLA-0001' }; };
deb.requestCardPayment = async (a) => { calls.push(['card', a]); return { paymentId: 'PAY-CARD-00001', checkoutUrl: 'https://pay.example/c' }; };
deb.getStatus = async () => remote;

const svc = require(path.join(root, 'services/domainPaymentService'));
const { grossMt, GATEWAY_FEE_RATE } = require(path.join(root, 'config/domainPricing'));
process.env.USD_TO_MT_RATE = '64';

(async () => {
  console.log('🧪 Pagamentos de domínios');
  // preço: 8% em todos os métodos, líquido cobre o custo
  for (const usd of [1.99, 9.98, 14.98, 120]) {
    const mt = grossMt(usd);
    assert.ok(mt * (1 - GATEWAY_FEE_RATE) >= usd * 64 - 1e-6, `líquido cobre ${usd}`);
    assert.ok(mt * (1 - GATEWAY_FEE_RATE) < usd * 64 + 1, 'sem folga excessiva');
  }
  assert.strictEqual(grossMt(14.98), Math.ceil(14.98 * 64 / 0.92));
  assert.throws(() => grossMt(0)); assert.throws(() => grossMt('x'));
  ok('preço = USD x câmbio / 0,92 (arredondado para cima): o líquido cobre o custo na Dynadot');

  // validação de métodos/números
  assert.strictEqual(svc.validateMethod('mpesa', '84 123 4567'), '841234567');
  assert.strictEqual(svc.validateMethod('emola', '861234567'), '258861234567');
  assert.strictEqual(svc.validateMethod('visa_mastercard'), null);
  for (const [m, p] of [['mpesa', '861234567'], ['emola', '841234567']]) assert.throws(() => svc.validateMethod(m, p), (e) => e.status === 400);
  assert.throws(() => svc.validateMethod('mercadopago', '84'), (e) => e.status === 400);
  ok('métodos aceitos: mpesa (84/85), emola (86/87) e cartão; MercadoPago/Alauda recusado');

  const mk = (id, method, extra = {}) => {
    const r = { id, method, status: 'pending', amount: 1000, reference_code: `REF${id}`, domain: 'ex.com', action: 'buy', transaction_id: null, ...extra };
    rows.set(id, r); return r;
  };
  const user = { email: 'a@x.com', username: 'ana' };

  // início de pagamento por método
  let r = mk(1, 'mpesa');
  let out = await svc.startGatewayPayment({ row: r, user, msisdn: '841234567', description: 'd' });
  assert.strictEqual(calls.pop()[0], 'sky'); assert.strictEqual(r.status, 'processing'); assert.strictEqual(out.paymentUrl, null);
  r = mk(2, 'emola'); out = await svc.startGatewayPayment({ row: r, user, msisdn: '258861234567' });
  assert.strictEqual(calls.pop()[0], 'emola'); assert.strictEqual(r.transaction_id, 'PAY-EMOLA-0001');
  r = mk(3, 'visa_mastercard'); out = await svc.startGatewayPayment({ row: r, user, returnUrl: 'https://x/y' });
  assert.strictEqual(calls.pop()[0], 'card'); assert.strictEqual(out.paymentUrl, 'https://pay.example/c'); assert.strictEqual(out.paymentDetails.provider, 'Visa/Mastercard');
  ok('M-Pesa vai para a SkyWallet; e-Mola e cartão para a Debito Pay (cartão devolve o checkout)');

  // recusa definitiva
  sky.requestPayment = async () => { const e = new Error('no'); e.definitive = true; throw e; };
  r = mk(4, 'mpesa');
  await assert.rejects(svc.startGatewayPayment({ row: r, user, msisdn: '841234567' }), (e) => e.status === 502);
  assert.strictEqual(r.status, 'failed');
  sky.requestPayment = async () => { throw new Error('timeout'); };
  r = mk(5, 'mpesa'); await svc.startGatewayPayment({ row: r, user, msisdn: '841234567' });
  assert.strictEqual(r.status, 'processing');
  ok('recusa do gateway => falha; timeout => fica em processamento para o webhook decidir');

  // confirmação: só executa uma vez, mesmo com webhook + polling ao mesmo tempo
  let executed = 0;
  svc.setExecutor(async () => { executed++; await new Promise((r2) => setTimeout(r2, 20)); });
  r = mk(6, 'mpesa', { status: 'processing' });
  remote = { status: 'success', amount: 1000, currency: 'MZN' };
  const res = await Promise.all([svc.applyRemoteStatus(r, remote), svc.applyRemoteStatus(r, remote), svc.handleSkywalletWebhook('REF6')]);
  assert.strictEqual(executed, 1); assert.strictEqual(rows.get(6).status, 'completed');
  assert.ok(res.includes('success'));
  ok('webhook + polling simultâneos registram o domínio UMA vez');

  // valor divergente
  executed = 0; r = mk(7, 'mpesa', { status: 'processing' });
  assert.strictEqual(await svc.applyRemoteStatus(r, { status: 'success', amount: 10, currency: 'MZN' }), 'mismatch');
  assert.strictEqual(executed, 0); assert.strictEqual(rows.get(7).status, 'processing');
  ok('valor pago diferente do cobrado não executa a ação');

  // Dynadot recusa depois do pagamento
  svc.setExecutor(async () => { throw new Error('Dynadot: domínio indisponível'); });
  r = mk(8, 'emola', { status: 'processing', transaction_id: 'PAY-EMOLA-0008' });
  assert.strictEqual(await svc.handleDebitoWebhook('PAY-EMOLA-0008') && rows.get(8).status, 'failed');
  assert.ok(/Dynadot/.test(rows.get(8).error));
  ok('Dynadot recusa após o pagamento: fica "failed" com o motivo (para reembolso)');

  // falha do gateway
  r = mk(9, 'visa_mastercard', { status: 'processing', transaction_id: 'PAY-CARD-0009' });
  assert.strictEqual(await svc.applyRemoteStatus(r, { status: 'failed' }), 'failed'); assert.strictEqual(rows.get(9).status, 'failed');
  assert.strictEqual(await svc.handleSkywalletWebhook('NAOEXISTE'), false);
  ok('pagamento falhado no gateway marca falha; pedido desconhecido devolve false (cai no próximo tratador)');

  console.log(`🎉 ${passed} verificações passaram.`);
})().catch((e) => { console.error('❌', e); process.exit(1); });
