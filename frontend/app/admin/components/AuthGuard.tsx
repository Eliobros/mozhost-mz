'use client';
import React, { useState } from 'react';
import { API_ROOT } from '../utils/api';

interface AuthGuardProps {
  /** Recebe a SESSÃO do admin (vale 2 h). As telas a usam no lugar da antiga senha. */
  onAuthenticate: (token: string, expiresInSeconds?: number) => void;
}

type Step = 'password' | 'code';

/** Login do admin em dois passos: senha e, se o 2FA estiver ativo, o código do Authenticator. */
interface LoginResponse {
  token?: string;
  expiresIn?: number;
  error?: string;
  twoFactorRequired?: boolean;
  challenge?: string;
  mfa?: boolean;
  expired?: boolean;
  warning?: string;
}

export const AuthGuard: React.FC<AuthGuardProps> = ({ onAuthenticate }) => {
  const [step, setStep] = useState<Step>('password');
  const [pwd, setPwd] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState('');
  const [erro, setErro] = useState('');
  const [aviso, setAviso] = useState('');
  const [loading, setLoading] = useState(false);

  const post = async (path: string, body: object) => {
    const res = await fetch(`${API_ROOT}/api/admin/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    let data: LoginResponse = {};
    try { data = (await res.json()) || {}; } catch { /* sem corpo */ }
    return { res, data };
  };

  const backToPassword = (message: string) => {
    setStep('password');
    setCode('');
    setChallenge('');
    setPwd('');
    setErro(message);
  };

  const submitPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pwd) return;
    setLoading(true);
    setErro('');
    try {
      const { res, data } = await post('login', { password: pwd });
      if (!res.ok) throw new Error(data?.error || 'Senha inválida');
      if (data.twoFactorRequired) {
        setChallenge(data.challenge || "");
        setStep('code');
        setPwd('');
      } else {
        // 2FA ainda não configurado no servidor: entra só com a senha, mostrando o aviso.
        if (data.warning) setAviso(data.warning);
        onAuthenticate(data.token || "", data.expiresIn);
      }
    } catch (err) {
      setErro((err instanceof Error ? err.message : "") || 'Senha inválida');
    } finally {
      setLoading(false);
    }
  };

  const submitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = code.replace(/\s+/g, '');
    if (clean.length !== 6) return;
    setLoading(true);
    setErro('');
    try {
      const { res, data } = await post('login/2fa', { challenge, code: clean });
      if (!res.ok) {
        if (data?.expired) return backToPassword(data.error || 'A confirmação expirou. Entre de novo.');
        throw new Error(data?.error || 'Código inválido');
      }
      onAuthenticate(data.token || "", data.expiresIn);
    } catch (err) {
      setErro((err instanceof Error ? err.message : "") || 'Código inválido');
      setCode('');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex items-center justify-center min-h-screen bg-gray-100">
      <div className="bg-white p-8 rounded-lg shadow-lg w-96">
        <h2 className="text-2xl font-bold mb-6 text-center">🔐 Admin MozHost</h2>

        {step === 'password' && (
          <form onSubmit={submitPassword}>
            <input
              type="password"
              aria-label="Senha do administrador"
              placeholder="Senha do administrador"
              className="w-full p-3 border rounded mb-4 focus:outline-none focus:ring-2 focus:ring-blue-500"
              value={pwd}
              onChange={(e) => setPwd(e.target.value)}
              autoFocus
              disabled={loading}
              autoComplete="current-password"
            />
            {erro && <p role="alert" className="text-red-600 text-sm mb-4">{erro}</p>}
            {aviso && <p role="status" className="text-amber-700 text-sm mb-4">{aviso}</p>}
            <button
              type="submit"
              disabled={loading || !pwd}
              className="w-full bg-blue-600 text-white p-3 rounded hover:bg-blue-700 transition font-semibold disabled:opacity-50"
            >
              {loading ? 'A verificar...' : 'Continuar'}
            </button>
          </form>
        )}

        {step === 'code' && (
          <form onSubmit={submitCode}>
            <p className="text-sm text-gray-600 mb-4">
              Abra o app <strong>Authenticator</strong> e digite o código de 6 dígitos da conta <strong>MozHost admin</strong>.
            </p>
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9 ]*"
              maxLength={7}
              aria-label="Código do Authenticator"
              placeholder="000000"
              className="w-full p-3 border rounded mb-4 text-center text-2xl tracking-[0.4em] font-mono focus:outline-none focus:ring-2 focus:ring-blue-500"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/[^\d ]/g, ''))}
              autoFocus
              disabled={loading}
              autoComplete="one-time-code"
            />
            {erro && <p role="alert" className="text-red-600 text-sm mb-4">{erro}</p>}
            <button
              type="submit"
              disabled={loading || code.replace(/\s+/g, '').length !== 6}
              className="w-full bg-blue-600 text-white p-3 rounded hover:bg-blue-700 transition font-semibold disabled:opacity-50"
            >
              {loading ? 'A verificar...' : 'Entrar'}
            </button>
            <button
              type="button"
              onClick={() => backToPassword('')}
              disabled={loading}
              className="w-full mt-3 text-sm text-gray-500 hover:text-gray-700"
            >
              Voltar
            </button>
          </form>
        )}
      </div>
    </div>
  );
};
