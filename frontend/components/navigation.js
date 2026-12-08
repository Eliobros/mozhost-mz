// Estrutura do menu lateral do painel (desktop e celular).
import {
  Home, Server, Cloud, Database, Globe, FileText, Link2, Zap,
  CreditCard, User, Settings, MessageCircle, Info
} from 'lucide-react';

// Selo "Novo" no item VPS até esta data (fim do dia, hora de Maputo).
export const VPS_NEW_BADGE_UNTIL = '2027-01-18T23:59:59+02:00';

// `key` mantém compatibilidade com o antigo prop currentPage do DashboardLayout.
export const NAV_GROUPS = [
  {
    title: null,
    items: [{ key: 'dashboard', name: 'Dashboard', href: '/dashboard', icon: Home }]
  },
  {
    title: 'Infraestrutura',
    items: [
      { key: 'containers', name: 'Containers', href: '/containers', icon: Server },
      { key: 'vps', name: 'VPS', href: '/vps', icon: Cloud, badge: { label: 'Novo', until: VPS_NEW_BADGE_UNTIL } },
      { key: 'database', name: 'Databases', href: '/database', icon: Database },
      { key: 'domains', name: 'Domínios', href: '/domains', icon: Globe }
    ]
  },
  {
    title: 'Desenvolvedor',
    items: [
      { key: 'files', name: 'Editor de arquivos', href: '/files', icon: FileText },
      { key: 'connections', name: 'Connections', href: '/connections', icon: Link2 },
      { key: 'api', name: 'API', href: '/api', icon: Zap }
    ]
  },
  {
    title: 'Conta',
    items: [
      { key: 'billing', name: 'Planos e Faturamento', href: '/billing', icon: CreditCard },
      { key: 'profile', name: 'Perfil', href: '/profile', icon: User },
      { key: 'settings', name: 'Configurações', href: '/settings', icon: Settings }
    ]
  },
  {
    title: 'Ajuda',
    items: [
      { key: 'suporte', name: 'Suporte', href: '/support', icon: MessageCircle },
      { key: 'sobre', name: 'Sobre nós', href: '/about', icon: Info }
    ]
  }
];

/**
 * Item ativo: a página atual é o próprio item ou uma subpágina dele
 * (ex.: /containers/123 ativa "Containers"). Se o antigo currentPage vier, ele manda.
 */
export function isActive(item, pathname, currentPage) {
  if (currentPage) return item.key === currentPage;
  if (!pathname) return false;
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

export function showBadge(badge, now = new Date()) {
  return !!badge && (!badge.until || now.getTime() <= new Date(badge.until).getTime());
}

/** Vencimento do plano a partir de /api/billing/current: assinatura ativa ou fim do teste grátis. */
export function planExpiry(account) {
  if (!account) return null;
  return account.active_subscription?.expires_at || (account.plan === 'free' ? account.free_trial_ends : null) || null;
}
