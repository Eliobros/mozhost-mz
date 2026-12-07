'use client';

import { useState } from 'react';
import { X, Loader2, CreditCard, Smartphone, AlertCircle, Info, Cpu, HardDrive, MemoryStick, Globe } from 'lucide-react';
import PaymentTracker from './PaymentTracker';
import { api, fmtMt, METHODS, needsPhone, validatePhone, validateName } from './api';

/** Escolha do método de pagamento e do número, compartilhada pela compra e pela renovação. */
export function PaymentFields({ method, setMethod, phone, setPhone, priceByMethod, disabled }) {
  const phoneError = phone ? validatePhone(method, phone) : '';
  return (
    <div className="space-y-4">
      <div>
        <label className="block text-sm font-semibold text-gray-700 mb-2">Método de pagamento</label>
        <div className="grid grid-cols-3 gap-2">
          {METHODS.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setMethod(m.id)}
              disabled={disabled}
              aria-pressed={method === m.id}
              className={`flex flex-col items-center py-3 px-2 rounded-xl border-2 text-center transition-all ${
                method === m.id ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300'
              }`}
            >
              {m.id === 'visa_mastercard' ? <CreditCard className="w-5 h-5 mb-1 text-gray-600" /> : <Smartphone className="w-5 h-5 mb-1 text-gray-600" />}
              <span className="text-xs font-semibold">{m.name}</span>
              <span className="text-[10px] text-gray-400">{m.desc}</span>
              {priceByMethod && <span className="text-xs font-bold text-gray-900 mt-1">{fmtMt(priceByMethod[m.id])}</span>}
            </button>
          ))}
        </div>
        {method !== 'mpesa' && (
          <p className="mt-2 text-[11px] text-gray-500 flex items-start gap-1">
            <Info className="w-3 h-3 flex-shrink-0 mt-0.5" /> e-Mola e cartão incluem a taxa do processador de pagamentos.
          </p>
        )}
      </div>

      {needsPhone(method) && (
        <div>
          <label htmlFor="vps-phone" className="block text-sm font-semibold text-gray-700 mb-2">Número de telefone</label>
          <input
            id="vps-phone"
            type="tel"
            inputMode="numeric"
            maxLength={9}
            placeholder={method === 'mpesa' ? '841234567' : '861234567'}
            value={phone}
            disabled={disabled}
            onChange={(e) => setPhone(e.target.value.replace(/\D/g, '').slice(0, 9))}
            className="w-full px-4 py-3 border-2 rounded-xl text-lg font-mono tracking-wider focus:outline-none focus:ring-2 border-gray-300 focus:border-blue-500 focus:ring-blue-200"
          />
          {phoneError && <p className="text-xs text-red-600 mt-1.5 flex items-start gap-1"><AlertCircle className="w-3 h-3 flex-shrink-0 mt-0.5" />{phoneError}</p>}
        </div>
      )}

      {method === 'visa_mastercard' && (
        <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg p-3 flex items-start gap-2">
          <Info className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <span>Vai ser redirecionado para a página segura de pagamento. No extrato do cartão a cobrança aparece como <strong>EASYHOST</strong> (processadora de pagamentos).</span>
        </p>
      )}
    </div>
  );
}

export default function PurchaseModal({ plans, rules, used, onClose, onChanged }) {
  const [planId, setPlanId] = useState(plans[0]?.id);
  const [name, setName] = useState('');
  const [method, setMethod] = useState('mpesa');
  const [phone, setPhone] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [tracking, setTracking] = useState(null);

  const plan = plans.find((p) => p.id === planId);
  const nameError = name ? validateName(name) : '';
  const valid = plan && !validateName(name) && !validatePhone(method, phone);
  const atLimit = rules && used >= rules.maxPerUser;

  const submit = async () => {
    setSubmitting(true);
    setError('');
    try {
      const body = { planId, method, name: name.trim(), ...(needsPhone(method) ? { phone } : {}) };
      const data = await api('/purchase', { method: 'POST', body });
      if (data.paymentUrl) {
        // Cartão: a página de pagamento é externa. Ao voltar, /vps?payment=<id> retoma o acompanhamento.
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
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50" role="dialog" aria-label="Comprar VPS">
      <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[92vh] overflow-y-auto p-6">
        <div className="flex items-center justify-between mb-5">
          <h2 className="text-xl font-bold text-gray-900">{tracking ? 'Pagamento' : 'Nova VPS'}</h2>
          <button type="button" aria-label="Fechar" onClick={onClose} className="p-1.5 hover:bg-gray-100 rounded-lg"><X className="w-5 h-5" /></button>
        </div>

        {tracking ? (
          <PaymentTracker paymentId={tracking.paymentId} initial={tracking.initial} onClose={onClose} onChanged={onChanged} />
        ) : (
          <div className="space-y-5">
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-2">Escolha o plano</label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {plans.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setPlanId(p.id)}
                    aria-pressed={planId === p.id}
                    className={`text-left p-4 rounded-xl border-2 transition-all ${planId === p.id ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300'}`}
                  >
                    <div className="flex items-baseline justify-between">
                      <span className="font-bold text-gray-900">{p.name}</span>
                      <span className="text-sm font-bold text-blue-700">{fmtMt(p.price_by_method[method])}<span className="text-xs text-gray-400 font-normal">/mês</span></span>
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-1 text-xs text-gray-600">
                      <span className="flex items-center gap-1"><Cpu className="w-3 h-3" />{p.vcpu} vCPU</span>
                      <span className="flex items-center gap-1"><MemoryStick className="w-3 h-3" />{p.ramGb} GB RAM</span>
                      <span className="flex items-center gap-1"><HardDrive className="w-3 h-3" />{p.diskGb} GB SSD</span>
                      <span className="flex items-center gap-1"><Globe className="w-3 h-3" />{Math.round(p.transferGb / 1024)} TB tráfego</span>
                    </div>
                  </button>
                ))}
              </div>
              <p className="mt-2 text-[11px] text-gray-500">Ubuntu 24.04 · IP público fixo · 30 dias por compra · renovável.</p>
            </div>

            <div>
              <label htmlFor="vps-name" className="block text-sm font-semibold text-gray-700 mb-2">Nome da VPS</label>
              <input
                id="vps-name"
                type="text"
                value={name}
                maxLength={60}
                placeholder="meu-servidor"
                onChange={(e) => setName(e.target.value)}
                className="w-full px-4 py-2.5 border-2 border-gray-300 rounded-xl focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200"
              />
              {nameError && <p className="text-xs text-red-600 mt-1.5">{nameError}</p>}
            </div>

            <PaymentFields method={method} setMethod={setMethod} phone={phone} setPhone={setPhone} priceByMethod={plan?.price_by_method} disabled={submitting} />

            {atLimit && <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">Você já tem {used} de {rules.maxPerUser} VPS. Para comprar outra, apague ou deixe vencer uma delas.</p>}
            {error && <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3 flex items-start gap-2"><AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />{error}</p>}

            <button
              type="button"
              onClick={submit}
              disabled={!valid || submitting || atLimit}
              className="w-full bg-gradient-to-r from-blue-600 to-blue-700 text-white py-3.5 rounded-xl font-bold hover:from-blue-700 hover:to-blue-800 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {submitting ? <><Loader2 className="w-5 h-5 animate-spin" /> A processar...</> : <>Pagar {plan ? fmtMt(plan.price_by_method[method]) : ''}</>}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
