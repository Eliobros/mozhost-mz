'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { Loader2, CheckCircle2, XCircle, AlertTriangle, KeyRound, Copy, Download, X } from 'lucide-react';
import { api, downloadKey, fmtMt } from './api';

const TERMINAL = ['paid', 'failed', 'refund_required', 'refunded'];
const POLL_MS = 4000;

function CopyLine({ text, onCopied }) {
  return (
    <div className="flex items-center gap-2 bg-gray-900 text-green-300 rounded-lg px-3 py-2 font-mono text-xs break-all">
      <span className="flex-1">{text}</span>
      <button
        type="button"
        aria-label="Copiar comando"
        onClick={() => { navigator.clipboard?.writeText(text); onCopied?.(); }}
        className="p-1 hover:bg-white/10 rounded flex-shrink-0"
      >
        <Copy className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

/**
 * Baixar a chave .pem. Só pode ser baixada UMA vez: o botão exige confirmação e, depois do
 * download, mostra como usar a chave. Se a conexão cair no meio, o servidor mantém a chave.
 */
export function KeyDownload({ paymentId, publicIp, onDownloaded }) {
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filename, setFilename] = useState(null);
  const [error, setError] = useState('');

  const download = async () => {
    setBusy(true);
    setError('');
    try {
      const name = await downloadKey(paymentId);
      setFilename(name);
      onDownloaded?.();
    } catch (e) {
      setError(e.status === 404
        ? 'A chave já foi baixada ou expirou. Se não a guardou, contacte o suporte.'
        : e.status === 409
          ? 'Já existe um download em andamento. Aguarde um instante e tente de novo.'
          : e.message);
    } finally {
      setBusy(false);
    }
  };

  if (filename) {
    const file = filename;
    return (
      <div className="rounded-xl border border-green-200 bg-green-50 p-4 space-y-3" data-testid="key-downloaded">
        <p className="text-sm font-semibold text-green-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4" /> Chave baixada: {file}
        </p>
        <p className="text-xs text-green-800">
          Guarde este arquivo em lugar seguro. O MozHost não guarda uma cópia e ele não pode ser baixado outra vez.
        </p>
        <p className="text-xs font-semibold text-gray-700">Para entrar na VPS (Linux/Mac):</p>
        <CopyLine text={`chmod 400 ${file}`} />
        <CopyLine text={`ssh -i ${file} ubuntu@${publicIp || '<IP da VPS>'}`} />
        <p className="text-xs text-gray-600">No Windows, use o PowerShell ou o terminal com <code>ssh -i caminho\{file} ubuntu@{publicIp || '<IP>'}</code>.</p>
      </div>
    );
  }

  return (
    <div className="rounded-xl border-2 border-amber-300 bg-amber-50 p-4 space-y-3" data-testid="key-panel">
      <p className="text-sm font-bold text-amber-900 flex items-center gap-2">
        <KeyRound className="w-4 h-4" /> Chave de acesso da VPS
      </p>
      <p className="text-xs text-amber-900">
        Esta chave <strong>só pode ser baixada uma vez</strong>. Sem ela você não consegue entrar na sua VPS, e não há como
        recuperá-la depois. Baixe agora e guarde em lugar seguro.
      </p>
      <label className="flex items-start gap-2 text-xs text-amber-900 cursor-pointer">
        <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} className="mt-0.5" />
        <span>Entendi que só posso baixar a chave uma vez.</span>
      </label>
      {error && <p className="text-xs text-red-700 flex items-start gap-1"><AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />{error}</p>}
      <button
        type="button"
        onClick={download}
        disabled={!understood || busy}
        className="w-full flex items-center justify-center gap-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold py-2.5 rounded-lg text-sm"
      >
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
        Baixar chave de acesso (.pem)
      </button>
    </div>
  );
}

/**
 * Acompanha um pagamento de VPS (compra ou renovação) até o fim, consultando o servidor.
 * O servidor também confirma por webhook; aqui só mostramos o resultado.
 */
