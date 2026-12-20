// config/vpsPlans.js
// Planos de VPS (AWS Lightsail, região eu-west-1, Ubuntu 24.04, IPv4 público incluído).
//
// Preços em MT por método de pagamento. Cálculo (revisar se o dólar subir >10%):
//   custo = preço AWS em US$ x 63,66 MT (câmbio de 07/12/2026)
//   alvo líquido = custo x 1,10 (folga cambial) x 1,35 (margem)
//   preço = alvo líquido / (1 - taxa do método), arredondado para cima de 5 em 5
//   taxas: 8% em todos os métodos (M-Pesa 3% + SkyWallet 5%; e-Mola e cartão Debito Pay 8%)
// Nano e micro sobem até garantir >= 150 MT de lucro no pior caso (dólar +10% e 33 dias de custo).
// Planos _ipv6 (sem IPv4 público) e do xlarge para cima não são vendidos.
const PLAN_DEFAULTS = {
  blueprintId: 'ubuntu_24_04',
  region: 'eu-west-1',
  availabilityZone: 'eu-west-1a'
};

const VPS_PLANS = [
  {
    id: 'nano', bundleId: 'nano_3_0', name: 'VPS Nano',
    vcpu: 2, ramGb: 0.5, diskGb: 20, transferGb: 1024, awsUsd: 5,
    price_by_method: { mpesa: 585, emola: 585, visa_mastercard: 585 }
  },
  {
    id: 'micro', bundleId: 'micro_3_0', name: 'VPS Micro',
    vcpu: 2, ramGb: 1, diskGb: 40, transferGb: 2048, awsUsd: 7,
    price_by_method: { mpesa: 750, emola: 750, visa_mastercard: 750 }
  },
  {
    id: 'small', bundleId: 'small_3_0', name: 'VPS Small',
    vcpu: 2, ramGb: 2, diskGb: 60, transferGb: 3072, awsUsd: 12,
    price_by_method: { mpesa: 1235, emola: 1235, visa_mastercard: 1235 }
  },
  {
    id: 'medium', bundleId: 'medium_3_0', name: 'VPS Medium',
    vcpu: 2, ramGb: 4, diskGb: 80, transferGb: 4096, awsUsd: 24,
    price_by_method: { mpesa: 2470, emola: 2470, visa_mastercard: 2470 }
  },
  {
    id: 'large', bundleId: 'large_3_0', name: 'VPS Large',
    vcpu: 2, ramGb: 8, diskGb: 160, transferGb: 5120, awsUsd: 44,
    price_by_method: { mpesa: 4525, emola: 4525, visa_mastercard: 4525 }
  }
];

// Regras de negócio
const VPS_RULES = {
  periodDays: 30,           // validade de cada compra/renovação
  graceDays: 3,             // VPS parada antes de ser apagada
  deleteWarningHours: 24,   // aviso (e-mail + WhatsApp) antes de apagar
  maxPerUser: 2             // limite por cliente
};

function getPlan(planId) {
  return VPS_PLANS.find((p) => p.id === planId) || null;
}

module.exports = { VPS_PLANS, VPS_RULES, PLAN_DEFAULTS, getPlan };
