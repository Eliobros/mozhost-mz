#!/usr/bin/env node
// Configura o 2FA (app Authenticator) do painel /admin.
//
//   node scripts/admin-2fa-setup.js              gera um segredo novo e mostra QR + chave
//   node scripts/admin-2fa-setup.js --verify 123456   confere um código contra ADMIN_TOTP_SECRET do .env
//
// O script NÃO altera o .env: você cola a linha ADMIN_TOTP_SECRET=... e reinicia o backend.
// Se perder o celular: no servidor, gere outro segredo com este script e troque a linha no .env.
const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '..', '.env') }); } catch (_e) { /* dotenv opcional */ }
const security = require('../utils/adminSecurity');

const args = process.argv.slice(2);

if (args[0] === '--verify') {
  const code = args[1];
  if (!process.env.ADMIN_TOTP_SECRET) {
    console.error('❌ ADMIN_TOTP_SECRET não está definido no backend/.env.');
    process.exit(1);
  }
  if (security.totpState() !== 'on') {
    console.error('❌ ADMIN_TOTP_SECRET está inválido (precisa ser base32 com 16+ caracteres).');
    process.exit(1);
  }
  const ok = security.matchTotp(security.rawTotpSecret(), code) !== null;
  console.log(ok ? '✅ Código correto: o Authenticator está configurado certo.' : '❌ Código incorreto (ou o relógio do celular/servidor está desajustado).');
  process.exit(ok ? 0 : 1);
}

const secret = security.generateSecret();
const uri = security.otpauthUri(secret, { issuer: 'MozHost', account: 'admin' });
const bar = '═'.repeat(64);

console.log(`\n${bar}\n  2FA do admin MozHost — configuração\n${bar}\n`);

console.log('1) No app Authenticator, adicione uma conta:');
console.log('   • No MESMO celular: escolha "Inserir chave de configuração" e cole a chave abaixo;');
console.log('   • Em outro celular: escaneie o QR Code.\n');

try {
  require('qrcode-terminal').generate(uri, { small: true }, (qr) => console.log(qr));
} catch (_e) {
  console.log('   (qrcode-terminal não está instalado: use a chave abaixo)\n');
}

console.log('2) Dados da conta no app:');
console.log('   Nome da conta : MozHost admin');
console.log('   Tipo          : baseada em tempo (TOTP)\n');

console.log('3) Chave (texto puro, sem espaços):\n');
console.log(`   ${secret}\n`);

console.log('4) Linha para o backend/.env:\n');
console.log(`   ADMIN_TOTP_SECRET=${secret}\n`);

console.log('5) Depois: reinicie o backend e confira com um código do app:');
console.log('   node scripts/admin-2fa-setup.js --verify 123456\n');

console.log(`${bar}`);
console.log('  ⚠ Esta tela mostra o segredo. Não cole em chat, e-mail ou print.');
console.log('  ⚠ Rode `clear` no terminal depois de copiar a chave.');
console.log('  ⚠ Guarde uma cópia do segredo num lugar seguro (gerenciador de senhas).');
console.log(`${bar}\n`);