export default function PaymentTracker({ paymentId, initial, onClose, onChanged }) {
  const [payment, setPayment] = useState(null);
  const [error, setError] = useState('');
  const [ip, setIp] = useState(null);
  const [slow, setSlow] = useState(false);
  const [keyDownloaded, setKeyDownloaded] = useState(false);
  const startedAt = useRef(Date.now());
  const notified = useRef(false);

  const load = useCallback(async () => {
    try {
      const data = await api(`/payments/${paymentId}`);
      setPayment(data.payment);
      setError('');
      return data.payment;
    } catch (e) {
      setError(e.message);
      return null;
    }
  }, [paymentId]);

  useEffect(() => {
    let stopped = false;
    let timer;
    const tick = async () => {
      const p = await load();
      if (stopped) return;
      if (Date.now() - startedAt.current > 10 * 60 * 1000) setSlow(true);
      if (!p || !TERMINAL.includes(p.status)) timer = setTimeout(tick, POLL_MS);
    };
    tick();
    return () => { stopped = true; clearTimeout(timer); };
  }, [load]);

  // Quando termina, avisa a tela principal para atualizar a lista (uma vez).
  useEffect(() => {
    if (payment && TERMINAL.includes(payment.status) && !notified.current) {
      notified.current = true;
      onChanged?.();
    }
  }, [payment, onChanged]);

  // IP da VPS recém-criada, para mostrar o comando de acesso.
  useEffect(() => {
    if (payment?.status === 'paid' && payment.kind === 'new' && payment.vpsId) {
      api(`/${payment.vpsId}`).then((d) => setIp(d.vps.publicIp)).catch(() => {});
    }
  }, [payment?.status, payment?.kind, payment?.vpsId]);

  const status = payment?.status || 'pending';
  const waiting = ['pending', 'processing'].includes(status);
  const isCard = (payment?.method || initial?.method) === 'visa_mastercard';

  return (
    <div className="space-y-4" data-testid="payment-tracker">
      {waiting && (
        <div className="text-center space-y-3">
          <Loader2 className="w-10 h-10 mx-auto text-blue-600 animate-spin" />
          <h3 className="text-lg font-bold text-gray-900">A aguardar a confirmação do pagamento</h3>
          {initial?.instructions && !isCard && (
            <ol className="text-left bg-blue-50 border border-blue-200 rounded-xl p-4 space-y-1.5 text-xs text-blue-800 list-decimal list-inside">
              {initial.instructions.map((line, i) => <li key={i}>{line}</li>)}
            </ol>
          )}
          {isCard && <p className="text-sm text-gray-600">Conclua o pagamento na página segura do cartão. Esta janela atualiza sozinha.</p>}
          {slow && <p className="text-xs text-amber-700">Está a demorar. Pode fechar esta janela: quando o pagamento for confirmado, a VPS aparece na sua lista.</p>}
        </div>
      )}

      {status === 'activating' && (
        <div className="text-center space-y-3">
          <Loader2 className="w-10 h-10 mx-auto text-green-600 animate-spin" />
          <h3 className="text-lg font-bold text-gray-900">Pagamento confirmado</h3>
          <p className="text-sm text-gray-600">{payment.kind === 'renewal' ? 'A renovar a sua VPS...' : 'A criar a sua VPS. Isto pode levar até 1 minuto. Não feche esta janela.'}</p>
        </div>
      )}

      {status === 'paid' && payment.kind === 'renewal' && (
        <div className="text-center space-y-2">
          <CheckCircle2 className="w-12 h-12 mx-auto text-green-600" />
          <h3 className="text-lg font-bold text-gray-900">VPS renovada!</h3>
          <p className="text-sm text-gray-600">O vencimento foi estendido em 30 dias.</p>
        </div>
      )}

      {status === 'paid' && payment.kind === 'new' && (
        <div className="space-y-4">
          <div className="text-center space-y-2">
            <CheckCircle2 className="w-12 h-12 mx-auto text-green-600" />
            <h3 className="text-lg font-bold text-gray-900">A sua VPS está pronta!</h3>
            {ip && <p className="text-sm text-gray-600">IP: <span className="font-mono font-semibold">{ip}</span> · utilizador: <span className="font-mono">ubuntu</span></p>}
          </div>
          {/* Depois do download o servidor passa a dizer "sem chave"; mantemos o painel (com as instruções) enquanto a janela está aberta. */}
          {payment.keyAvailable || keyDownloaded
            ? <KeyDownload paymentId={payment.id} publicIp={ip} onDownloaded={() => { setKeyDownloaded(true); onChanged?.(); }} />
            : (
              <p className="text-xs text-gray-600 bg-gray-50 border rounded-lg p-3">
                A chave de acesso desta VPS já foi baixada (ou expirou). Se não a guardou, contacte o suporte.
              </p>
            )}
        </div>
      )}

      {status === 'failed' && (
        <div className="text-center space-y-2">
          <XCircle className="w-12 h-12 mx-auto text-red-600" />
          <h3 className="text-lg font-bold text-gray-900">Pagamento não concluído</h3>
          <p className="text-sm text-gray-600">{payment?.message || 'O pagamento foi cancelado ou recusado. Nada foi cobrado.'}</p>
        </div>
      )}

      {(status === 'refund_required' || status === 'refunded') && (
        <div className="text-center space-y-2">
          <AlertTriangle className="w-12 h-12 mx-auto text-amber-600" />
          <h3 className="text-lg font-bold text-gray-900">{status === 'refunded' ? 'Pagamento reembolsado' : 'Vamos reembolsar o seu pagamento'}</h3>
          <p className="text-sm text-gray-600">
            {status === 'refunded'
              ? 'O valor foi devolvido.'
              : 'O pagamento foi confirmado, mas não conseguimos entregar a VPS. A nossa equipa já foi avisada e vai devolver o valor.'}
          </p>
        </div>
      )}

      {error && !payment && <p className="text-xs text-red-600 text-center">{error}</p>}
      {payment && <p className="text-[11px] text-gray-400 text-center">Pedido {payment.referenceCode} · {fmtMt(payment.amount)}</p>}

      <button type="button" onClick={onClose} className="w-full px-4 py-2.5 border rounded-xl text-gray-700 hover:bg-gray-50 text-sm font-medium flex items-center justify-center gap-2">
        <X className="w-4 h-4" /> {TERMINAL.includes(status) ? 'Fechar' : 'Fechar (continua em segundo plano)'}
      </button>
    </div>
  );
}
