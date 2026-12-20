// Teste da tela /vps num DOM simulado (jsdom) com um backend FALSO que imita /api/vps.
// O frontend não tem corredor de testes no package.json; este script usa ferramentas
// instaladas à parte, só para quem quiser rodá-lo:
//
//   mkdir -p /tmp/ftest && cd /tmp/ftest && npm init -y && \
//   npm i jsdom @testing-library/react @testing-library/dom esbuild react@19.1.0 react-dom@19.1.0 lucide-react@0.542.0
//   NODE_PATH=/tmp/ftest/node_modules node frontend/scripts/test-vps-ui.js
//
// Nada é instalado no projeto. O código dos componentes é empacotado com esbuild; a única
// alteração feita só no empacotamento do teste é trocar window.location.assign por um espião.
// Cada cenário roda num processo próprio (com limite de tempo): o jsdom num processo longo
// travava de forma intermitente numa espera nativa, sem relação com o código da tela.
// ONLY=trecho1|trecho2 roda só os cenários cujo nome contém algum dos trechos, num processo só.
if (!process.env.VPS_UI_CHILD && !process.env.ONLY) {
  const { spawnSync } = require('child_process');
  const base = { ...process.env, VPS_UI_CHILD: '1' };
  const listed = spawnSync(process.execPath, [__filename], { env: { ...base, LIST: '1' }, encoding: 'utf8', timeout: 60000 });
  const names = (listed.stdout || '').split('\n').filter((l) => l.startsWith('TEST:')).map((l) => l.slice(5));
  if (!names.length) {
    console.error('❌ Não consegui listar os cenários:', listed.stderr || listed.error);
    process.exit(1);
  }
  console.log(`\n🧪 Tela /vps (DOM simulado, backend falso) — ${names.length} cenários, um processo cada`);
  let passed = 0;
  const failures = [];
  for (const name of names) {
    let result = null;
    for (let attempt = 1; attempt <= 2 && !result?.ok; attempt += 1) {
      const run = spawnSync(process.execPath, [__filename], { env: { ...base, ONLY_EXACT: name }, encoding: 'utf8', timeout: 30000 });
      const out = run.stdout || '';
      const checks = out.split('\n').filter((l) => l.startsWith('  ✅'));
      const ok = run.status === 0 && /🎉/.test(out);
      result = { ok, checks, attempt, out, err: run.stderr || '', timedOut: run.error?.code === 'ETIMEDOUT' };
      // Só repete se o processo travou (o problema do ambiente). Falha de asserção não é repetida.
      if (!ok && !result.timedOut) break;
    }
    if (result.ok) {
      passed += result.checks.length;
      result.checks.forEach((l) => console.log(l));
      if (result.attempt > 1) console.log('     (o processo do jsdom travou na 1ª tentativa; passou na 2ª)');
    } else {
      failures.push(name);
      console.log(`  ❌ ${name}${result.timedOut ? ' (travou duas vezes)' : ''}`);
      const detail = (result.out.split('❌ Falhou:')[1] || result.err).trim().split('\n').slice(0, 8).join('\n     ');
      if (detail) console.log(`     ${detail}`);
    }
  }
  console.log(failures.length ? `\n❌ ${failures.length} cenário(s) falharam.` : `\n🎉 ${passed} verificações passaram.`);
  process.exit(failures.length ? 1 : 0);
}

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');
const { JSDOM } = require('jsdom');

const FRONTEND = path.resolve(__dirname, '..');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-ui-'));

// ---------- 1) Empacota os componentes ----------
fs.writeFileSync(path.join(OUT, 'next-navigation.js'),
  "export function useSearchParams() { return new URLSearchParams(window.location.search); }\nexport function useRouter() { return { push() {}, replace() {} }; }\n");
// Copia os componentes trocando window.location.assign por um espião (só no teste).
const SRC = path.join(OUT, 'VpsPage');
fs.mkdirSync(SRC);
for (const file of fs.readdirSync(path.join(FRONTEND, 'components', 'VpsPage'))) {
  const code = fs.readFileSync(path.join(FRONTEND, 'components', 'VpsPage', file), 'utf8');
  fs.writeFileSync(path.join(SRC, file), code.replace(/window\.location\.assign\(/g, 'globalThis.__redirect('));
}
fs.writeFileSync(path.join(OUT, 'entry.js'), `export { default as VpsPage } from './VpsPage';\n`);
esbuild.buildSync({
  entryPoints: [path.join(OUT, 'entry.js')],
  outfile: path.join(OUT, 'bundle.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  loader: { '.js': 'jsx' },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'],
  nodePaths: [process.env.NODE_PATH || ''].filter(Boolean),
  alias: { 'next/navigation': path.join(OUT, 'next-navigation.js') },
  logLevel: 'error'
});

// ---------- 2) Ambiente de navegador ----------
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://mozhost.shop/vps', pretendToBeVisual: true });
const { window } = dom;
global.IS_REACT_ACT_ENVIRONMENT = true;
global.window = window;
global.document = window.document;
global.HTMLElement = window.HTMLElement;
global.Node = window.Node;
Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true });
global.localStorage = window.localStorage;
global.getComputedStyle = window.getComputedStyle;
global.MutationObserver = window.MutationObserver;
global.URLSearchParams = window.URLSearchParams;
window.localStorage.setItem('mozhost_token', 'token-de-teste');
const clipboard = [];
Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: (t) => { clipboard.push(t); return Promise.resolve(); } }, configurable: true });
const downloads = [];
window.URL.createObjectURL = () => 'blob:teste';
window.URL.revokeObjectURL = () => {};
window.HTMLAnchorElement.prototype.click = function click() { downloads.push({ download: this.download, href: this.href }); };
const redirects = [];
globalThis.__redirect = (url) => { redirects.push(url); };

