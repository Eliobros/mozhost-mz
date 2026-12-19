"use client"
import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { AlertTriangle, Clock, X } from 'lucide-react';

const API = (process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop');
const WARN_DAYS = 5; // começa a avisar quando faltam 5 dias ou menos

// Aviso no topo quando o plano está perto de expirar (ou já expirou).
// O botão leva para /billing, onde o plano atual aparece com "Renovar".
export default function PlanExpiryBanner() {
  const pathname = usePathname();
  const [info, setInfo] = useState(null); // { days, expired, trial, planName }
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const token = localStorage.getItem('mozhost_token');
        if (!token) return;
        const res = await fetch(`${API}/api/billing/current`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) return;
        const { current } = await res.json();
        if (cancelled || !current) return;

        const sub = current.active_subscription;
        const isTrial = !sub && current.plan === 'free';
        const expiresRaw = sub?.expires_at || (isTrial ? current.free_trial_ends : null);
        const planName = current.plan ? current.plan.charAt(0).toUpperCase() + current.plan.slice(1) : '';

        if (!expiresRaw) {
          // Sem data de expiração: só avisa se a conta já está suspensa.
          setInfo(current.suspended ? { days: 0, expired: true, trial: false, planName } : null);
          return;
        }
        const days = Math.ceil((new Date(expiresRaw) - new Date()) / (1000 * 60 * 60 * 24));
        setInfo(days <= WARN_DAYS || current.suspended
          ? { days: Math.max(0, days), expired: days <= 0 || !!current.suspended, trial: isTrial, planName }
          : null);
      } catch { /* sem rede: não mostra aviso */ }
    };
    load();
    const t = setInterval(load, 10 * 60 * 1000);
    return () => { cancelled = true; clearInterval(t); };
  }, []);

  // Dispensar vale só para o dia atual, e só enquanto o plano ainda não expirou.
  useEffect(() => {
    const today = new Date().toISOString().slice(0, 10);
    setDismissed(sessionStorage.getItem('planBannerDismissed') === today);
  }, []);

  const dismiss = () => {
    sessionStorage.setItem('planBannerDismissed', new Date().toISOString().slice(0, 10));
    setDismissed(true);
  };

  if (!info || pathname?.startsWith('/billing')) return null;
  if (dismissed && !info.expired) return null;

  const Icon = info.expired ? AlertTriangle : Clock;
  const palette = info.expired
    ? 'bg-red-600 text-white'
    : 'bg-amber-500 text-white';
  const what = info.trial ? 'O seu período gratuito' : `O seu plano ${info.planName}`;
  const text = info.expired
    ? `${what} expirou. Renove para reativar os seus containers.`
    : info.days <= 1
      ? `${what} expira hoje ou amanhã.`
      : `${what} expira em ${info.days} dias.`;

  return (
    <div className={`sticky top-16 z-30 ${palette} px-4 py-2.5 shadow-md`} role="alert">
      <div className="flex items-center justify-center gap-3 flex-wrap text-sm">
        <Icon className="w-4 h-4 flex-shrink-0" />
        <span className="font-medium">{text}</span>
        <Link
          href="/billing"
          className="bg-white text-gray-900 font-semibold px-3 py-1 rounded-md text-xs hover:bg-gray-100 transition-colors"
        >
          {info.trial ? 'Ver planos' : 'Clique aqui para renovar'}
        </Link>
        {!info.expired && (
          <button onClick={dismiss} className="p-1 rounded hover:bg-white/20" title="Fechar aviso">
            <X className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>
  );
}
