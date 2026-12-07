// services/lightsailService.js
// Camada fina sobre o AWS Lightsail (região eu-west-1) para a venda de VPS.
//
// Regras que este módulo garante:
//   - Toda instância e par de chaves criados levam as tags mozhost=true, vps_id e
//     user_id, para achar recursos órfãos.
//   - Limite de instâncias (GLOBAL_INSTANCE_LIMIT) e cota de IPs estáticos, contados
//     SEMPRE por região AWS: a API do Lightsail só lista os recursos da região do
//     cliente (eu-west-1) e cada região tem a sua própria cota. Nada é somado entre
//     regiões. Vale além do limite por cliente que é aplicado nas rotas.
//   - Toda VPS recebe um IP ESTÁTICO anexado na criação (grátis enquanto anexado): o
//     IP não muda ao parar/iniciar. É liberado quando a VPS é apagada.
//   - Firewall: só SSH (22) por padrão, mais as portas pedidas pelo cliente. A
//     porta 25 nunca é aberta.
//   - Só mexe em instâncias cujo nome começa por "mozhost-vps-" (nunca em outras
//     instâncias da conta).
//   - A chave privada (.pem) é devolvida UMA vez por provision() e nunca é logada
//     nem guardada aqui.
//
// Credenciais: cadeia padrão da AWS (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY no
// .env do backend), do usuário IAM com permissão só de Lightsail.
const crypto = require('crypto');
const {
  LightsailClient,
  CreateKeyPairCommand,
  CreateInstancesCommand,
  GetInstanceCommand,
  GetInstancesCommand,
  GetInstancePortStatesCommand,
  StartInstanceCommand,
  StopInstanceCommand,
  RebootInstanceCommand,
  DeleteInstanceCommand,
  DeleteKeyPairCommand,
  GetKeyPairsCommand,
  GetBundlesCommand,
  PutInstancePublicPortsCommand,
  AllocateStaticIpCommand,
  AttachStaticIpCommand,
  ReleaseStaticIpCommand,
  GetStaticIpCommand,
  GetStaticIpsCommand
} = require('@aws-sdk/client-lightsail');
const { VPS_PLANS, PLAN_DEFAULTS, getPlan } = require('../config/vpsPlans');

// ===== Constantes de segurança =====
// Limite global no código. A variável VPS_GLOBAL_LIMIT só pode DIMINUIR este valor.
const GLOBAL_INSTANCE_LIMIT_MAX = 15;
const REGION = PLAN_DEFAULTS.region; // todas as contagens e cotas são desta região
const NAME_PREFIX = 'mozhost-vps-';
const KEY_PREFIX = 'mozhost-key-';
const STATIC_IP_PREFIX = 'mozhost-ip-';
// Cota padrão de IPs estáticos POR REGIÃO na Lightsail (confirme em Service Quotas e, se
// pedir aumento à AWS para esta região, informe o novo valor em VPS_STATIC_IP_QUOTA).
const STATIC_IP_QUOTA_DEFAULT = 5;
const BLOCKED_PORTS = [25]; // SMTP: nunca abrir
const MAX_EXTRA_PORTS = 20;
const SSH_PORT = 22;

class VpsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VpsError';
    this.code = code;
  }
}

function getGlobalLimit() {
  const fromEnv = parseInt(process.env.VPS_GLOBAL_LIMIT, 10);
  if (Number.isInteger(fromEnv) && fromEnv > 0) {
    return Math.min(GLOBAL_INSTANCE_LIMIT_MAX, fromEnv);
  }
  return GLOBAL_INSTANCE_LIMIT_MAX;
}

// Cota de IPs estáticos usada pelo código. Nunca passa do limite global de instâncias.
function getStaticIpQuota() {
  const fromEnv = parseInt(process.env.VPS_STATIC_IP_QUOTA, 10);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return Math.min(GLOBAL_INSTANCE_LIMIT_MAX, fromEnv);
  return STATIC_IP_QUOTA_DEFAULT;
}

