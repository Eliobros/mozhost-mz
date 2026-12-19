"use client"

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRouter, usePathname } from 'next/navigation';
import {
  Server,
  Plus,
  MessageCircle,
  Settings,
  Info,
  Globe,
  User,
  LogOut,
  Menu,
  X,
  Home,
  FileText,
  Terminal,
  Activity,
  Bell,
  Search,
  Database,
  Link2,
  Zap,
  Cloud
} from 'lucide-react';
import NotificationsSystem from './NotificationsSystem';
import MozhostChat from './MozhostChat';
import SuspendedScreen from './SuspendedScreen';
import PlanExpiryBanner from './PlanExpiryBanner';

const API = (process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop');

const DashboardLayout = ({ children, currentPage = 'dashboard' }) => {
  const router = useRouter();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [user, setUser] = useState(null);
  const [notifications, setNotifications] = useState(0);
  const [showNotifications, setShowNotifications] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [account, setAccount] = useState(null); // { suspended, suspension_reason, plan, ... }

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

  // 🔒 Conta suspensa → mostra a página de bloqueio com dados de pagamento.
  // A página /billing fica liberada para o usuário poder pagar/reativar.
  const pathname = usePathname();
  if (account && account.suspended && !pathname?.startsWith('/billing')) {
    return (
      <SuspendedScreen
        username={user?.username}
        reason={account.suspension_reason || 'trial_expired'}
      />
    );
  }

  const navigation = [
    { name: 'Dashboard',     href: '/dashboard',  icon: Home,          current: currentPage === 'dashboard' },
    { name: 'Containers',    href: '/containers', icon: Server,        current: currentPage === 'containers' },
    { name: 'Database',      href: '/database',   icon: Database,      current: currentPage === 'database' },
    { name: 'VPS',           href: '/vps',        icon: Cloud,         current: currentPage === 'vps' },
    { name: 'Editor',        href: '/files',      icon: FileText,      current: currentPage === 'files' },
    // { name: 'Terminal',   href: '/terminal',   icon: Terminal,      current: currentPage === 'terminal' },
    // { name: 'Monitoramento', href: '/monitoring', icon: Activity,   current: currentPage === 'monitoring' },
    { name: 'Connections',   href: '/connections',   icon: Link2,         current: currentPage === 'connections' },
    { name: 'API',           href: '/api',        icon: Zap,           current: currentPage === 'api' },
    { name: 'Suporte',       href: '/support',    icon: MessageCircle, current: currentPage === 'suporte' },
    { name: 'Perfil',        href: '/profile',    icon: User,          current: currentPage === 'profile' },
    { name: 'Configurações', href: '/settings',   icon: Settings,      current: currentPage === 'settings' },
    { name: 'Dominios',      href: '/domains',    icon: Globe,         current: currentPage === 'domains' },
    { name: 'Sobre nós',	     href: '/about',      icon: Info,          current: currentPage === 'sobre' }
  ];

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
            <SidebarContent navigation={navigation} user={user} onLogout={handleLogout} />
          </div>
        </div>
      )}

      {/* Desktop sidebar */}
      <div className="hidden lg:fixed lg:inset-y-0 lg:z-50 lg:flex lg:w-72 lg:flex-col">
        <SidebarContent navigation={navigation} user={user} onLogout={handleLogout} />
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

const SidebarContent = ({ navigation, user, onLogout }) => (
  <div className="flex grow flex-col gap-y-5 overflow-y-auto bg-gradient-to-b from-blue-950 to-blue-900 px-6 pb-4">
    {/* Logo */}
    <div className="flex h-16 shrink-0 items-center">
      <div className="flex items-center">
        <div className="w-8 h-8 bg-gradient-to-r from-blue-500 to-blue-700 rounded-lg flex items-center justify-center mr-3">
          <Server className="w-5 h-5 text-white" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-white">MozHost</h1>
          <p className="text-xs text-blue-200">Bot Hosting</p>
        </div>
      </div>
    </div>

    {/* User info */}
    {user && (
      <div className="bg-white/10 rounded-lg p-4 mb-2">
        <div className="flex items-center">
          <div className="h-10 w-10 rounded-full bg-gradient-to-r from-blue-500 to-blue-700 flex items-center justify-center mr-3">
            <User className="h-5 w-5 text-white" />
          </div>
          <div className="flex-1">
            <p className="text-sm font-medium text-white">{user.username}</p>
            <p className="text-xs text-blue-200 capitalize">{user.plan} Plan</p>
          </div>
        </div>
        <div className="mt-3 flex justify-between text-xs text-blue-200">
          <span>Containers: {user.maxContainers || 2}</span>
          <span>RAM: {user.maxRamMb || 512}MB</span>
        </div>
      </div>
    )}

    {/* Navigation */}
    <nav className="flex flex-1 flex-col">
      <ul role="list" className="flex flex-1 flex-col gap-y-7">
        <li>
          <ul role="list" className="-mx-2 space-y-1">
            {navigation.map((item) => (
              <li key={item.name}>
                <Link
                  href={item.href}
                  className={`
                    group flex gap-x-3 rounded-md p-2 text-sm leading-6 font-semibold transition-colors
                    ${item.current
                      ? 'bg-blue-600 text-white shadow-lg'
                      : 'text-blue-200 hover:text-white hover:bg-white/10'
                    }
                  `}
                >
                  <item.icon className="h-6 w-6 shrink-0" />
                  {item.name}
                </Link>
              </li>
            ))}
          </ul>
        </li>

        {/* Quick Actions */}
        <li className="mt-auto">
          <div className="bg-white/5 rounded-lg p-4">              <Link
                href="/containers"
                className="w-full flex items-center justify-center gap-2 bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800 text-white font-semibold py-2 px-4 rounded-lg transition-all"
              >
              <Plus className="w-4 h-4" />
              Novo Container
            </Link>
          </div>

          <button
            onClick={onLogout}
            className="group -mx-2 flex w-full gap-x-3 rounded-md p-2 text-sm leading-6 font-semibold text-red-200 hover:text-white hover:bg-red-600/20 transition-colors mt-2"
          >
            <LogOut className="h-6 w-6 shrink-0" />
            Sair
          </button>
        </li>
      </ul>
    </nav>
  </div>
);

export default DashboardLayout;
