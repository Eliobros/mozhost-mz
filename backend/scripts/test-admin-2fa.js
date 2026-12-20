// Testes do 2FA do admin (TOTP) e das sessões, sem banco real e sem rede.
//
//   NODE_PATH=<node_modules do backend> node scripts/test-admin-2fa.js
// Usa as rotas REAIS de /api/admin (auth.js), campaigns.js, agents.js e adminLogin.js.
const assert = require('assert');
const Module = require('module');
const path = require('path');
const { spawnSync } = require('child_process');

process.env.JWT_SECRET = 'segredo-jwt-de-teste-com-bem-mais-de-32-caracteres';
process.env.RESEND_API_KEY = 're_teste';
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'senha-de-teste-do-admin-123';
delete process.env.ADMIN_TOTP_SECRET;

const orig = Module._load;
Module._load = function (request, ...rest) {
  if (request.endsWith('models/database')) return { query: async () => [], pool: {} };
  return orig.call(this, request, ...rest);
};

const express = require('express');
const jwt = require('jsonwebtoken');
const sec = require('../utils/adminSecurity');
const logs = [];
for (const m of ['log', 'warn', 'error']) { const o = console[m]; console[m] = (...a) => { const t = a.join(' '); if (/^\[ADMIN\]/.test(t)) logs.push(t); else if (!/OAuth|acquireTimeout|Ignoring/.test(t)) o(...a); }; }

let passed = 0;
const ok = (n) => { passed += 1; console.log(`  ✅ ${n}`); };
const SECRET = sec.generateSecret();
const PASS = process.env.ADMIN_PASSWORD;
const setTotp = (value) => { if (value) process.env.ADMIN_TOTP_SECRET = value; else delete process.env.ADMIN_TOTP_SECRET; };

