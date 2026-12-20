// admin/utils/api.ts
export const API_ROOT = process.env.NEXT_PUBLIC_API_URL || (process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop');
const API_BASE = `${API_ROOT}/api/admin`;

// O valor que as telas chamam de "password" é, agora, a SESSÃO do admin (2 h) obtida no login com 2FA.
// Ela vai no cabeçalho Authorization (não mais na URL, onde ficava em logs e no histórico).
export const authHeader = (token: string) => ({ Authorization: `Bearer ${token}` });

// Sessão vencida ou recusada: avisa a página para voltar à tela de login.
export const guard = (res: Response) => {
  if (res.status === 401 && typeof window !== 'undefined') window.dispatchEvent(new Event('admin-session-expired'));
  return res;
};

export const adminAPI = {
  // Stats
  async fetchStats(password: string) {
    const res = guard(await fetch(`${API_BASE}/stats`, { headers: authHeader(password) }));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao buscar estatísticas');
    return data;
  },

  // Users
  async fetchUsers(password: string, filters?: {
    search?: string;
    plan?: string;
    verified?: string;
  }) {
    const params = new URLSearchParams();
    if (filters?.search) params.set('search', filters.search);
    if (filters?.plan) params.set('plan', filters.plan);
    if (filters?.verified) params.set('verified', filters.verified);
    const query = params.toString();
    const res = guard(await fetch(`${API_BASE}/users${query ? `?${query}` : ''}`, { headers: authHeader(password) }));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao buscar usuários');
    return data.users;
  },

  // Containers
  async fetchContainers(password: string, status?: string) {
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    const res = guard(await fetch(`${API_BASE}/containers${query}`, { headers: authHeader(password) }));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao buscar containers');
    return data.containers;
  },

  // Coins
  async addCoins(formData: { username: string; amount: string; password: string }) {
    const res = await fetch(`${API_BASE}/coins/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(formData)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao adicionar coins');
    return data;
  },

  async removeCoins(formData: { username: string; amount: string; password: string }) {
    const res = await fetch(`${API_BASE}/coins/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(formData)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || data.message || 'Erro ao remover coins');
    return data;
  },

  // Update user
  async updatePlan(userId: number, plan: string, password: string) {
    const res = guard(await fetch(`${API_BASE}/users/${userId}/plan`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeader(password) },
      body: JSON.stringify({ plan })
    }));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao atualizar plano');
    return data;
  },

  // Renovar/ativar plano pago manualmente (cria billing + aplica limites + reativa conta)
  async renewPlan(userId: number, plan: string, days: number, amount: string, password: string) {
    const res = guard(await fetch(`${API_BASE}/users/${userId}/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader(password) },
      body: JSON.stringify({ plan, days, amount })
    }));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao renovar plano');
    return data;
  },

  async toggleStatus(userId: number, isActive: boolean, password: string) {
    const res = guard(await fetch(`${API_BASE}/users/${userId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeader(password) },
      body: JSON.stringify({ isActive })
    }));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erro ao atualizar status');
    return data;
  }
};
