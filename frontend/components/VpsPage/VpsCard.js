'use client';

import { Play, Square, RotateCw, Shield, RefreshCcw, KeyRound, Copy, Cpu, HardDrive, MemoryStick, Globe, AlertTriangle, Loader2, Lock } from 'lucide-react';
import { fmtDate, fmtDay, statusInfo, TONES, sshCommand } from './api';

const BTN = 'flex items-center justify-center gap-1.5 px-3 py-2 border border-gray-200 rounded-lg text-xs font-semibold text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed';

function Spec({ icon: Icon, children }) {
  return <span className="flex items-center gap-1 text-xs text-gray-600"><Icon className="w-3.5 h-3.5 text-gray-400" />{children}</span>;
}

export default function VpsCard({ vps, busy, onAction, onCopy }) {
  const st = statusInfo(vps);
  const grace = vps.status === 'grace';
  const usable = ['running', 'stopped'].includes(vps.status);
  const canStart = vps.status === 'stopped' && !vps.blockedBySupport && !vps.expired;
  const canStop = vps.status === 'running';
  const canReboot = vps.status === 'running';
  const canRenew = ['running', 'stopped', 'grace'].includes(vps.status) && !vps.blockedBySupport;
  const expiringSoon = !grace && vps.daysLeft !== null && vps.daysLeft <= 5;
  const urgentRenew = grace || expiringSoon || vps.expired;

  return (
    <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 space-y-4" data-testid={`vps-${vps.id}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-bold text-gray-900 truncate">{vps.name}</h3>
          <p className="text-xs text-gray-500">{vps.planName}{vps.region ? ` · ${vps.region}` : ''}</p>
        </div>
        <span className={`text-xs font-semibold px-2.5 py-1 rounded-full whitespace-nowrap ${TONES[st.tone]}`}>{st.label}</span>
      </div>

      {vps.specs && (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <Spec icon={Cpu}>{vps.specs.vcpu} vCPU</Spec>
          <Spec icon={MemoryStick}>{vps.specs.ramGb} GB RAM</Spec>
          <Spec icon={HardDrive}>{vps.specs.diskGb} GB SSD</Spec>
          <Spec icon={Globe}>{Math.round(vps.specs.transferGb / 1024)} TB tráfego</Spec>
        </div>
      )}

      {usable && (
        <div className="space-y-2">
          <div className="flex items-center justify-between bg-gray-50 border rounded-lg px-3 py-2">
            <span className="text-xs text-gray-500">IP público</span>
            <span className="flex items-center gap-2 font-mono text-sm">
              {vps.publicIp || '—'}
              {vps.publicIp && <button type="button" aria-label="Copiar IP" onClick={() => onCopy(vps.publicIp)} className="p-1 hover:bg-gray-200 rounded"><Copy className="w-3.5 h-3.5" /></button>}
            </span>
          </div>
          {vps.publicIp && (
            <button type="button" onClick={() => onCopy(sshCommand(vps))} className="w-full text-left bg-gray-900 text-green-300 font-mono text-[11px] rounded-lg px-3 py-2 hover:bg-gray-800 flex items-center justify-between gap-2" title="Copiar comando SSH">
              <span className="truncate">{sshCommand(vps)}</span><Copy className="w-3.5 h-3.5 flex-shrink-0" />
            </button>
          )}
        </div>
      )}

      {vps.status === 'provisioning' && (
        <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg p-3 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> A criar a VPS. Isto pode levar até 1 minuto.</p>
      )}
      {vps.status === 'failed' && (
        <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">Não conseguimos criar esta VPS. Se o pagamento foi confirmado, vamos reembolsar o valor.</p>
      )}

      {grace && (
        <div className="bg-red-50 border-2 border-red-300 rounded-xl p-3 text-sm text-red-800" role="alert">
          <p className="font-bold flex items-center gap-2"><AlertTriangle className="w-4 h-4" /> VPS parada por vencimento</p>
          <p className="text-xs mt-1">Será <strong>apagada definitivamente</strong> em {fmtDate(vps.graceEndsAt)} (hora de Maputo), com todos os dados. Renove para voltar a usá-la.</p>
        </div>
      )}
      {vps.blockedBySupport && (
        <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-3 flex items-center gap-2"><Lock className="w-4 h-4" /> Esta VPS está bloqueada. Contacte o suporte.</p>
      )}

      {vps.expiresAt && !grace && (
        <p className={`text-xs ${vps.expired ? 'text-red-700 font-semibold' : expiringSoon ? 'text-amber-700 font-semibold' : 'text-gray-500'}`}>
          {vps.expired ? 'Venceu em' : 'Vence em'} {fmtDay(vps.expiresAt)}{!vps.expired && vps.daysLeft !== null ? ` (${vps.daysLeft} ${vps.daysLeft === 1 ? 'dia' : 'dias'})` : ''}
        </p>
      )}

      {vps.keyAvailable && vps.paymentId && (
        <button type="button" onClick={() => onAction('key', vps)} className="w-full flex items-center justify-center gap-2 bg-amber-500 hover:bg-amber-600 text-white font-semibold py-2.5 rounded-lg text-sm">
          <KeyRound className="w-4 h-4" /> Baixar chave de acesso (só uma vez)
        </button>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        <button type="button" disabled={!canStart || busy} onClick={() => onAction('start', vps)} className={BTN}><Play className="w-4 h-4" /> Iniciar</button>
        <button type="button" disabled={!canStop || busy} onClick={() => onAction('stop', vps)} className={BTN}><Square className="w-4 h-4" /> Parar</button>
        <button type="button" disabled={!canReboot || busy} onClick={() => onAction('reboot', vps)} className={BTN}><RotateCw className="w-4 h-4" /> Reiniciar</button>
        <button type="button" disabled={!usable || busy} onClick={() => onAction('firewall', vps)} className={BTN}><Shield className="w-4 h-4" /> Firewall</button>
        <button type="button" disabled={!canRenew || busy} onClick={() => onAction('renew', vps)} className={`${BTN} col-span-2 sm:col-span-2 ${urgentRenew ? 'bg-orange-500 text-white border-orange-500 hover:bg-orange-600' : ''}`}>
          <RefreshCcw className="w-4 h-4" /> Renovar
        </button>
      </div>

    </div>
  );
}
