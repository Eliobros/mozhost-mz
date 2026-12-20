// Teste das rotas /api/vps com banco e AWS SIMULADOS (nenhum custo, nenhum dado real).
//
//   NODE_PATH=<node_modules do backend>:<node_modules com @aws-sdk> node scripts/test-vps-routes.js
//
// Sobe o router num servidor Express local e chama as rotas por HTTP.
const assert = require('assert');
const Module = require('module');

// ---------- Banco falso (em memória) ----------
const now = Date.now();
const day = 24 * 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const vps = [
  { id: 1, user_id: 1, name: 'site', aws_name: 'mozhost-vps-1-aaaa', key_pair_name: 'mozhost-key-1-aaaa', plan_id: 'nano', bundle_id: 'nano_3_0', region: 'eu-west-1', public_ip: '1.1.1.1', status: 'running', admin_hold: 0, admin_hold_reason: null, activated_at: iso(now - 5 * day), expires_at: iso(now + 25 * day), grace_ends_at: null, created_at: iso(now - 5 * day), payment_id: 11, key_pending: 1 },
  { id: 2, user_id: 1, name: 'velha', aws_name: 'mozhost-vps-2-bbbb', key_pair_name: null, plan_id: 'micro', bundle_id: 'micro_3_0', region: 'eu-west-1', public_ip: null, status: 'deleted', admin_hold: 0, admin_hold_reason: null, activated_at: null, expires_at: null, grace_ends_at: null, created_at: iso(now - 40 * day) },
  { id: 3, user_id: 2, name: 'vencida', aws_name: 'mozhost-vps-3-cccc', key_pair_name: 'mozhost-key-3-cccc', plan_id: 'small', bundle_id: 'small_3_0', region: 'eu-west-1', public_ip: '3.3.3.3', status: 'stopped', admin_hold: 0, admin_hold_reason: null, activated_at: iso(now - 40 * day), expires_at: iso(now - 2 * day), grace_ends_at: iso(now + 1 * day), created_at: iso(now - 40 * day) },
  { id: 4, user_id: 2, name: 'carencia', aws_name: 'mozhost-vps-4-dddd', key_pair_name: null, plan_id: 'nano', bundle_id: 'nano_3_0', region: 'eu-west-1', public_ip: '4.4.4.4', status: 'grace', admin_hold: 0, admin_hold_reason: null, activated_at: iso(now - 40 * day), expires_at: iso(now - 2 * day), grace_ends_at: iso(now + 1 * day), created_at: iso(now - 40 * day) },
  { id: 5, user_id: 2, name: 'bloqueada', aws_name: 'mozhost-vps-5-eeee', key_pair_name: null, plan_id: 'nano', bundle_id: 'nano_3_0', region: 'eu-west-1', public_ip: '5.5.5.5', status: 'stopped', admin_hold: 1, admin_hold_reason: 'abuso', activated_at: iso(now - 5 * day), expires_at: iso(now + 20 * day), grace_ends_at: null, created_at: iso(now - 5 * day) },
  { id: 6, user_id: 2, name: 'criando', aws_name: 'mozhost-vps-6-ffff', key_pair_name: null, plan_id: 'nano', bundle_id: 'nano_3_0', region: 'eu-west-1', public_ip: null, status: 'provisioning', admin_hold: 0, admin_hold_reason: null, activated_at: null, expires_at: null, grace_ends_at: null, created_at: iso(now) },
  { id: 7, user_id: 3, name: 'limite', aws_name: 'mozhost-vps-7-gggg', key_pair_name: null, plan_id: 'nano', bundle_id: 'nano_3_0', region: 'eu-west-1', public_ip: '7.7.7.7', status: 'running', admin_hold: 0, admin_hold_reason: null, activated_at: iso(now - 1 * day), expires_at: iso(now + 29 * day), grace_ends_at: null, created_at: iso(now - 1 * day) },
  { id: 8, user_id: 4, name: 'alvo-admin', aws_name: 'mozhost-vps-8-hhhh', key_pair_name: 'mozhost-key-8-hhhh', plan_id: 'nano', bundle_id: 'nano_3_0', region: 'eu-west-1', public_ip: '8.8.8.8', status: 'running', admin_hold: 0, admin_hold_reason: null, activated_at: iso(now - 1 * day), expires_at: iso(now + 29 * day), grace_ends_at: null, created_at: iso(now - 1 * day) }
];
const users = { 1: { username: 'ana', email: 'ana@x.com' }, 2: { username: 'bruno', email: 'b@x.com' }, 3: { username: 'carla', email: 'c@x.com' }, 4: { username: 'davi', email: 'd@x.com' } };
const byId = (id) => vps.find((v) => v.id === Number(id));