// Acelera só a consulta periódica do pagamento (4 s) e mantém o resto do tempo real.
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 4000 ? 25 : ms, ...rest);
const realSetInterval = global.setInterval;
global.setInterval = (fn, ms, ...rest) => realSetInterval(fn, ms >= 20000 ? 10 * 60 * 1000 : ms, ...rest);

// ---------- 3) Backend falso ----------
const PLANS = [
  { id: 'nano', name: 'VPS Nano', bundleId: 'nano_3_0', vcpu: 2, ramGb: 0.5, diskGb: 20, transferGb: 1024, price_by_method: { mpesa: 555, emola: 585, visa_mastercard: 585 } },
  { id: 'micro', name: 'VPS Micro', bundleId: 'micro_3_0', vcpu: 2, ramGb: 1, diskGb: 40, transferGb: 2048, price_by_method: { mpesa: 715, emola: 750, visa_mastercard: 750 } }
];
const RULES = { periodDays: 30, graceDays: 3, maxPerUser: 2 };
const future = (days) => new Date(Date.now() + days * 86400000).toISOString();
const mkVps = (o) => ({
  id: 1, name: 'site', plan: 'nano', planName: 'VPS Nano', specs: { vcpu: 2, ramGb: 0.5, diskGb: 20, transferGb: 1024 }, region: 'eu-west-1',
  publicIp: '1.2.3.4', status: 'running', liveState: 'running', expiresAt: future(20), daysLeft: 20, expired: false, graceEndsAt: null,
  blockedBySupport: false, paymentId: null, keyAvailable: false, createdAt: future(-5), ...o
});

