// Teste de pagamento da VPS contra um MariaDB/MySQL REAL (esquema do projeto + migração da VPS).
// Gateways (SkyWallet/Debito Pay) e AWS são simulados; o banco, as rotas e o billing.js são os reais.
//
//   DB_HOST=127.0.0.1 DB_PORT=3399 DB_USER=root DB_PASSWORD= DB_NAME=mozhost_test \
//   SKYWALLET_WEBHOOK_SECRET=x DEBITOPAY_WEBHOOK_SECRET=y JWT_SECRET=z \
//   NODE_PATH=<node_modules> node scripts/test-vps-payments.js
const assert = require('assert');
const crypto = require('crypto');
const Module = require('module');

// Autenticação simulada: o cabeçalho x-user define o usuário.
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request.endsWith('middleware/auth')) {
    return (req, res, next) => {
      const id = parseInt(req.get('x-user'), 10);
      if (!id) return res.status(401).json({ error: 'Access denied' });
      req.user = { userId: id, id };
      next();
    };
  }
  return origLoad.call(this, request, ...rest);
};

const express = require('express');
const database = require('../models/database');
const skywallet = require('../services/skywalletService');
const debito = require('../services/debitopayService');
const lightsail = require('../services/lightsailService');
const vpsPayments = require('../services/vpsPaymentService');

// ---------- Gateways e AWS falsos ----------
const gw = new Map();           // referência/payment_id -> { status, amount, currency }
const calls = { skyRequest: [], emola: [], card: [], provision: [], deleteInstance: [], start: [] };
let fakeCounter = 0;
let capacityOk = true;
let provisionFailures = 0;      // quantas chamadas a provision() devem falhar
let provisionAlwaysFails = false;
let cardRequestFails = false;

skywallet.requestPayment = async (args) => { calls.skyRequest.push(args); return { success: true }; };
skywallet.getStatus = async (orderId) => gw.get(orderId) || { status: 'pending' };
debito.requestEmolaPayment = async (args) => { calls.emola.push(args); const id = `dbt-emola-${++fakeCounter}`; gw.set(id, { status: 'pending' }); return { paymentId: id, reference: 'R' }; };
debito.requestCardPayment = async (args) => {
  if (cardRequestFails) { const e = new Error('cartão recusado'); e.definitive = true; throw e; }
  calls.card.push(args); const id = `dbt-card-${++fakeCounter}`; gw.set(id, { status: 'pending' }); return { paymentId: id, checkoutUrl: `https://checkout.test/${id}` };
};
debito.getStatus = async (id) => gw.get(id) || { status: 'pending' };
lightsail.checkCapacity = async () => (capacityOk ? { ok: true, region: 'eu-west-1' } : { ok: false, region: 'eu-west-1', reason: 'cheio' });
lightsail.provision = async (args) => {
  calls.provision.push(args);
  if (provisionAlwaysFails || provisionFailures > 0) { provisionFailures = Math.max(0, provisionFailures - 1); throw new Error('AWS falhou (simulado)'); }
  return { awsName: args.names.awsName, keyPairName: args.names.keyPairName, bundleId: 'nano_3_0', publicIp: `203.0.113.${calls.provision.length}`, ports: [], privateKeyPem: '-----BEGIN RSA PRIVATE KEY-----\nSEGREDO-DE-TESTE\n-----END RSA PRIVATE KEY-----' };
};
lightsail.deleteInstance = async (awsName, key) => { calls.deleteInstance.push({ awsName, key }); return { deleted: true }; };
lightsail.startInstance = async (awsName) => { calls.start.push(awsName); return {}; };
const resetCalls = () => Object.keys(calls).forEach((k) => { calls[k] = []; });

// ---------- Utilitários ----------
const q = (sql, p) => database.query(sql, p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(50); } assert.fail(`tempo esgotado: ${what}`); };
let passed = 0;
const ok = (n) => { passed += 1; console.log(`  ✅ ${n}`); };
let seq = 0;
const loadFresh = (path) => { delete require.cache[require.resolve(path)]; return require(path); };

