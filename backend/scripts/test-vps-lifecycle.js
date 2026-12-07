// Teste da rotina de vencimento/carência/exclusão contra um MariaDB/MySQL REAL.
// AWS, e-mail e WhatsApp são simulados; o banco e as rotas são os reais.
//
//   DB_HOST=127.0.0.1 DB_PORT=3399 DB_USER=root DB_PASSWORD= DB_NAME=mozhost_test \
//   VPS_KEY_SECRET=<32+ caracteres> JWT_SECRET=z NODE_PATH=<node_modules> node scripts/test-vps-lifecycle.js
const assert = require('assert');
const Module = require('module');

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
const lightsail = require('../services/lightsailService');
const emailModule = require('../utils/email');
const whatsappModule = require('../utils/whatsapp');
const lifecycle = require('../services/vpsLifecycleService');

// ---------- Simulações ----------
const log = { stop: [], del: [], emails: [], wa: [] };
let liveStates = new Map();         // aws_name -> estado na AWS
let deleteFails = false;
let emailFailsFor = new Set();      // e-mails de destino que falham
let waAlwaysFails = false;
let orphanReport = { orphans: [], missingInAws: [], orphanKeyPairs: [], orphanStaticIps: [], unmanaged: [], totals: { region: 'eu-west-1' } };

lightsail.stopInstance = async (n) => { log.stop.push(n); return {}; };
lightsail.deleteInstance = async (n, k) => { if (deleteFails) throw new Error('AWS fora do ar (simulado)'); log.del.push({ n, k }); return { deleted: true }; };
lightsail.listAllInstances = async () => [...liveStates].map(([name, state]) => ({ name, state: { name: state } }));
lightsail.findOrphans = async () => orphanReport;
emailModule.sendEmail = async (args) => { if (emailFailsFor.has(args.toEmail)) throw new Error('SMTP caiu (simulado)'); log.emails.push(args); return { success: true }; };
whatsappModule.sendWhatsAppMessage = async (args) => { log.wa.push(args); return waAlwaysFails ? null : { id: 'wamid' }; };
const reset = () => { log.stop = []; log.del = []; log.emails = []; log.wa = []; };

// ---------- Utilitários ----------
const q = (sql, p) => database.query(sql, p);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (n) => { passed += 1; console.log(`  ✅ ${n}`); };
let seq = 0;
async function newUser({ whatsapp = false, id } = {}) {
  seq += 1;
  const res = await q('INSERT INTO users (id, username, email, password_hash, plan) VALUES (?, ?, ?, ?, ?)', [id || null, `lc${seq}`, `lc${seq}@t.com`, 'x', 'basic']);
  const uid = id || res.insertId;
  if (whatsapp) await q("INSERT INTO whatsapp_accounts (user_id, whatsapp_number, verified) VALUES (?, ?, TRUE)", [uid, `25884000${String(seq).padStart(4, '0')}`]);
  return { id: uid, email: `lc${seq}@t.com` };
}
async function addVps(user, f = {}) {
  const userId = typeof user === 'object' ? user.id : user;
  seq += 1;
  const o = { status: 'running', expiresDays: 10, graceHours: null, warnedHoursAgo: null, key: false, ...f };
  const awsName = `mozhost-vps-${seq}-lc${seq}`;
  const res = await q(
    `INSERT INTO vps_instances (user_id, name, aws_name, key_pair_name, plan_id, bundle_id, status, public_ip, expires_at,
       grace_ends_at, delete_warning_sent_at, admin_hold, pending_key_enc, activated_at)
     VALUES (?, ?, ?, ?, 'nano', 'nano_3_0', ?, '9.9.9.9',
       DATE_ADD(NOW(), INTERVAL ? HOUR),
       ${o.graceHours === null ? 'NULL' : 'DATE_ADD(NOW(), INTERVAL ? HOUR)'},
       ${o.warnedHoursAgo === null ? 'NULL' : 'DATE_SUB(NOW(), INTERVAL ? HOUR)'},
       ?, ?, DATE_SUB(NOW(), INTERVAL ? DAY))`,
    [userId, o.name || `vps${seq}`, awsName, `mozhost-key-${seq}-lc${seq}`, o.status, Math.round(o.expiresDays * 24),
      ...(o.graceHours === null ? [] : [o.graceHours]), ...(o.warnedHoursAgo === null ? [] : [o.warnedHoursAgo]),
      o.admin_hold ? 1 : 0, o.key ? 'v1:fake:fake:fake' : null, o.activatedDaysAgo || 5]
  );
  return { id: res.insertId, awsName, keyPair: `mozhost-key-${seq}-lc${seq}` };
}
const vps = async (id) => (await q('SELECT * FROM vps_instances WHERE id = ?', [id]))[0];
const hoursUntil = async (col, id) => Number((await q(`SELECT TIMESTAMPDIFF(MINUTE, NOW(), ${col}) / 60 AS h FROM vps_instances WHERE id = ?`, [id]))[0].h);
const notes = async (uid, like) => Number((await q('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND title LIKE ?', [uid, like]))[0].n);

