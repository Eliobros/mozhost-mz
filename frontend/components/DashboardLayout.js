"use client"

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter, usePathname } from 'next/navigation';
import {
  Server,
  Plus,
  Settings,
  User,
  LogOut,
  Menu,
  X,
  Bell,
  Search
} from 'lucide-react';
import NotificationsSystem from './NotificationsSystem';
import MozhostChat from './MozhostChat';
import SuspendedScreen from './SuspendedScreen';
import { NAV_GROUPS, isActive, showBadge, planExpiry } from './navigation';
import PlanExpiryBanner from './PlanExpiryBanner';

const API = (process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop');

// currentPage é opcional (compatibilidade): sem ele, o item ativo segue o endereço da página.
const DashboardLayout = ({ children, currentPage = null }) => {
  const explicitPage = currentPage !== null;
  const router = useRouter();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [user, setUser] = useState(null);
  const [notifications, setNotifications] = useState(0);
  const [showNotifications, setShowNotifications] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [account, setAccount] = useState(null); // { suspended, suspension_reason, plan, ... }
  const pathname = usePathname();

  useEffect(() => {
    const userData = localStorage.getItem('mozhost_user');
    if (userData) {
      setUser(JSON.parse(userData));
    }
  }, []);

  // Verifica se a conta está suspensa (trial expirado / plano sem renovação)
  useEffect(() => {
    const token = localStorage.getItem('mozhost_token');
    if (!token) return;

    fetch(`${API}/api/billing/current`, {
      headers: { 'Authorization': `Bearer ${token}` }
    })
      .then(r => r.ok ? r.json() : Promise.reject(new Error('não autorizado')))
      .then(data => setAccount(data.current || null))
      .catch(() => {});
  }, []);

  const handleLogout = () => {
    localStorage.removeItem('mozhost_token');
    localStorage.removeItem('mozhost_user');
    router.push('/login');
  };

  // No celular, fecha a gaveta do menu ao mudar de página.
  useEffect(() => { setSidebarOpen(false); }, [pathname]);

  // 🔒 Conta suspensa → mostra a página de bloqueio com dados de pagamento.
  // A página /billing fica liberada para o usuário poder pagar/reativar.
  if (account && account.suspended && !pathname?.startsWith('/billing')) {
    return (
      <SuspendedScreen
        username={user?.username}
        reason={account.suspension_reason || 'trial_expired'}
      />
    );
  }

  // Item ativo pelo endereço da página (antes ficava sempre "Dashboard").
  const navigation = NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.map((item) => ({
      ...item,
      current: isActive(item, pathname, explicitPage ? currentPage : null)
    }))
  }));

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Mobile sidebar overlay */}
      {sidebarOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="fixed inset-0 bg-gray-600 bg-opacity-75" onClick={() => setSidebarOpen(false)} />
          <div className="relative flex w-full max-w-xs flex-col bg-white shadow-xl">
            <div className="absolute top-0 right-0 -mr-12 pt-2">
              <button
                type="button"
                className="ml-1 flex h-10 w-10 items-center justify-center rounded-full focus:outline-none focus:ring-2 focus:ring-inset focus:ring-white"
                onClick={() => setSidebarOpen(false)}
              >
                <X className="h-6 w-6 text-white" />
              </button>
            </div>
            <SidebarContent navigation={navigation} user={user} account={account} onLogout={handleLogout} />
          </div>
        </div>
      )}

      {/* Desktop sidebar */}
      <div className="hidden lg:fixed lg:inset-y-0 lg:z-50 lg:flex lg:w-72 lg:flex-col">
        <SidebarContent navigation={navigation} user={user} account={account} onLogout={handleLogout} />
      </div>

      {/* Main content */}
      <div className="lg:pl-72 flex flex-col min-h-screen">
        {/* Top navigation */}
        <div className="sticky top-0 z-40 flex h-16 shrink-0 items-center gap-x-4 border-b border-gray-200 bg-white px-4 shadow-sm sm:gap-x-6 sm:px-6 lg:px-8">
          <button
            type="button"
            className="-m-2.5 p-2.5 text-gray-700 lg:hidden"
            onClick={() => setSidebarOpen(true)}
          >
            <Menu className="h-6 w-6" />
          </button>

          <div className="flex flex-1 gap-x-4 self-stretch lg:gap-x-6">
            <div className="relative flex flex-1 items-center">
              <Search className="pointer-events-none absolute inset-y-0 left-0 h-full w-5 text-gray-400 pl-3" />
              <input
                className="block h-full w-full border-0 py-0 pl-10 pr-0 text-gray-900 placeholder:text-gray-400 focus:ring-0 sm:text-sm bg-transparent"
                placeholder="Pesquisar containers, arquivos..."
                type="search"
              />
            </div>
            <div className="flex items-center gap-x-4 lg:gap-x-6">
              {/* Notifications */}
              <button
                type="button"
                onClick={() => setShowNotifications(true)}
                className="relative -m-2.5 p-2.5 text-gray-400 hover:text-gray-500"
              >
                <Bell className="h-6 w-6" />
                {notifications > 0 && (
                  <span className="absolute -top-1 -right-1 h-4 w-4 rounded-full bg-red-500 text-xs text-white flex items-center justify-center">
                    {notifications}
                  </span>
                )}
              </button>

              {/* Profile dropdown */}
              <div className="relative">
                <button
                  onClick={() => setShowProfile(true)}
                  className="flex items-center gap-x-3 hover:bg-gray-50 rounded-lg p-2 transition-colors"
                >
                  <div className="h-8 w-8 rounded-full bg-gradient-to-r from-blue-500 to-blue-700 flex items-center justify-center">
                    <User className="h-5 w-5 text-white" />
                  </div>
                  <span className="hidden lg:flex lg:items-center">
                    <span className="ml-2 text-sm font-semibold leading-6 text-gray-900">
                      {user?.username || 'Usuário'}
                    </span>
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <PlanExpiryBanner />
        {/* Page content */}
        <main className="flex-1 py-6">
          <div className="px-4 sm:px-6 lg:px-8">
            {children}
          </div>
        </main>

        {/* Footer */}
        <footer className="bg-gray-900 text-gray-300 mt-auto">
          <div className="px-4 sm:px-6 lg:px-8 py-10">
            <div className="grid grid-cols-2 gap-8 sm:grid-cols-4">

              {/* Brand */}
              <div className="col-span-2 sm:col-span-1">
                <div className="flex items-center gap-2 mb-3">
                  <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-blue-700 rounded-lg flex items-center justify-center">
                    <Server className="w-4 h-4 text-white" />
                  </div>
                  <span className="text-white font-bold text-lg">MozHost</span>
                </div>
                <p className="text-sm text-gray-400 leading-relaxed">
                  Hospedagem de Bots e APIs com tecnologia moçambicana.
                </p>
              </div>

              {/* Empresa */}
              <div>
                <h3 className="text-white font-semibold text-sm mb-4">Empresa</h3>
                <ul className="space-y-3 text-sm">
                  <li>
                    <Link href="/terms" className="text-gray-400 hover:text-white transition">
                      Termos e Condições
                    </Link>
                  </li>
                  <li>
                    <Link href="/privacy" className="text-gray-400 hover:text-white transition">
                      Política de Privacidade
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/faq" className="text-gray-400 hover:text-white transition">
                      FAQ
                    </Link>
                  </li>
                </ul>
              </div>

              {/* Recursos */}
              <div>
                <h3 className="text-white font-semibold text-sm mb-4">Recursos</h3>
                <ul className="space-y-3 text-sm">
                  <li>
                    <Link href="/docs" className="text-gray-400 hover:text-white transition">
                      📚 Documentação
                    </Link>
                  </li>
                  <li>
                    <Link href="/docs/cli" className="text-gray-400 hover:text-white transition">
                      ⚡ CLI MozHost
                    </Link>
                  </li>
                </ul>
              </div>

              {/* Comunidade */}
              <div>
                <h3 className="text-white font-semibold text-sm mb-4">Comunidade</h3>
                <ul className="space-y-3 text-sm">
                  <li>
                    <a
                      href="https://chat.whatsapp.com/LFgjPsLujgkE3RJYkZM62I"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-gray-400 hover:text-white transition"
                    >
                      💬 WhatsApp
                    </a>
                  </li>
                  <li>
                    <Link href="/support" className="text-gray-400 hover:text-white transition">
                      🎧 Suporte
                    </Link>
                  </li>
                </ul>
              </div>

            </div>

            {/* Bottom bar */}
            <div className="mt-10 pt-6 border-t border-gray-800 text-sm text-gray-500">
              © 2025 -  {new Date().getFullYear()}  Eliobros Tech. Todos os direitos reservados.
            </div>
          </div>
        </footer>
      </div>

      {/* Notifications Modal */}
      <NotificationsSystem
        isOpen={showNotifications}
        onClose={() => setShowNotifications(false)}
        onUnreadChange={(n) => setNotifications(n)}
      />

      {/* Chat IA MozHost */}
      <MozhostChat />

      {/* Profile Modal */}
      {showProfile && (
        <div className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full">
            <div className="flex items-center justify-between p-6 border-b border-gray-200">
              <h3 className="text-lg font-semibold text-gray-900">Perfil do Usuário</h3>
              <button
                onClick={() => setShowProfile(false)}
                className="text-gray-400 hover:text-gray-600"
              >
                <X className="w-6 h-6" />
              </button>
            </div>
            <div className="p-6">
              <div className="text-center">
                <div className="h-16 w-16 rounded-full bg-gradient-to-r from-blue-500 to-blue-700 flex items-center justify-center mx-auto mb-4">
                  <User className="h-8 w-8 text-white" />
                </div>
                <h4 className="text-lg font-medium text-gray-900">{user?.username || 'Usuário'}</h4>
                <p className="text-sm text-gray-500">{user?.email || 'email@exemplo.com'}</p>
                <p className="text-xs text-gray-400 mt-2 capitalize">{user?.plan || 'free'} Plan</p>
              </div>
              <div className="mt-6 space-y-3">
                <button
                  onClick={() => {
                    setShowProfile(false);
                    router.push('/profile');
                  }}
                  className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-md flex items-center"
                >
                  <Settings className="w-4 h-4 mr-2" />
                  Configurações da Conta
                </button>
                <button
                  onClick={() => {
                    setShowProfile(false);
                    router.push('/settings');
                  }}
                  className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-md flex items-center"
                >
                  <Bell className="w-4 h-4 mr-2" />
                  Notificações
                </button>
                <button
                  onClick={handleLogout}
                  className="w-full text-left px-4 py-2 text-sm text-red-700 hover:bg-red-50 rounded-md flex items-center"
                >
                  <LogOut className="w-4 h-4 mr-2" />
                  Sair da Conta
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

const fmtDay = (d) =>
  new Intl.DateTimeFormat('pt-PT', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Africa/Maputo' }).format(new Date(d));

// Cartão do usuário: plano, vencimento (com atalho para renovar) e limites do plano.
const UserCard = ({ user, account }) => {
  const plan = account?.plan || user.plan || 'free';
  const planLabel = plan.charAt(0).toUpperCase() + plan.slice(1);
  const expires = planExpiry(account);
  const daysLeft = expires ? Math.ceil((new Date(expires).getTime() - Date.now()) / 86400000) : null;
  const expired = daysLeft !== null && daysLeft <= 0;
  const soon = daysLeft !== null && daysLeft > 0 && daysLeft <= 5;
  const maxContainers = account?.max_containers ?? user.maxContainers ?? 2;
  const maxRam = account?.max_ram_mb ?? user.maxRamMb ?? 512;

  return (
    <div className="bg-white/10 rounded-lg p-4" data-testid="user-card">
      <div className="flex items-center">
        <div className="h-10 w-10 rounded-full bg-gradient-to-r from-blue-500 to-blue-700 flex items-center justify-center mr-3 shrink-0">
          <User className="h-5 w-5 text-white" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-white truncate">{user.username}</p>
          <p className="text-xs text-blue-200">Plano {planLabel}</p>
        </div>
      </div>
      {expires && (
        <div className="mt-3 flex items-center justify-between gap-2">
          <span className={`text-xs ${expired ? 'text-red-300 font-semibold' : soon ? 'text-amber-300 font-semibold' : 'text-blue-200'}`}>
            {expired ? `Venceu em ${fmtDay(expires)}` : `Vence em ${fmtDay(expires)}`}
          </span>
          <Link href="/billing" className="text-xs font-semibold text-white bg-white/15 hover:bg-white/25 rounded-md px-2.5 py-1 transition-colors">
            {plan === 'free' ? 'Ver planos' : 'Renovar'}
          </Link>
        </div>
      )}
      <div className="mt-3 flex justify-between text-xs text-blue-200">
        <span>Containers: {maxContainers}</span>
        <span>RAM: {maxRam}MB</span>
      </div>
    </div>
  );
};

const SidebarContent = ({ navigation, user, account, onLogout }) => (
  <div className="flex grow flex-col gap-y-5 overflow-y-auto bg-[#061E45] px-6 pb-4">
    {/* Logo */}
    <div className="flex h-16 shrink-0 items-center">
      <div className="flex items-center">
        <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-blue-700 rounded-lg flex items-center justify-center mr-3">
          <Server className="w-5 h-5 text-white" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-white">MozHost</h1>
          <p className="text-xs text-blue-200">Cloud &amp; Bot Hosting</p>
        </div>
      </div>
    </div>

    {user && <UserCard user={user} account={account} />}

    {/* Navegação agrupada */}
    <nav className="flex flex-1 flex-col" aria-label="Menu principal">
      <ul role="list" className="flex flex-1 flex-col gap-y-5">
        {navigation.map((group, gi) => (
          <li key={group.title || `grupo-${gi}`}>
            {group.title && (
              <p className="px-2 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-blue-300/70">{group.title}</p>
            )}
            <ul role="list" className="-mx-2 space-y-1" aria-label={group.title || 'Principal'}>
              {group.items.map((item) => (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={item.current ? 'page' : undefined}
                    className={`
                      group flex items-center gap-x-3 rounded-md p-2 text-sm leading-6 font-semibold transition-colors
                      ${item.current
                        ? 'bg-blue-600 text-white shadow-lg'
                        : 'text-blue-200 hover:text-white hover:bg-white/10'
                      }
                    `}
                  >
                    <item.icon className="h-5 w-5 shrink-0" />
                    <span className="flex-1">{item.name}</span>
                    {showBadge(item.badge) && (
                      <span className="rounded-full bg-emerald-400/20 text-emerald-200 text-[10px] font-bold uppercase px-2 py-0.5">
                        {item.badge.label}
                      </span>
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          </li>
        ))}

        {/* Ações rápidas */}
        <li className="mt-auto">
          <div className="bg-white/5 rounded-lg p-4">
            <Link
              href="/containers"
              className="w-full flex items-center justify-center gap-2 bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800 text-white font-semibold py-2 px-4 rounded-lg transition-all"
            >
              <Plus className="w-4 h-4" />
              Novo Container
            </Link>
          </div>

          <button
            type="button"
            onClick={onLogout}
            className="group -mx-2 flex w-full gap-x-3 rounded-md p-2 text-sm leading-6 font-semibold text-red-200 hover:text-white hover:bg-red-600/20 transition-colors mt-2"
          >
            <LogOut className="h-5 w-5 shrink-0" />
            Sair
          </button>
        </li>
      </ul>
    </nav>
  </div>
);

export default DashboardLayout;