async function newUser({ plan = 'basic', paid = true, id } = {}) {
  seq += 1;
  const res = await q('INSERT INTO users (id, username, email, password_hash, plan) VALUES (?, ?, ?, ?, ?)', [id || null, `u${seq}`, `u${seq}@t.com`, 'x', plan]);
  const uid = id || res.insertId;
  if (paid) await q("INSERT INTO billing (user_id, plan_id, amount, method, reference_code, status, expires_at) VALUES (?, 'basic', 350, 'mpesa', ?, 'active', DATE_ADD(NOW(), INTERVAL 20 DAY))", [uid, `BIL${seq}${Date.now()}`]);
  return uid;
}
async function addVps(userId, fields = {}) {
  seq += 1;
  const f = { name: 'v', plan_id: 'nano', bundle_id: 'nano_3_0', status: 'running', days: 20, ...fields };
  const res = await q(
    `INSERT INTO vps_instances (user_id, name, aws_name, key_pair_name, plan_id, bundle_id, status, public_ip, expires_at, admin_hold)
     VALUES (?, ?, ?, ?, ?, ?, ?, '9.9.9.9', DATE_ADD(NOW(), INTERVAL ? DAY), ?)`,
    [userId, f.name, `mozhost-vps-${seq}-test${seq}`, `mozhost-key-${seq}-test${seq}`, f.plan_id, f.bundle_id, f.status, f.days, f.admin_hold ? 1 : 0]
  );
  return res.insertId;
}
const payment = async (id) => (await q('SELECT * FROM vps_payments WHERE id = ?', [id]))[0];
const countPayments = async (uid) => Number((await q('SELECT COUNT(*) AS n FROM vps_payments WHERE user_id = ?', [uid]))[0].n);
const vpsOf = async (uid) => q('SELECT * FROM vps_instances WHERE user_id = ? ORDER BY id', [uid]);
const daysFromNow = async (vpsId) => Number((await q('SELECT TIMESTAMPDIFF(HOUR, NOW(), expires_at) / 24 AS d FROM vps_instances WHERE id = ?', [vpsId]))[0].d);

