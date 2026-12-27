import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { api, setToken, removeToken, getToken } from '@/services/api';
import AsyncStorage from '@react-native-async-storage/async-storage';

type User = {
  id: number;
  username: string;
  email: string;
  plan: string;
  maxContainers: number;
  coins: number;
  emailVerified: boolean;
  whatsappVerified: boolean;
  smsVerified: boolean;
  preferredVerificationMethod: string;
  phone?: string;
  countryCode?: string;
  maxRamMb?: number;
  maxStorageMb?: number;
};

type AccountStatus = {
  suspended: boolean;
  suspension_reason?: string | null;
  suspended_at?: string | null;
  plan?: string;
};

type AuthContextType = {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  accountStatus: AccountStatus | null;
  refreshAccountStatus: () => Promise<void>;
  /** Sessão salva mas à espera do código 2FA (ao reabrir o app). */
  totpLocked: boolean;
  login: (loginStr: string, password: string) => Promise<{ needsVerification?: boolean; method?: string; needsTotp?: boolean }>;
  /** Passo 2 do login: código do Authenticator após a senha. */
  completeTotpLogin: (code: string) => Promise<any>;
  /** Desbloqueia a sessão salva com o código 2FA. */
  verifyTotpUnlock: (code: string) => Promise<void>;
  /** Se o 2FA estiver activo, bloqueia o ecrã actual (usado após login OAuth). */
  lockIfTotpEnabled: () => Promise<void>;
  register: (data: any) => Promise<{ needsVerification?: boolean; method?: string; incompleteRegistration?: boolean }>;
  verifyCode: (code: string, method: string) => Promise<any>;
  resendCode: (method: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  /** Define o usuário no contexto (usado no fluxo OAuth, onde os dados já vieram da API) */
  setAuthUser: (user: User) => void;
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [accountStatus, setAccountStatus] = useState<AccountStatus | null>(null);
  const [totpLocked, setTotpLocked] = useState(false);
  const [pendingChallenge, setPendingChallenge] = useState<string | null>(null);

  useEffect(() => {
    checkAuth();
  }, []);

  const checkAuth = async () => {
    try {
      const token = await getToken();
      if (!token) {
        setIsLoading(false);
        return;
      }

      const data = await api.verifyToken();
      setUser(data.user);
      // Sessão salva + 2FA activo → o app abre na página do código, mesmo com login guardado.
      await lockIfTotpEnabled();
      await refreshAccountStatus().catch(() => {});
    } catch {
      await removeToken();
      await AsyncStorage.removeItem('mozhost_user');
    } finally {
      setIsLoading(false);
    }
  };

  const lockIfTotpEnabled = async () => {
    try {
      const status = await api.get('/auth/2fa/status');
      if (status.enabled) setTotpLocked(true);
    } catch {
      // Sem rede/estado: não bloqueia (o gate volta a ser avaliado no próximo arranque).
    }
  };

  const verifyTotpUnlock = async (code: string) => {
    await api.post('/auth/2fa/verify', { code });
    setTotpLocked(false);
  };

  // Busca o status da conta (suspensa por trial expirado / plano sem renovação)
  const refreshAccountStatus = async () => {
    try {
      const data = await api.getAccountStatus();
      const current = data?.current;
      setAccountStatus({
        suspended: !!current?.suspended,
        suspension_reason: current?.suspension_reason || null,
        suspended_at: current?.suspended_at || null,
        plan: current?.plan,
      });
    } catch {
      setAccountStatus({ suspended: false });
    }
  };

  const login = async (loginStr: string, password: string) => {
    const data = await api.login(loginStr, password);
    // 2FA activo: a senha passou, falta o código do Authenticator (passo 2 na tela de login).
    if (data.twoFactorRequired) {
      setPendingChallenge(data.challenge || null);
      return { needsTotp: true };
    }
    await setToken(data.token);
    await AsyncStorage.setItem('mozhost_user', JSON.stringify(data.user));
    setUser(data.user);
    await refreshAccountStatus().catch(() => {});
    return {};
  };

  const completeTotpLogin = async (code: string) => {
    if (!pendingChallenge) {
      throw { error: 'A confirmação expirou. Entre de novo com a senha.' };
    }
    const data = await api.loginTotp(pendingChallenge, code);
    setPendingChallenge(null);
    await setToken(data.token);
    await AsyncStorage.setItem('mozhost_user', JSON.stringify(data.user));
    setUser(data.user);
    await refreshAccountStatus().catch(() => {});
    return data;
  };

  const register = async (userData: any) => {
    const data = await api.register(userData);
    await setToken(data.token);
    await AsyncStorage.setItem('mozhost_user', JSON.stringify(data.user));

    // Cadastro começado mas não concluído: o backend devolve redirect=verify
    // e um novo código já foi enviado por email → retomar na tela de verificação.
    if (data.redirect === 'verify') {
      setUser(data.user);
      return { needsVerification: true, method: 'email', incompleteRegistration: !!data.incompleteRegistration };
    }

    const u = data.user;
    // WhatsApp/SMS indisponíveis: a verificação é sempre por email.
    const needsVerification = u.emailVerified === false;

    if (needsVerification) {
      setUser(u);
      return { needsVerification: true, method: 'email' };
    }

    setUser(u);
    return {};
  };

  const verifyCode = async (code: string, method: string) => {
    // WhatsApp/SMS indisponíveis: verificação sempre por email.
    const effectiveMethod = method === 'whatsapp' || method === 'sms' ? 'email' : method;
    const data = await api.verifyCode(code, effectiveMethod);
    await refreshUser();
    return data;
  };

  const resendCode = async (method: string) => {
    // O backend também faz fallback, mas enviamos 'email' direto para
    // evitar erros de validação quando a conta não tem telefone registado.
    const effectiveMethod = method === 'whatsapp' || method === 'sms' ? 'email' : method;
    return api.resendCode(effectiveMethod);
  };

  const logout = async () => {
    await removeToken();
    await AsyncStorage.removeItem('mozhost_user');
    setUser(null);
    setTotpLocked(false);
    setPendingChallenge(null);
  };

  const refreshUser = async () => {
    try {
      const data = await api.verifyToken();
      setUser(data.user);
      await AsyncStorage.setItem('mozhost_user', JSON.stringify(data.user));
    } catch {
      // ignore
    }
  };

  // Sincroniza o estado com um usuário que já veio da API (sem nova chamada de rede),
  // para que isAuthenticated fique true e o guard de rota deixe o usuário entrar.
  const setAuthUser = (user: User) => {
    setUser(user);
    AsyncStorage.setItem('mozhost_user', JSON.stringify(user)).catch(() => {});
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        isAuthenticated: !!user,
        isLoading,
        accountStatus,
        refreshAccountStatus,
        totpLocked,
        login,
        completeTotpLogin,
        verifyTotpUnlock,
        lockIfTotpEnabled,
        register,
        verifyCode,
        resendCode,
        logout,
        refreshUser,
        setAuthUser,
      }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
