'use client';

import { useState, useEffect, useCallback } from 'react';
import { Loader2, Lock, Unlock, Trash2, Square, RefreshCw, AlertTriangle, CheckCircle2, ShieldAlert, Play } from 'lucide-react';
import { api, setStepUpRequester, submitStepUp, clearStepUp, fmtDate, fmtMt, statusInfo, TONES } from './api';

const STATUSES = ['', 'running', 'stopped', 'grace', 'provisioning', 'deleting', 'failed', 'deleted'];

/** Caixa de confirmação em linha (evita window.prompt/confirm). */
function ConfirmBox({ title, children, confirmLabel, danger, disabled, busy, onConfirm, onCancel }) {
  return (
    <div className={`mt-3 rounded-xl border-2 p-3 space-y-2 ${danger ? 'border-red-300 bg-red-50' : 'border-amber-300 bg-amber-50'}`} role="group" aria-label={title}>
      <p className="text-sm font-semibold text-gray-900">{title}</p>
      {children}
      <div className="flex gap-2">
        <button type="button" onClick={onCancel} className="px-3 py-1.5 text-xs border rounded-lg bg-white">Cancelar</button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={disabled || busy}
          className={`px-3 py-1.5 text-xs font-semibold rounded-lg text-white disabled:opacity-50 flex items-center gap-1 ${danger ? 'bg-red-600 hover:bg-red-700' : 'bg-amber-600 hover:bg-amber-700'}`}
        >
          {busy && <Loader2 className="w-3 h-3 animate-spin" />}{confirmLabel}
        </button>
      </div>
    </div>
  );
}

