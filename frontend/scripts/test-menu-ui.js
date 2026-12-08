// Teste do menu lateral (DashboardLayout) num DOM simulado (jsdom).
// Usa as mesmas ferramentas externas de scripts/test-vps-ui.js (ver o cabeçalho de lá):
//   NODE_PATH=/tmp/ftest/node_modules node frontend/scripts/test-menu-ui.js
// Chat, notificações, tela de suspensão e banner são trocados por componentes vazios.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');
const { JSDOM } = require('jsdom');

const FRONTEND = path.resolve(__dirname, '..');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'menu-ui-'));

const STUBS = {
  'next/navigation': `
    export function usePathname() { return globalThis.__pathname; }
    export function useRouter() { return { push(p) { globalThis.__pushed.push(p); }, replace() {} }; }
    export function useSearchParams() { return new URLSearchParams(); }`,
  'next/link': `
    import { createElement } from 'react';
    export default function Link({ href, children, ...rest }) { return createElement('a', { href, ...rest }, children); }`,
  empty: 'export default function Empty() { return null; }'
};

(async () => {
  let failed = false;
  try {
    await esbuild.build({
      entryPoints: [path.join(FRONTEND, 'components', 'DashboardLayout.js')],
      outfile: path.join(OUT, 'bundle.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      loader: { '.js': 'jsx' },
      external: ['react', 'react-dom', 'react/jsx-runtime'],
      nodePaths: [process.env.NODE_PATH || ''].filter(Boolean),
      logLevel: 'error',
      plugins: [{
        name: 'stubs',
        setup(build) {
          build.onResolve({ filter: /^next\/(navigation|link)$/ }, (a) => ({ path: a.path, namespace: 'stub' }));
          build.onResolve({ filter: /^\.\/(NotificationsSystem|MozhostChat|SuspendedScreen|PlanExpiryBanner)$/ }, () => ({ path: 'empty', namespace: 'stub' }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'jsx', resolveDir: FRONTEND }));
        }
      }]
    });

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://mozhost.shop/dashboard' });
    const { window } = dom;
    global.IS_REACT_ACT_ENVIRONMENT = true;
    Object.assign(global, { window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node, MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle, localStorage: window.localStorage });
    Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true });
    globalThis.__pushed = [];

    const day = 86400000;
    let account = null;
    global.fetch = async (url) => {
      if (String(url).endsWith('/api/billing/current')) {
        return new Response(JSON.stringify({ current: account }), { status: account ? 200 : 401, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const React = require('react');
    const { render, screen, fireEvent, within, cleanup, waitFor } = require('@testing-library/react');
    const DashboardLayout = require(path.join(OUT, 'bundle.cjs')).default;

    let passed = 0;
    const ok = (n) => { passed += 1; console.log(`  ✅ ${n}`); };
    const setUser = (u) => window.localStorage.setItem('mozhost_user', JSON.stringify(u));
    window.localStorage.setItem('mozhost_token', 't');
    const show = (pathname, props = {}) => {
      globalThis.__pathname = pathname;
      return render(React.createElement(DashboardLayout, props, React.createElement('p', null, 'conteúdo da página')));
    };
    const desktop = () => within(screen.getAllByRole('navigation', { name: 'Menu principal' })[0]);

    console.log('\n🧪 Menu lateral (DOM simulado)');
    setUser({ username: 'habibo', plan: 'basic', maxContainers: 5, maxRamMb: 1024 });

    // ---------- Estrutura ----------
    show('/dashboard');
    const menu = desktop();
    const groups = menu.getAllByRole('list').filter((l) => l.getAttribute('aria-label'));
    assert.deepStrictEqual(groups.map((g) => g.getAttribute('aria-label')), ['Principal', 'Infraestrutura', 'Desenvolvedor', 'Conta', 'Ajuda']); ok('grupos na ordem: Principal, Infraestrutura, Desenvolvedor, Conta, Ajuda');
    const items = (label) => within(groups.find((g) => g.getAttribute('aria-label') === label)).getAllByRole('link').map((a) => [a.textContent.replace('Novo', '').trim(), a.getAttribute('href')]);
    assert.deepStrictEqual(items('Principal'), [['Dashboard', '/dashboard']]);
    assert.deepStrictEqual(items('Infraestrutura'), [['Containers', '/containers'], ['VPS', '/vps'], ['Databases', '/database'], ['Domínios', '/domains']]);
    assert.deepStrictEqual(items('Desenvolvedor'), [['Editor de arquivos', '/files'], ['Connections', '/connections'], ['API', '/api']]);
    assert.deepStrictEqual(items('Conta'), [['Planos e Faturamento', '/billing'], ['Perfil', '/profile'], ['Configurações', '/settings']]);
    assert.deepStrictEqual(items('Ajuda'), [['Suporte', '/support'], ['Sobre nós', '/about']]); ok('itens e endereços de cada grupo (Sobre nós dentro de Ajuda; Planos e Faturamento agora no menu)');
    for (const t of ['Infraestrutura', 'Desenvolvedor', 'Conta', 'Ajuda']) assert.ok(menu.getByText(t, { selector: 'p' })); ok('títulos dos grupos visíveis');
    assert.ok(screen.getAllByText('Cloud & Bot Hosting').length >= 1); ok('subtítulo "Cloud & Bot Hosting" no logo');
    assert.ok(menu.getByRole('link', { name: /Novo Container/ })); assert.ok(menu.getByRole('button', { name: 'Sair' })); ok('"Novo Container" e "Sair" no fim do menu');
    assert.ok(screen.getByText('conteúdo da página')); ok('o conteúdo da página continua a aparecer');
    cleanup();

    // ---------- Item ativo ----------
    const activeAt = (pathname, props) => {
      show(pathname, props);
      const current = desktop().queryAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.textContent.replace('Novo', '').trim());
      cleanup();
      return current;
    };
    assert.deepStrictEqual(activeAt('/dashboard'), ['Dashboard']);
    assert.deepStrictEqual(activeAt('/vps'), ['VPS']); ok('em /vps só "VPS" fica ativo (antes o Dashboard ficava sempre marcado)');
    assert.deepStrictEqual(activeAt('/containers/abc-123'), ['Containers']); ok('subpágina /containers/abc-123 ativa "Containers"');
    assert.deepStrictEqual(activeAt('/profile/payments'), ['Perfil']);
    assert.deepStrictEqual(activeAt('/billing'), ['Planos e Faturamento']);
    assert.deepStrictEqual(activeAt('/domainsx'), []); ok('/domainsx não ativa "Domínios" (só o caminho exato ou subpáginas)');
    assert.deepStrictEqual(activeAt('/qualquer', { currentPage: 'suporte' }), ['Suporte']); ok('compatível com o antigo prop currentPage');

    // ---------- Selo Novo ----------
    show('/dashboard');
    const vpsLink = desktop().getByRole('link', { name: /VPS/ });
    assert.ok(within(vpsLink).getByText('Novo')); assert.strictEqual(desktop().getAllByText('Novo').length, 1); ok('selo "Novo" só no item VPS');
    cleanup();
    const RealDate = Date;
    global.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [RealDate.parse('2027-01-19T12:00:00+02:00')])); } static now() { return RealDate.parse('2027-01-19T12:00:00+02:00'); } };
    show('/dashboard');
    assert.strictEqual(desktop().queryByText('Novo'), null); ok('depois de 18/01/2027 o selo some sozinho');
    cleanup();
    global.Date = RealDate;

    // ---------- Cartão do usuário ----------
    account = { plan: 'business', max_containers: 25, max_ram_mb: 4096, active_subscription: { expires_at: new Date(Date.now() + 20 * day).toISOString() } };
    show('/dashboard');
    let card = within((await screen.findAllByTestId('user-card'))[0]);
    await card.findByText('Plano Business');
    assert.ok(card.getByText('habibo')); assert.ok(card.getByText('Containers: 25')); assert.ok(card.getByText('RAM: 4096MB')); ok('cartão: nome, plano e limites vindos da conta (não do localStorage antigo)');
    assert.ok(card.getByText(/^Vence em \d{2}\/\d{2}\/\d{4}$/)); const renew = card.getByRole('link', { name: 'Renovar' }); assert.strictEqual(renew.getAttribute('href'), '/billing'); ok('cartão: data de vencimento e botão "Renovar" que leva a /billing');
    assert.ok(!card.getByText(/^Vence em/).className.includes('amber')); ok('vencimento distante sem destaque');
    cleanup();
    account = { ...account, active_subscription: { expires_at: new Date(Date.now() + 3 * day).toISOString() } };
    show('/dashboard'); card = within((await screen.findAllByTestId('user-card'))[0]);
    assert.ok((await card.findByText(/^Vence em/)).className.includes('amber')); ok('faltando 3 dias: vencimento em destaque');
    cleanup();
    account = { ...account, active_subscription: { expires_at: new Date(Date.now() - 1 * day).toISOString() } };
    show('/dashboard'); card = within((await screen.findAllByTestId('user-card'))[0]);
    assert.ok((await card.findByText(/^Venceu em/)).className.includes('red')); ok('vencido: "Venceu em" em vermelho');
    cleanup();
    account = { plan: 'free', max_containers: 1, max_ram_mb: 512, active_subscription: null, free_trial_ends: new Date(Date.now() + 5 * day).toISOString() };
    show('/dashboard'); card = within((await screen.findAllByTestId('user-card'))[0]);
    await card.findByText('Plano Free'); assert.ok(card.getByRole('link', { name: 'Ver planos' })); ok('conta grátis: fim do teste e botão "Ver planos"');
    cleanup();
    account = null;
    show('/dashboard'); card = within(screen.getAllByTestId('user-card')[0]);
    assert.ok(card.getByText('Plano Basic')); assert.ok(card.getByText('Containers: 5')); assert.strictEqual(card.queryByRole('link', { name: /Renovar|Ver planos/ }), null); ok('sem resposta da API: usa os dados guardados e não mostra vencimento');
    cleanup();

    // ---------- Gaveta no celular ----------
    let view = show('/dashboard');
    assert.strictEqual(screen.getAllByRole('navigation', { name: 'Menu principal' }).length, 1);
    fireEvent.click(view.container.querySelector('button.lg\\:hidden'));
    assert.strictEqual(screen.getAllByRole('navigation', { name: 'Menu principal' }).length, 2); ok('celular: o botão do menu abre a gaveta com o mesmo menu');
    globalThis.__pathname = '/vps';
    view.rerender(React.createElement(DashboardLayout, null, React.createElement('p', null, 'outra página')));
    await waitFor(() => assert.strictEqual(screen.getAllByRole('navigation', { name: 'Menu principal' }).length, 1)); ok('celular: ao mudar de página a gaveta fecha sozinha');
    cleanup();

    // ---------- Sair ----------
    show('/dashboard');
    fireEvent.click(desktop().getByRole('button', { name: 'Sair' }));
    assert.strictEqual(window.localStorage.getItem('mozhost_token'), null); assert.deepStrictEqual(globalThis.__pushed, ['/login']); ok('"Sair" apaga a sessão e leva ao login');
    cleanup();

    console.log(`\n🎉 ${passed} verificações passaram.`);
  } catch (error) {
    failed = true;
    console.error('\n❌ Falhou:', error.stack || error.message);
  } finally {
    fs.rmSync(OUT, { recursive: true, force: true });
    setTimeout(() => process.exit(failed ? 1 : 0), 100);
  }
})();
