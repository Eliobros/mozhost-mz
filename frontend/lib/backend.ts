/**
 * Única fonte da URL do backend no frontend.
 * Para testar localmente, mude só o .env:
 *   NEXT_PUBLIC_API_URL=http://localhost:3001
 * Em produção:
 *   NEXT_PUBLIC_API_URL=https://api.mozhost.shop
 */

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL || "https://api.mozhost.shop";

/** Constrói a URL http(s) para um path da API. Ex: apiUrl("/api/containers") */
export function apiUrl(path: string): string {
  return `${API_URL}${path}`;
}

/**
 * Constrói a URL ws(s) para sockets/terminal/logs/qrcode.
 * Deriva do mesmo env, trocando http->ws e https->wss.
 */
export function wsUrl(path: string): string {
  const base = API_URL.replace(/^http/, "ws");
  return `${base}${path}`;
}