function AllVps({ onToast }) {
  const [filter, setFilter] = useState('');
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState(null); // { type: 'stop' | 'delete', vps }
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api(`/admin/all${filter ? `?status=${filter}` : ''}`);
      setRows(data.vps);
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, [filter]);
  useEffect(() => { load(); }, [load]);

  const run = async (fn, okMessage) => {
    setBusy(true);
    try {
      await fn();
      onToast(okMessage);
      setAction(null); setReason(''); setTyped('');
      await load();
    } catch (e) {
      onToast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <label htmlFor="admin-filter" className="text-xs text-gray-600">Estado</label>
        <select id="admin-filter" value={filter} onChange={(e) => setFilter(e.target.value)} className="text-xs border rounded-lg px-2 py-1.5">
          {STATUSES.map((s) => <option key={s} value={s}>{s || 'todos'}</option>)}
        </select>
        <button type="button" onClick={load} aria-label="Atualizar" className="p-1.5 border rounded-lg hover:bg-gray-50"><RefreshCw className="w-3.5 h-3.5" /></button>
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {!rows && !error && <Loader2 className="w-5 h-5 animate-spin text-blue-500" />}
      {rows && rows.length === 0 && <p className="text-sm text-gray-500">Nenhuma VPS neste estado.</p>}
      {rows && rows.map((v) => {
        const st = statusInfo(v);
        const deletable = ['running', 'stopped', 'grace', 'failed', 'deleting'].includes(v.status);
        return (
          <div key={v.id} className="border rounded-xl p-3 bg-white" data-testid={`admin-vps-${v.id}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-bold text-gray-900">#{v.id} · {v.name} <span className="text-xs font-normal text-gray-500">({v.planName})</span></p>
                <p className="text-xs text-gray-500">{v.username} · {v.email} · IP {v.publicIp || '—'} · vence {fmtDate(v.expiresAt)}</p>
                {v.blockedBySupport && <p className="text-xs text-red-700">Bloqueada: {v.adminHoldReason || 'sem motivo'}</p>}
              </div>
              <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${TONES[st.tone]}`}>{st.label}</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" disabled={!['running', 'stopped', 'grace'].includes(v.status)} onClick={() => setAction({ type: 'stop', vps: v })} className="text-xs px-2.5 py-1.5 border rounded-lg flex items-center gap-1 hover:bg-gray-50 disabled:opacity-40"><Square className="w-3 h-3" /> Parar e bloquear</button>
              {v.blockedBySupport && (
                <button type="button" onClick={() => run(() => api(`/admin/${v.id}/release`, { method: 'POST' }), 'Bloqueio removido.')} className="text-xs px-2.5 py-1.5 border rounded-lg flex items-center gap-1 hover:bg-gray-50"><Unlock className="w-3 h-3" /> Liberar</button>
              )}
              <button type="button" disabled={!deletable} onClick={() => setAction({ type: 'delete', vps: v })} className="text-xs px-2.5 py-1.5 border border-red-300 text-red-700 rounded-lg flex items-center gap-1 hover:bg-red-50 disabled:opacity-40"><Trash2 className="w-3 h-3" /> Apagar</button>
            </div>

            {action?.vps.id === v.id && action.type === 'stop' && (
              <ConfirmBox title="Parar na hora e bloquear o cliente" confirmLabel="Parar e bloquear" busy={busy} onCancel={() => setAction(null)}
                onConfirm={() => run(() => api(`/admin/${v.id}/stop`, { method: 'POST', body: { reason } }), 'VPS parada e bloqueada.')}>
                <input aria-label="Motivo" placeholder="Motivo (ex.: denúncia de abuso)" value={reason} onChange={(e) => setReason(e.target.value)} className="w-full text-sm border rounded-lg px-2 py-1.5" />
              </ConfirmBox>
            )}
            {action?.vps.id === v.id && action.type === 'delete' && (
              <ConfirmBox danger title="Apagar definitivamente (irreversível)" confirmLabel="Apagar agora" busy={busy} disabled={typed !== v.name} onCancel={() => { setAction(null); setTyped(''); }}
                onConfirm={() => run(() => api(`/admin/${v.id}`, { method: 'DELETE', body: { confirm: true } }), 'VPS apagada.')}>
                <p className="text-xs text-red-800">Apaga a instância, o IP e a chave na AWS, com todos os dados do cliente. Digite o nome da VPS (<strong>{v.name}</strong>) para confirmar:</p>
                <input aria-label="Confirmar nome" value={typed} onChange={(e) => setTyped(e.target.value)} className="w-full text-sm border rounded-lg px-2 py-1.5" />
              </ConfirmBox>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Refunds({ onToast }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setRows((await api('/admin/payments?status=refund_required')).payments);
      setError('');
    } catch (e) { setError(e.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const markRefunded = async (p) => {
    setBusy(true);
    try {
      await api(`/admin/payments/${p.id}/refunded`, { method: 'POST', body: { note } });
      onToast('Marcado como reembolsado.');
      setOpen(null); setNote('');
      await load();
    } catch (e) { onToast(e.message, 'error'); } finally { setBusy(false); }
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-600">Pagamentos confirmados em que a VPS não pôde ser entregue. Faça o reembolso manualmente (o gateway não tem estorno por API) e depois marque aqui.</p>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {!rows && !error && <Loader2 className="w-5 h-5 animate-spin text-blue-500" />}
      {rows && rows.length === 0 && <p className="text-sm text-green-700 flex items-center gap-2"><CheckCircle2 className="w-4 h-4" /> Nenhum reembolso pendente.</p>}
      {rows && rows.map((p) => (
        <div key={p.id} className="border rounded-xl p-3 bg-white" data-testid={`refund-${p.id}`}>
          <p className="text-sm font-bold text-gray-900">{fmtMt(p.amount)} · {p.method} · {p.kind === 'renewal' ? 'renovação' : 'compra'}</p>
          <p className="text-xs text-gray-500">{p.username} · {p.email} · ref {p.reference_code} · {fmtDate(p.paid_at || p.created_at)}</p>
          {p.last_error && <p className="text-xs text-red-700 mt-1">Motivo: {p.last_error}</p>}
          <button type="button" onClick={() => setOpen(p.id)} className="mt-2 text-xs px-2.5 py-1.5 border rounded-lg hover:bg-gray-50">Marcar como reembolsado</button>
          {open === p.id && (
            <ConfirmBox title="Confirmar reembolso feito" confirmLabel="Confirmar" busy={busy} onCancel={() => setOpen(null)} onConfirm={() => markRefunded(p)}>
              <input aria-label="Nota do reembolso" placeholder="Nota (ex.: devolvido via M-Pesa, ref. 123)" value={note} onChange={(e) => setNote(e.target.value)} className="w-full text-sm border rounded-lg px-2 py-1.5" />
            </ConfirmBox>
          )}
        </div>
      ))}
    </div>
  );
}

function Maintenance({ onToast }) {
  const [report, setReport] = useState(null);
  const [summary, setSummary] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const findOrphans = async () => {
    setBusy('orphans'); setError('');
    try { setReport(await api('/admin/orphans')); } catch (e) { setError(e.message); } finally { setBusy(''); }
  };
  const runLifecycle = async () => {
    setBusy('run'); setError('');
    try { setSummary((await api('/admin/lifecycle/run', { method: 'POST' })).summary); onToast('Rotina executada.'); } catch (e) { setError(e.message); } finally { setBusy(''); }
  };
  const count = report ? report.orphans.length + report.orphanKeyPairs.length + report.orphanStaticIps.length + report.missingInAws.length : 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={findOrphans} disabled={!!busy} className="text-sm px-3 py-2 border rounded-lg hover:bg-gray-50 flex items-center gap-2 disabled:opacity-50">
          {busy === 'orphans' ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldAlert className="w-4 h-4" />} Procurar recursos órfãos na AWS
        </button>
        <button type="button" onClick={runLifecycle} disabled={!!busy} className="text-sm px-3 py-2 border rounded-lg hover:bg-gray-50 flex items-center gap-2 disabled:opacity-50">
          {busy === 'run' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />} Rodar rotina de vencimento agora
        </button>
      </div>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {report && (
        <div className="border rounded-xl p-3 bg-white text-sm space-y-2" data-testid="orphan-report">
          <p className="text-xs text-gray-500">Região {report.totals.region} · {report.totals.instancesInAws} instância(s) · limite {report.totals.globalLimit} · cota de IPs estáticos {report.totals.staticIpQuota}</p>
          {count === 0 && <p className="text-green-700 flex items-center gap-2"><CheckCircle2 className="w-4 h-4" /> Tudo certo: a AWS e o banco batem.</p>}
          {report.orphans.map((o) => <p key={o.awsName} className="text-red-700 flex gap-2"><AlertTriangle className="w-4 h-4 flex-shrink-0" />Instância sem registro: {o.awsName} ({o.state})</p>)}
          {report.orphanKeyPairs.map((k) => <p key={k.keyPairName} className="text-red-700 flex gap-2"><AlertTriangle className="w-4 h-4 flex-shrink-0" />Par de chaves sem registro: {k.keyPairName}</p>)}
          {report.orphanStaticIps.map((i) => <p key={i.staticIpName} className="text-red-700 flex gap-2"><AlertTriangle className="w-4 h-4 flex-shrink-0" />IP estático {i.isAttached ? 'sem VPS' : 'solto (gera custo)'}: {i.staticIpName} ({i.ip})</p>)}
          {report.missingInAws.map((m) => <p key={m.awsName} className="text-amber-700 flex gap-2"><AlertTriangle className="w-4 h-4 flex-shrink-0" />No banco mas não na AWS: {m.awsName} ({m.dbStatus})</p>)}
          {report.unmanaged.length > 0 && <p className="text-xs text-gray-500">Outras instâncias na conta (não são da MozHost): {report.unmanaged.map((u) => u.awsName).join(', ')}</p>}
        </div>
      )}
      {summary && (
        <div className="border rounded-xl p-3 bg-white text-sm" data-testid="lifecycle-summary">
          <p className="font-semibold mb-1">Resultado da rotina</p>
          <ul className="text-xs text-gray-700 space-y-0.5">
            <li>Vencidas e paradas: {summary.skipped ? '— (já havia uma rodada em andamento)' : summary.expired ?? '—'}</li>
            {!summary.skipped && <>
              <li>Avisos de exclusão enviados: {summary.warned ?? '—'}</li>
              <li>VPS apagadas: {summary.deleted ?? '—'}</li>
              <li>Chaves antigas apagadas: {summary.keysPurged ?? '—'}</li>
              <li>Recursos sem correspondência: {summary.orphans ? summary.orphans.found : '—'}</li>
            </>}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Pede o código do Authenticator quando uma ação destrutiva exige 2FA. */
function StepUpModal({ onDone }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true); setError('');
    try {
      await submitStepUp(code.trim());
      onDone(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-label="Confirmar com Authenticator">
      <div className="bg-white rounded-2xl p-5 w-full max-w-sm space-y-3">
        <p className="font-semibold text-gray-900 flex items-center gap-2"><ShieldAlert className="w-4 h-4" /> Confirmar com Authenticator</p>
        <p className="text-xs text-gray-600">Digite o código de 6 dígitos para continuar. A confirmação vale 15 minutos.</p>
        <input
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          inputMode="numeric" autoComplete="one-time-code" aria-label="Código de 6 dígitos"
          className="w-full border rounded-lg px-3 py-2 text-center tracking-widest text-lg"
          onKeyDown={(e) => { if (e.key === 'Enter' && code.length === 6) submit(); }}
        />
        {error && <p className="text-xs text-red-700" role="alert">{error}</p>}
        <div className="flex gap-2 justify-end">
          <button type="button" onClick={() => onDone(false)} className="px-3 py-1.5 text-xs border rounded-lg">Cancelar</button>
          <button type="button" onClick={submit} disabled={code.length !== 6 || busy}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg text-white bg-blue-600 disabled:opacity-50 flex items-center gap-1">
            {busy && <Loader2 className="w-3 h-3 animate-spin" />}Confirmar
          </button>
        </div>
      </div>
    </div>
  );
}
export default function AdminPanel({ onToast }) {
  const [tab, setTab] = useState('vps');
  const [pending, setPending] = useState(null);
  useEffect(() => {
    setStepUpRequester(() => new Promise((resolve, reject) => {
      setPending({ resolve, reject });
    }));
    return () => { setStepUpRequester(null); clearStepUp(); };
  }, []);
  const finishStepUp = (ok) => {
    const p = pending;
    setPending(null);
    if (!p) return;
    if (ok) p.resolve(); else p.reject(new Error('Confirmação com Authenticator cancelada.'));
  };
  const tabs = [['vps', 'Todas as VPS'], ['refunds', 'Reembolsos'], ['maintenance', 'Manutenção']];
  return (
    <section className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5" aria-label="Administração de VPS">
      <h2 className="text-lg font-bold text-gray-900 flex items-center gap-2 mb-3"><Lock className="w-4 h-4 text-gray-500" /> Administração</h2>
      <div className="flex gap-2 border-b mb-4" role="tablist">
        {tabs.map(([id, name]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
            className={`px-3 py-2 text-sm font-medium border-b-2 -mb-px ${tab === id ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
            {name}
          </button>
        ))}
      </div>
      {tab === 'vps' && <AllVps onToast={onToast} />}
      {tab === 'refunds' && <Refunds onToast={onToast} />}
      {tab === 'maintenance' && <Maintenance onToast={onToast} />}
      {pending && <StepUpModal onDone={finishStepUp} />}
    </section>
  );
}
