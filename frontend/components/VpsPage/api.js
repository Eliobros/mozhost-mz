// Chamadas à API de VPS (/api/vps) e utilitários de formatação da tela.
export const API = (process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop');

const token = () => (typeof window !== 'undefined' ? localStorage.getItem('mozhost_token') : '');

// Step-up 2FA do admin (token de 15 min, só em memória).
let stepUp = { token: '', exp: 0 };
let stepUpRequester = null;
/** O painel admin registra uma função que pede o código ao usuário e chama submitStepUp. */
export const setStepUpRequester = (fn) => { stepUpRequester = fn; };
export const clearStepUp = () => { stepUp = { token: '', exp: 0 }; };
/** Troca o código de 6 dígitos do Authenticator por um token de step-up. */
export async function submitStepUp(code) {
  const data = await rawRequest('/admin/2fa', { method: 'POST', body: { code } });
  stepUp = { token: data.token, exp: Date.now() + (data.expiresIn || 900) * 1000 - 5000 };
}
async function rawRequest(path, { method = 'GET', body } = {}) {
  const headers = { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' };
  if (stepUp.token && Date.now() < stepUp.exp) headers['X-Admin-2FA'] = stepUp.token;
  const res = await fetch(`${API}/api/vps${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch { /* sem corpo */ }
  if (!res.ok) {
    const error = new Error(data?.error || 'Não foi possível concluir o pedido. Tente novamente.');
    error.status = res.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}
/** Chama /api/vps<path>. Em erro lança Error com .status, .code e a mensagem do servidor. */
export async function api(path, opts = {}) {
  try {
    return await rawRequest(path, opts);
  } catch (e) {
    if (e.code === 'ADMIN_2FA_REQUIRED' && stepUpRequester) {
      clearStepUp();
      await stepUpRequester(); // lança se o usuário cancelar
      return rawRequest(path, opts);
    }
    throw e;
  }
}
/**
 * Baixa a chave .pem (UMA vez). Devolve o nome do arquivo.
 * O servidor só apaga a chave quando o download termina; se falhar aqui, pode tentar de novo.
 */
export async function downloadKey(paymentId) {
  const res = await fetch(`${API}/api/vps/payments/${paymentId}/key`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token()}` }
  });
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* sem corpo */ }
    const error = new Error(data?.error || 'Não foi possível baixar a chave.');
    error.status = res.status;
    throw error;
  }
  const disposition = res.headers.get('content-disposition') || '';
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  const filename = match ? match[1] : `mozhost-vps-${paymentId}.pem`;
  const blob = await res.blob();
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.URL.revokeObjectURL(url);
  return filename;
}

// ===== Formatação =====
export const fmtMt = (n) => `${Number(n).toLocaleString('pt-PT')} MT`;

export const fmtDate = (d) =>
  d ? new Intl.DateTimeFormat('pt-PT', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Africa/Maputo' }).format(new Date(d)) : '—';

export const fmtDay = (d) =>
  d ? new Intl.DateTimeFormat('pt-PT', { dateStyle: 'short', timeZone: 'Africa/Maputo' }).format(new Date(d)) : '—';

// ===== Pagamento =====
export const METHODS = [
  { id: 'mpesa', name: 'M-Pesa', desc: '84 / 85' },
  { id: 'emola', name: 'e-Mola', desc: '86 / 87' },
  { id: 'visa_mastercard', name: 'Cartão', desc: 'Visa / Mastercard' }
];

export const needsPhone = (method) => method === 'mpesa' || method === 'emola';

/** Devolve '' se o número é válido para o método, ou a mensagem de erro. */
export function validatePhone(method, digits) {
  if (!needsPhone(method)) return '';
  if (!digits) return 'Digite o número de telefone';
  if (!/^\d{9}$/.test(digits)) return 'O número deve ter 9 dígitos';
  const prefix = digits.slice(0, 2);
  if (method === 'mpesa' && !['84', '85'].includes(prefix)) return 'M-Pesa aceita apenas números 84 ou 85';
  if (method === 'emola' && !['86', '87'].includes(prefix)) return 'e-Mola aceita apenas números 86 ou 87';
  return '';
}

export function validateName(name) {
  const clean = String(name || '').trim();
  if (clean.length < 3 || clean.length > 60) return 'O nome deve ter de 3 a 60 caracteres';
  if (!/^[\p{L}\p{N} _.-]+$/u.test(clean)) return 'Use apenas letras, números, espaço, _ . -';
  return '';
}

// ===== Estado da VPS para exibir =====
/** { label, tone } onde tone ∈ green | blue | amber | red | gray */
export function statusInfo(vps) {
  if (vps.status === 'provisioning') return { label: 'A criar', tone: 'blue' };
  if (vps.status === 'failed') return { label: 'Falhou', tone: 'red' };
  if (vps.status === 'deleting') return { label: 'A apagar', tone: 'red' };
  if (vps.status === 'grace') return { label: 'Parada por vencimento', tone: 'red' };
  if (vps.blockedBySupport) return { label: 'Bloqueada pelo suporte', tone: 'red' };
  if (vps.status === 'running') {
    if (vps.liveState && vps.liveState !== 'running') return { label: 'A iniciar', tone: 'amber' };
    return { label: 'Ligada', tone: 'green' };
  }
  if (vps.status === 'stopped') {
    if (vps.liveState && ['running', 'pending'].includes(vps.liveState)) return { label: 'A parar', tone: 'amber' };
    return { label: 'Parada', tone: 'gray' };
  }
  return { label: vps.status, tone: 'gray' };
}

export const TONES = {
  green: 'bg-green-100 text-green-700',
  blue: 'bg-blue-100 text-blue-700',
  amber: 'bg-amber-100 text-amber-800',
  red: 'bg-red-100 text-red-700',
  gray: 'bg-gray-100 text-gray-700'
};

export const sshCommand = (vps) => `ssh -i mozhost-vps-${vps.id}.pem ubuntu@${vps.publicIp || '<IP>'}`;
