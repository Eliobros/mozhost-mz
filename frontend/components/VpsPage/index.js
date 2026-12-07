'use client';

import { useState, useEffect, useCallback, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { Cloud, Plus, Loader2, AlertCircle, CheckCircle2, XCircle, Info, X, KeyRound, ServerCog } from 'lucide-react';
import { api } from './api';
import VpsCard from './VpsCard';
import PurchaseModal from './PurchaseModal';
import RenewModal from './RenewModal';
import FirewallModal from './FirewallModal';
import PaymentTracker, { KeyDownload } from './PaymentTracker';
import AdminPanel from './AdminPanel';

const REFRESH_MS = 20000;

function Toast({ message, type = 'success', onClose }) {
  useEffect(() => {
    const t = setTimeout(onClose, 5000);
    return () => clearTimeout(t);
  }, [onClose, message]);
  const colors = { success: 'bg-green-600', error: 'bg-red-600', info: 'bg-blue-600' };
  const Icon = type === 'error' ? XCircle : type === 'info' ? Info : CheckCircle2;
  return (
    <div role="status" className={`fixed bottom-4 right-4 z-[60] ${colors[type] || colors.success} text-white px-4 py-3 rounded-lg shadow-lg flex items-center gap-2 max-w-sm`}>
      <Icon className="w-4 h-4 flex-shrink-0" />
      <span className="text-sm">{message}</span>
      <button type="button" aria-label="Fechar aviso" onClick={onClose} className="ml-2 p-0.5 hover:bg-white/20 rounded"><X className="w-3 h-3" /></button>
    </div>
  );
}

function Modal({ title, onClose, children }) {
  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50" role="dialog" aria-label={title}>
      <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full max-h-[92vh] overflow-y-auto p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xl font-bold text-gray-900">{title}</h2>
          <button type="button" aria-label="Fechar" onClick={onClose} className="p-1.5 hover:bg-gray-100 rounded-lg"><X className="w-5 h-5" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function VpsContent() {
  const searchParams = useSearchParams();
  const [plans, setPlans] = useState([]);
  const [rules, setRules] = useState(null);
  const [list, setList] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [toast, setToast] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [isAdmin, setIsAdmin] = useState(false);

  const [showPurchase, setShowPurchase] = useState(false);
  const [renewVps, setRenewVps] = useState(null);
  const [firewallVps, setFirewallVps] = useState(null);
  const [keyVps, setKeyVps] = useState(null);
  const [returnPayment, setReturnPayment] = useState(null); // volta do checkout do cartão

  const showToast = useCallback((message, type = 'success') => setToast({ message, type }), []);

  const loadList = useCallback(async () => {
    try {
      const data = await api('/');
      setList(data.vps);
      setLoadError('');
    } catch (e) {
      setLoadError(e.message);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await api('/plans');
        if (cancelled) return;
        setPlans(data.plans);
        setRules(data.rules);
      } catch (e) {
        if (!cancelled) setLoadError(e.message);
      }
      await loadList();
      // Só administradores recebem 200 aqui; para os outros (403) a secção de administração não aparece.
      api('/admin/all?status=__check__').then(() => !cancelled && setIsAdmin(true)).catch(() => {});
    })();
    return () => { cancelled = true; };
  }, [loadList]);

  // Atualiza o estado das VPS de tempos em tempos (IP novo, parada/iniciada, vencimento).
  useEffect(() => {
    const t = setInterval(loadList, REFRESH_MS);
    return () => clearInterval(t);
  }, [loadList]);

  // Voltou do pagamento com cartão: /vps?payment=<id>
  useEffect(() => {
    const id = parseInt(searchParams?.get('payment'), 10);
    if (id) setReturnPayment(id);
  }, [searchParams]);

  const closeReturn = () => {
    setReturnPayment(null);
    if (typeof window !== 'undefined') window.history.replaceState({}, '', '/vps');
    loadList();
  };

  const copy = (text) => {
    navigator.clipboard?.writeText(text);
    showToast('Copiado!');
  };

  const handleAction = async (action, vps) => {
    if (action === 'firewall') return setFirewallVps(vps);
    if (action === 'renew') return setRenewVps(vps);
    if (action === 'key') return setKeyVps(vps);
    setBusyId(vps.id);
    try {
      const data = await api(`/${vps.id}/${action}`, { method: 'POST' });
      showToast(data.message || 'Feito.');
      // A AWS aplica em alguns segundos: atualiza logo e de novo depois.
      setTimeout(loadList, 1500);
      setTimeout(loadList, 8000);
      await loadList();
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  // Conta só as VPS vivas (as que falharam na criação não entram no limite, como no servidor).
  const used = (list || []).filter((v) => !['failed', 'deleted'].includes(v.status)).length;
  const atLimit = rules && used >= rules.maxPerUser;
  const pendingKeys = (list || []).filter((v) => v.keyAvailable && v.paymentId);

  return (
    <div className="min-h-screen bg-gray-50 p-3 sm:p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        <div className="bg-gradient-to-r from-blue-600 to-blue-700 rounded-xl shadow-lg p-5 sm:p-8 text-white">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 bg-white/20 rounded-xl flex items-center justify-center"><Cloud className="w-6 h-6" /></div>
              <div>
                <h1 className="text-xl sm:text-2xl font-bold">VPS na nuvem</h1>
                <p className="text-blue-100 text-sm mt-0.5">Servidores Ubuntu com IP público fixo e acesso total por SSH.</p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              {rules && <span className="text-xs bg-white/15 rounded-lg px-3 py-2">{used} / {rules.maxPerUser} VPS</span>}
              <button
                type="button"
                onClick={() => setShowPurchase(true)}
                disabled={!plans.length || atLimit}
                title={atLimit ? 'Limite de VPS atingido' : undefined}
                className="flex items-center gap-2 bg-white text-blue-700 font-bold px-4 py-2.5 rounded-xl hover:bg-blue-50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Plus className="w-4 h-4" /> Nova VPS
              </button>
            </div>
          </div>
        </div>

        {pendingKeys.length > 0 && (
          <div className="bg-amber-50 border-2 border-amber-300 rounded-xl p-4 flex items-start gap-3" role="alert">
            <KeyRound className="w-5 h-5 text-amber-700 flex-shrink-0 mt-0.5" />
            <p className="text-sm text-amber-900">
              Falta baixar a chave de acesso de <strong>{pendingKeys.map((v) => v.name).join(', ')}</strong>. Ela só pode ser baixada
              <strong> uma vez</strong> e sem ela não é possível entrar na VPS.
            </p>
          </div>
        )}

        {loadError && (
          <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-sm text-red-700 flex items-center justify-between gap-3" role="alert">
            <span className="flex items-center gap-2"><AlertCircle className="w-4 h-4" /> {loadError}</span>
            <button type="button" onClick={loadList} className="px-3 py-1.5 border border-red-300 rounded-lg bg-white">Tentar de novo</button>
          </div>
        )}

        {!list && !loadError && (
          <div className="flex justify-center py-16"><Loader2 className="w-8 h-8 animate-spin text-blue-500" /></div>
        )}

        {list && list.length === 0 && (
          <div className="bg-white rounded-2xl border border-gray-200 p-10 text-center space-y-3">
            <ServerCog className="w-12 h-12 mx-auto text-gray-300" />
            <h2 className="text-lg font-bold text-gray-900">Ainda não tem nenhuma VPS</h2>
            <p className="text-sm text-gray-600 max-w-md mx-auto">
              Ubuntu 24.04 com acesso total (root via sudo), IP público fixo, firewall configurável e pagamento por M-Pesa, e-Mola ou cartão.
              É preciso ter um plano de hospedagem pago ativo.
            </p>
            <button type="button" onClick={() => setShowPurchase(true)} disabled={!plans.length} className="inline-flex items-center gap-2 bg-blue-600 text-white font-semibold px-5 py-2.5 rounded-xl hover:bg-blue-700 disabled:opacity-50">
              <Plus className="w-4 h-4" /> Criar a minha primeira VPS
            </button>
          </div>
        )}

        {list && list.length > 0 && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {list.map((vps) => (
              <VpsCard key={vps.id} vps={vps} busy={busyId === vps.id} onAction={handleAction} onCopy={copy} />
            ))}
          </div>
        )}

        {isAdmin && <AdminPanel onToast={showToast} />}
      </div>

      {showPurchase && (
        <PurchaseModal plans={plans} rules={rules} used={used} onClose={() => setShowPurchase(false)} onChanged={loadList} />
      )}
      {renewVps && (
        <RenewModal vps={renewVps} plans={plans} onClose={() => setRenewVps(null)} onChanged={loadList} />
      )}
      {firewallVps && <FirewallModal vps={firewallVps} onClose={() => setFirewallVps(null)} onToast={showToast} />}
      {keyVps && (
        <Modal title={`Chave de acesso · ${keyVps.name}`} onClose={() => { setKeyVps(null); loadList(); }}>
          <KeyDownload paymentId={keyVps.paymentId} publicIp={keyVps.publicIp} onDownloaded={loadList} />
        </Modal>
      )}
      {returnPayment && (
        <Modal title="Pagamento com cartão" onClose={closeReturn}>
          <PaymentTracker paymentId={returnPayment} initial={{ method: 'visa_mastercard' }} onClose={closeReturn} onChanged={loadList} />
        </Modal>
      )}

      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
    </div>
  );
}

export default function VpsPage() {
  return (
    <Suspense fallback={<div className="flex items-center justify-center min-h-screen"><Loader2 className="w-8 h-8 animate-spin text-blue-500" /></div>}>
      <VpsContent />
    </Suspense>
  );
}