const fakeDb = {
  async query(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    let m;
    if (/FROM vps_instances WHERE id = \? AND user_id = \? AND status <> 'deleted'/.test(q)) {
      return vps.filter((v) => v.id === Number(params[0]) && v.user_id === params[1] && v.status !== 'deleted').map((v) => ({ ...v }));
    }
    if (/FROM vps_instances WHERE user_id = \? AND status <> 'deleted' ORDER BY/.test(q)) {
      return vps.filter((v) => v.user_id === params[0] && v.status !== 'deleted').map((v) => ({ ...v }));
    }
    if (/FROM vps_instances WHERE id = \?$/.test(q)) {
      return vps.filter((v) => v.id === Number(params[0])).map((v) => ({ ...v }));
    }
    if (/FROM vps_instances v JOIN users u/.test(q)) {
      const list = /WHERE v.status = \?/.test(q) ? vps.filter((v) => v.status === params[0]) : vps;
      return list.map((v) => ({ ...v, ...users[v.user_id] }));
    }
    if ((m = /^UPDATE vps_instances SET public_ip = \? WHERE id = \?/.exec(q))) { byId(params[1]).public_ip = params[0]; return { affectedRows: 1 }; }
    if (/SET status = 'running' WHERE id = \? AND status = 'stopped'/.test(q)) { const v = byId(params[0]); if (v.status === 'stopped') { v.status = 'running'; return { affectedRows: 1 }; } return { affectedRows: 0 }; }
    if (/SET status = 'stopped' WHERE id = \? AND status = 'running'/.test(q)) { const v = byId(params[0]); if (v.status === 'running') { v.status = 'stopped'; return { affectedRows: 1 }; } return { affectedRows: 0 }; }
    if (/SET admin_hold = 1, admin_hold_reason = \?, status = IF/.test(q)) { const v = byId(params[1]); v.admin_hold = 1; v.admin_hold_reason = params[0]; if (v.status === 'running') v.status = 'stopped'; return { affectedRows: 1 }; }
    if (/SET admin_hold = 0, admin_hold_reason = NULL WHERE id = \?/.test(q)) { const v = byId(params[0]); v.admin_hold = 0; v.admin_hold_reason = null; return { affectedRows: 1 }; }
    if (/SET status = 'deleting' WHERE id = \? AND status IN/.test(q)) { const v = byId(params[0]); if (['running', 'stopped', 'grace', 'failed', 'deleting'].includes(v.status)) { v.status = 'deleting'; return { affectedRows: 1 }; } return { affectedRows: 0 }; }
    if (/SET status = 'deleted', deleted_at = NOW\(\), public_ip = NULL, pending_key_enc = NULL, pending_key_lease_at = NULL WHERE id = \?/.test(q)) { const v = byId(params[0]); v.status = 'deleted'; v.public_ip = null; return { affectedRows: 1 }; }
    throw new Error(`SQL não previsto no teste: ${q}`);
  }
};

// ---------- Substitui banco e autenticação ----------
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request.endsWith('models/database')) return fakeDb;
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
const svc = require('../services/lightsailService');
const { GetInstancesCommand, GetInstanceCommand, GetInstancePortStatesCommand } = require('@aws-sdk/client-lightsail');