(async () => {
  assert.ok(process.env.VPS_KEY_SECRET, 'defina VPS_KEY_SECRET para rodar o teste');
  await q('SET FOREIGN_KEY_CHECKS = 0');
  for (const t of ['vps_instances', 'vps_payments', 'notifications', 'whatsapp_accounts', 'billing', 'users']) await q(`DELETE FROM ${t}`);
  await q('SET FOREIGN_KEY_CHECKS = 1');
  const admin = await newUser({ id: 6 });

  try {
    console.log('\n🧪 Ciclo de vida das VPS (MariaDB real, AWS/e-mail/WhatsApp simulados)');

    // ---------- Vencimento ----------
    const ana = await newUser();
    const v1 = await addVps(ana, { expiresDays: -1 });
    const v2 = await addVps(ana, { status: 'stopped', expiresDays: -0.5 });
    const v3 = await addVps(ana, { expiresDays: 5 });
    const v4 = await addVps(ana, { expiresDays: -2, admin_hold: true });
    reset();
    let n = await lifecycle.expireDue();
    assert.strictEqual(n, 3); ok('só as 3 VPS vencidas entram em carência (a que vence em 5 dias não)');
    assert.deepStrictEqual([(await vps(v1.id)).status, (await vps(v2.id)).status, (await vps(v3.id)).status, (await vps(v4.id)).status], ['grace', 'grace', 'running', 'grace']); ok('VPS ligada, parada pelo cliente e bloqueada pelo admin vencem do mesmo jeito');
    const gh = await hoursUntil('grace_ends_at', v1.id); assert.ok(gh > 71.9 && gh < 72.1, `carência ${gh}h`); ok('carência de 3 dias (72 h) a partir de agora');
    assert.deepStrictEqual(log.stop.sort(), [v1.awsName, v2.awsName, v4.awsName].sort()); ok('as 3 vencidas são paradas na AWS; a válida não');
    assert.strictEqual((await vps(v1.id)).delete_warning_sent_at, null); assert.ok(await notes(ana.id, '%venceu%') >= 3); ok('o cliente é avisado de que a VPS venceu');
    reset(); assert.strictEqual(await lifecycle.expireDue(), 0); assert.strictEqual(log.stop.length, 0); ok('rodar de novo não repete nada');

    // ---------- Parada que falhou ----------
    liveStates = new Map([[v1.awsName, 'running'], [v2.awsName, 'stopped']]);
    reset(); n = await lifecycle.reconcileGrace();
    assert.strictEqual(n, 1); assert.deepStrictEqual(log.stop, [v1.awsName]); ok('VPS em carência que a AWS ainda mostra ligada é parada de novo');
    liveStates = new Map();

    // ---------- Aviso de exclusão ----------
    await q("UPDATE vps_instances SET status = 'running', grace_ends_at = NULL, expires_at = DATE_ADD(NOW(), INTERVAL 10 DAY) WHERE id IN (?, ?)", [v2.id, v4.id]); // fora do cenário
    const bia = await newUser({ whatsapp: true });
    const early = await addVps(bia, { status: 'grace', graceHours: 48, name: 'cedo' });
    const due = await addVps(bia, { status: 'grace', graceHours: 20, name: 'meu site' });
    reset();
    n = await lifecycle.sendDueWarnings();
    assert.strictEqual(n, 1); assert.strictEqual((await vps(early.id)).delete_warning_sent_at, null); ok('faltando 2 dias: ainda sem aviso');
    assert.ok((await vps(due.id)).delete_warning_sent_at); ok('faltando menos de 1 dia: aviso enviado e registrado');
    const mail = log.emails.find((e) => e.toEmail === bia.email && /será apagada/.test(e.subject));
    assert.ok(mail && mail.subject.includes('meu site') && /APAGADA definitivamente em \d/.test(mail.textContent) && mail.textContent.includes('/vps')); ok('e-mail com o nome da VPS, a data da exclusão e o link para renovar');
    assert.strictEqual(log.wa.length, 1); assert.ok(log.wa[0].phone.startsWith('258840')); assert.ok(log.wa[0].message.includes('meu site')); ok('WhatsApp enviado ao número verificado do cliente');
    assert.ok(await notes(bia.id, '%será apagada%') === 1); ok('aviso também aparece no painel (uma vez)');
    const pushed = await hoursUntil('grace_ends_at', due.id); assert.ok(pushed > 23.8, `prazo ${pushed}h`); ok('o prazo foi empurrado para garantir 24 h entre o aviso e a exclusão (faltavam 20 h)');
    reset(); assert.strictEqual(await lifecycle.sendDueWarnings(), 0); assert.strictEqual(log.emails.length, 0); ok('aviso não é reenviado');

    const caio = await newUser();
    const cv = await addVps(caio, { status: 'grace', graceHours: 10, name: 'sem whatsapp' });
    reset(); await lifecycle.sendDueWarnings();
    assert.strictEqual(log.emails.filter((e) => e.toEmail === caio.email).length, 1); assert.strictEqual(log.wa.length, 0); ok('cliente sem WhatsApp vinculado: só e-mail, sem erro');

    const dora = await newUser({ whatsapp: true });
    const dv = await addVps(dora, { status: 'grace', graceHours: 10 });
    emailFailsFor = new Set([dora.email]);
    reset(); n = await lifecycle.sendDueWarnings();
    assert.strictEqual(n, 0); assert.strictEqual((await vps(dv.id)).delete_warning_sent_at, null); ok('e-mail falhou: o aviso NÃO é dado como enviado');
    emailFailsFor = new Set();
    n = await lifecycle.sendDueWarnings(); assert.strictEqual(n, 1); assert.ok((await vps(dv.id)).delete_warning_sent_at); ok('na rodada seguinte o aviso é reenviado e registrado');

    const edu = await newUser({ whatsapp: true });
    const ev = await addVps(edu, { status: 'grace', graceHours: 10 });
    waAlwaysFails = true; reset(); n = await lifecycle.sendDueWarnings();
    assert.strictEqual(n, 1); assert.strictEqual(log.wa.length, 2); assert.ok((await vps(ev.id)).delete_warning_sent_at); ok('WhatsApp falhou: tenta 2 vezes; com o e-mail entregue, o aviso conta como enviado');
    waAlwaysFails = false;

    // ---------- Exclusão ----------
    const fabi = await newUser();
    const del1 = await addVps(fabi, { status: 'grace', graceHours: -2, warnedHoursAgo: 25, key: true });
    const noWait = await addVps(fabi, { status: 'grace', graceHours: -2, warnedHoursAgo: 10 });
    const noWarn = await addVps(fabi, { status: 'grace', graceHours: -2 });
    reset(); n = await lifecycle.deleteDue();
    assert.strictEqual(n, 1); assert.deepStrictEqual(log.del, [{ n: del1.awsName, k: del1.keyPair }]); ok('apaga só a VPS cuja carência acabou E que foi avisada há mais de 24 h');
    const d1 = await vps(del1.id); assert.strictEqual(d1.status, 'deleted'); assert.ok(d1.deleted_at); assert.strictEqual(d1.public_ip, null); assert.strictEqual(d1.pending_key_enc, null); ok('estado "deleted", IP e chave pendente apagados do banco');
    assert.ok(await notes(fabi.id, '%foi apagada%') === 1); ok('o cliente é avisado de que a VPS foi apagada');
    assert.strictEqual((await vps(noWait.id)).status, 'grace'); ok('avisada há só 10 h: NÃO é apagada');
    assert.strictEqual((await vps(noWarn.id)).status, 'grace'); ok('NUNCA apaga sem aviso, mesmo com a carência vencida');
    reset(); await lifecycle.sendDueWarnings();
    assert.ok((await vps(noWarn.id)).delete_warning_sent_at); const nw = await hoursUntil('grace_ends_at', noWarn.id); assert.ok(nw > 23.8); ok('a rotina atrasada avisa agora e dá mais 24 h antes de apagar');
    reset(); await lifecycle.deleteDue(); assert.strictEqual(log.del.length, 0); assert.strictEqual((await vps(noWarn.id)).status, 'grace'); ok('e não apaga nessa mesma rodada');

    const gil = await newUser();
    const renewing = await addVps(gil, { status: 'grace', graceHours: -2, warnedHoursAgo: 30 });
    await q("INSERT INTO vps_payments (user_id, vps_id, kind, plan_id, bundle_id, amount, method, reference_code, status) VALUES (?, ?, 'renewal', 'nano', 'nano_3_0', 555, 'mpesa', ?, 'processing')", [gil.id, renewing.id, `RENEW${Date.now()}`]);
    reset(); await lifecycle.deleteDue();
    assert.strictEqual((await vps(renewing.id)).status, 'grace'); assert.strictEqual(log.del.length, 0); ok('renovação em andamento (pagamento aberto): NÃO apaga');
    await q("UPDATE vps_payments SET status = 'failed' WHERE vps_id = ?", [renewing.id]);
    await lifecycle.deleteDue(); assert.strictEqual((await vps(renewing.id)).status, 'deleted'); ok('se o pagamento falhou, a exclusão segue');

    const hana = await newUser();
    const paid = await addVps(hana, { status: 'grace', graceHours: -2, warnedHoursAgo: 30 });
    await q("UPDATE vps_instances SET status = 'stopped', grace_ends_at = NULL WHERE id = ?", [paid.id]); // o que a renovação paga faz
    reset(); await lifecycle.deleteDue(); assert.strictEqual(log.del.length, 0); assert.strictEqual((await vps(paid.id)).status, 'stopped'); ok('VPS renovada na carência não é apagada');

    const ivo = await newUser();
    const flaky = await addVps(ivo, { status: 'grace', graceHours: -2, warnedHoursAgo: 30 });
    deleteFails = true; reset(); n = await lifecycle.deleteDue();
    assert.strictEqual(n, 0); assert.strictEqual((await vps(flaky.id)).status, 'deleting'); ok('AWS falhou ao apagar: a VPS fica "deleting" (nada é perdido)');
    deleteFails = false; n = await lifecycle.deleteDue();
    assert.strictEqual(n, 1); assert.strictEqual((await vps(flaky.id)).status, 'deleted'); ok('na rodada seguinte a exclusão é repetida e conclui');

    // ---------- Chaves nunca baixadas ----------
    const jo = await newUser();
    const oldKey = await addVps(jo, { key: true, activatedDaysAgo: 8 });
    const newKey = await addVps(jo, { key: true, activatedDaysAgo: 1 });
    const purged = await require('../services/vpsPaymentService').purgeStaleKeys();
    assert.ok(purged >= 1); assert.strictEqual((await vps(oldKey.id)).pending_key_enc, null); assert.ok((await vps(newKey.id)).pending_key_enc); ok('chave não baixada há mais de 7 dias é apagada; a recente fica');

    // ---------- Órfãos (1x por dia) ----------
    let adminNotes = Number((await q("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND title LIKE '%sem correspondência%'", [admin.id]))[0].n);
    orphanReport = { ...orphanReport, orphans: [{ awsName: 'mozhost-vps-99-zzzz', state: 'running', reason: 'not_in_db' }], orphanStaticIps: [{ staticIpName: 'mozhost-ip-99-zzzz', ip: '1.2.3.4', isAttached: false }] };
    reset(); let r = await lifecycle.checkOrphans({ force: true });
    assert.strictEqual(r.found, 2); assert.ok(log.emails.some((e) => /sem correspondência/.test(e.subject) && e.textContent.includes('mozhost-vps-99-zzzz') && e.textContent.includes('mozhost-ip-99-zzzz'))); ok('órfãos encontrados: o admin recebe e-mail e aviso no painel com os nomes');
    assert.strictEqual(Number((await q("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND title LIKE '%sem correspondência%'", [admin.id]))[0].n), adminNotes + 1);
    r = await lifecycle.checkOrphans(); assert.strictEqual(r, null); ok('a verificação roda no máximo 1 vez por dia (sem repetir o alerta)');
    orphanReport = { ...orphanReport, orphans: [], orphanStaticIps: [] };
    reset(); r = await lifecycle.checkOrphans({ force: true }); assert.strictEqual(r.found, 0); assert.strictEqual(log.emails.length, 0); ok('sem órfãos: nenhum alerta');

    // ---------- Rodada completa e concorrência ----------
    const kim = await newUser();
    const kv = await addVps(kim, { expiresDays: -1 });
    reset();
    const [a, b] = await Promise.all([lifecycle.runLifecycle(), lifecycle.runLifecycle()]);
    assert.strictEqual([a, b].filter((x) => x.skipped).length, 1); ok('duas rodadas ao mesmo tempo: uma é ignorada');
    const done = [a, b].find((x) => !x.skipped);
    assert.strictEqual(done.expired, 1); assert.strictEqual((await vps(kv.id)).status, 'grace'); ok('a rodada completa aplica o vencimento e devolve o resumo');
    assert.strictEqual(typeof done.keysPurged, 'number'); ok('o resumo traz todas as etapas (vencidas, avisos, exclusões, chaves, órfãos)');

    // ---------- Rota admin ----------
    const app = express(); app.use(express.json()); app.use('/api/vps', require('../routes/vps'));
    const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/vps`;
    let resp = await fetch(`${base}/admin/lifecycle/run`, { method: 'POST', headers: { 'x-user': String(kim.id) } }); assert.strictEqual(resp.status, 403); ok('rodar a rotina à mão é só para admin (403)');
    resp = await fetch(`${base}/admin/lifecycle/run`, { method: 'POST', headers: { 'x-user': String(admin.id) } }); const body = await resp.json();
    assert.strictEqual(resp.status, 200); assert.ok('expired' in body.summary); ok('admin roda a rotina à mão e recebe o resumo');
    server.close();

    console.log(`\n🎉 ${passed} verificações passaram.`);
  } catch (error) {
    console.error('\n❌ Falhou:', error.stack || error.message);
    process.exitCode = 1;
  } finally {
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  }
})();
