'use client';

import { useState } from 'react';
import { X, Loader2, AlertCircle } from 'lucide-react';
import PaymentTracker from './PaymentTracker';
import { PaymentFields } from './PurchaseModal';
import { api, fmtMt, fmtDate, needsPhone, validatePhone } from './api';

export default function RenewModal({ vps, plans, onClose, onChanged }) {
  const plan = plans.find((p) => p.id === vps.plan);
  const [method, setMethod] = useState('mpesa');
  const [phone, setPhone] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [tracking, setTracking] = useState(null);

  const valid = plan && !validatePhone(method, phone);

  const submit = async () => {
    setSubmitting(true);
    setError('');
    try {
      const body = { method, ...(needsPhone(method) ? { phone } : {}) };
      const data = await api(`/${vps.id}/renew`, { method: 'POST', body });
      if (data.paymentUrl) {
        window.location.assign(data.paymentUrl);
        return;
      }
      setTracking({ paymentId: data.paymentId, initial: data });
    } catch (e) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50" role="dialog" aria-label="Renovar VPS">
      <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full max-h-[92vh] overflow-y-auto p-6">
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-xl font-bold text-gray-900">Renovar VPS</h2>
          <button type="button" aria-label="Fechar" onClick={onClose} className="p-1.5 hover:bg-gray-100 rounded-lg"><X className="w-5 h-5" /></button>
        </div>

        {tracking ? (
          <PaymentTracker paymentId={tracking.paymentId} initial={tracking.initial} onClose={onClose} onChanged={onChanged} />
        ) : (
          <div className="space-y-5">
            <div className="bg-blue-50 border border-blue-200 rounded-xl p-4">
              <p className="font-bold text-gray-900">{vps.name}</p>
              <p className="text-xs text-gray-600 mt-0.5">{vps.planName} · vence em {fmtDate(vps.expiresAt)}</p>
              <p className="text-xs text-gray-600 mt-2">
                A renovação soma <strong>30 dias</strong> à mesma VPS. {vps.status === 'grace'
                  ? 'A VPS está parada por vencimento e volta a ligar assim que o pagamento for confirmado.'
                  : 'Renovando antes do vencimento você não perde nenhum dia.'}
              </p>
            </div>
            <PaymentFields method={method} setMethod={setMethod} phone={phone} setPhone={setPhone} priceByMethod={plan?.price_by_method} disabled={submitting} />
            {error && <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3 flex items-start gap-2"><AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />{error}</p>}
            <button
              type="button"
              onClick={submit}
              disabled={!valid || submitting}
              className="w-full bg-gradient-to-r from-blue-600 to-blue-700 text-white py-3.5 rounded-xl font-bold hover:from-blue-700 hover:to-blue-800 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {submitting ? <><Loader2 className="w-5 h-5 animate-spin" /> A processar...</> : <>Renovar por {plan ? fmtMt(plan.price_by_method[method]) : ''}</>}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