let db;
const reset = () => {
  db = {
    vps: [], admin: false, calls: [], purchaseError: null, nextPaymentId: 100,
    payments: new Map(), // id -> { sequence: [...], index, kind, vpsId, keyAvailable, amount, method }
    ports: [{ fromPort: 22, toPort: 22, protocol: 'tcp' }],
    keyDownloaded: new Set(), keyStatus: null,
    adminRows: [], refunds: [], orphans: { orphans: [], missingInAws: [], orphanKeyPairs: [], orphanStaticIps: [], unmanaged: [], totals: { region: 'eu-west-1', instancesInAws: 0, globalLimit: 15, staticIpQuota: 5 } }
  };
  redirects.length = 0; downloads.length = 0; clipboard.length = 0;
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const callsTo = (method, p) => db.calls.filter((c) => c.method === method && (typeof p === 'string' ? c.path === p : p.test(c.path)));

global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const p = u.pathname.replace('/api/vps', '') || '/';
  const method = opts.method || 'GET';
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  db.calls.push({ method, path: p + u.search, body, auth: opts.headers?.Authorization, stepUp: opts.headers?.['X-Admin-2FA'] });
  let m;
  if (method === 'GET' && p === '/plans') return json(200, { success: true, plans: PLANS, rules: RULES });
  if (method === 'GET' && p === '/') return json(200, { success: true, vps: db.vps });
  if (p.startsWith('/admin')) {
    if (method === 'POST' && p === '/admin/2fa') {
      if (body.code !== '123456') return json(401, { error: 'Código inválido.' });
      return json(200, { success: true, token: 'stepup-tok', expiresIn: 900 });
    }
    if (db.mfa && method !== 'GET' && opts.headers?.['X-Admin-2FA'] !== 'stepup-tok') return json(403, { error: 'Confirme com o Authenticator.', code: 'ADMIN_2FA_REQUIRED' });
    if (!db.admin) return json(403, { error: 'Apenas administradores' });
    if (method === 'GET' && p === '/admin/all') return json(200, { success: true, vps: u.searchParams.get('status') === '__check__' ? [] : db.adminRows });
    if (method === 'GET' && p === '/admin/payments') return json(200, { success: true, payments: db.refunds });
    if (method === 'POST' && (m = /^\/admin\/payments\/(\d+)\/refunded$/.exec(p))) { db.refunds = db.refunds.filter((r) => r.id !== Number(m[1])); return json(200, { success: true }); }
    if (method === 'GET' && p === '/admin/orphans') return json(200, { success: true, ...db.orphans });
    if (method === 'POST' && p === '/admin/lifecycle/run') return json(200, { success: true, summary: { expired: 2, stoppedStray: 0, warned: 1, deleted: 1, keysPurged: 3, orphans: { found: 0 } } });
    if (method === 'POST' && (m = /^\/admin\/(\d+)\/stop$/.exec(p))) return json(200, { success: true });
    if (method === 'POST' && (m = /^\/admin\/(\d+)\/release$/.exec(p))) return json(200, { success: true });
    if (method === 'DELETE' && (m = /^\/admin\/(\d+)$/.exec(p))) return json(200, { success: true });
  }
  if (method === 'POST' && (p === '/purchase' || (m = /^\/(\d+)\/renew$/.exec(p)))) {
    if (db.purchaseError) return json(db.purchaseError.status, { error: db.purchaseError.error, code: db.purchaseError.code });
    const id = db.nextPaymentId++;
    const kind = p === '/purchase' ? 'new' : 'renewal';
    const plan = PLANS.find((x) => x.id === (body.planId || db.vps.find((v) => v.id === Number(m[1]))?.plan)) || PLANS[0];
    const amount = plan.price_by_method[body.method];
    db.payments.set(id, { sequence: db.sequence || ['processing', 'processing', 'activating', 'paid'], index: 0, kind, vpsId: kind === 'renewal' ? Number(m[1]) : 7, keyAvailable: kind === 'new', amount, method: body.method });
    return json(201, {
      success: true, paymentId: id, referenceCode: `MZVPS${id}`, kind, plan: plan.id, planName: plan.name, amount, currency: 'MZN', method: body.method, status: 'processing',
      paymentUrl: body.method === 'visa_mastercard' ? `https://checkout.test/${id}` : null,
      instructions: body.method === 'visa_mastercard' ? ['Será redirecionado'] : ['Aguarde a notificação no seu telemóvel', 'Digite o seu PIN para confirmar']
    });
  }
  if (method === 'GET' && (m = /^\/payments\/(\d+)$/.exec(p))) {
    const pay = db.payments.get(Number(m[1]));
    if (!pay) return json(404, { error: 'Pagamento não encontrado' });
    const status = pay.sequence[Math.min(pay.index, pay.sequence.length - 1)];
    pay.index += 1;
    return json(200, { success: true, payment: {
      id: Number(m[1]), kind: pay.kind, status, message: status, plan: 'micro', amount: pay.amount, currency: 'MZN', method: pay.method, referenceCode: `MZVPS${m[1]}`,
      vpsId: pay.vpsId, keyAvailable: pay.kind === 'new' && status === 'paid' && pay.keyAvailable && !db.keyDownloaded.has(Number(m[1]))
    } });
  }
  if (method === 'POST' && (m = /^\/payments\/(\d+)\/key$/.exec(p))) {
    const id = Number(m[1]);
    if (db.keyStatus) return json(db.keyStatus, { error: 'erro simulado' });
    const pay = db.payments.get(id);
    if (db.keyDownloaded.has(id) || (pay && !pay.keyAvailable)) return json(404, { error: 'A chave já foi baixada ou expirou.' });
    db.keyDownloaded.add(id);
    db.vps = db.vps.map((v) => (v.paymentId === id ? { ...v, keyAvailable: false } : v));
    return new Response('-----BEGIN RSA PRIVATE KEY-----\nTESTE\n-----END RSA PRIVATE KEY-----\n', { status: 200, headers: { 'content-disposition': `attachment; filename="mozhost-vps-${pay?.vpsId || 7}.pem"` } });
  }
  if (method === 'GET' && (m = /^\/(\d+)\/firewall$/.exec(p))) return json(200, { success: true, ports: db.ports, alwaysOpen: [22], neverAllowed: [25], maxExtraRules: 20 });
  if (method === 'PUT' && (m = /^\/(\d+)\/firewall$/.exec(p))) { db.ports = [{ fromPort: 22, toPort: 22, protocol: 'tcp' }, ...body.ports]; return json(200, { success: true, ports: db.ports }); }
  if (method === 'POST' && (m = /^\/(\d+)\/(start|stop|reboot)$/.exec(p))) {
    const messages = { start: 'A iniciar. O IP público continua o mesmo.', stop: 'A parar.', reboot: 'A reiniciar.' };
    db.vps = db.vps.map((v) => (v.id === Number(m[1]) ? { ...v, status: m[2] === 'stop' ? 'stopped' : m[2] === 'start' ? 'running' : v.status } : v));
    return json(202, { success: true, message: messages[m[2]] });
  }
  if (method === 'GET' && (m = /^\/(\d+)$/.exec(p))) {
    const v = db.vps.find((x) => x.id === Number(m[1]));
    return v ? json(200, { success: true, vps: v }) : json(200, { success: true, vps: mkVps({ id: Number(m[1]), publicIp: '9.8.7.6' }) });
  }
  return json(404, { error: `rota não prevista no teste: ${method} ${p}` });
};

// ---------- 4) Testes ----------
const React = require('react');
const { render, screen, fireEvent, waitFor, within, cleanup } = require('@testing-library/react');
const { VpsPage } = require(path.join(OUT, 'bundle.cjs'));

let passed = 0;
const ok = (n) => { passed += 1; console.log(`  ✅ ${n}`); };
const open = (search = '') => { window.history.pushState({}, '', `/vps${search}`); return render(React.createElement(VpsPage)); };
const btn = (name, scope = screen) => scope.getByRole('button', { name });
const dialog = (name) => screen.getByRole('dialog', { name });
const flush = () => new Promise((r) => realSetTimeout(r, 60));

async function test(name, fn) {
  if (process.env.TRACE) console.log(`  … ${name}`);
  if (process.env.LIST) { console.log(`TEST:${name}`); return; }
  if (process.env.ONLY_EXACT && name !== process.env.ONLY_EXACT) return;
  if (process.env.ONLY && !process.env.ONLY.split('|').some((t) => name.includes(t))) return;
  reset();
  // Limite por cenário: se algo ficar à espera para sempre, falha com diagnóstico em vez de travar a suíte.
  let timer;
  const limit = new Promise((_, reject) => {
    timer = realSetTimeout(() => {
      const last = db.calls.slice(-6).map((c) => `${c.method} ${c.path}`).join(' | ');
      const text = document.body.textContent.replace(/\s+/g, ' ').slice(0, 400);
      reject(new Error(`cenário passou de 8 s: "${name}"\n   últimas chamadas: ${last}\n   tela: ${text}`));
    }, 8000);
  });
  try { await Promise.race([fn(), limit]); } finally { clearTimeout(timer); cleanup(); window.history.pushState({}, '', '/vps'); }
  ok(name);
}

