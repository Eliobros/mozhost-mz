// Teste do lightsailService.
//
//   node scripts/test-lightsail.js            -> só testes offline (cliente AWS falso, custo zero)
//   node scripts/test-lightsail.js --live     -> offline + teste real: cria UMA instância nano
//                                                (tags de teste), confere tags/firewall/órfãos,
//                                                para, inicia e APAGA tudo no fim (mesmo se falhar).
//
// Credenciais AWS: variáveis AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY no ambiente
// ou no .env (use DOTENV_CONFIG_PATH=/caminho/.env para apontar outro arquivo).
// Custo do teste ao vivo: poucos minutos de uma instância nano (frações de centavo).
const assert = require('assert');
try { require('dotenv').config({ quiet: true }); } catch (_e) { /* dotenv opcional */ }
const svc = require('../services/lightsailService');
const {
  CreateKeyPairCommand, CreateInstancesCommand, GetInstancesCommand, GetKeyPairsCommand,
  DeleteInstanceCommand, DeleteKeyPairCommand
} = require('@aws-sdk/client-lightsail');

let passed = 0;
function ok(name) { passed += 1; console.log(`  ✅ ${name}`); }
async function rejects(promiseFactory, code, name) {
  try { await promiseFactory(); } catch (e) {
    assert.strictEqual(e.code, code, `${name}: esperado ${code}, veio ${e.code} (${e.message})`);
    return ok(name);
  }
  assert.fail(`${name}: deveria ter falhado com ${code}`);
}

