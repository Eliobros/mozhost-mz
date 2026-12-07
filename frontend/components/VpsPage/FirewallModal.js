'use client';

import { useState, useEffect } from 'react';
import { X, Loader2, Lock, Plus, Trash2, Shield, AlertCircle, CheckCircle2 } from 'lucide-react';
import { api } from './api';

const MAX_RULES = 20;
const PRESETS = [
  { label: 'HTTP (80)', port: 80 },
  { label: 'HTTPS (443)', port: 443 },
  { label: 'Node/API (3000)', port: 3000 }
];

const isSsh = (r) => r.fromPort === 22 && r.toPort === 22 && r.protocol === 'tcp';
const label = (r) => (r.fromPort === r.toPort ? `${r.fromPort}` : `${r.fromPort}-${r.toPort}`);

/** Valida uma regra nova. Devolve a mensagem de erro ou ''. */
export function validateRule(rule, existing) {
  const { fromPort, toPort, protocol } = rule;
  if (![fromPort, toPort].every((n) => Number.isInteger(n) && n >= 1 && n <= 65535) || fromPort > toPort) return 'Porta inválida (use um número de 1 a 65535)';
  if (fromPort <= 25 && 25 <= toPort) return 'A porta 25 (e-mail/SMTP) não pode ser aberta';
  if (isSsh({ fromPort, toPort, protocol })) return 'A porta 22 (SSH) já está sempre aberta';
  if (existing.some((r) => r.fromPort === fromPort && r.toPort === toPort && r.protocol === protocol)) return 'Essa regra já existe';
  if (existing.length >= MAX_RULES) return `No máximo ${MAX_RULES} regras`;
  return '';
}

/** Regras do firewall de uma VPS: SSH (22) sempre aberta; o cliente abre as outras portas. */
export default function FirewallModal({ vps, onClose, onToast }) {
  const [rules, setRules] = useState(null);
  const [saved, setSaved] = useState('');
  const [port, setPort] = useState('');
  const [protocol, setProtocol] = useState('tcp');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api(`/${vps.id}/firewall`)
      .then((data) => {
        if (cancelled) return;
        const extra = data.ports.filter((p) => !isSsh(p));
        setRules(extra);
        setSaved(JSON.stringify(extra));
      })
      .catch((e) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [vps.id]);

  const add = (candidate) => {
    const message = validateRule(candidate, rules);
    if (message) { setError(message); return false; }
    setError('');
    setRules([...rules, candidate]);
    return true;
  };

  const addTyped = () => {
    const n = Number(port);
    if (add({ fromPort: n, toPort: n, protocol })) setPort('');
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const body = { ports: rules.map(({ fromPort, toPort, protocol: p }) => ({ fromPort, toPort, protocol: p })) };
      const data = await api(`/${vps.id}/firewall`, { method: 'PUT', body });
      const extra = data.ports.filter((p) => !isSsh(p));
      setRules(extra);
      setSaved(JSON.stringify(extra));
      onToast?.('Firewall atualizado.');
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const dirty = rules && JSON.stringify(rules) !== saved;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50" role="dialog" aria-label="Firewall">
      <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full max-h-[92vh] overflow-y-auto p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2"><Shield className="w-5 h-5 text-blue-600" /> Firewall · {vps.name}</h2>
          <button type="button" aria-label="Fechar" onClick={onClose} className="p-1.5 hover:bg-gray-100 rounded-lg"><X className="w-5 h-5" /></button>
        </div>

        <p className="text-xs text-gray-600 mb-4">
          Abra só as portas de que precisa. A alteração vale na hora, sem reiniciar. Abrir uma porta não inicia nenhum serviço:
          o programa precisa estar a correr na VPS e a escutar nessa porta.
        </p>

        {!rules && !error && <div className="py-8 text-center"><Loader2 className="w-6 h-6 animate-spin mx-auto text-blue-500" /></div>}

        {rules && (
          <div className="space-y-4">
            <ul className="space-y-2" aria-label="Portas abertas">
              <li className="flex items-center justify-between bg-gray-50 border rounded-lg px-3 py-2 text-sm">
                <span className="font-mono">22 / tcp <span className="text-gray-500 font-sans">· SSH</span></span>
                <span className="text-xs text-gray-500 flex items-center gap-1"><Lock className="w-3 h-3" /> sempre aberta</span>
              </li>
              {rules.map((r, i) => (
                <li key={`${r.protocol}-${r.fromPort}-${r.toPort}`} className="flex items-center justify-between bg-white border rounded-lg px-3 py-2 text-sm">
                  <span className="font-mono">{label(r)} / {r.protocol}</span>
                  <button type="button" aria-label={`Remover porta ${label(r)}`} onClick={() => setRules(rules.filter((_, j) => j !== i))} className="p-1 text-red-600 hover:bg-red-50 rounded">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </li>
              ))}
            </ul>

            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <button key={p.port} type="button" onClick={() => add({ fromPort: p.port, toPort: p.port, protocol: 'tcp' })} className="text-xs px-2.5 py-1.5 border rounded-lg hover:bg-gray-50">
                  + {p.label}
                </button>
              ))}
            </div>

            <div className="flex gap-2">
              <input
                type="number"
                min={1}
                max={65535}
                aria-label="Porta"
                placeholder="Porta"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addTyped(); }}
                className="flex-1 px-3 py-2 border-2 border-gray-300 rounded-lg text-sm focus:outline-none focus:border-blue-500"
              />
              <select aria-label="Protocolo" value={protocol} onChange={(e) => setProtocol(e.target.value)} className="px-2 border-2 border-gray-300 rounded-lg text-sm">
                <option value="tcp">tcp</option>
                <option value="udp">udp</option>
              </select>
              <button type="button" onClick={addTyped} disabled={!port} className="px-3 py-2 bg-gray-900 text-white rounded-lg text-sm flex items-center gap-1 disabled:opacity-50">
                <Plus className="w-4 h-4" /> Adicionar
              </button>
            </div>
            <p className="text-[11px] text-gray-500">A porta 25 (e-mail/SMTP) nunca pode ser aberta.</p>
          </div>
        )}

        {error && <p role="alert" className="mt-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3 flex items-start gap-2"><AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />{error}</p>}

        {rules && (
          <div className="mt-5 flex gap-2">
            <button type="button" onClick={onClose} className="flex-1 px-4 py-2.5 border rounded-xl text-sm font-medium text-gray-700 hover:bg-gray-50">Fechar</button>
            <button type="button" onClick={save} disabled={!dirty || saving} className="flex-1 px-4 py-2.5 bg-blue-600 text-white rounded-xl text-sm font-semibold hover:bg-blue-700 disabled:opacity-50 flex items-center justify-center gap-2">
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : !dirty && saved ? <CheckCircle2 className="w-4 h-4" /> : null}
              Guardar alterações
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