(async () => {
  try {
    if (!process.env.VPS_UI_CHILD) console.log('\n🧪 Tela /vps (DOM simulado, backend falso)');

    await test('lista: nomes, estado, IP, vencimento, limite "2 / 2" ignora VPS falhada, botão Nova VPS desativado', async () => {
      db.vps = [
        mkVps({ id: 1, name: 'site', paymentId: 11, keyAvailable: true, daysLeft: 3, expiresAt: future(3) }),
        mkVps({ id: 2, name: 'antigo', status: 'grace', liveState: 'stopped', graceEndsAt: future(2), expired: true, expiresAt: future(-1), daysLeft: 0 }),
        mkVps({ id: 3, name: 'quebrada', status: 'failed', publicIp: null })
      ];
      open();
      await screen.findByRole('heading', { name: 'site' });
      assert.ok(screen.getByText('2 / 2 VPS'));
      assert.ok(btn(/Nova VPS/).disabled);
      const card1 = screen.getByTestId('vps-1'); const card2 = screen.getByTestId('vps-2');
      assert.ok(within(card1).getByText('Ligada'));
      assert.ok(within(card1).getByText('1.2.3.4'));
      assert.ok(within(card1).getByText(/Vence em .*\(3 dias\)/));
      assert.ok(within(card1).getByText(/ssh -i mozhost-vps-1\.pem ubuntu@1\.2\.3\.4/));
      assert.ok(within(card2).getByText('Parada por vencimento'));
      assert.ok(within(card2).getByText(/apagada definitivamente/));
      assert.ok(within(screen.getByTestId('vps-3')).getByText(/Não conseguimos criar esta VPS/));
      assert.ok(screen.getAllByRole('alert').length >= 2); // aviso da chave + aviso da VPS em carência
      assert.ok(screen.queryByLabelText('Administração de VPS') === null);
      assert.ok(db.calls.every((c) => c.auth === 'Bearer token-de-teste'));
    });

    await test('aviso de chave pendente e botão de baixar na VPS certa; copiar IP e comando SSH', async () => {
      db.vps = [mkVps({ id: 1, name: 'site', paymentId: 11, keyAvailable: true }), mkVps({ id: 2, name: 'outra', publicIp: '5.5.5.5' })];
      open();
      await screen.findByRole('heading', { name: 'site' });
      assert.ok(screen.getByText(/Falta baixar a chave de acesso de/));
      assert.ok(within(screen.getByTestId('vps-1')).getByRole('button', { name: /Baixar chave de acesso/ }));
      assert.strictEqual(within(screen.getByTestId('vps-2')).queryByRole('button', { name: /Baixar chave/ }), null);
      fireEvent.click(within(screen.getByTestId('vps-1')).getByLabelText('Copiar IP'));
      fireEvent.click(within(screen.getByTestId('vps-2')).getByTitle('Copiar comando SSH'));
      assert.deepStrictEqual(clipboard, ['1.2.3.4', 'ssh -i mozhost-vps-2.pem ubuntu@5.5.5.5']);
    });

    await test('estado vazio e compra com M-Pesa: validação do número, preço do plano, corpo do pedido', async () => {
      open();
      fireEvent.click(await screen.findByRole('button', { name: /Criar a minha primeira VPS/ }));
      const d = dialog('Comprar VPS');
      fireEvent.click(within(d).getByRole('button', { name: /VPS Micro/ }));
      fireEvent.change(within(d).getByLabelText('Nome da VPS'), { target: { value: 'meu servidor' } });
      const pay = within(d).getByRole('button', { name: /^Pagar/ });
      assert.ok(pay.disabled); assert.match(pay.textContent, /715/);
      fireEvent.change(within(d).getByLabelText('Número de telefone'), { target: { value: '861234567' } });
      assert.ok(within(d).getByText(/M-Pesa aceita apenas números 84 ou 85/)); assert.ok(pay.disabled);
      fireEvent.change(within(d).getByLabelText('Número de telefone'), { target: { value: '84 123 4567abc' } });
      assert.strictEqual(within(d).getByLabelText('Número de telefone').value, '841234567');
      assert.ok(!pay.disabled);
      fireEvent.change(within(d).getByLabelText('Nome da VPS'), { target: { value: 'a<b' } });
      assert.ok(within(d).getByText(/Use apenas letras/)); assert.ok(pay.disabled);
      fireEvent.change(within(d).getByLabelText('Nome da VPS'), { target: { value: 'meu servidor' } });
      fireEvent.click(pay);
      await within(d).findByText(/A aguardar a confirmação do pagamento/);
      const post = callsTo('POST', '/purchase')[0];
      assert.deepStrictEqual(post.body, { planId: 'micro', method: 'mpesa', name: 'meu servidor', phone: '841234567' });
      assert.ok(within(d).getByText(/Digite o seu PIN/));
    });

    await test('pagamento confirmado -> VPS criada -> baixar a chave UMA vez com confirmação -> instruções SSH', async () => {
      db.sequence = ['processing', 'processing', 'activating', 'paid'];
      open();
      fireEvent.click(await screen.findByRole('button', { name: /Criar a minha primeira VPS/ }));
      const d = dialog('Comprar VPS');
      fireEvent.change(within(d).getByLabelText('Nome da VPS'), { target: { value: 'loja' } });
      fireEvent.change(within(d).getByLabelText('Número de telefone'), { target: { value: '841234567' } });
      fireEvent.click(within(d).getByRole('button', { name: /^Pagar/ }));
      await within(d).findByText(/Pagamento confirmado/, {}, { timeout: 3000 });
      await within(d).findByText('A sua VPS está pronta!', {}, { timeout: 3000 });
      await within(d).findByText(/9\.8\.7\.6/);
      const panel = within(d).getByTestId('key-panel');
      assert.match(panel.textContent, /só pode ser baixada uma vez/);
      const download = within(panel).getByRole('button', { name: /Baixar chave de acesso/ });
      assert.ok(download.disabled); assert.strictEqual(callsTo('POST', /\/key$/).length, 0); ok('  · o botão só liga depois de marcar "Entendi" (nada é baixado sem confirmar)');
      fireEvent.click(within(panel).getByRole('checkbox'));
      assert.ok(!download.disabled);
      fireEvent.click(download);
      await within(d).findByTestId('key-downloaded');
      assert.deepStrictEqual(downloads.map((x) => x.download), ['mozhost-vps-7.pem']);
      const done = within(d).getByTestId('key-downloaded');
      assert.match(done.textContent, /não pode ser baixado outra vez/);
      assert.ok(within(done).getByText('chmod 400 mozhost-vps-7.pem'));
      assert.ok(within(done).getByText('ssh -i mozhost-vps-7.pem ubuntu@9.8.7.6'));
      assert.strictEqual(callsTo('POST', /\/key$/).length, 1);
      assert.strictEqual(within(d).queryByTestId('key-panel'), null);
    });

    await test('falha ao baixar a chave: 404 explica que já foi baixada; 409 pede para tentar de novo', async () => {
      db.vps = [mkVps({ id: 1, name: 'site', paymentId: 11, keyAvailable: true })];
      open();
      fireEvent.click(await screen.findByRole('button', { name: /Baixar chave de acesso/ }));
      const d = dialog('Chave de acesso · site');
      fireEvent.click(within(d).getByRole('checkbox'));
      db.keyStatus = 409;
      fireEvent.click(within(d).getByRole('button', { name: /Baixar chave de acesso/ }));
      await within(d).findByText(/download em andamento/);
      db.keyStatus = 404;
      fireEvent.click(within(d).getByRole('button', { name: /Baixar chave de acesso/ }));
      await within(d).findByText(/já foi baixada ou expirou/);
      assert.strictEqual(downloads.length, 0);
    });

    await test('e-Mola e cartão: preço muda, regras do número, cartão redireciona para o checkout', async () => {
      open();
      fireEvent.click(await screen.findByRole('button', { name: /Criar a minha primeira VPS/ }));
      const d = dialog('Comprar VPS');
      fireEvent.click(within(d).getByRole('button', { name: /VPS Micro/ }));
      fireEvent.change(within(d).getByLabelText('Nome da VPS'), { target: { value: 'com cartao' } });
      fireEvent.click(within(d).getByRole('button', { name: /e-Mola/ }));
      assert.match(within(d).getByRole('button', { name: /^Pagar/ }).textContent, /750/);
      fireEvent.change(within(d).getByLabelText('Número de telefone'), { target: { value: '841234567' } });
      assert.ok(within(d).getByText(/e-Mola aceita apenas números 86 ou 87/));
      fireEvent.click(within(d).getByRole('button', { name: /Cartão/ }));
      assert.strictEqual(within(d).queryByLabelText('Número de telefone'), null);
      assert.ok(within(d).getByText(/EASYHOST/));
      const pay = within(d).getByRole('button', { name: /^Pagar/ });
      assert.ok(!pay.disabled);
      fireEvent.click(pay);
      await waitFor(() => assert.strictEqual(redirects.length, 1));
      assert.match(redirects[0], /^https:\/\/checkout\.test\//);
      assert.deepStrictEqual(callsTo('POST', '/purchase')[0].body, { planId: 'micro', method: 'visa_mastercard', name: 'com cartao' });
    });

    await test('voltar do checkout do cartão (?payment=): retoma o acompanhamento e limpa o endereço ao fechar', async () => {
      db.payments.set(55, { sequence: ['paid'], index: 0, kind: 'new', vpsId: 7, keyAvailable: true, amount: 750, method: 'visa_mastercard' });
      open('?payment=55');
      const d = await screen.findByRole('dialog', { name: 'Pagamento com cartão' });
      await within(d).findByText('A sua VPS está pronta!');
      assert.ok(within(d).getByTestId('key-panel'));
      fireEvent.click(within(d).getAllByRole('button', { name: /^Fechar/ }).pop()); // o do rodapé da janela
      await waitFor(() => assert.strictEqual(screen.queryByRole('dialog', { name: 'Pagamento com cartão' }), null));
      assert.strictEqual(window.location.search, '');
    });

    await test('erros de compra do servidor aparecem para o cliente (plano free, limite, sem capacidade)', async () => {
      for (const [status, error] of [[403, 'Para comprar uma VPS é preciso ter um plano de hospedagem pago ativo.'], [503, 'Sem capacidade disponível neste momento. Tente mais tarde.']]) {
        reset();
        db.purchaseError = { status, error };
        open();
        fireEvent.click(await screen.findByRole('button', { name: /Criar a minha primeira VPS/ }));
        const d = dialog('Comprar VPS');
        fireEvent.change(within(d).getByLabelText('Nome da VPS'), { target: { value: 'teste vps' } });
        fireEvent.change(within(d).getByLabelText('Número de telefone'), { target: { value: '841234567' } });
        fireEvent.click(within(d).getByRole('button', { name: /^Pagar/ }));
        const alert = await within(d).findByRole('alert');
        assert.strictEqual(alert.textContent, error);
        assert.ok(!within(d).getByRole('button', { name: /^Pagar/ }).disabled);
        cleanup();
      }
    });

    await test('pagamento recusado e reembolso aparecem com a mensagem certa', async () => {
      db.sequence = ['processing', 'failed'];
      open();
      fireEvent.click(await screen.findByRole('button', { name: /Criar a minha primeira VPS/ }));
      let d = dialog('Comprar VPS');
      fireEvent.change(within(d).getByLabelText('Nome da VPS'), { target: { value: 'teste vps' } });
      fireEvent.change(within(d).getByLabelText('Número de telefone'), { target: { value: '841234567' } });
      fireEvent.click(within(d).getByRole('button', { name: /^Pagar/ }));
      await within(d).findByText('Pagamento não concluído', {}, { timeout: 3000 });
      cleanup(); reset();
      db.sequence = ['activating', 'refund_required'];
      open();
      fireEvent.click(await screen.findByRole('button', { name: /Criar a minha primeira VPS/ }));
      d = dialog('Comprar VPS');
      fireEvent.change(within(d).getByLabelText('Nome da VPS'), { target: { value: 'teste vps' } });
      fireEvent.change(within(d).getByLabelText('Número de telefone'), { target: { value: '841234567' } });
      fireEvent.click(within(d).getByRole('button', { name: /^Pagar/ }));
      await within(d).findByText('Vamos reembolsar o seu pagamento', {}, { timeout: 3000 });
    });

    await test('ações: parar, iniciar, reiniciar chamam a rota certa; botões respeitam o estado e o bloqueio', async () => {
      db.vps = [
        mkVps({ id: 1, name: 'ligada' }),
        mkVps({ id: 2, name: 'parada', status: 'stopped', liveState: 'stopped', publicIp: '2.2.2.2' }),
        mkVps({ id: 3, name: 'bloqueada', status: 'stopped', liveState: 'stopped', blockedBySupport: true }),
        mkVps({ id: 4, name: 'vencida', status: 'stopped', liveState: 'stopped', expired: true, expiresAt: future(-1), daysLeft: 0 })
      ];
      db.vps = db.vps.slice(0, 2);
      open();
      await screen.findByRole('heading', { name: 'ligada' });
      const c1 = screen.getByTestId('vps-1'); const c2 = screen.getByTestId('vps-2');
      assert.ok(within(c1).getByRole('button', { name: /Iniciar/ }).disabled); assert.ok(!within(c1).getByRole('button', { name: /^Parar/ }).disabled);
      assert.ok(within(c2).getByRole('button', { name: /^Parar/ }).disabled); assert.ok(!within(c2).getByRole('button', { name: /Iniciar/ }).disabled);
      assert.ok(within(c2).getByRole('button', { name: /Reiniciar/ }).disabled);
      fireEvent.click(within(c1).getByRole('button', { name: /^Parar/ }));
      await screen.findByText('A parar.');
      fireEvent.click(within(c2).getByRole('button', { name: /Iniciar/ }));
      await screen.findByText(/IP público continua o mesmo/);
      assert.strictEqual(callsTo('POST', '/1/stop').length, 1); assert.strictEqual(callsTo('POST', '/2/start').length, 1);
      cleanup(); reset();
      db.vps = [
        mkVps({ id: 3, name: 'bloqueada', status: 'stopped', liveState: 'stopped', blockedBySupport: true }),
        mkVps({ id: 4, name: 'vencida', status: 'stopped', liveState: 'stopped', expired: true, expiresAt: future(-1), daysLeft: 0 })
      ];
      open();
      await screen.findByRole('heading', { name: 'bloqueada' });
      const c3 = screen.getByTestId('vps-3'); const c4 = screen.getByTestId('vps-4');
      assert.ok(within(c3).getByText('Bloqueada pelo suporte'));
      assert.ok(within(c3).getByRole('button', { name: /Iniciar/ }).disabled); assert.ok(within(c3).getByRole('button', { name: /Renovar/ }).disabled);
      assert.ok(within(c4).getByRole('button', { name: /Iniciar/ }).disabled); assert.ok(!within(c4).getByRole('button', { name: /Renovar/ }).disabled);
      assert.ok(within(c4).getByText(/Venceu em/));
    });

    await test('renovação: preço do plano da VPS, corpo do pedido, acompanhamento e mensagem final', async () => {
      db.vps = [mkVps({ id: 1, name: 'site', plan: 'micro', planName: 'VPS Micro', daysLeft: 2, expiresAt: future(2) })];
      db.sequence = ['processing', 'activating', 'paid'];
      open();
      await screen.findByRole('heading', { name: 'site' });
      fireEvent.click(within(screen.getByTestId('vps-1')).getByRole('button', { name: /Renovar/ }));
      const d = dialog('Renovar VPS');
      assert.match(d.textContent, /soma 30 dias/); assert.match(within(d).getByRole('button', { name: /^Renovar por/ }).textContent, /715/);
      fireEvent.click(within(d).getByRole('button', { name: /e-Mola/ }));
      assert.match(within(d).getByRole('button', { name: /^Renovar por/ }).textContent, /750/);
      fireEvent.click(within(d).getByRole('button', { name: /M-Pesa/ }));
      fireEvent.change(within(d).getByLabelText('Número de telefone'), { target: { value: '841234567' } });
      fireEvent.click(within(d).getByRole('button', { name: /^Renovar por/ }));
      await within(d).findByText('VPS renovada!', {}, { timeout: 3000 });
      assert.deepStrictEqual(callsTo('POST', '/1/renew')[0].body, { method: 'mpesa', phone: '841234567' });
      assert.strictEqual(within(d).queryByTestId('key-panel'), null);
    });

    await test('renovar na carência avisa que a VPS volta a ligar', async () => {
      db.vps = [mkVps({ id: 2, name: 'antigo', status: 'grace', liveState: 'stopped', graceEndsAt: future(2), expired: true, expiresAt: future(-1), daysLeft: 0 })];
      open();
      await screen.findByRole('heading', { name: 'antigo' });
      fireEvent.click(within(screen.getByTestId('vps-2')).getByRole('button', { name: /Renovar/ }));
      assert.match(dialog('Renovar VPS').textContent, /volta a ligar assim que o pagamento for confirmado/);
    });

    await test('firewall: 22 sempre aberta, presets, recusa 25 e 22, envia só as extras, remove regra', async () => {
      db.vps = [mkVps({ id: 1, name: 'site' })];
      db.ports = [{ fromPort: 22, toPort: 22, protocol: 'tcp' }, { fromPort: 80, toPort: 80, protocol: 'tcp' }];
      open();
      await screen.findByRole('heading', { name: 'site' });
      fireEvent.click(within(screen.getByTestId('vps-1')).getByRole('button', { name: /Firewall/ }));
      const d = dialog('Firewall');
      await within(d).findByText(/sempre aberta/);
      assert.ok(within(d).getByText(/^80 \/ tcp$/));
      const save = within(d).getByRole('button', { name: /Guardar alterações/ });
      assert.ok(save.disabled);
      fireEvent.click(within(d).getByRole('button', { name: /\+ HTTPS \(443\)/ }));
      assert.ok(!save.disabled);
      const input = within(d).getByLabelText('Porta');
      fireEvent.change(input, { target: { value: '25' } }); fireEvent.click(within(d).getByRole('button', { name: /Adicionar/ }));
      assert.match(within(d).getByRole('alert').textContent, /porta 25 .*não pode ser aberta/);
      fireEvent.change(input, { target: { value: '22' } }); fireEvent.click(within(d).getByRole('button', { name: /Adicionar/ }));
      assert.ok(within(d).getByText(/22 \(SSH\) já está sempre aberta/));
      fireEvent.change(input, { target: { value: '80' } }); fireEvent.click(within(d).getByRole('button', { name: /Adicionar/ }));
      assert.ok(within(d).getByText(/Essa regra já existe/));
      fireEvent.change(input, { target: { value: '70000' } }); fireEvent.click(within(d).getByRole('button', { name: /Adicionar/ }));
      assert.ok(within(d).getByText(/Porta inválida/));
      fireEvent.change(input, { target: { value: '8080' } }); fireEvent.click(within(d).getByRole('button', { name: /Adicionar/ }));
      fireEvent.click(within(d).getByRole('button', { name: 'Remover porta 80' }));
      fireEvent.click(save);
      await screen.findByText('Firewall atualizado.');
      const put = callsTo('PUT', '/1/firewall')[0];
      assert.deepStrictEqual(put.body.ports.map((p) => `${p.protocol}/${p.fromPort}`), ['tcp/443', 'tcp/8080']);
      assert.ok(!put.body.ports.some((p) => p.fromPort === 22 || p.fromPort === 25));
    });

    await test('administração: invisível para cliente; admin vê, para e bloqueia, libera e só apaga digitando o nome', async () => {
      db.admin = true;
      db.vps = [mkVps({ id: 1, name: 'minha' })];
      db.adminRows = [
        mkVps({ id: 10, name: 'cliente-vps', username: 'ana', email: 'ana@x.com' }),
        mkVps({ id: 11, name: 'abusiva', status: 'stopped', liveState: 'stopped', blockedBySupport: true, adminHoldReason: 'spam', username: 'bruno', email: 'b@x.com' })
      ];
      open();
      const panel = await screen.findByLabelText('Administração de VPS');
      await within(panel).findByText(/ana@x.com/);
      fireEvent.click(within(within(panel).getByTestId('admin-vps-10')).getByRole('button', { name: /Parar e bloquear/ }));
      fireEvent.change(within(panel).getByLabelText('Motivo'), { target: { value: 'denúncia de abuso' } });
      fireEvent.click(within(within(panel).getByRole('group', { name: /Parar na hora/ })).getByRole('button', { name: 'Parar e bloquear' }));
      await waitFor(() => assert.strictEqual(callsTo('POST', '/admin/10/stop').length, 1));
      assert.deepStrictEqual(callsTo('POST', '/admin/10/stop')[0].body, { reason: 'denúncia de abuso' });
      fireEvent.click(within(within(panel).getByTestId('admin-vps-11')).getByRole('button', { name: /Liberar/ }));
      await waitFor(() => assert.strictEqual(callsTo('POST', '/admin/11/release').length, 1));
      fireEvent.click(within(within(panel).getByTestId('admin-vps-10')).getByRole('button', { name: /Apagar/ }));
      const confirmDelete = within(panel).getByRole('button', { name: 'Apagar agora' });
      assert.ok(confirmDelete.disabled);
      fireEvent.change(within(panel).getByLabelText('Confirmar nome'), { target: { value: 'outro-nome' } });
      assert.ok(confirmDelete.disabled); assert.strictEqual(callsTo('DELETE', '/admin/10').length, 0);
      fireEvent.change(within(panel).getByLabelText('Confirmar nome'), { target: { value: 'cliente-vps' } });
      assert.ok(!confirmDelete.disabled);
      fireEvent.click(confirmDelete);
      await waitFor(() => assert.strictEqual(callsTo('DELETE', '/admin/10').length, 1));
      assert.deepStrictEqual(callsTo('DELETE', '/admin/10')[0].body, { confirm: true });
    });

    await test('administração com 2FA: ação destrutiva pede código, repete a ação e reaproveita o step-up', async () => {
      db.admin = true; db.mfa = true;
      db.vps = [mkVps({ id: 1, name: 'minha' })];
      db.adminRows = [mkVps({ id: 10, name: 'cliente-vps', username: 'ana', email: 'ana@x.com' }), mkVps({ id: 11, name: 'abusiva', status: 'stopped', liveState: 'stopped', blockedBySupport: true, username: 'bruno', email: 'b@x.com' })];
      open();
      const panel = await screen.findByLabelText('Administração de VPS');
      await within(panel).findByText(/ana@x.com/);
      fireEvent.click(within(within(panel).getByTestId('admin-vps-11')).getByRole('button', { name: /Liberar/ }));
      const dialog = await screen.findByRole('dialog', { name: /Authenticator/ });
      const input = within(dialog).getByLabelText('Código de 6 dígitos');
      fireEvent.change(input, { target: { value: '000000' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Confirmar' }));
      await within(dialog).findByText('Código inválido.');
      assert.strictEqual(callsTo('POST', '/admin/11/release').filter((c) => c.stepUp).length, 0);
      fireEvent.change(input, { target: { value: '123456' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Confirmar' }));
      await waitFor(() => assert.strictEqual(callsTo('POST', '/admin/11/release').filter((c) => c.stepUp === 'stepup-tok').length, 1));
      await waitFor(() => assert.strictEqual(screen.queryByRole('dialog', { name: /Authenticator/ }), null));
      // segunda ação: já tem step-up, não pede de novo
      fireEvent.click(within(within(panel).getByTestId('admin-vps-11')).getByRole('button', { name: /Liberar/ }));
      await waitFor(() => assert.strictEqual(callsTo('POST', '/admin/11/release').filter((c) => c.stepUp === 'stepup-tok').length, 2));
      assert.strictEqual(callsTo('POST', '/admin/2fa').length, 2);
    });
    await test('administração: reembolsos pendentes, marcar como reembolsado, órfãos e rotina manual', async () => {
      db.admin = true;
      db.refunds = [{ id: 31, amount: 555, method: 'mpesa', kind: 'new', username: 'carla', email: 'c@x.com', reference_code: 'MZVPSABC', last_error: 'AWS falhou', paid_at: future(-1), created_at: future(-1) }];
      db.orphans = { ...db.orphans, orphans: [{ awsName: 'mozhost-vps-99-zzzz', state: 'running', reason: 'not_in_db' }], orphanStaticIps: [{ staticIpName: 'mozhost-ip-99-zzzz', ip: '1.2.3.4', isAttached: false }] };
      open();
      const panel = await screen.findByLabelText('Administração de VPS');
      fireEvent.click(within(panel).getByRole('tab', { name: 'Reembolsos' }));
      const item = await within(panel).findByTestId('refund-31');
      assert.ok(within(item).getByText(/Motivo: AWS falhou/));
      fireEvent.click(within(item).getByRole('button', { name: 'Marcar como reembolsado' }));
      fireEvent.change(within(panel).getByLabelText('Nota do reembolso'), { target: { value: 'devolvido via M-Pesa' } });
      fireEvent.click(within(panel).getByRole('button', { name: 'Confirmar' }));
      await within(panel).findByText(/Nenhum reembolso pendente/);
      assert.deepStrictEqual(callsTo('POST', '/admin/payments/31/refunded')[0].body, { note: 'devolvido via M-Pesa' });
      fireEvent.click(within(panel).getByRole('tab', { name: 'Manutenção' }));
      fireEvent.click(within(panel).getByRole('button', { name: /Procurar recursos órfãos/ }));
      const report = await within(panel).findByTestId('orphan-report');
      assert.ok(within(report).getByText(/Instância sem registro: mozhost-vps-99-zzzz/)); assert.ok(within(report).getByText(/IP estático solto \(gera custo\)/));
      fireEvent.click(within(panel).getByRole('button', { name: /Rodar rotina de vencimento agora/ }));
      const summary = await within(panel).findByTestId('lifecycle-summary');
      assert.match(summary.textContent, /Vencidas e paradas: 2/); assert.match(summary.textContent, /VPS apagadas: 1/);
    });

    await test('erro ao carregar mostra aviso com "Tentar de novo"', async () => {
      const realFetch = global.fetch;
      global.fetch = async (url, opts) => (String(url).endsWith('/api/vps/') ? json(500, { error: 'Falha ao listar as VPS' }) : realFetch(url, opts));
      try {
        open();
        const alert = await screen.findByText('Falha ao listar as VPS');
        assert.ok(alert); assert.ok(screen.getByRole('button', { name: 'Tentar de novo' }));
      } finally { global.fetch = realFetch; }
    });

    console.log(`\n🎉 ${passed} verificações passaram.`);
  } catch (error) {
    console.error('\n❌ Falhou:', error.stack || error.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(OUT, { recursive: true, force: true });
    realSetTimeout(() => process.exit(process.exitCode || 0), 200);
  }
})();