// ---------- Testes offline ----------
async function offline() {
  console.log('\n🧪 Testes offline (cliente AWS falso)');

  // Firewall
  assert.deepStrictEqual(svc.buildPortInfos([]).map(p => p.fromPort), [22]); ok('firewall padrão abre só a 22');
  assert.deepStrictEqual(svc.buildPortInfos([{ port: 80 }, { port: 443 }]).map(p => p.fromPort), [22, 80, 443]); ok('portas pedidas pelo cliente são somadas à 22');
  assert.strictEqual(svc.buildPortInfos([{ port: 22 }, { port: 22 }]).length, 1); ok('duplicados são removidos');
  assert.throws(() => svc.buildPortInfos([{ port: 25 }]), { code: 'INVALID_PORT' }); ok('porta 25 é recusada');
  assert.throws(() => svc.buildPortInfos([{ fromPort: 20, toPort: 30 }]), { code: 'INVALID_PORT' }); ok('intervalo que inclui a 25 é recusado');
  assert.throws(() => svc.buildPortInfos([{ port: 0 }]), { code: 'INVALID_PORT' }); ok('porta 0 é recusada');
  assert.throws(() => svc.buildPortInfos([{ port: 70000 }]), { code: 'INVALID_PORT' }); ok('porta > 65535 é recusada');
  assert.throws(() => svc.buildPortInfos([{ port: 80, protocol: 'icmp' }]), { code: 'INVALID_PORT' }); ok('protocolo diferente de tcp/udp é recusado');
  assert.throws(() => svc.buildPortInfos(Array.from({ length: 21 }, (_, i) => ({ port: 1000 + i }))), { code: 'INVALID_PORT' }); ok('limite de regras por VPS');

  // Nunca agir em instâncias que não são da MozHost
  const calls = [];
  svc._setClient({ send: async (c) => { calls.push(c.constructor.name); return {}; } });
  await rejects(() => svc.deleteInstance('minha-outra-instancia'), 'NOT_MANAGED', 'não apaga instância fora do prefixo mozhost-vps-');
  await rejects(() => svc.stopInstance('minha-outra-instancia'), 'NOT_MANAGED', 'não para instância fora do prefixo');
  await rejects(() => svc.setFirewall('minha-outra-instancia'), 'NOT_MANAGED', 'não altera firewall fora do prefixo');
  assert.strictEqual(calls.length, 0); ok('nenhuma chamada à AWS nesses casos');

  // Limite global
  const fifteen = Array.from({ length: 15 }, (_, i) => ({ name: `x${i}`, tags: [] }));
  const sent = [];
  svc._setClient({ send: async (c) => { sent.push(c.constructor.name); if (c instanceof GetInstancesCommand) return { instances: fifteen }; return {}; } });
  await rejects(() => svc.createInstance({ vpsId: 1, userId: 1, planId: 'nano' }), 'GLOBAL_LIMIT', 'limite global (15) bloqueia a criação');
  assert.ok(!sent.includes('CreateKeyPairCommand') && !sent.includes('CreateInstancesCommand')); ok('nada é criado quando o limite é atingido');
  process.env.VPS_GLOBAL_LIMIT = '100';
  assert.strictEqual(svc.getGlobalLimit(), 15); ok('variável de ambiente não consegue aumentar o limite acima de 15');
  process.env.VPS_GLOBAL_LIMIT = '3';
  assert.strictEqual(svc.getGlobalLimit(), 3); ok('variável de ambiente pode diminuir o limite');
  delete process.env.VPS_GLOBAL_LIMIT;

  // Tags e chave privada
  let keyInput, instInput;
  svc._setClient({ send: async (c) => {
    if (c instanceof GetInstancesCommand) return { instances: [] };
    if (c instanceof CreateKeyPairCommand) { keyInput = c.input; return { privateKeyBase64: 'PEM-FALSO' }; }
    if (c instanceof CreateInstancesCommand) { instInput = c.input; return {}; }
    return {};
  } });
  const created = await svc.createInstance({ vpsId: 7, userId: 42, planId: 'nano' });
  const tagMap = (tags) => Object.fromEntries(tags.map(t => [t.key, t.value]));
  assert.deepStrictEqual(tagMap(instInput.tags), { mozhost: 'true', vps_id: '7', user_id: '42' }); ok('instância criada com tags mozhost/vps_id/user_id');
  assert.deepStrictEqual(tagMap(keyInput.tags), { mozhost: 'true', vps_id: '7', user_id: '42' }); ok('par de chaves criado com as mesmas tags');
  assert.ok(instInput.instanceNames[0].startsWith('mozhost-vps-7-')); ok('nome da instância usa o prefixo mozhost-vps-<id>');
  assert.strictEqual(instInput.bundleId, 'nano_3_0'); assert.strictEqual(instInput.blueprintId, 'ubuntu_24_04'); assert.strictEqual(instInput.availabilityZone, 'eu-west-1a'); ok('bundle, imagem e zona corretos');
  assert.strictEqual(created.privateKeyPem, 'PEM-FALSO'); ok('chave privada devolvida ao chamador (uma vez)');

  // Falha ao criar instância desfaz a chave
  const deletedKeys = [];
  svc._setClient({ send: async (c) => {
    if (c instanceof GetInstancesCommand) return { instances: [] };
    if (c instanceof CreateKeyPairCommand) return { privateKeyBase64: 'x' };
    if (c instanceof CreateInstancesCommand) throw new Error('boom');
    if (c instanceof DeleteKeyPairCommand) { deletedKeys.push(c.input.keyPairName); return {}; }
    return {};
  } });
  await assert.rejects(() => svc.createInstance({ vpsId: 8, userId: 1, planId: 'nano' }), /boom/);
  assert.strictEqual(deletedKeys.length, 1); ok('falha ao criar a instância apaga o par de chaves');

  // Órfãos
  const old = new Date(Date.now() - 3600 * 1000);
  const recent = new Date(Date.now() - 60 * 1000);
  const tag = (id) => [{ key: 'mozhost', value: 'true' }, { key: 'vps_id', value: String(id) }, { key: 'user_id', value: '1' }];
  svc._setClient({ send: async (c) => {
    if (c instanceof GetInstancesCommand) return { instances: [
      { name: 'mozhost-vps-1-aaaa', state: { name: 'running' }, tags: tag(1), createdAt: old },
      { name: 'mozhost-vps-2-bbbb', state: { name: 'running' }, tags: tag(2), createdAt: old },
      { name: 'mozhost-vps-3-cccc', state: { name: 'stopped' }, tags: tag(3), createdAt: old },
      { name: 'mozhost-vps-4-dddd', state: { name: 'pending' }, tags: tag(4), createdAt: recent },
      { name: 'outra-coisa', state: { name: 'running' }, tags: [], createdAt: old }
    ] };
    if (c instanceof GetKeyPairsCommand) return { keyPairs: [
      { name: 'mozhost-key-1-aaaa', createdAt: old },
      { name: 'mozhost-key-9-zzzz', createdAt: old },
      { name: 'chave-pessoal', createdAt: old }
    ] };
    return {};
  } });
  const report = await svc.findOrphans({ dbRows: [
    { aws_name: 'mozhost-vps-1-aaaa', key_pair_name: 'mozhost-key-1-aaaa', status: 'running' },
    { aws_name: 'mozhost-vps-3-cccc', key_pair_name: null, status: 'deleted' },
    { aws_name: 'mozhost-vps-5-eeee', key_pair_name: null, status: 'running' }
  ] });
  assert.deepStrictEqual(report.orphans.map(o => [o.awsName, o.reason]), [
    ['mozhost-vps-2-bbbb', 'not_in_db'],
    ['mozhost-vps-3-cccc', 'deleted_in_db_but_exists_in_aws']
  ]); ok('órfãos: não está no banco / apagada no banco mas existe na AWS');
  assert.ok(!report.orphans.some(o => o.awsName === 'mozhost-vps-4-dddd')); ok('instância criada há menos de 10 min não é alertada (compra em andamento)');
  assert.deepStrictEqual(report.missingInAws, [{ awsName: 'mozhost-vps-5-eeee', dbStatus: 'running' }]); ok('VPS ativa no banco que não existe na AWS é listada');
  assert.deepStrictEqual(report.orphanKeyPairs.map(k => k.keyPairName), ['mozhost-key-9-zzzz']); ok('par de chaves órfão listado; chave pessoal ignorada');
  assert.deepStrictEqual(report.unmanaged.map(u => u.awsName), ['outra-coisa']); ok('instância de outro uso aparece só como "não gerida"');

  // Contagens e cotas são por região AWS
  svc._setClient(null);
  assert.strictEqual(await svc.getClientRegion(), 'eu-west-1'); assert.strictEqual(svc.REGION, 'eu-west-1'); ok('o cliente AWS opera só na região eu-west-1');
  const regionCalls = [];
  svc._setClient({ config: { region: async () => 'eu-west-1' }, send: async (c) => {
    regionCalls.push(c.constructor.name);
    if (c.constructor.name === 'GetStaticIpsCommand') return { staticIps: Array.from({ length: 5 }, (_, i) => ({ name: `ip${i}` })) };
    return { instances: [] };
  } });
  const cap = await svc.checkCapacity();
  assert.strictEqual(cap.ok, false); assert.strictEqual(cap.region, 'eu-west-1'); assert.match(cap.reason, /região eu-west-1/); ok('capacidade: 5 IPs estáticos na região esgotam a cota (e o aviso diz a região)');
  assert.deepStrictEqual([...new Set(regionCalls)].sort(), ['GetInstancesCommand', 'GetStaticIpsCommand']); ok('a verificação só consulta instâncias e IPs estáticos do cliente da região (sem somar outras regiões)');
  svc._setClient({ config: { region: async () => 'eu-west-1' }, send: async (c) => (c.constructor.name === 'GetStaticIpsCommand' ? { staticIps: [{ name: 'a' }, { name: 'b' }] } : { instances: [{ name: 'x', tags: [] }] }) });
  const cap2 = await svc.checkCapacity();
  assert.strictEqual(cap2.ok, true); assert.strictEqual(cap2.staticIps, 2); assert.strictEqual(cap2.total, 1); assert.strictEqual(cap2.ipQuota, 5); ok('capacidade livre: devolve contagens da região e a cota');
  const rep2 = await (async () => { svc._setClient({ send: async (c) => (c.constructor.name === 'GetInstancesCommand' ? { instances: [] } : c.constructor.name === 'GetKeyPairsCommand' ? { keyPairs: [] } : { staticIps: [] }) }); return svc.findOrphans({ dbRows: [] }); })();
  assert.strictEqual(rep2.totals.region, 'eu-west-1'); ok('o relatório de órfãos informa a região');

  // IP estático
  const mkFake = (log, { failPorts = false, staticIpsCount = 0 } = {}) => ({ send: async (c) => {
    const n = c.constructor.name; log.push({ n, input: c.input });
    if (n === 'GetInstancesCommand') return { instances: [] };
    if (n === 'GetStaticIpsCommand') return { staticIps: Array.from({ length: staticIpsCount }, (_, i) => ({ name: `s${i}` })) };
    if (n === 'CreateKeyPairCommand') return { privateKeyBase64: 'PEM' };
    if (n === 'GetInstanceCommand') return { instance: { name: c.input.instanceName, state: { name: 'running' }, publicIpAddress: '10.0.0.1', tags: [] } };
    if (n === 'GetStaticIpCommand') return { staticIp: { ipAddress: '203.0.113.9', isAttached: true } };
    if (n === 'PutInstancePublicPortsCommand' && failPorts) throw new Error('ports boom');
    return {};
  } });

  let log = [];
  svc._setClient(mkFake(log));
  const prov = await svc.provision({ vpsId: 5, userId: 1, planId: 'nano' });
  const order = log.map((l) => l.n);
  assert.ok(order.indexOf('AllocateStaticIpCommand') > order.indexOf('GetInstanceCommand')); ok('IP estático é alocado depois da instância estar running');
  assert.ok(order.indexOf('AttachStaticIpCommand') > order.indexOf('AllocateStaticIpCommand')); ok('IP estático é anexado logo após alocar');
  assert.ok(order.indexOf('PutInstancePublicPortsCommand') > order.indexOf('AttachStaticIpCommand')); ok('firewall é aplicado depois do IP estático');
  const allocName = log.find((l) => l.n === 'AllocateStaticIpCommand').input.staticIpName;
  assert.strictEqual(allocName, prov.awsName.replace('mozhost-vps-', 'mozhost-ip-')); ok('nome do IP estático é derivado do nome da instância');
  assert.strictEqual(prov.publicIp, '203.0.113.9'); ok('o IP entregue ao cliente é o estático, não o temporário (10.0.0.1)');

  log = [];
  svc._setClient(mkFake(log, { failPorts: true }));
  await assert.rejects(() => svc.provision({ vpsId: 6, userId: 1, planId: 'nano' }), /ports boom/);
  const names2 = log.map((l) => l.n);
  assert.ok(names2.includes('DeleteInstanceCommand') && names2.includes('ReleaseStaticIpCommand') && names2.includes('DeleteKeyPairCommand')); ok('falha no meio da compra desfaz instância, IP estático e chave');

  log = [];
  svc._setClient(mkFake(log, { staticIpsCount: 5 }));
  await rejects(() => svc.createInstance({ vpsId: 7, userId: 1, planId: 'nano' }), 'GLOBAL_LIMIT', 'cota de 5 IPs estáticos bloqueia a criação');
  assert.ok(!log.some((l) => l.n === 'CreateInstancesCommand' || l.n === 'CreateKeyPairCommand')); ok('nada é criado quando a cota de IPs estáticos acaba');
  process.env.VPS_STATIC_IP_QUOTA = '8';
  log = [];
  svc._setClient(mkFake(log, { staticIpsCount: 5 }));
  await svc.createInstance({ vpsId: 8, userId: 1, planId: 'nano' }); ok('com a cota aumentada para 8, a criação volta a funcionar');
  process.env.VPS_STATIC_IP_QUOTA = '999';
  assert.strictEqual(svc.getStaticIpQuota(), 15); ok('a cota informada nunca passa do limite global (15)');
  delete process.env.VPS_STATIC_IP_QUOTA;
  assert.strictEqual(svc.getStaticIpQuota(), 5); ok('cota padrão de IPs estáticos: 5');

  log = [];
  svc._setClient(mkFake(log));
  await svc.deleteInstance('mozhost-vps-9-abcd', 'mozhost-key-9-abcd');
  assert.strictEqual(log.find((l) => l.n === 'ReleaseStaticIpCommand').input.staticIpName, 'mozhost-ip-9-abcd'); ok('apagar a VPS também libera o IP estático');

  const oldIp = new Date(Date.now() - 3600 * 1000);
  svc._setClient({ send: async (c) => {
    const n = c.constructor.name;
    if (n === 'GetInstancesCommand') return { instances: [] };
    if (n === 'GetKeyPairsCommand') return { keyPairs: [] };
    if (n === 'GetStaticIpsCommand') return { staticIps: [
      { name: 'mozhost-ip-1-aaaa', ipAddress: '1.1.1.1', isAttached: true, createdAt: oldIp },
      { name: 'mozhost-ip-2-bbbb', ipAddress: '2.2.2.2', isAttached: false, createdAt: oldIp },
      { name: 'mozhost-ip-3-cccc', ipAddress: '3.3.3.3', isAttached: false, createdAt: oldIp },
      { name: 'mozhost-ip-4-dddd', ipAddress: '4.4.4.4', isAttached: false, createdAt: new Date() },
      { name: 'ip-pessoal', ipAddress: '5.5.5.5', isAttached: false, createdAt: oldIp }
    ] };
    return {};
  } });
  const ipReport = await svc.findOrphans({ dbRows: [
    { aws_name: 'mozhost-vps-1-aaaa', key_pair_name: null, status: 'running' },
    { aws_name: 'mozhost-vps-3-cccc', key_pair_name: null, status: 'stopped' }
  ] });
  assert.deepStrictEqual(ipReport.orphanStaticIps.map((i) => [i.staticIpName, i.reason]), [
    ['mozhost-ip-2-bbbb', 'not_in_db'],
    ['mozhost-ip-3-cccc', 'unattached']
  ]); ok('IPs estáticos órfãos: sem VPS no banco ou soltos; recente e pessoal são ignorados');

  svc._setClient(null);
}