// ---------- AWS falsa ----------
const sent = [];
const awsState = {
  'mozhost-vps-1-aaaa': { state: 'running', ip: '9.9.9.9' }, // IP diferente do banco (simula troca)
  'mozhost-vps-3-cccc': { state: 'stopped', ip: null },
  'mozhost-vps-4-dddd': { state: 'stopped', ip: null },
  'mozhost-vps-5-eeee': { state: 'stopped', ip: null },
  'mozhost-vps-7-gggg': { state: 'running', ip: '7.7.7.7' },
  'mozhost-vps-8-hhhh': { state: 'running', ip: '8.8.8.8' }
};
const instObj = (name) => ({ name, state: { name: awsState[name].state }, publicIpAddress: awsState[name].ip, tags: [{ key: 'mozhost', value: 'true' }], createdAt: new Date(now - day) });
svc._setClient({
  send: async (command) => {
    const name = command.constructor.name;
    sent.push({ name, input: command.input });
    if (command instanceof GetInstancesCommand) return { instances: Object.keys(awsState).map(instObj) };
    if (command instanceof GetInstanceCommand) { const n = command.input.instanceName; return awsState[n] ? { instance: instObj(n) } : Promise.reject(Object.assign(new Error('does not exist'), { name: 'NotFoundException' })); }
    if (command instanceof GetInstancePortStatesCommand) return { portStates: [{ fromPort: 22, toPort: 22, protocol: 'tcp', state: 'open' }, { fromPort: 80, toPort: 80, protocol: 'tcp', state: 'closed' }] };
    return {};
  }
});
const awsCalls = (cmd) => sent.filter((s) => s.name === cmd);
const resetSent = () => { sent.length = 0; };

// ---------- Servidor ----------
let passed = 0;
const ok = (n) => { passed += 1; console.log(`  ✅ ${n}`); };