(async () => {
  console.log('\n🧪 2FA do admin (TOTP)');

  // ---------- TOTP: vetores oficiais da RFC 6238 ----------
  const rfc = sec.base32Encode(Buffer.from('12345678901234567890'));
  assert.strictEqual(rfc, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'); ok('base32 de "12345678901234567890" bate com o valor da RFC');
  assert.deepStrictEqual(sec.base32Decode(rfc), Buffer.from('12345678901234567890')); ok('base32 ida e volta');
  for (const [t, expected] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) {
    assert.strictEqual(sec.totpCode(rfc, t * 1000), expected);
  }
  ok('6 vetores de teste da RFC 6238 (SHA-1) dão o código esperado');
  const s1 = sec.generateSecret(); const s2 = sec.generateSecret();
  assert.ok(/^[A-Z2-7]{32}$/.test(s1) && s1 !== s2); ok('segredo gerado: 32 caracteres base32 (160 bits), diferente a cada vez');
  assert.ok(sec.otpauthUri(s1).startsWith('otpauth://totp/MozHost:admin?secret=' + s1)); ok('URI otpauth no formato que o Authenticator entende');

  // ---------- Janela e repetição ----------
  const now = 1700000000000;
  const cur = sec.totpCode(rfc, now), prev = sec.totpCode(rfc, now - 30000), next = sec.totpCode(rfc, now + 30000), far = sec.totpCode(rfc, now + 90000);
  assert.notStrictEqual(sec.matchTotp(rfc, cur, now), null); assert.notStrictEqual(sec.matchTotp(rfc, prev, now), null); assert.notStrictEqual(sec.matchTotp(rfc, next, now), null);
  assert.strictEqual(sec.matchTotp(rfc, far, now), null); ok('aceita o código atual, o anterior e o seguinte; recusa um de 90 s à frente');
  assert.strictEqual(sec.matchTotp(rfc, '12345', now), null); assert.strictEqual(sec.matchTotp(rfc, 'abcdef', now), null); assert.strictEqual(sec.matchTotp(rfc, '', now), null); ok('recusa códigos com formato errado');
  assert.notStrictEqual(sec.matchTotp(rfc, cur.slice(0, 3) + ' ' + cur.slice(3), now), null); ok('aceita o código digitado com espaço no meio ("123 456")');
  sec._resetReplayGuard();
  assert.strictEqual(sec.verifyAndConsume(rfc, cur, now), true); assert.strictEqual(sec.verifyAndConsume(rfc, cur, now), false); ok('o mesmo código NÃO vale duas vezes');
  assert.strictEqual(sec.verifyAndConsume(rfc, prev, now), false); ok('depois de usar um código, os mais antigos também deixam de valer');
  assert.strictEqual(sec.verifyAndConsume(rfc, next, now), true); ok('o código do passo seguinte ainda vale');
  sec._resetReplayGuard();

  // ---------- Servidor de teste com as rotas reais ----------
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/admin', require('../routes/adminLogin'));
  const auth = require('../routes/auth');
  app.use('/api/admin', auth.adminRouter);
  app.use('/api', require('../routes/campaigns'));
  app.use('/api/agents', require('../routes/agents'));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let ipSeq = 0;
  const call = async (method, p, { body, headers = {}, ip } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip || `10.0.0.${++ipSeq}`, ...headers }, body: body ? JSON.stringify(body) : undefined });
    let json = null; try { json = await res.json(); } catch (_e) { /* sem corpo */ }
    return { status: res.status, body: json, headers: res.headers };
  };
  const ADMIN_ROUTES = [
    ['GET', '/api/admin/stats'], ['GET', '/api/admin/users'], ['GET', '/api/admin/users/1'], ['GET', '/api/admin/containers'],
    ['GET', '/api/admin/support/agents/reports'], ['PATCH', '/api/admin/users/1/plan'], ['POST', '/api/admin/users/1/renew'],
    ['PATCH', '/api/admin/users/1/status'], ['DELETE', '/api/admin/users/1'], ['GET', '/api/agents'], ['GET', '/api/admin/campaigns/template']
  ];
  // `legacy` coloca o valor onde cada rota sempre o leu: na URL (GET) ou no corpo (rotas que alteram dados).
  const gate = async (headers, legacy) => {
    const out = {};
    for (const [m, p] of ADMIN_ROUTES) {
      const isGet = m === 'GET';
      const url = isGet && legacy ? `${p}?password=${encodeURIComponent(legacy)}` : p;
      const body = isGet ? undefined : { ...(legacy ? { password: legacy } : {}) };
      out[`${m} ${p}`] = (await call(m, url, { headers, body })).status;
    }
    return out;
  };
  const allDenied = (r) => Object.values(r).every((s) => s === 401);
  const noneDenied = (r) => Object.values(r).every((s) => s !== 401 && s !== 403);

  // ---------- A) Sem ADMIN_PASSWORD: admin desligado ----------
  delete process.env.ADMIN_PASSWORD;
  let r = await call('POST', '/api/admin/login', { body: { password: 'qualquer' } });
  assert.strictEqual(r.status, 503); assert.match(r.body.error, /ADMIN_PASSWORD/); ok('sem ADMIN_PASSWORD no .env: o login responde 503 (admin desligado)');
  assert.ok(allDenied(await gate({ 'x-admin-password': 'qualquer' }))); assert.ok(allDenied(await gate({}, 'Cadeira33@')));
  ok('sem ADMIN_PASSWORD: nenhuma das 11 rotas de admin aceita senha, nem o antigo valor padrão do código');
  assert.strictEqual(sec.describeStatus().level, 'error'); ok('o log de inicialização avisa que o admin está desativado');
  process.env.ADMIN_PASSWORD = PASS;

  // ---------- B) Transição: senha definida, 2FA ainda não configurado ----------
  assert.strictEqual(sec.totpState(), 'off');
  r = await call('POST', '/api/admin/login', { body: { password: 'errada' } }); assert.strictEqual(r.status, 401); ok('senha errada: 401');
  r = await call('POST', '/api/admin/login', { body: { password: PASS } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.twoFactorRequired, false); assert.strictEqual(r.body.twoFactorConfigured, false); assert.ok(r.body.warning && r.body.token);
  const tokenNo2fa = r.body.token; ok('sem 2FA configurado: entra só com a senha, mas recebe um aviso claro');
  assert.ok(noneDenied(await gate({ Authorization: `Bearer ${tokenNo2fa}` }))); ok('a sessão vale nas 11 rotas de admin (cabeçalho Authorization)');
  assert.ok(noneDenied(await gate({ 'x-admin-password': PASS }))); ok('transição: a senha pura ainda é aceita enquanto o 2FA não está configurado');
  assert.strictEqual(sec.describeStatus().level, 'warn'); ok('o log de inicialização avisa "admin sem 2FA"');

  // ---------- C) 2FA ligado ----------
  setTotp(SECRET); sec._resetReplayGuard(); sec._resetLimits();
  assert.strictEqual(sec.totpState(), 'on'); assert.strictEqual(sec.describeStatus().level, 'info');
  assert.ok(allDenied(await gate({ 'x-admin-password': PASS }))); assert.ok(allDenied(await gate({}, PASS)));
  ok('2FA ligado: a SENHA SOZINHA deixa de abrir as 11 rotas de admin (cabeçalho, URL e corpo)');
  assert.ok(allDenied(await gate({ Authorization: `Bearer ${tokenNo2fa}` }))); ok('2FA ligado: a sessão antiga, criada sem 2FA, também deixa de valer');

  r = await call('POST', '/api/admin/login', { body: { password: PASS } });
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.twoFactorRequired, true); assert.ok(r.body.challenge && !r.body.token); const challenge = r.body.challenge;
  ok('senha certa: pede o código e NÃO entrega sessão ainda');
  assert.ok(allDenied(await gate({ Authorization: `Bearer ${challenge}` }))); ok('a "confirmação pendente" não serve como sessão');

  r = await call('POST', '/api/admin/login/2fa', { body: { challenge, code: '000000' } });
  assert.strictEqual(r.status, 401); assert.ok(!r.body.token); ok('código errado: 401, sem sessão');
  const code = sec.totpCode(SECRET);
  r = await call('POST', '/api/admin/login/2fa', { body: { challenge: 'lixo', code } }); assert.strictEqual(r.status, 401); assert.strictEqual(r.body.expired, true); ok('confirmação inválida: 401 e pede para entrar de novo');
  r = await call('POST', '/api/admin/login/2fa', { body: { challenge, code } });
  assert.strictEqual(r.status, 200); const session = r.body.token; assert.ok(session && r.body.expiresIn === 7200); ok('código certo: sessão de 2 horas (7200 s)');
  assert.ok(noneDenied(await gate({ Authorization: `Bearer ${session}` }))); ok('a sessão com 2FA abre as 11 rotas de admin');
  assert.ok(noneDenied(await gate({ 'x-admin-token': session }))); assert.ok(noneDenied(await gate({}, session))); assert.ok(noneDenied(await gate({ 'x-admin-password': session })));
  ok('e também pelos canais antigos (x-admin-token, ?password= / corpo, x-admin-password), que agora carregam a sessão');

  r = await call('POST', '/api/admin/login', { body: { password: PASS } });
  r = await call('POST', '/api/admin/login/2fa', { body: { challenge: r.body.challenge, code } });
  assert.strictEqual(r.status, 401); assert.match(r.body.error, /já usado/); ok('REUTILIZAR o mesmo código é recusado');
  const nextCode = sec.totpCode(SECRET, Date.now() + 30000);
  r = await call('POST', '/api/admin/login', { body: { password: PASS } });
  r = await call('POST', '/api/admin/login/2fa', { body: { challenge: r.body.challenge, code: nextCode } });
  assert.strictEqual(r.status, 200); ok('o código do passo seguinte é aceito (relógios um pouco desencontrados)');

  // ---------- Separação e invalidação de tokens ----------
  assert.strictEqual(sec.verifyStepUp(session, 6), false); assert.strictEqual(sec.verifySession(sec.issueStepUp(6)), null); assert.strictEqual(sec.verifyChallenge(session), null);
  ok('tokens de finalidades diferentes (sessão, confirmação, passo extra) não se trocam');
  const step = sec.issueStepUp(6);
  assert.strictEqual(sec.verifyStepUp(step, 6), true); assert.strictEqual(sec.verifyStepUp(step, 7), false); ok('o passo extra é preso ao usuário que o pediu');
  const realNow = Date.now;
  Date.now = () => realNow() + 3 * 3600 * 1000; assert.strictEqual(sec.verifySession(session), null); Date.now = realNow;
  assert.ok(sec.verifySession(session)); ok('a sessão expira depois de 2 horas');
  Date.now = () => realNow() + 20 * 60 * 1000; assert.strictEqual(sec.verifyStepUp(step, 6), false); Date.now = realNow; ok('o passo extra expira depois de 15 minutos');
  assert.strictEqual(sec.verifySession(session.slice(0, -3) + 'abc'), null); assert.strictEqual(sec.verifySession(jwt.sign({ scope: 'admin', mfa: true }, 'outro-segredo')), null); ok('token adulterado ou assinado com outra chave é recusado');
  assert.strictEqual(sec.verifySession(jwt.sign({ scope: 'admin', mfa: true }, process.env.JWT_SECRET)), null); ok('um token assinado só com o JWT_SECRET (sem a derivação do admin) também é recusado');
  process.env.ADMIN_PASSWORD = PASS + 'x'; assert.strictEqual(sec.verifySession(session), null); process.env.ADMIN_PASSWORD = PASS; assert.ok(sec.verifySession(session)); ok('trocar ADMIN_PASSWORD derruba todas as sessões');
  setTotp(sec.generateSecret()); assert.strictEqual(sec.verifySession(session), null); setTotp(SECRET); assert.ok(sec.verifySession(session)); ok('trocar ADMIN_TOTP_SECRET derruba todas as sessões');

  // ---------- Limites de tentativa ----------
  sec._resetLimits(); sec._resetReplayGuard();
  const codes = [];
  for (let i = 0; i < 6; i += 1) codes.push((await call('POST', '/api/admin/login', { body: { password: 'errada' }, ip: '203.0.113.9' })).status);
  assert.deepStrictEqual(codes, [401, 401, 401, 401, 429, 429]); ok('5 erros seguidos de um mesmo IP: a partir daí 429 (bloqueio de 15 min)');
  r = await call('POST', '/api/admin/login', { body: { password: PASS }, ip: '203.0.113.9' });
  assert.strictEqual(r.status, 429); assert.ok(Number(r.headers.get('retry-after')) > 800); ok('mesmo com a senha CERTA, o IP bloqueado continua bloqueado (Retry-After informado)');
  r = await call('POST', '/api/admin/login', { body: { password: PASS }, ip: '198.51.100.7' }); assert.strictEqual(r.status, 200); ok('outro IP não é afetado');
  sec._resetLimits();
  r = await call('POST', '/api/admin/login', { body: { password: PASS }, ip: '198.51.100.8' }); const burn = r.body.challenge;
  const tries = [];
  for (let i = 0; i < 6; i += 1) tries.push((await call('POST', '/api/admin/login/2fa', { body: { challenge: burn, code: '111111' }, ip: `192.0.2.${i + 1}` })).status);
  assert.deepStrictEqual(tries, [401, 401, 401, 401, 401, 401]);
  r = await call('POST', '/api/admin/login/2fa', { body: { challenge: burn, code: sec.totpCode(SECRET, Date.now() + 60000) }, ip: '192.0.2.99' });
  assert.strictEqual(r.status, 401); assert.strictEqual(r.body.expired, true); ok('cada confirmação aceita só 5 tentativas de código: depois dela não adianta nem o código certo');

  // ---------- Segredo inválido: tudo bloqueado ----------
  setTotp('isto-nao-e-base32!'); assert.strictEqual(sec.totpState(), 'invalid');
  r = await call('POST', '/api/admin/login', { body: { password: PASS } }); assert.strictEqual(r.status, 503); assert.ok(allDenied(await gate({ 'x-admin-password': PASS })));
  ok('ADMIN_TOTP_SECRET com erro: o admin fica bloqueado (nunca cai para "só senha")');
  setTotp('ABCD'); assert.strictEqual(sec.totpState(), 'invalid'); ok('segredo curto demais também é considerado inválido');
  setTotp(SECRET);

  // ---------- Script de configuração ----------
  const script = path.join(__dirname, 'admin-2fa-setup.js');
  const env = { ...process.env, ADMIN_TOTP_SECRET: '' };
  const gen = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  const out = gen.stdout;
  const m = /^ {3}ADMIN_TOTP_SECRET=([A-Z2-7]{32})$/m.exec(out);
  assert.ok(m, 'linha ADMIN_TOTP_SECRET=... ausente'); ok('o script imprime a linha ADMIN_TOTP_SECRET=<chave> pronta para o .env');
  assert.ok(new RegExp(`^ {3}${m[1]}$`, 'm').test(out)); ok('o script imprime a chave limpa, em texto puro e sem espaços, numa linha só');
  assert.ok(/[█▀▄]/.test(out)); ok('o script imprime também o QR Code no terminal');
  assert.ok(out.includes('Inserir chave de configuração') && out.includes('--verify')); ok('o script explica como colar a chave no app e como conferir');
  const secretFromScript = m[1];
  const good = sec.totpCode(secretFromScript);
  let v = spawnSync(process.execPath, [script, '--verify', good], { env: { ...process.env, ADMIN_TOTP_SECRET: secretFromScript }, encoding: 'utf8' });
  assert.strictEqual(v.status, 0); assert.match(v.stdout, /Código correto/); ok('--verify aceita o código certo gerado a partir dessa chave');
  v = spawnSync(process.execPath, [script, '--verify', '000000'], { env: { ...process.env, ADMIN_TOTP_SECRET: secretFromScript }, encoding: 'utf8' });
  assert.strictEqual(v.status, 1); ok('--verify recusa um código errado');
  v = spawnSync(process.execPath, [script, '--verify', good], { env: { ...process.env, ADMIN_TOTP_SECRET: '' }, encoding: 'utf8' });
  assert.strictEqual(v.status, 1); ok('--verify avisa quando o .env ainda não tem o segredo');
  assert.ok(!gen.stdout.includes('Cadeira33')); assert.ok(!logs.some((l) => l.includes(SECRET) || l.includes(PASS))); ok('nem o segredo nem a senha aparecem nos logs do servidor');

  server.close();
  console.log(`\n🎉 ${passed} verificações passaram.`);
  process.exit(0);
})().catch((error) => { console.error('\n❌ Falhou:', error.stack || error.message); process.exit(1); });