// ---------- Teste ao vivo ----------
async function live() {
  console.log('\n☁️  Teste ao vivo (cria UMA instância nano e apaga no fim)');
  assert.ok(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY, 'Credenciais AWS ausentes no ambiente');
  svc._setClient(null);

  const before = await svc.listAllInstances();
  console.log(`  ℹ️  Instâncias na conta antes: ${before.length} (limite global ${svc.getGlobalLimit()})`);

  const bundles = await svc.checkBundles();
  bundles.forEach(b => console.log(`  ${b.ok ? '✅' : '⚠️ '} plano ${b.planId} (${b.bundleId})${b.problems.length ? ': ' + b.problems.join('; ') : ''}`));

  let result = null;
  let names = null;
  const cleanup = async () => {
    if (!names) return;
    const { awsName, keyPairName } = names;
    names = null;
    console.log(`\n🧹 Apagando ${awsName} e a chave ${keyPairName}...`);
    await svc.deleteInstance(awsName, keyPairName);
    for (let i = 0; i < 24; i += 1) {
      if (!(await svc.getInstance(awsName))) break;
      await new Promise(r => setTimeout(r, 5000));
    }
    const stillThere = await svc.getInstance(awsName);
    assert.strictEqual(stillThere, null, 'a instância de teste continua na AWS!');
    ok('instância de teste apagada');
    assert.strictEqual(await svc.getStaticIp(awsName), null, 'o IP estático de teste continua na AWS (gera cobrança)!');
    ok('IP estático de teste liberado');
  };
  process.on('SIGINT', async () => { await cleanup().catch(console.error); process.exit(130); });

  try {
    // Criação + espera + firewall (fluxo real de compra), vps_id/user_id = 0 marcam teste.
    const t0 = Date.now();
    const created = await svc.provision({ vpsId: 0, userId: 0, planId: 'nano', extraTags: { test: 'true' } });
    names = { awsName: created.awsName, keyPairName: created.keyPairName };
    assert.ok(created.privateKeyPem && created.privateKeyPem.includes('PRIVATE KEY')); ok('chave privada recebida (não será impressa nem guardada)');
    ok(`provision completo (instância + IP estático + firewall) em ${Math.round((Date.now() - t0) / 1000)}s, IP ${created.publicIp}`);
    const info = await svc.waitForState(created.awsName, 'running', { needIp: true });
    assert.strictEqual(info.publicIp, created.publicIp); ok('o IP da instância é o IP estático entregue ao cliente');
    const sip = await svc.getStaticIp(created.awsName);
    assert.ok(sip && sip.isAttached && sip.attachedTo === created.awsName); ok('IP estático anexado à instância');
    result = info;

    assert.strictEqual(info.tags.mozhost, 'true'); assert.strictEqual(info.tags.vps_id, '0'); assert.strictEqual(info.tags.user_id, '0'); ok('tags confirmadas na AWS (mozhost, vps_id, user_id)');
    assert.strictEqual(info.bundleId, 'nano_3_0'); ok('bundle nano_3_0');

    await svc.setFirewall(created.awsName, []);
    let open = await svc.getOpenPorts(created.awsName);
    assert.ok(open.some(p => p.fromPort === 22 && p.protocol === 'tcp')); ok('firewall: SSH 22 aberto');
    assert.ok(!open.some(p => p.fromPort <= 25 && 25 <= p.toPort), 'porta 25 aberta!'); ok('firewall: porta 25 fechada');
    assert.ok(!open.some(p => p.fromPort === 80), 'porta 80 não deveria estar aberta por padrão'); ok('firewall: nenhuma outra porta aberta por padrão');
    await svc.setFirewall(created.awsName, [{ port: 80 }]);
    open = await svc.getOpenPorts(created.awsName);
    assert.ok(open.some(p => p.fromPort === 80)); ok('firewall: porta pedida pelo cliente (80) aberta');
    await rejects(() => svc.setFirewall(created.awsName, [{ port: 25 }]), 'INVALID_PORT', 'firewall: pedido para abrir a 25 é recusado');

    // Órfãos com dados reais: sem registro no banco -> deve aparecer
    const withoutDb = await svc.findOrphans({ dbRows: [], minAgeMinutes: 0 });
    assert.ok(withoutDb.orphans.some(o => o.awsName === created.awsName && o.reason === 'not_in_db')); ok('detector de órfãos acusa a instância que não está no banco');
    assert.ok(withoutDb.orphanKeyPairs.some(k => k.keyPairName === created.keyPairName)); ok('detector de órfãos acusa o par de chaves sem registro');
    assert.ok(withoutDb.orphanStaticIps.some(i => i.staticIpName === created.awsName.replace('mozhost-vps-', 'mozhost-ip-'))); ok('detector de órfãos acusa o IP estático sem registro');
    const withDb = await svc.findOrphans({ dbRows: [{ aws_name: created.awsName, key_pair_name: created.keyPairName, status: 'running' }], minAgeMinutes: 0 });
    assert.ok(!withDb.orphans.some(o => o.awsName === created.awsName) && withDb.orphanStaticIps.length === 0); ok('com o registro no banco, instância e IP estático deixam de ser órfãos');

    // Ciclo de vida
    await svc.stopInstance(created.awsName);
    await svc.waitForState(created.awsName, 'stopped'); ok('parar: estado stopped');
    await svc.startInstance(created.awsName);
    const afterStart = await svc.waitForState(created.awsName, 'running', { needIp: true }); ok('iniciar: estado running');
    assert.strictEqual(afterStart.publicIp, created.publicIp, `o IP mudou: ${created.publicIp} -> ${afterStart.publicIp}`); ok(`o IP NÃO mudou depois de parar e iniciar (${afterStart.publicIp})`);
    await svc.rebootInstance(created.awsName); ok('reiniciar: pedido aceito');
  } finally {
    await cleanup();
  }

  const after = await svc.listAllInstances();
  const leftovers = after.filter(i => i.name.startsWith(svc.NAME_PREFIX) && (i.tags || []).some(t => t.key === 'test' && t.value === 'true'));
  assert.strictEqual(leftovers.length, 0); ok(`nenhuma instância de teste restante (total na conta agora: ${after.length})`);
  const ipsLeft = (await svc.listAllStaticIps()).filter(i => i.name.startsWith('mozhost-ip-'));
  assert.strictEqual(ipsLeft.length, 0); ok('nenhum IP estático da MozHost sobrando na conta');
  return result;
}

(async () => {
  try {
    await offline();
    if (process.argv.includes('--live')) await live();
    console.log(`\n🎉 ${passed} verificações passaram.`);
  } catch (error) {
    console.error('\n❌ Falhou:', error.message);
    process.exitCode = 1;
  }
})();