(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/vps', require('../routes/vps'));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/vps`;
  const call = async (method, path, user, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(user ? { 'x-user': String(user) } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let json = null; try { json = await res.json(); } catch (_e) { /* sem corpo */ }
    return { status: res.status, body: json };
  };

  try {
    console.log('\n🧪 Rotas /api/vps (banco e AWS simulados)');
    let r;

    r = await call('GET', '/plans'); assert.strictEqual(r.status, 401); ok('sem login: 401');
    r = await call('GET', '/plans', 1);
    assert.strictEqual(r.body.plans.length, 5); assert.ok(r.body.plans.every((p) => p.awsUsd === undefined && p.price_by_method)); ok('planos listados sem expor o custo da AWS');

    r = await call('GET', '/', 1);
    assert.deepStrictEqual(r.body.vps.map((v) => v.id), [1]); ok('cada usuário só lista as próprias VPS (apagadas ficam de fora)');
    assert.ok(!JSON.stringify(r.body).includes('mozhost-vps-') && !JSON.stringify(r.body).includes('mozhost-key-')); ok('nome interno da AWS e da chave não vão para o cliente');
    assert.strictEqual(r.body.vps[0].keyAvailable, true); assert.strictEqual(r.body.vps[0].paymentId, 11); ok('a lista diz se há chave .pem a baixar e de qual pagamento (só o booleano)');
    assert.strictEqual(r.body.vps[0].publicIp, '9.9.9.9'); assert.strictEqual(byId(1).public_ip, '9.9.9.9'); ok('IP novo da AWS é sincronizado no banco');

    r = await call('GET', '/1', 2); assert.strictEqual(r.status, 404); ok('usuário 2 não vê a VPS do usuário 1 (404)');
    r = await call('POST', '/1/stop', 2); assert.strictEqual(r.status, 404); assert.strictEqual(awsCalls('StopInstanceCommand').length, 0); ok('usuário 2 não consegue parar a VPS do usuário 1');
    r = await call('GET', '/1', 1);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.vps.liveState, 'running'); assert.strictEqual(r.body.vps.specs.ramGb, 0.5); assert.strictEqual(r.body.vps.blockedBySupport, false); ok('detalhes com estado real e especificações');

    // Controle (usuário 1)
    resetSent();
    r = await call('POST', '/1/stop', 1); assert.strictEqual(r.status, 202); assert.strictEqual(awsCalls('StopInstanceCommand').length, 1); assert.strictEqual(byId(1).status, 'stopped'); ok('parar: comando enviado à AWS e estado salvo');
    awsState['mozhost-vps-1-aaaa'].state = 'stopped';
    resetSent();
    r = await call('POST', '/1/start', 1); assert.strictEqual(r.status, 202); assert.strictEqual(awsCalls('StartInstanceCommand').length, 1); assert.strictEqual(byId(1).status, 'running'); ok('iniciar: comando enviado e estado salvo');
    awsState['mozhost-vps-1-aaaa'].state = 'running';
    r = await call('POST', '/1/reboot', 1); assert.strictEqual(r.status, 202); assert.strictEqual(awsCalls('RebootInstanceCommand').length, 1); ok('reiniciar uma VPS ligada');

    // Regras de bloqueio (usuário 2)
    resetSent();
    r = await call('POST', '/3/start', 2); assert.strictEqual(r.status, 402); ok('VPS vencida (parada): iniciar é bloqueado com 402');
    r = await call('POST', '/4/start', 2); assert.strictEqual(r.status, 402); ok('VPS em carência: iniciar é bloqueado com 402');
    r = await call('POST', '/5/start', 2); assert.strictEqual(r.status, 403); ok('VPS bloqueada pelo admin: iniciar é recusado (403)');
    r = await call('POST', '/6/start', 2); assert.strictEqual(r.status, 409); ok('VPS ainda em criação: ações recusadas (409)');
    r = await call('POST', '/3/reboot', 2); assert.strictEqual(r.status, 409); ok('reiniciar VPS parada é recusado (409)');
    assert.strictEqual(awsCalls('StartInstanceCommand').length, 0); ok('nenhum comando de start chegou à AWS nesses casos');

    // Firewall
    r = await call('GET', '/1/firewall', 1); assert.deepStrictEqual(r.body.ports, [{ fromPort: 22, toPort: 22, protocol: 'tcp' }]); ok('firewall: lista só as portas abertas');
    resetSent();
    r = await call('PUT', '/1/firewall', 1, { ports: [{ port: 25 }] }); assert.strictEqual(r.status, 400); assert.strictEqual(awsCalls('PutInstancePublicPortsCommand').length, 0); ok('firewall: pedir a porta 25 dá 400 e nada vai à AWS');
    r = await call('PUT', '/1/firewall', 1, { ports: 'abc' }); assert.strictEqual(r.status, 400); ok('firewall: corpo inválido dá 400');
    r = await call('PUT', '/1/firewall', 1, { ports: [{ port: 80 }, { port: 443 }] });
    assert.strictEqual(r.status, 200);
    const put = awsCalls('PutInstancePublicPortsCommand')[0].input;
    assert.deepStrictEqual(put.portInfos.map((p) => p.fromPort), [22, 80, 443]); assert.strictEqual(put.instanceName, 'mozhost-vps-1-aaaa'); ok('firewall: 22 + portas pedidas são enviadas para a VPS certa');
    r = await call('PUT', '/5/firewall', 2, { ports: [] }); assert.strictEqual(r.status, 403); ok('firewall: VPS bloqueada pelo admin não pode ser alterada');
    r = await call('PUT', '/4/firewall', 2, { ports: [] }); assert.strictEqual(r.status, 409); ok('firewall: VPS em carência não pode ser alterada');

    // Admin
    r = await call('GET', '/admin/all', 1); assert.strictEqual(r.status, 403); ok('rotas de admin recusam usuário comum (403)');
    r = await call('DELETE', '/admin/8', 1, { confirm: true }); assert.strictEqual(r.status, 403); ok('usuário comum não consegue apagar VPS pelo caminho admin');
    r = await call('GET', '/admin/all', 6);
    assert.strictEqual(r.status, 200); assert.ok(r.body.vps.length >= 7 && r.body.vps.some((v) => v.username === 'bruno' && v.awsName)); ok('admin vê todas as VPS, com dono');
    r = await call('GET', '/admin/all?status=grace', 6); assert.deepStrictEqual(r.body.vps.map((v) => v.id), [4]); ok('admin filtra por estado');

    resetSent();
    r = await call('POST', '/admin/8/stop', 6, { reason: 'denúncia de abuso' });
    assert.strictEqual(r.status, 200); assert.strictEqual(byId(8).admin_hold, 1); assert.strictEqual(byId(8).status, 'stopped'); assert.strictEqual(awsCalls('StopInstanceCommand').length, 1); ok('admin para na hora e bloqueia');
    r = await call('POST', '/8/start', 4); assert.strictEqual(r.status, 403); ok('cliente bloqueado não consegue iniciar');
    r = await call('GET', '/8', 4); assert.strictEqual(r.body.vps.blockedBySupport, true); assert.ok(!JSON.stringify(r.body).includes('abuso')); ok('cliente vê que está bloqueado, mas não o motivo interno');
    r = await call('POST', '/admin/8/release', 6); assert.strictEqual(byId(8).admin_hold, 0); ok('admin remove o bloqueio');

    resetSent();
    r = await call('DELETE', '/admin/8', 6); assert.strictEqual(r.status, 400); assert.strictEqual(awsCalls('DeleteInstanceCommand').length, 0); ok('apagar sem confirm:true é recusado');
    r = await call('DELETE', '/admin/6', 6, { confirm: true }); assert.strictEqual(r.status, 409); assert.strictEqual(awsCalls('DeleteInstanceCommand').length, 0); ok('não apaga VPS em criação (409)');
    r = await call('DELETE', '/admin/8', 6, { confirm: true });
    assert.strictEqual(r.status, 200); assert.strictEqual(byId(8).status, 'deleted'); assert.strictEqual(awsCalls('DeleteInstanceCommand').length, 1); assert.strictEqual(awsCalls('DeleteKeyPairCommand').length, 1); ok('admin apaga na hora: instância e chave removidas, estado "deleted"');
    r = await call('DELETE', '/admin/8', 6, { confirm: true }); assert.strictEqual(r.status, 409); assert.strictEqual(awsCalls('DeleteInstanceCommand').length, 1); ok('apagar de novo não repete a chamada à AWS');
    r = await call('GET', '/8', 4); assert.strictEqual(r.status, 404); ok('VPS apagada some para o cliente');

    r = await call('GET', '/admin/orphans', 1); assert.strictEqual(r.status, 403); ok('lista de órfãos é só para admin');

    // ---------- Passo extra (2FA) nas ações destrutivas do painel ----------
    const adminSec = require('../utils/adminSecurity');
    Object.assign(process.env, { JWT_SECRET: 'segredo-jwt-de-teste-com-bem-mais-de-32-caracteres', ADMIN_PASSWORD: 'senha-de-teste-do-admin-123' });
    r = await call('GET', '/admin/2fa/status', 6); assert.deepStrictEqual([r.body.required, r.body.configured], [false, false]); ok('2FA desligado: o painel diz que não pede código (as ações seguem como antes)');
    const TOTP = adminSec.generateSecret();
    process.env.ADMIN_TOTP_SECRET = TOTP; adminSec._resetReplayGuard(); adminSec._resetLimits();
    r = await call('GET', '/admin/2fa/status', 6); assert.deepStrictEqual([r.body.required, r.body.configured], [true, true]);
    r = await call('GET', '/admin/2fa/status', 1); assert.strictEqual(r.status, 403); ok('2FA ligado: o status é visível só para admin (usuário comum 403)');
    r = await call('GET', '/admin/all', 6); assert.strictEqual(r.status, 200); r = await call('GET', '/admin/payments', 6); assert.notStrictEqual(r.status, 403); ok('2FA ligado: as consultas (listar VPS, pagamentos) continuam sem pedir código');
    resetSent();
    const destructive = [['POST', '/admin/5/stop', {}], ['POST', '/admin/5/release', {}], ['DELETE', '/admin/5', { confirm: true }], ['POST', '/admin/payments/1/refunded', {}], ['POST', '/admin/lifecycle/run', {}]];
    for (const [m, p, b] of destructive) {
      r = await call(m, p, 6, b);
      assert.strictEqual(r.status, 403, `${m} ${p}`); assert.strictEqual(r.body.code, 'ADMIN_2FA_REQUIRED', `${m} ${p}`);
    }
    assert.strictEqual(awsCalls('StopInstanceCommand').length + awsCalls('DeleteInstanceCommand').length, 0); ok('2FA ligado: parar/bloquear, liberar, apagar, reembolso e rotina pedem o código (403) e NADA chega à AWS');
    r = await call('POST', '/admin/2fa', 1, { code: '123456' }); assert.strictEqual(r.status, 403); ok('usuário comum não consegue pedir o passo extra');
    r = await call('POST', '/admin/2fa', 6, { code: '000000' }); assert.strictEqual(r.status, 401); ok('código errado: 401');
    const vpsCode = adminSec.totpCode(TOTP);
    r = await call('POST', '/admin/2fa', 6, { code: vpsCode }); assert.strictEqual(r.status, 200); assert.strictEqual(r.body.expiresIn, 900); const stepToken = r.body.token; ok('código certo: confirmação válida por 15 minutos (900 s)');
    r = await call('POST', '/admin/2fa', 6, { code: vpsCode }); assert.strictEqual(r.status, 401); ok('o mesmo código não vale duas vezes');
    const withToken = async (m, p, b, token) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/vps${p}`, { method: m, headers: { 'Content-Type': 'application/json', 'x-user': '6', 'X-Admin-2FA': token }, body: JSON.stringify(b) });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    awsState['mozhost-vps-1-aaaa'].state = 'running'; resetSent();
    r = await withToken('POST', '/admin/1/stop', { reason: 'teste' }, stepToken); assert.strictEqual(r.status, 200); assert.strictEqual(awsCalls('StopInstanceCommand').length, 1); ok('com a confirmação no cabeçalho X-Admin-2FA a ação passa e chega à AWS');
    r = await withToken('POST', '/admin/5/stop', { reason: 'teste' }, adminSec.issueStepUp(9)); assert.strictEqual(r.status, 403); ok('confirmação feita por outro usuário não vale');
    r = await withToken('POST', '/admin/5/stop', { reason: 'teste' }, 'lixo'); assert.strictEqual(r.status, 403); ok('cabeçalho inválido: 403');
    const sessionToken = adminSec.issueSession({ mfa: true });
    r = await withToken('POST', '/admin/5/stop', { reason: 'teste' }, sessionToken); assert.strictEqual(r.status, 403); ok('a sessão do painel /admin não serve como confirmação do painel /vps');
    process.env.ADMIN_TOTP_SECRET = 'segredo invalido!'; r = await call('POST', '/admin/5/stop', 6, {}); assert.strictEqual(r.status, 503); ok('segredo do 2FA inválido: as ações destrutivas ficam bloqueadas (503), nunca liberadas');
    delete process.env.ADMIN_TOTP_SECRET; adminSec._resetLimits();
    r = await call('POST', '/admin/5/release', 6, {}); assert.strictEqual(r.status, 200); ok('sem 2FA configurado (transição) tudo continua funcionando como antes');

    // Limite de ações por minuto (usuário 3, 10 por minuto)
    const codes = [];
    for (let i = 0; i < 12; i += 1) codes.push((await call('POST', '/7/reboot', 3)).status);
    assert.strictEqual(codes.filter((c) => c === 202).length, 10); assert.strictEqual(codes.filter((c) => c === 429).length, 2); ok('limite de 10 ações por minuto por usuário (429 depois)');

    console.log(`\n🎉 ${passed} verificações passaram.`);
  } catch (error) {
    console.error('\n❌ Falhou:', error.message);
    process.exitCode = 1;
  } finally {
    server.close();
  }
})();