(async () => {
  // Banco limpo
  await q('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of ['vps_instances', 'vps_payments', 'notifications', 'billing', 'users']) await q(`DELETE FROM ${t}`);
  await q('SET FOREIGN_KEY_CHECKS = 1');
  const adminId = await newUser({ id: 6, paid: false });

  const app = express();
  app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); } }));
  app.use('/api/vps', require('../routes/vps'));
  app.use('/api/billing', require('../routes/billing'));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, path, user, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(user ? { 'x-user': String(user) } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch (_e) { /* texto */ }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  const skyWebhook = (orderId) => {
    const payload = { event_type: 'developer.payment', order_id: orderId, status: 'success' };
    const sig = crypto.createHmac('sha256', process.env.SKYWALLET_WEBHOOK_SECRET).update(skywallet.canonicalJson(payload)).digest('hex');
    return call('POST', '/billing/webhook/skywallet', null, payload, { 'x-webhook-signature': sig });
  };
  const debitoWebhook = (paymentId) => {
    const raw = JSON.stringify({ event: 'payment.completed', data: { payment_id: paymentId } });
    const sig = crypto.createHmac('sha256', process.env.DEBITOPAY_WEBHOOK_SECRET).update(raw).digest('hex');
    return fetch(base + '/billing/webhook/debitopay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-webhook-signature': sig }, body: raw }).then(async (r) => ({ status: r.status }));
  };

  try {
    console.log('\n🧪 Pagamento da VPS (MariaDB real, gateways e AWS simulados)');
    let r;

    // ---------- Validações e bloqueios ----------
    r = await call('POST', '/vps/purchase', null, {}); assert.strictEqual(r.status, 401); ok('sem login: 401');
    const free = await newUser({ plan: 'free', paid: false });
    r = await call('POST', '/vps/purchase', free, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'teste vps' });
    assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'PAID_PLAN_REQUIRED'); assert.strictEqual(await countPayments(free), 0); ok('conta free não compra (403) e nenhuma cobrança é criada');
    const expiredPlan = await newUser({ plan: 'basic', paid: false });
    r = await call('POST', '/vps/purchase', expiredPlan, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'teste vps' });
    assert.strictEqual(r.status, 403); ok('plano pago vencido (sem assinatura ativa) também não compra');
    const valid = await newUser();
    for (const [name, body, code] of [
      ['plano inexistente', { planId: 'gigante', method: 'mpesa', phone: '841234567', name: 'abc def' }, 'INVALID_PLAN'],
      ['método inválido', { planId: 'nano', method: 'paypal', phone: '841234567', name: 'abc def' }, 'INVALID_METHOD'],
      ['telefone M-Pesa inválido', { planId: 'nano', method: 'mpesa', phone: '861234567', name: 'abc def' }, 'INVALID_PHONE'],
      ['telefone e-Mola inválido', { planId: 'nano', method: 'emola', phone: '841234567', name: 'abc def' }, 'INVALID_PHONE'],
      ['nome curto', { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'ab' }, 'INVALID_NAME'],
      ['nome com caracteres perigosos', { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'a<script>b' }, 'INVALID_NAME']
    ]) {
      const u = await newUser(); // um usuário por caso (o limite é 5 pedidos por minuto por usuário)
      r = await call('POST', '/vps/purchase', u, body); assert.strictEqual(r.status, 400, name); assert.strictEqual(r.body.code, code, name);
      assert.strictEqual(await countPayments(u), 0, name);
    } ok('entradas inválidas dão 400 e não criam cobrança');

    // ---------- Capacidade da AWS ----------
    capacityOk = false;
    const cap = await newUser();
    r = await call('POST', '/vps/purchase', cap, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'sem espaço' });
    assert.strictEqual(r.status, 503); assert.strictEqual(await countPayments(cap), 0); assert.strictEqual(calls.skyRequest.length, 0); ok('sem capacidade na AWS: 503 e o cliente NÃO é cobrado');
    capacityOk = true;

    // ---------- Compra M-Pesa: só cria a VPS depois de paga, e só uma vez ----------
    resetCalls();
    const ana = await newUser();
    r = await call('POST', '/vps/purchase', ana, { planId: 'nano', method: 'mpesa', phone: '+258 84 123 4567', name: 'meu site' });
    assert.strictEqual(r.status, 201); assert.strictEqual(r.body.amount, 555); assert.strictEqual(r.body.status, 'processing');
    const payId = r.body.paymentId; const ref = r.body.referenceCode;
    assert.ok(/^MZVPS[0-9A-F]{15}$/.test(ref) && ref.length === 20); ok('cobrança criada: 555 MT no M-Pesa, código de 20 caracteres');
    assert.strictEqual(calls.skyRequest[0].amount, 555); assert.strictEqual(calls.skyRequest[0].msisdn, '841234567'); ok('o gateway recebeu o valor e o número normalizado');
    assert.strictEqual((await vpsOf(ana)).length, 0); assert.strictEqual(calls.provision.length, 0); ok('ANTES de pagar: nenhuma VPS criada e nenhuma chamada à AWS');
    r = await call('POST', '/vps/purchase', ana, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'outra' });
    assert.strictEqual(r.status, 409); ok('segundo pedido enquanto o primeiro aguarda o PIN: 409');

    gw.set(ref, { status: 'success', amount: 555, currency: 'MZN' });
    const hooks = await Promise.all([skyWebhook(ref), skyWebhook(ref), skyWebhook(ref)]);
    assert.ok(hooks.every((h) => h.status === 200)); ok('três webhooks simultâneos do mesmo pagamento: todos respondem 200');
    await waitFor(async () => (await payment(payId)).status === 'paid', 'pagamento pago');
    assert.strictEqual(calls.provision.length, 1); assert.strictEqual((await vpsOf(ana)).length, 1); ok('IDEMPOTENTE: a AWS foi chamada 1 vez e existe 1 VPS');
    const vps = (await vpsOf(ana))[0];
    assert.strictEqual(vps.status, 'running'); assert.ok(vps.public_ip.startsWith('203.0.113.')); assert.strictEqual(vps.payment_id, payId); assert.strictEqual(vps.name, 'meu site');
    assert.ok(vps.aws_name.startsWith(`mozhost-vps-${vps.id}-`) && vps.key_pair_name.startsWith(`mozhost-key-${vps.id}-`)); ok('VPS "running" com IP, nome interno com o id e ligada ao pagamento');
    const d = await daysFromNow(vps.id); assert.ok(d > 29.9 && d < 30.1, `validade ${d}`); ok('validade de 30 dias');
    assert.strictEqual((await payment(payId)).vps_id, vps.id); ok('o pagamento aponta para a VPS');
    assert.strictEqual(calls.provision[0].names.awsName, vps.aws_name); ok('os nomes da AWS foram gravados antes de chamar a AWS');
    const again = await skyWebhook(ref); assert.strictEqual(again.status, 200); await sleep(150); assert.strictEqual(calls.provision.length, 1); ok('webhook repetido depois de pago não cria outra VPS');

    // ---------- Chave .pem: criptografada no banco, entregue uma única vez ----------
    const keyRow = async (vpsId) => (await q('SELECT pending_key_enc, pending_key_lease_at FROM vps_instances WHERE id = ?', [vpsId]))[0];
    let kr = await keyRow(vps.id);
    assert.ok(kr.pending_key_enc && kr.pending_key_enc.startsWith('v1:') && kr.pending_key_enc.split(':').length === 4); ok('a chave fica no banco CRIPTOGRAFADA (formato v1:iv:tag:texto)');
    assert.ok(!kr.pending_key_enc.includes('PRIVATE KEY') && !kr.pending_key_enc.includes('SEGREDO-DE-TESTE')); ok('o texto guardado não contém a chave em claro');
    r = await call('GET', `/vps/payments/${payId}`, ana); assert.strictEqual(r.body.payment.status, 'paid'); assert.strictEqual(r.body.payment.keyAvailable, true); ok('o cliente vê que a chave está disponível');
    assert.ok(!JSON.stringify(r.body).includes('v1:')); ok('a API de estado nunca devolve o texto cifrado');
    r = await call('GET', `/vps/payments/${payId}`, valid); assert.strictEqual(r.status, 404); ok('outro usuário não vê o pagamento (404)');
    r = await call('POST', `/vps/payments/${payId}/key`, valid); assert.strictEqual(r.status, 404); assert.ok((await keyRow(vps.id)).pending_key_enc); ok('outro usuário não consegue pegar a chave (e ela continua guardada)');
    const fresh = loadFresh('../services/vpsPaymentService');
    const probe = await fresh.beginKeyDelivery(ana, payId);
    assert.ok(probe.pem && probe.pem.includes('SEGREDO-DE-TESTE')); await probe.abort(); ok('SOBREVIVE A REINÍCIO: um processo novo (módulo recarregado, memória vazia) ainda entrega a chave');
    const dl = await Promise.all([call('POST', `/vps/payments/${payId}/key`, ana), call('POST', `/vps/payments/${payId}/key`, ana)]);
    const okDl = dl.filter((x) => x.status === 200);
    assert.strictEqual(okDl.length, 1); assert.ok(dl.filter((x) => x.status !== 200).every((x) => [404, 409].includes(x.status))); ok('dois downloads ao mesmo tempo: só UM recebe a chave');
    assert.ok(okDl[0].text.includes('PRIVATE KEY')); assert.ok(/attachment; filename="mozhost-vps-\d+\.pem"/.test(okDl[0].headers.get('content-disposition'))); assert.strictEqual(okDl[0].headers.get('cache-control'), 'no-store'); ok('download como anexo .pem, sem cache');
    await waitFor(async () => (await keyRow(vps.id)).pending_key_enc === null, 'chave apagada do banco');
    ok('assim que o download termina, a chave é APAGADA do banco (coluna NULL)');
    r = await call('POST', `/vps/payments/${payId}/key`, ana); assert.strictEqual(r.status, 404); ok('nova tentativa de baixar: 404');
    r = await call('GET', `/vps/payments/${payId}`, ana); assert.strictEqual(r.body.payment.keyAvailable, false); ok('depois de baixada, keyAvailable = false');
    const dump = JSON.stringify([await q('SELECT * FROM vps_payments'), await q('SELECT * FROM vps_instances'), await q('SELECT * FROM notifications')]);
    assert.ok(!dump.includes('PRIVATE KEY') && !dump.includes('SEGREDO-DE-TESTE')); ok('a chave em claro não aparece em nenhuma tabela (pagamentos, VPS, notificações)');

    // ---------- Valor diferente / pagamento falhado ----------
    resetCalls();
    const bia = await newUser();
    r = await call('POST', '/vps/purchase', bia, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'valor errado' });
    gw.set(r.body.referenceCode, { status: 'success', amount: 5, currency: 'MZN' });
    await skyWebhook(r.body.referenceCode); await sleep(200);
    assert.strictEqual(calls.provision.length, 0); assert.strictEqual((await payment(r.body.paymentId)).status, 'processing'); ok('valor confirmado diferente do cobrado: VPS NÃO é criada');
    const alert1 = await q("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND title LIKE '%valor diferente%'", [adminId]);
    assert.strictEqual(Number(alert1[0].n), 1); ok('o admin é avisado do valor diferente');
    const cris = await newUser();
    r = await call('POST', '/vps/purchase', cris, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'recusado' });
    gw.set(r.body.referenceCode, { status: 'failed', error: 'Saldo insuficiente' });
    await skyWebhook(r.body.referenceCode).catch(() => {});
    await vpsPayments.applyRemoteStatus(await payment(r.body.paymentId), gw.get(r.body.referenceCode));
    assert.strictEqual((await payment(r.body.paymentId)).status, 'failed'); assert.strictEqual((await vpsOf(cris)).length, 0); ok('pagamento recusado: estado "failed" e nenhuma VPS');

    // ---------- Limite de 2 VPS por cliente ----------
    const dani = await newUser();
    await addVps(dani); await addVps(dani);
    r = await call('POST', '/vps/purchase', dani, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'terceira' });
    assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'USER_LIMIT'); assert.strictEqual(await countPayments(dani), 0); ok('cliente com 2 VPS não compra a terceira (403)');
    await addVps(dani, { status: 'deleted' });
    const edu = await newUser();
    await addVps(edu); await addVps(edu, { status: 'deleted' }); await addVps(edu, { status: 'failed' });
    r = await call('POST', '/vps/purchase', edu, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'segunda' });
    assert.strictEqual(r.status, 201); ok('VPS apagadas ou falhadas não contam para o limite');
    const fabi = await newUser();
    await addVps(fabi);
    const race = await Promise.all([1, 2, 3].map((i) => call('POST', '/vps/purchase', fabi, { planId: 'nano', method: 'mpesa', phone: '841234567', name: `corrida ${i}` })));
    assert.strictEqual(race.filter((x) => x.status === 201).length, 1); assert.strictEqual(await countPayments(fabi), 1); ok('3 compras simultâneas com 1 VPS e limite 2: só UMA passa (bloqueio por usuário no banco)');

    // ---------- e-Mola e cartão ----------
    resetCalls();
    const gina = await newUser();
    r = await call('POST', '/vps/purchase', gina, { planId: 'micro', method: 'emola', phone: '86 123 4567', name: 'com emola' });
    assert.strictEqual(r.status, 201); assert.strictEqual(r.body.amount, 750); assert.strictEqual(calls.emola[0].phone, '258861234567');
    const emolaPay = await payment(r.body.paymentId); assert.ok(emolaPay.transaction_id.startsWith('dbt-emola-')); ok('e-Mola: 750 MT (micro), número 258…, payment_id guardado');
    gw.set(emolaPay.transaction_id, { status: 'success', amount: 750, currency: 'MZN' });
    assert.strictEqual((await debitoWebhook(emolaPay.transaction_id)).status, 200);
    await waitFor(async () => (await payment(emolaPay.id)).status === 'paid', 'e-Mola pago');
    assert.strictEqual((await vpsOf(gina))[0].plan_id, 'micro'); assert.strictEqual(calls.provision.length, 1); ok('webhook da Debito Pay (e-Mola) cria a VPS micro uma vez');
    const hugo = await newUser();
    r = await call('POST', '/vps/purchase', hugo, { planId: 'small', method: 'visa_mastercard', name: 'com cartão' });
    assert.strictEqual(r.status, 201); assert.strictEqual(r.body.amount, 1235); assert.ok(r.body.paymentUrl.startsWith('https://checkout.test/')); ok('cartão: 1235 MT (small) e URL de checkout devolvida');
    const cardPay = await payment(r.body.paymentId);
    gw.set(cardPay.transaction_id, { status: 'success', amount: 1235, currency: 'MZN' });
    await debitoWebhook(cardPay.transaction_id);
    await waitFor(async () => (await payment(cardPay.id)).status === 'paid', 'cartão pago');
    assert.strictEqual((await vpsOf(hugo)).length, 1); ok('webhook do cartão cria a VPS');
    cardRequestFails = true;
    const ivo = await newUser();
    r = await call('POST', '/vps/purchase', ivo, { planId: 'nano', method: 'visa_mastercard', name: 'cartão falha' });
    assert.strictEqual(r.status, 502); assert.strictEqual((await q('SELECT status FROM vps_payments WHERE user_id = ?', [ivo]))[0].status, 'failed'); ok('checkout do cartão que falha: 502 e cobrança "failed"');
    cardRequestFails = false;

    // ---------- Chave: interrupção, adulteração, segredo errado, expiração, sem segredo ----------
    const gv = (await vpsOf(gina))[0]; const hv = (await vpsOf(hugo))[0];
    let dlv = await vpsPayments.beginKeyDelivery(gina, emolaPay.id); assert.ok(dlv.pem);
    const busy = await vpsPayments.beginKeyDelivery(gina, emolaPay.id); assert.strictEqual(busy.busy, true);
    await dlv.abort();
    dlv = await vpsPayments.beginKeyDelivery(gina, emolaPay.id); assert.ok(dlv.pem); await dlv.abort();
    ok('download interrompido: a chave NÃO é apagada e fica disponível de novo; durante o download outro pedido espera');
    const encG = (await keyRow(gv.id)).pending_key_enc; const encH = (await keyRow(hv.id)).pending_key_enc;
    await q('UPDATE vps_instances SET pending_key_enc = ? WHERE id = ?', [encH, gv.id]);
    const swapped = await vpsPayments.beginKeyDelivery(gina, emolaPay.id);
    assert.strictEqual(swapped.unreadable, true); assert.strictEqual((await keyRow(gv.id)).pending_key_lease_at, null); ok('texto cifrado copiado de outra VPS NÃO decifra (amarrado ao id) e o bloqueio é liberado');
    await q('UPDATE vps_instances SET pending_key_enc = ? WHERE id = ?', [encG, gv.id]);
    const original = process.env.VPS_KEY_SECRET;
    process.env.VPS_KEY_SECRET = 'outro-segredo-'.repeat(4);
    const wrongSecret = await vpsPayments.beginKeyDelivery(gina, emolaPay.id); assert.strictEqual(wrongSecret.unreadable, true); ok('com outro segredo no .env a chave não decifra (por isso o segredo não deve ser trocado com chaves pendentes)');
    process.env.VPS_KEY_SECRET = original;
    dlv = await vpsPayments.beginKeyDelivery(gina, emolaPay.id); assert.ok(dlv.pem); await dlv.abort(); ok('restaurado o segredo, a chave volta a ser entregue');
    await q('UPDATE vps_instances SET activated_at = DATE_SUB(NOW(), INTERVAL 8 DAY) WHERE id = ?', [hv.id]);
    const purged = await vpsPayments.purgeStaleKeys();
    assert.ok(purged >= 1); assert.strictEqual((await keyRow(hv.id)).pending_key_enc, null); assert.ok((await keyRow(gv.id)).pending_key_enc); ok('chave não baixada em mais de 7 dias é apagada do banco; a recente fica');
    process.env.VPS_KEY_SECRET = '';
    const nosecret = await newUser();
    r = await call('POST', '/vps/purchase', nosecret, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'sem segredo' });
    assert.strictEqual(r.status, 503); assert.strictEqual(await countPayments(nosecret), 0); ok('sem VPS_KEY_SECRET configurada: a compra é recusada (503) ANTES de cobrar');
    process.env.VPS_KEY_SECRET = original;

    // ---------- Falha na AWS depois do pagamento: tentativas e reembolso ----------
    resetCalls();
    const jair = await newUser();
    r = await call('POST', '/vps/purchase', jair, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'aws instavel' });
    const jp = r.body.paymentId; const jref = r.body.referenceCode;
    provisionFailures = 2;
    gw.set(jref, { status: 'success', amount: 555, currency: 'MZN' });
    await skyWebhook(jref);
    await waitFor(async () => (await payment(jp)).provision_attempts === 1, '1ª tentativa');
    await waitFor(async () => (await payment(jp)).next_retry_at, 'agendamento da 2ª tentativa');
    let jpay = await payment(jp);
    assert.strictEqual(jpay.status, 'activating'); assert.ok(jpay.last_error.includes('AWS falhou')); ok('1ª tentativa falha: pagamento segue "activating" com nova tentativa agendada');
    await q('UPDATE vps_payments SET next_retry_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?', [jp]);
    await vpsPayments.processProvisionRetries();
    jpay = await payment(jp); assert.strictEqual(jpay.provision_attempts, 2); assert.strictEqual(jpay.status, 'activating'); ok('2ª tentativa (automática) também falha e reagenda');
    await q('UPDATE vps_payments SET next_retry_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?', [jp]);
    await vpsPayments.processProvisionRetries();
    jpay = await payment(jp);
    assert.strictEqual(jpay.status, 'paid'); assert.strictEqual(jpay.provision_attempts, 3); assert.strictEqual((await vpsOf(jair)).length, 1); assert.strictEqual(calls.provision.length, 3); ok('3ª tentativa funciona: pagamento "paid" e UMA só VPS');
    assert.ok(calls.deleteInstance.length >= 2 && calls.deleteInstance.every((c) => c.awsName.startsWith('mozhost-vps-'))); ok('antes de cada nova tentativa os recursos da anterior são limpos na AWS');
    await q('UPDATE vps_payments SET next_retry_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?', [jp]); await vpsPayments.processProvisionRetries();
    assert.strictEqual(calls.provision.length, 3); ok('depois de pago, a rotina de tentativas não repete nada');

    resetCalls();
    const kati = await newUser();
    r = await call('POST', '/vps/purchase', kati, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'aws fora do ar' });
    const kp = r.body.paymentId; const kref = r.body.referenceCode;
    provisionAlwaysFails = true;
    gw.set(kref, { status: 'success', amount: 555, currency: 'MZN' });
    await skyWebhook(kref);
    await waitFor(async () => (await payment(kp)).provision_attempts === 1, 'kati 1');
    for (let i = 0; i < 2; i += 1) {
      await waitFor(async () => (await payment(kp)).next_retry_at, 'agendamento');
      await q('UPDATE vps_payments SET next_retry_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?', [kp]);
      await vpsPayments.processProvisionRetries();
    }
    const kpay = await payment(kp);
    assert.strictEqual(kpay.status, 'refund_required'); assert.strictEqual(kpay.provision_attempts, 3); assert.ok(kpay.admin_notified_at); ok('3 falhas seguidas: pagamento marcado "refund_required" e admin notificado');
    assert.strictEqual((await vpsOf(kati))[0].status, 'failed'); assert.strictEqual((await vpsOf(kati))[0].pending_key_enc, null); ok('a VPS dessa compra fica "failed" e sem chave guardada');
    const alert2 = await q("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND title LIKE 'REEMBOLSO%'", [adminId]);
    assert.strictEqual(Number(alert2[0].n), 1); const custMsg = await q("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND title LIKE '%Não conseguimos%'", [kati]);
    assert.strictEqual(Number(custMsg[0].n), 1); ok('admin e cliente recebem o aviso do reembolso (uma vez cada)');
    const before = calls.provision.length; await vpsPayments.processProvisionRetries(); assert.strictEqual(calls.provision.length, before); ok('depois do reembolso marcado, nenhuma nova tentativa');
    provisionAlwaysFails = false;
    r = await call('GET', '/vps/admin/payments?status=refund_required', kati); assert.strictEqual(r.status, 403); ok('lista de reembolsos é só para admin');
    r = await call('GET', '/vps/admin/payments?status=refund_required', adminId); assert.ok(r.body.payments.some((p) => p.id === kp && p.email)); ok('admin vê os pagamentos a reembolsar, com o cliente');
    r = await call('POST', `/vps/admin/payments/${kp}/refunded`, adminId, { note: 'reembolsado via M-Pesa ref 123' }); assert.strictEqual(r.status, 200); assert.strictEqual((await payment(kp)).status, 'refunded');
    r = await call('POST', `/vps/admin/payments/${kp}/refunded`, adminId); assert.strictEqual(r.status, 409); ok('admin marca como reembolsado (e não dá para marcar duas vezes)');

    // ---------- Renovação ----------
    resetCalls();
    const lia = await newUser();
    const lv = await addVps(lia, { days: 5, name: 'renova' });
    r = await call('POST', `/vps/${lv}/renew`, lia, { method: 'mpesa', phone: '841234567' });
    assert.strictEqual(r.status, 201); assert.strictEqual(r.body.amount, 555); assert.strictEqual(r.body.kind, 'renewal');
    const lp = r.body.paymentId; const lref = r.body.referenceCode;
    assert.strictEqual((await payment(lp)).vps_id, lv); ok('renovação cria cobrança de 555 MT ligada à MESMA VPS');
    r = await call('POST', `/vps/${lv}/renew`, lia, { method: 'mpesa', phone: '841234567' }); assert.strictEqual(r.status, 409); ok('segunda renovação em aberto para a mesma VPS: 409');
    gw.set(lref, { status: 'success', amount: 555, currency: 'MZN' });
    await Promise.all([skyWebhook(lref), skyWebhook(lref), skyWebhook(lref)]);
    await waitFor(async () => (await payment(lp)).status === 'paid', 'renovação paga');
    await sleep(200);
    const ld = await daysFromNow(lv); assert.ok(ld > 34.9 && ld < 35.1, `validade após renovar: ${ld}`); ok('IDEMPOTENTE: 3 webhooks estendem só uma vez (5 dias + 30 = 35)');
    assert.strictEqual((await vpsOf(lia)).length, 1); assert.strictEqual(calls.provision.length, 0); ok('renovar NÃO cria outra VPS nem chama a criação na AWS');

    const maria = await newUser();
    const mv = await addVps(maria, { status: 'grace', days: -2, name: 'em carencia' });
    await q('UPDATE vps_instances SET grace_ends_at = DATE_ADD(NOW(), INTERVAL 1 DAY), delete_warning_sent_at = NOW() WHERE id = ?', [mv]);
    r = await call('POST', `/vps/${mv}/renew`, maria, { method: 'emola', phone: '861234567' });
    assert.strictEqual(r.status, 201); assert.strictEqual(r.body.amount, 585); const mp = await payment(r.body.paymentId);
    gw.set(mp.transaction_id, { status: 'success', amount: 585, currency: 'MZN' });
    await debitoWebhook(mp.transaction_id);
    await waitFor(async () => (await vpsOf(maria))[0].status === 'running', 'VPS religada');
    const mrow = (await vpsOf(maria))[0];
    assert.strictEqual(calls.start.length, 1); assert.strictEqual(mrow.grace_ends_at, null); assert.strictEqual(mrow.delete_warning_sent_at, null); ok('renovar na carência: VPS religada, aviso e prazo de carência zerados');
    const md = await daysFromNow(mv); assert.ok(md > 29.9 && md < 30.1, `validade ${md}`); ok('vencida há 2 dias: os 30 dias contam a partir de hoje');

    const nuno = await newUser();
    const nv = await addVps(nuno, { status: 'deleted' });
    r = await call('POST', `/vps/${nv}/renew`, nuno, { method: 'mpesa', phone: '841234567' }); assert.strictEqual(r.status, 404); ok('VPS apagada não pode ser renovada (404)');
    r = await call('POST', `/vps/${mv}/renew`, nuno, { method: 'mpesa', phone: '841234567' }); assert.strictEqual(r.status, 404); ok('não dá para renovar a VPS de outro usuário (404)');
    const olga = await newUser();
    const ov = await addVps(olga, { admin_hold: true });
    r = await call('POST', `/vps/${ov}/renew`, olga, { method: 'mpesa', phone: '841234567' }); assert.strictEqual(r.status, 403); ok('VPS bloqueada pelo admin não pode ser renovada (403)');
    const pedro = await newUser({ plan: 'free', paid: false });
    const pv = await addVps(pedro, { days: 3 });
    r = await call('POST', `/vps/${pv}/renew`, pedro, { method: 'mpesa', phone: '841234567' }); assert.strictEqual(r.status, 201); ok('renovar não exige plano de hospedagem pago (o cliente não perde a VPS)');

    const quim = await newUser();
    const qv = await addVps(quim);
    r = await call('POST', `/vps/${qv}/renew`, quim, { method: 'mpesa', phone: '841234567' });
    await q("UPDATE vps_instances SET status = 'deleted' WHERE id = ?", [qv]);
    gw.set(r.body.referenceCode, { status: 'success', amount: 555, currency: 'MZN' });
    await skyWebhook(r.body.referenceCode);
    await waitFor(async () => (await payment(r.body.paymentId)).status === 'refund_required', 'renovação sem VPS');
    ok('renovação paga mas a VPS já foi apagada: vai direto para "refund_required"');

    // ---------- Reconciliação (webhook perdido) ----------
    resetCalls();
    const rita = await newUser();
    r = await call('POST', '/vps/purchase', rita, { planId: 'nano', method: 'mpesa', phone: '841234567', name: 'webhook perdido' });
    gw.set(r.body.referenceCode, { status: 'success', amount: 555, currency: 'MZN' });
    await q('UPDATE vps_payments SET created_at = DATE_SUB(NOW(), INTERVAL 5 MINUTE) WHERE id = ?', [r.body.paymentId]);
    await vpsPayments.reconcilePending();
    await waitFor(async () => (await payment(r.body.paymentId)).status === 'paid', 'reconciliação');
    assert.strictEqual(calls.provision.length, 1); ok('webhook perdido: a reconciliação confirma o pagamento e cria a VPS uma vez');
    r = await call('GET', `/vps/payments/${r.body.paymentId}`, rita); assert.strictEqual(r.body.payment.status, 'paid'); ok('consulta do cliente reflete o estado');

    // ---------- billing.js continua igual para planos de hospedagem ----------
    const sam = await newUser();
    const bref = `BILTESTE${Date.now()}`.slice(0, 20);
    await q("INSERT INTO billing (user_id, plan_id, amount, method, reference_code, status) VALUES (?, 'basic', 385, 'mpesa', ?, 'processing')", [sam, bref]);
    gw.set(bref, { status: 'pending' });
    const nonVps = await skyWebhook(bref); assert.strictEqual(nonVps.status, 200); assert.strictEqual(calls.provision.length, 1); ok('webhook de um plano de hospedagem segue o fluxo antigo e não aciona a VPS');
    const unknown = await skyWebhook('DESCONHECIDO12345'); assert.strictEqual(unknown.status, 200); ok('webhook de pedido desconhecido: 200');
    const bad = await call('POST', '/billing/webhook/skywallet', null, { order_id: ref, status: 'success' }, { 'x-webhook-signature': 'errada' }); assert.strictEqual(bad.status, 401); ok('assinatura inválida continua sendo recusada (401)');

    console.log(`\n🎉 ${passed} verificações passaram.`);
  } catch (error) {
    console.error('\n❌ Falhou:', error.stack || error.message);
    process.exitCode = 1;
  } finally {
    server.close();
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  }
})();
