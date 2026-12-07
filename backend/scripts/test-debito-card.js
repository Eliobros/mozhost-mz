// Teste manual: cria uma cobrança Visa/Mastercard na Debito Pay e mostra a resposta.
// Uso (na pasta backend):
//   DEBITOPAY_API_KEY=sk_sandbox_xxx DEBITOPAY_MERCHANT_ID=... DEBITOPAY_WALLET_CARD=... \
//     node scripts/test-debito-card.js [valor]
// Ou coloque as variáveis no .env e rode: node scripts/test-debito-card.js
// Valor mínimo do cartão: 50 MZN. Com uma chave sk_live_ a cobrança é REAL.
require('dotenv').config();
const axios = require('axios');

const API_BASE = process.env.DEBITOPAY_API_BASE || 'https://gyqoaningqhurhvdugne.supabase.co/functions/v1';
const { DEBITOPAY_API_KEY: apiKey, DEBITOPAY_MERCHANT_ID: merchantId } = process.env;
const walletCode = process.env.DEBITOPAY_WALLET_CARD || process.env.DEBITOPAY_WALLET_CODE;
const amount = Number(process.argv[2] || 50);

if (!apiKey || !merchantId || !walletCode) {
  console.error('Faltam DEBITOPAY_API_KEY, DEBITOPAY_MERCHANT_ID ou DEBITOPAY_WALLET_CARD.');
  process.exit(1);
}
console.log(`Modo da chave: ${apiKey.startsWith('sk_live_') ? 'LIVE (cobrança real)' : 'sandbox/teste'} | valor: ${amount} MZN`);

(async () => {
  try {
    const res = await axios.post(
      `${API_BASE}/payment-orchestrator`,
      {
        action: 'process',
        payment_method: 'visa_mastercard',
        merchant_id: merchantId,
        wallet_code: walletCode,
        amount,
        currency: 'MZN',
        source: 'gateway',
        source_id: `TESTE${Date.now()}`,
        customer_name: 'Teste MozHost',
        customer_email: 'teste@mozhost.shop',
        return_url: 'https://mozhost.shop/billing?status=test'
      },
      {
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        timeout: 30000,
        validateStatus: () => true // mostra também as respostas de erro
      }
    );
    console.log('HTTP', res.status);
    console.log(JSON.stringify(res.data, null, 2));
    if (res.data?.checkout_url) console.log('\nAbra o checkout_url no navegador para ver a tela de cartão.');
    if (res.data?.payment_id) console.log(`Consultar estado depois: payment_id = ${res.data.payment_id}`);
  } catch (e) {
    console.error('Falha de rede:', e.message);
  }
})();
