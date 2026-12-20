// admin/hooks/useAdminAuth.ts
// "password" guarda o token de sessão (2h) emitido após senha + código 2FA.
import { useState, useEffect, useCallback } from 'react';

export const useAdminAuth = () => {
  const [password, setPassword] = useState<string>('');
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);

  const login = (token: string, expiresIn?: number) => {
    setPassword(token);
    setExpiresAt(expiresIn ? Date.now() + expiresIn * 1000 : null);
    setIsAuthenticated(true);
  };

  const logout = useCallback(() => {
    setPassword('');
    setExpiresAt(null);
    setIsAuthenticated(false);
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return;
    const onExpired = () => logout();
    window.addEventListener('admin-session-expired', onExpired);
    const timer = expiresAt
      ? setTimeout(logout, Math.max(0, expiresAt - Date.now()))
      : undefined;
    return () => {
      window.removeEventListener('admin-session-expired', onExpired);
      if (timer) clearTimeout(timer);
    };
  }, [isAuthenticated, expiresAt, logout]);

  return { password, isAuthenticated, login, logout };
};