// ===== Cliente AWS =====
let client = null;
function getClient() {
  if (!client) {
    client = new LightsailClient({ region: REGION, maxAttempts: 5 });
  }
  return client;
}
// Só para testes: injeta um cliente falso.
function _setClient(fake) {
  client = fake;
}
const send = (command) => getClient().send(command);

// Região em que o cliente opera (as contagens de instâncias e IPs estáticos são desta região).
async function getClientRegion() {
  return getClient().config.region();
}

function isNotFound(error) {
  return error && (error.name === 'NotFoundException' || /does not exist|not found/i.test(error.message || ''));
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ===== Nomes e tags =====
function randomSuffix() {
  return crypto.randomBytes(4).toString('hex'); // 8 caracteres
}

function buildNames(vpsId) {
  if (!Number.isInteger(vpsId) || vpsId < 0) {
    throw new VpsError('INVALID_INPUT', 'vpsId inválido');
  }
  const suffix = randomSuffix();
  return { awsName: `${NAME_PREFIX}${vpsId}-${suffix}`, keyPairName: `${KEY_PREFIX}${vpsId}-${suffix}` };
}

function buildTags(vpsId, userId, extraTags = {}) {
  const tags = [
    { key: 'mozhost', value: 'true' },
    { key: 'vps_id', value: String(vpsId) },
    { key: 'user_id', value: String(userId) }
  ];
  for (const [key, value] of Object.entries(extraTags)) {
    tags.push({ key: String(key), value: String(value) });
  }
  return tags;
}

function tagsToObject(tags = []) {
  return Object.fromEntries(tags.map((t) => [t.key, t.value]));
}

// O IP estático tem nome derivado da instância: mozhost-vps-7-ab12 -> mozhost-ip-7-ab12.
function staticIpNameFor(awsName) {
  assertManagedName(awsName);
  return STATIC_IP_PREFIX + awsName.slice(NAME_PREFIX.length);
}

// Nunca agir sobre instâncias que não sejam da MozHost.
function assertManagedName(awsName) {
  if (typeof awsName !== 'string' || !awsName.startsWith(NAME_PREFIX)) {
    throw new VpsError('NOT_MANAGED', `Instância "${awsName}" não é gerida pela MozHost`);
  }
}

// ===== Firewall =====
/**
 * Valida as portas pedidas pelo cliente e monta a lista final (SSH sempre incluído).
 * Aceita { port } ou { fromPort, toPort }, protocolo tcp|udp. A porta 25 (ou
 * qualquer intervalo que a inclua) é recusada.
 */
function buildPortInfos(extraPorts = []) {
  if (!Array.isArray(extraPorts)) {
    throw new VpsError('INVALID_PORT', 'Lista de portas inválida');
  }
  if (extraPorts.length > MAX_EXTRA_PORTS) {
    throw new VpsError('INVALID_PORT', `No máximo ${MAX_EXTRA_PORTS} regras de porta`);
  }
  const wanted = [{ fromPort: SSH_PORT, toPort: SSH_PORT, protocol: 'tcp' }];
  for (const item of extraPorts) {
    const protocol = String(item?.protocol || 'tcp').toLowerCase();
    const fromPort = Number(item?.fromPort ?? item?.port);
    const toPort = Number(item?.toPort ?? item?.port);
    if (!['tcp', 'udp'].includes(protocol)) {
      throw new VpsError('INVALID_PORT', 'Protocolo deve ser tcp ou udp');
    }
    if (![fromPort, toPort].every((n) => Number.isInteger(n) && n >= 1 && n <= 65535) || fromPort > toPort) {
      throw new VpsError('INVALID_PORT', 'Porta inválida');
    }
    if (BLOCKED_PORTS.some((blocked) => fromPort <= blocked && blocked <= toPort)) {
      throw new VpsError('INVALID_PORT', `A porta ${BLOCKED_PORTS.join(', ')} (e-mail/SMTP) não pode ser aberta`);
    }
    wanted.push({ fromPort, toPort, protocol });
  }
  // Remove duplicados
  const seen = new Set();
  const unique = wanted.filter((p) => {
    const key = `${p.protocol}:${p.fromPort}-${p.toPort}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.map((p) => ({ ...p, cidrs: ['0.0.0.0/0'], ipv6Cidrs: ['::/0'] }));
}

/** Define o firewall (substitui todas as regras). SSH + portas pedidas; nunca a 25. */
async function setFirewall(awsName, extraPorts = []) {
  assertManagedName(awsName);
  const portInfos = buildPortInfos(extraPorts);
  await send(new PutInstancePublicPortsCommand({ instanceName: awsName, portInfos }));
  return portInfos.map(({ fromPort, toPort, protocol }) => ({ fromPort, toPort, protocol }));
}

/** Portas abertas no momento (para auditoria/admin). */
async function getOpenPorts(awsName) {
  assertManagedName(awsName);
  const res = await send(new GetInstancePortStatesCommand({ instanceName: awsName }));
  return (res.portStates || [])
    .filter((p) => p.state === 'open')
    .map((p) => ({ fromPort: p.fromPort, toPort: p.toPort, protocol: p.protocol }));
}

// ===== Consultas =====
async function listAllInstances() {
  const instances = [];
  let pageToken;
  do {
    const res = await send(new GetInstancesCommand(pageToken ? { pageToken } : {}));
    instances.push(...(res.instances || []));
    pageToken = res.nextPageToken;
  } while (pageToken);
  return instances;
}

async function listAllStaticIps() {
  const ips = [];
  let pageToken;
  do {
    const res = await send(new GetStaticIpsCommand(pageToken ? { pageToken } : {}));
    ips.push(...(res.staticIps || []));
    pageToken = res.nextPageToken;
  } while (pageToken);
  return ips;
}

async function listAllKeyPairs() {
  const keyPairs = [];
  let pageToken;
  do {
    const res = await send(new GetKeyPairsCommand(pageToken ? { pageToken } : {}));
    keyPairs.push(...(res.keyPairs || []));
    pageToken = res.nextPageToken;
  } while (pageToken);
  return keyPairs;
}

/** Estado resumido de uma instância, ou null se não existir. */
async function getInstance(awsName) {
  assertManagedName(awsName);
  try {
    const res = await send(new GetInstanceCommand({ instanceName: awsName }));
    const i = res.instance;
    return {
      name: i.name,
      state: i.state?.name,
      publicIp: i.publicIpAddress || null,
      bundleId: i.bundleId,
      createdAt: i.createdAt,
      tags: tagsToObject(i.tags)
    };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

async function waitForState(awsName, wantedState, { timeoutMs = 5 * 60 * 1000, intervalMs = 5000, needIp = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await getInstance(awsName);
    if (!info) throw new VpsError('NOT_FOUND', `Instância ${awsName} não existe`);
    if (info.state === wantedState && (!needIp || info.publicIp)) return info;
    await sleep(intervalMs);
  }
  throw new VpsError('AWS_TIMEOUT', `Instância ${awsName} não ficou "${wantedState}" a tempo`);
}

// ===== Criação =====
// Serializa as criações dentro deste processo, para que duas compras simultâneas
// não passem juntas pelo limite global.
let createChain = Promise.resolve();
function withCreateLock(fn) {
  const run = createChain.then(fn, fn);
  createChain = run.catch(() => {});
  return run;
}

async function assertUnderGlobalLimit() {
  const total = (await listAllInstances()).length;
  const limit = getGlobalLimit();
  if (total >= limit) {
    throw new VpsError('GLOBAL_LIMIT', `Limite de ${limit} instâncias na região ${REGION} atingido (${total} existentes)`);
  }
  // Cada VPS usa um IP estático; a cota da AWS por conta é menor que o nosso limite por padrão.
  const staticIps = (await listAllStaticIps()).length;
  const ipQuota = getStaticIpQuota();
  if (staticIps >= ipQuota) {
    throw new VpsError('GLOBAL_LIMIT', `Cota de ${ipQuota} IPs estáticos na região ${REGION} atingida (${staticIps} em uso). Peça aumento à AWS para esta região e ajuste VPS_STATIC_IP_QUOTA.`);
  }
  return { region: REGION, total, limit, staticIps, ipQuota };
}

/**
 * Há espaço para mais uma VPS na região? Usado ANTES de cobrar o cliente.
 * Devolve { ok, region, ... }; só lança erro se a AWS não responder.
 */
async function checkCapacity() {
  try {
    return { ok: true, ...(await assertUnderGlobalLimit()) };
  } catch (error) {
    if (error.code === 'GLOBAL_LIMIT') return { ok: false, region: REGION, reason: error.message };
    throw error;
  }
}

/**
 * Cria o par de chaves e a instância. Não espera a instância ficar pronta (ver
 * provision). Em falha, remove o que já tiver criado.
 */
function createInstance({ vpsId, userId, planId, extraTags = {}, names }) {
  return withCreateLock(async () => {
    const plan = getPlan(planId);
    if (!plan) throw new VpsError('PLAN_NOT_FOUND', `Plano "${planId}" não existe`);
    if (!Number.isInteger(userId) || userId < 0) throw new VpsError('INVALID_INPUT', 'userId inválido');
    const { awsName, keyPairName } = names || buildNames(vpsId);
    assertManagedName(awsName);

    await assertUnderGlobalLimit();

    const tags = buildTags(vpsId, userId, extraTags);
    const key = await send(new CreateKeyPairCommand({ keyPairName, tags }));
    try {
      await send(new CreateInstancesCommand({
        instanceNames: [awsName],
        availabilityZone: PLAN_DEFAULTS.availabilityZone,
        blueprintId: PLAN_DEFAULTS.blueprintId,
        bundleId: plan.bundleId,
        keyPairName,
        tags
      }));
    } catch (error) {
      await send(new DeleteKeyPairCommand({ keyPairName })).catch(() => {});
      throw error;
    }
    return { awsName, keyPairName, bundleId: plan.bundleId, privateKeyPem: key.privateKeyBase64 };
  });
}

// ===== IP estático =====
/** Aloca um IP estático e anexa à instância. Devolve { staticIpName, ip }. */
async function attachStaticIp(awsName) {
  const staticIpName = staticIpNameFor(awsName);
  await send(new AllocateStaticIpCommand({ staticIpName }));
  try {
    await send(new AttachStaticIpCommand({ staticIpName, instanceName: awsName }));
  } catch (error) {
    await send(new ReleaseStaticIpCommand({ staticIpName })).catch(() => {});
    throw error;
  }
  const res = await send(new GetStaticIpCommand({ staticIpName }));
  return { staticIpName, ip: res.staticIp?.ipAddress || null };
}

/** Libera o IP estático da instância (ignora se já não existe). */
async function releaseStaticIp(awsName) {
  const staticIpName = staticIpNameFor(awsName);
  try {
    await send(new ReleaseStaticIpCommand({ staticIpName }));
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** Dados do IP estático da instância, ou null. */
async function getStaticIp(awsName) {
  try {
    const res = await send(new GetStaticIpCommand({ staticIpName: staticIpNameFor(awsName) }));
    const ip = res.staticIp;
    return { ip: ip.ipAddress, isAttached: !!ip.isAttached, attachedTo: ip.attachedTo || null };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * Fluxo completo da compra: cria, espera ficar "running", anexa o IP estático e
 * aplica o firewall.
 * Se algo falhar depois de criar, apaga a instância e a chave (sem deixar órfãos).
 * Devolve a chave privada UMA vez: quem chama entrega ao cliente e descarta.
 */
async function provision({ vpsId, userId, planId, extraPorts = [], extraTags = {}, waitOptions, names }) {
  buildPortInfos(extraPorts); // valida antes de gastar dinheiro
  const created = await createInstance({ vpsId, userId, planId, extraTags, names });
  try {
    await waitForState(created.awsName, 'running', { needIp: true, ...(waitOptions || {}) });
    const staticIp = await attachStaticIp(created.awsName);
    const ports = await setFirewall(created.awsName, extraPorts);
    return {
      awsName: created.awsName,
      keyPairName: created.keyPairName,
      bundleId: created.bundleId,
      publicIp: staticIp.ip,
      ports,
      privateKeyPem: created.privateKeyPem
    };
  } catch (error) {
    await deleteInstance(created.awsName, created.keyPairName).catch((cleanupError) => {
      console.error(`⚠ Falha ao desfazer ${created.awsName} após erro de provisionamento:`, cleanupError.message);
    });
    throw error;
  }
}

// ===== Ciclo de vida =====
async function stopInstance(awsName) {
  assertManagedName(awsName);
  const info = await getInstance(awsName);
  if (!info) throw new VpsError('NOT_FOUND', `Instância ${awsName} não existe`);
  if (['stopped', 'stopping'].includes(info.state)) return info;
  await send(new StopInstanceCommand({ instanceName: awsName }));
  return info;
}

async function startInstance(awsName) {
  assertManagedName(awsName);
  const info = await getInstance(awsName);
  if (!info) throw new VpsError('NOT_FOUND', `Instância ${awsName} não existe`);
  if (['running', 'pending'].includes(info.state)) return info;
  await send(new StartInstanceCommand({ instanceName: awsName }));
  return info;
}

async function rebootInstance(awsName) {
  assertManagedName(awsName);
  await send(new RebootInstanceCommand({ instanceName: awsName }));
}

/** Apaga a instância, o IP estático e o par de chaves. Irreversível. Ignora o que já não existe. */
async function deleteInstance(awsName, keyPairName) {
  assertManagedName(awsName);
  try {
    await send(new DeleteInstanceCommand({ instanceName: awsName, forceDeleteAddOns: true }));
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  await releaseStaticIp(awsName); // sem isto o IP ficaria sobrando e a AWS cobraria por ele
  if (keyPairName) {
    try {
      await send(new DeleteKeyPairCommand({ keyPairName }));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  return { deleted: true };
}

// ===== Planos =====
function listPlans() {
  return VPS_PLANS.map((p) => ({ ...p }));
}

/** Compara os planos do código com a AWS (bundle ativo e preço em US$). */
async function checkBundles() {
  const res = await send(new GetBundlesCommand({}));
  const byId = new Map((res.bundles || []).map((b) => [b.bundleId, b]));
  return VPS_PLANS.map((plan) => {
    const b = byId.get(plan.bundleId);
    const problems = [];
    if (!b) problems.push('bundle não existe na AWS');
    else {
      if (!b.isActive) problems.push('bundle inativo');
      if (Number(b.price) !== plan.awsUsd) problems.push(`preço mudou: código US$ ${plan.awsUsd}, AWS US$ ${b.price}`);
      if (b.cpuCount !== plan.vcpu || b.ramSizeInGb !== plan.ramGb || b.diskSizeInGb !== plan.diskGb) {
        problems.push('especificações diferentes do código');
      }
    }
    return { planId: plan.id, bundleId: plan.bundleId, ok: problems.length === 0, problems };
  });
}

// ===== Órfãos =====
/**
 * Compara a AWS com a tabela vps_instances.
 *   orphans        : instâncias da MozHost na AWS que NÃO estão (ou estão como
 *                    'deleted') no banco → geram custo sem dono.
 *   missingInAws   : VPS ativas no banco que não existem na AWS.
 *   orphanKeyPairs : pares de chaves da MozHost sem VPS no banco.
 *   orphanStaticIps: IPs estáticos da MozHost sem VPS no banco ou soltos (a AWS cobra IP solto).
 *   unmanaged      : instâncias que não são da MozHost (só informativo).
 * Ignora recursos criados há menos de minAgeMinutes (compras em andamento).
 * `dbRows` (opcional): [{ aws_name, key_pair_name, status }]; por padrão lê do banco.
 */
async function findOrphans({ dbRows, minAgeMinutes = 10 } = {}) {
  let rows = dbRows;
  if (!rows) {
    const database = require('../models/database');
    rows = await database.query('SELECT aws_name, key_pair_name, status FROM vps_instances');
  }
  const rowByName = new Map(rows.map((r) => [r.aws_name, r]));
  const activeRows = rows.filter((r) => r.status !== 'deleted');
  const activeNames = new Set(activeRows.map((r) => r.aws_name));
  const activeKeys = new Set(activeRows.map((r) => r.key_pair_name).filter(Boolean));
  const cutoff = Date.now() - minAgeMinutes * 60 * 1000;
  const isOldEnough = (date) => !date || new Date(date).getTime() <= cutoff;

  const instances = await listAllInstances();
  const orphans = [];
  const unmanaged = [];
  const awsNames = new Set();
  for (const i of instances) {
    awsNames.add(i.name);
    const tags = tagsToObject(i.tags);
    const managed = tags.mozhost === 'true' || i.name.startsWith(NAME_PREFIX);
    if (!managed) {
      unmanaged.push({ awsName: i.name, state: i.state?.name });
      continue;
    }
    if (activeNames.has(i.name) || !isOldEnough(i.createdAt)) continue;
    orphans.push({
      awsName: i.name,
      state: i.state?.name,
      bundleId: i.bundleId,
      createdAt: i.createdAt,
      vpsIdTag: tags.vps_id ?? null,
      userIdTag: tags.user_id ?? null,
      reason: rowByName.has(i.name) ? 'deleted_in_db_but_exists_in_aws' : 'not_in_db'
    });
  }

  const missingInAws = activeRows
    .filter((r) => ['running', 'stopped', 'grace', 'deleting'].includes(r.status) && !awsNames.has(r.aws_name))
    .map((r) => ({ awsName: r.aws_name, dbStatus: r.status }));

  const keyPairs = await listAllKeyPairs();
  const orphanKeyPairs = keyPairs
    .filter((k) => k.name.startsWith(KEY_PREFIX) && !activeKeys.has(k.name) && isOldEnough(k.createdAt))
    .map((k) => ({ keyPairName: k.name, createdAt: k.createdAt }));

  const expectedIpNames = new Set(activeRows.map((r) => STATIC_IP_PREFIX + String(r.aws_name).slice(NAME_PREFIX.length)));
  const orphanStaticIps = (await listAllStaticIps())
    .filter((ip) => ip.name.startsWith(STATIC_IP_PREFIX) && isOldEnough(ip.createdAt)
      && (!expectedIpNames.has(ip.name) || !ip.isAttached))
    .map((ip) => ({
      staticIpName: ip.name,
      ip: ip.ipAddress,
      isAttached: !!ip.isAttached,
      attachedTo: ip.attachedTo || null,
      reason: expectedIpNames.has(ip.name) ? 'unattached' : 'not_in_db'
    }));

  return {
    orphans,
    missingInAws,
    orphanKeyPairs,
    orphanStaticIps,
    unmanaged,
    totals: {
      region: REGION,
      instancesInAws: instances.length,
      globalLimit: getGlobalLimit(),
      staticIpQuota: getStaticIpQuota()
    }
  };
}

module.exports = {
  VpsError,
  GLOBAL_INSTANCE_LIMIT_MAX,
  NAME_PREFIX,
  REGION,
  getClientRegion,
  checkCapacity,
  buildNames,
  getGlobalLimit,
  getStaticIpQuota,
  listPlans,
  checkBundles,
  buildPortInfos,
  setFirewall,
  getOpenPorts,
  createInstance,
  provision,
  getInstance,
  waitForState,
  startInstance,
  stopInstance,
  rebootInstance,
  deleteInstance,
  attachStaticIp,
  releaseStaticIp,
  getStaticIp,
  listAllInstances,
  listAllStaticIps,
  findOrphans,
  _setClient
};
