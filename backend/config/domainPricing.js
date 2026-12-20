// config/domainPricing.js
// Preço em MT de um domínio. O custo na Dynadot é em USD; o gateway (SkyWallet e
// Debito Pay) retém 8% em TODOS os métodos (M-Pesa 3% + SkyWallet 5%; e-Mola e cartão 8%).
// Para o valor líquido cobrir o custo, o preço é "grossed-up": usd * câmbio / (1 - 8%).
const GATEWAY_FEE_RATE = 0.08;
const DEFAULT_USD_TO_MT = 64;

function usdToMt() {
  const rate = parseFloat(process.env.USD_TO_MT_RATE);
  return rate > 0 ? rate : DEFAULT_USD_TO_MT;
}

/** Valor a cobrar em MT (inteiro, arredondado para cima) para cobrir `usd` já descontada a taxa. */
function grossMt(usd) {
  const cost = Number(usd);
  if (!Number.isFinite(cost) || cost <= 0) throw new Error('Preço USD inválido');
  return Math.ceil((cost * usdToMt()) / (1 - GATEWAY_FEE_RATE) - 1e-9);
}

module.exports = { GATEWAY_FEE_RATE, DEFAULT_USD_TO_MT, usdToMt, grossMt };
