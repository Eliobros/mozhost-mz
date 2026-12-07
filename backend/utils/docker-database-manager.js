// utils/docker-database-manager.js
const Docker = require('dockerode');
const fs = require('fs-extra');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { exec } = require('child_process');
const { promisify } = require('util');
const database = require('../models/database');

const execAsync = promisify(exec);

class DockerDatabaseManager {
  constructor() {
    this.docker = new Docker({ socketPath: '/var/run/docker.sock' });
    this.userDataPath = process.env.USER_DATA_PATH || '/root/mozhost/user-data';
    this.databasesPath = path.join(this.userDataPath, 'databases');
    this.publicHost = process.env.PUBLIC_HOST || 'mozhost.shop';
    // IP público da VPS, usado como host real de conexão para databases.
    // Necessário porque o Cloudflare proxy (subdomínios *.mozhost.shop) só
    // encaminha tráfego HTTP/HTTPS — conexões MySQL/Postgres/Mongo/Redis
    // (TCP bruto em portas arbitrárias) são bloqueadas pelo proxy.
    this.publicIp = process.env.PUBLIC_IP || '109.199.126.125';

    this.portRange = { min: 5100, max: 5500 };

    // Garantir diretório existe
    fs.ensureDirSync(this.databasesPath);
  }

  /**
   * Criar novo database
   */
  async createDatabase(userId, databaseData) {
   const { name, type, linkToContainer, database_name, username, password } = databaseData;  // ← adicionar password aqui

    const databaseId = uuidv4();

    try {
      // Limpar recursos órfãos de tentativas anteriores (best-effort, não falha se der erro)
      await this.cleanupOrphanMozhostResources();

      // Validar se database_name já existe para este usuário
      if (database_name) {
        const existing = await database.query(
          'SELECT id FROM `databases` WHERE user_id = ? AND database_name = ?',
          [userId, database_name]
        );

        if (existing.length > 0) {
          throw new Error('Você já possui um database com esse nome. Escolha outro nome.');
        }
      }

      // Criar diretório
      const dbPath = path.join(this.databasesPath, databaseId);
      await fs.ensureDir(dbPath);
      await fs.ensureDir(path.join(dbPath, 'data'));
      await fs.ensureDir(path.join(dbPath, 'init'));

      // Encontrar porta disponível
      const port = await this.findAvailablePort();

      // Gerar credenciais (permite customização parcial)
      const credentials = this.generateCredentials(type, {
        database_name,
        username,
        password
      });

      // Subdomínio gerado só para referência/display (ex: futuros painéis,
      // logs, etc.) — NÃO é usado como host de conexão real, pois bancos
      // de dados não passam pelo proxy do Cloudflare.
      const subdomain = `${this.sanitizeName(name)}-${type}.${this.publicHost}`;
      // Host real de conexão: IP direto da VPS.
      const connectionHost = this.publicIp;

      // Criar docker compose
      await this.createDockerCompose(dbPath, databaseId, type, port, credentials);

      const exists = await fs.pathExists(path.join(dbPath, 'docker-compose.yml'));
console.log('📄 docker-compose.yml existe?', exists);
console.log('📁 dbPath:', dbPath);

      // Criar script de inicialização (se MySQL/Postgres)
      if (['mysql', 'mariadb', 'postgres'].includes(type)) {
        await this.createInitScript(dbPath, type, credentials);
      }

      // Iniciar container
      console.log(`🐳 Starting database ${databaseId}...`);
      await execAsync(`cd ${dbPath} && docker compose up -d`);

      // Aguardar database inicializar
      await new Promise(resolve => setTimeout(resolve, 5000));

      // Connection string (mantida como extra) — usa o IP, não o subdomínio
      const connectionString = this.buildConnectionString(
        type, credentials, port, connectionHost
      );

      // Salvar no banco — host = IP real de conexão
      await database.query(
        'INSERT INTO `databases` (id, user_id, name, type, status, host, port, database_name, username, password, docker_container_id, docker_compose_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          databaseId,
          userId,
          name,
          type,
          'running',
          connectionHost,
          port,
          credentials.database,
          credentials.username,
          credentials.password,
          `mozhost_db_${databaseId}`,
          dbPath
        ]
      );

      // Vincular a container se solicitado
      if (linkToContainer) {
        await this.linkToContainer(databaseId, linkToContainer);
      }

      // Retornar dados separados (mais amigável)
      return {
        id: databaseId,
        name,
        type,
        status: 'running',

        // Dados de conexão separados — host é o IP real da VPS
        host: connectionHost,
        port: port,
        database_name: credentials.database,
        username: credentials.username,
        password: credentials.password,

        // Connection string como bônus
        connection_string: connectionString,
        // Acesso interno (de containers ligados à rede do database): sem passar pelo IP público
        internal_host: this.getContainerName(databaseId),
        internal_connection_string: this.buildInternalConnectionString(type, credentials, databaseId),

        cost: 5 // coins/dia
      };

    } catch (error) {
      // Limpar em caso de erro
      try {
        const dbPath = path.join(this.databasesPath, databaseId);
        await fs.remove(dbPath);
      } catch (e) {}

      throw new Error(`Failed to create database: ${error.message}`);
    }
  }

  /**
   * Sanitizar nome para subdomínio (remove caracteres especiais)
   */
  sanitizeName(name) {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
  }

  /**
   * Gerar credenciais (permite customização parcial)
   */
  getNetworkName(databaseId) {
    return `mozhost_dbnet_${databaseId}`;
  }
  getContainerName(databaseId) {
    return `mozhost_db_${databaseId}`;
  }
  /**
   * Connection string para uso DENTRO da rede Docker do database: usa o hostname
   * do container e a porta interna, sem depender do IP público nem de NAT/firewall.
   */
  buildInternalConnectionString(type, credentials, databaseId) {
    const host = this.getContainerName(databaseId);
    const u = encodeURIComponent(credentials.username);
    const pw = encodeURIComponent(credentials.password);
    const db = credentials.database;
    const strings = {
      mysql: `mysql://${u}:${pw}@${host}:3306/${db}`,
      mariadb: `mysql://${u}:${pw}@${host}:3306/${db}`,
      postgres: `postgres://${u}:${pw}@${host}:5432/${db}`,
      mongodb: `mongodb://${u}:${pw}@${host}:27017/${db}?authSource=admin`,
      redis: `redis://:${pw}@${host}:6379`
    };
    return strings[type];
  }
  /**
   * Cota de databases do plano: igual ao número de containers do plano.
   * Upgrade mantém o que existe e libera mais; downgrade mantém, mas bloqueia novos.
   */
  async checkDatabaseQuota(userId) {
    const limits = await database.query('SELECT plan, max_containers FROM users WHERE id = ?', [userId]);
    if (!limits.length) throw Object.assign(new Error('Usuário não encontrado'), { status: 404 });
    const used = await database.query('SELECT COUNT(*) AS count FROM `databases` WHERE user_id = ?', [userId]);
    const limit = limits[0].max_containers;
    return { allowed: used[0].count < limit, used: used[0].count, limit, plan: limits[0].plan };
  }
  generateCredentials(type, custom = {}) {
  const randomStr = () => require('crypto').randomBytes(8).toString('hex').slice(0, 10);

  return {
    database: custom.database_name || `db_${randomStr()}`,
    username: custom.username || `user_${randomStr()}`,
    password: custom.password || `${randomStr()}${randomStr()}`.toUpperCase()  // ← Agora aceita custom!
  };
}

  /**
   * Criar docker compose.yml
   */
  async createDockerCompose(dbPath, databaseId, type, port, credentials) {
    const configs = {
      mysql: {
        image: 'mysql:8.0',
        environment: [
          `MYSQL_ROOT_PASSWORD=${credentials.password}`,
          `MYSQL_DATABASE=${credentials.database}`,
          `MYSQL_USER=${credentials.username}`,
          `MYSQL_PASSWORD=${credentials.password}`
        ],
        volumes: [
          './data:/var/lib/mysql',
          './init:/docker-entrypoint-initdb.d'
        ],
        ports: [`0.0.0.0:${port}:3306`]
      },
      mariadb: {
        image: 'mariadb:10.11',
        environment: [
          `MYSQL_ROOT_PASSWORD=${credentials.password}`,
          `MYSQL_DATABASE=${credentials.database}`,
          `MYSQL_USER=${credentials.username}`,
          `MYSQL_PASSWORD=${credentials.password}`
        ],
        volumes: [
          './data:/var/lib/mysql',
          './init:/docker-entrypoint-initdb.d'
        ],
        ports: [`0.0.0.0:${port}:3306`]
      },
      postgres: {
        image: 'postgres:15',
        environment: [
          `POSTGRES_DB=${credentials.database}`,
          `POSTGRES_USER=${credentials.username}`,
          `POSTGRES_PASSWORD=${credentials.password}`
        ],
        volumes: [
          './data:/var/lib/postgresql/data',
          './init:/docker-entrypoint-initdb.d'
        ],
        ports: [`0.0.0.0:${port}:5432`]
      },
      mongodb: {
        image: 'mongo:6.0',
        environment: [
          `MONGO_INITDB_ROOT_USERNAME=${credentials.username}`,
          `MONGO_INITDB_ROOT_PASSWORD=${credentials.password}`,
          `MONGO_INITDB_DATABASE=${credentials.database}`
        ],
        volumes: ['./data:/data/db'],
        ports: [`0.0.0.0:${port}:27017`]
      },
      redis: {
        image: 'redis:7.0',
        command: `redis-server --requirepass ${credentials.password}`,
        volumes: ['./data:/data'],
        ports: [`0.0.0.0:${port}:6379`]
      }
    };

    const config = configs[type];

    const composeContent = `version: '3.8'

services:
  db:
    image: ${config.image}
    container_name: mozhost_db_${databaseId}
    restart: unless-stopped
${config.environment ? `    environment:\n${config.environment.map(e => `      - ${e}`).join('\n')}` : ''}
${config.command ? `    command: ${config.command}` : ''}
    volumes:
${config.volumes.map(v => `      - ${v}`).join('\n')}
    ports:
${config.ports.map(p => `      - "${p}"`).join('\n')}
    mem_limit: 1g
    cpus: 0.5
    networks:
      - dbnet
networks:
  dbnet:
    name: ${this.getNetworkName(databaseId)}
`;

    await fs.writeFile(path.join(dbPath, 'docker-compose.yml'), composeContent);
  }

  /**
   * Criar script de inicialização
   */
  async createInitScript(dbPath, type, credentials) {
    if (type === 'mysql' || type === 'mariadb') {
      const initScript = `-- Inicialização do database
CREATE DATABASE IF NOT EXISTS ${credentials.database};
USE ${credentials.database};

-- Adicione suas tabelas aqui se necessário
`;
      await fs.writeFile(path.join(dbPath, 'init', 'init.sql'), initScript);
    } else if (type === 'postgres') {
      const initScript = `-- Inicialização do database
-- Database já criado automaticamente
`;
      await fs.writeFile(path.join(dbPath, 'init', 'init.sql'), initScript);
    }
  }

  /**
   * Build connection string
   */
  buildConnectionString(type, credentials, port, host = null) {
    const { username, password, database } = credentials;
    const dbHost = host || this.publicIp;

    const strings = {
      mysql: `mysql://${username}:${password}@${dbHost}:${port}/${database}`,
      mariadb: `mysql://${username}:${password}@${dbHost}:${port}/${database}`,
      postgres: `postgres://${username}:${password}@${dbHost}:${port}/${database}`,
      mongodb: `mongodb://${username}:${password}@${dbHost}:${port}/${database}?authSource=admin`,
      redis: `redis://:${password}@${dbHost}:${port}`
    };

    return strings[type];
  }

  /**
   * Encontrar porta disponível
   * Agora consulta TAMBÉM as portas realmente em uso pelo Docker
   * (containers órfãos podem bloquear portas mesmo sem registro no DB).
   */
  async findAvailablePort() {
    // 1. Pegar portas realmente alocadas pelo Docker (inclui containers em qualquer estado)
    const dockerUsedPorts = await this.getDockerUsedPorts();

    for (let port = this.portRange.min; port <= this.portRange.max; port++) {
      // Se o Docker já tem algo nessa porta, pula
      if (dockerUsedPorts.has(port)) {
        continue;
      }

      // 2. Verificar reserva no banco de dados principal
      const isUsed = await database.query(
        'SELECT id FROM `databases` WHERE port = ?',
        [port]
      );
      if (!isUsed.length) {
        return port;
      }
    }
    throw new Error('No available ports for databases');
  }

  /**
   * Retorna um Set com todas as portas públicas em uso por containers Docker.
   * Best-effort: se o socket falhar, retorna Set vazio (fallback para checagem só no DB).
   */
  async getDockerUsedPorts() {
    const usedPorts = new Set();
    try {
      const containers = await this.docker.listContainers({ all: true });
      for (const container of containers) {
        if (container.Ports && Array.isArray(container.Ports)) {
          for (const portInfo of container.Ports) {
            if (portInfo && portInfo.PublicPort) {
              usedPorts.add(portInfo.PublicPort);
            }
          }
        }
      }
    } catch (err) {
      console.error('⚠️ Falha ao consultar portas do Docker, usando só checagem no DB:', err.message);
    }
    return usedPorts;
  }

  /**
   * Limpa containers e networks órfãos do mozhost deixados por tentativas falhas.
   * REGRA DE SEGURANÇA: só remove containers `mozhost_db_*` que estão parados
   * (created/exited/dead) E que NÃO têm linha válida em `databases` (status
   * 'running' ou 'stopped'). Containers com dados de usuário nunca são tocados.
   */
  async cleanupOrphanMozhostResources() {
    try {
      const containers = await this.docker.listContainers({ all: true });

      // Candidatos: container mozhost_db_* que NÃO está rodando
      const orphanCandidates = containers.filter((c) => {
        if (!c.Names || !c.Names.length) return false;
        const name = c.Names[0].replace(/^\//, '');
        const isMozhostDb = name.startsWith('mozhost_db_');
        const isNotRunning = c.State !== 'running';
        return isMozhostDb && isNotRunning;
      });

      if (orphanCandidates.length > 0) {
        // Pegar nomes de containers que ainda têm DB válido (rodando ou parado para restart)
        const dbRows = await database.query(
          "SELECT docker_container_id FROM `databases` WHERE status IN ('running', 'stopped')"
        );
        const validNames = new Set(
          (dbRows || []).map((r) => r.docker_container_id).filter(Boolean)
        );

        for (const c of orphanCandidates) {
          const name = c.Names[0].replace(/^\//, '');
          if (validNames.has(name)) {
            // Tem linha válida no DB - NÃO mexer (pode ter dados de usuário parados)
            continue;
          }

          // É um órfão de verdade - remover para liberar porta e disk
          try {
            const instance = this.docker.getContainer(c.Id);
            await instance.remove({ force: true, v: true });
            console.log(`🧹 Container órfão removido: ${name} (estado: ${c.State})`);
          } catch (removeErr) {
            console.warn(`⚠️ Não consegui remover órfão ${name}: ${removeErr.message}`);
          }
        }
      }

      // Podar SOMENTE networks órfãos do docker-compose mozhost
      // (ex: {uuid}_default sem containers). Evita afetar networks de
      // outros apps que possam rodar no mesmo host.
      try {
        const { stdout } = await execAsync(
          "docker network ls --filter driver=bridge --format '{{.Name}}'"
        );
        const names = (stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
        // Networks criados pelo docker-compose do mozhost seguem padrão UUID_default
        const mozhostComposeNet = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_default$/;
        const orphans = names.filter((n) => mozhostComposeNet.test(n));
        for (const net of orphans) {
          try {
            await execAsync(`docker network rm ${net}`);
            console.log(`🧹 Network órfã removida: ${net}`);
          } catch (rmErr) {
            // Ainda tem container conectado - não é órfã de verdade, ignorar
            console.warn(`⚠️ Network ${net} não pôde ser removida (provavelmente com containers): ${rmErr.message}`);
          }
        }
      } catch (netErr) {
        // best-effort: falha aqui não impede criação do database
      }
    } catch (err) {
      console.error('⚠️ Limpeza de órfãos falhou (não crítico):', err.message);
    }
  }

  /**
   * Vincular database a container
   */
  async linkToContainer(databaseId, containerId) {
    await database.query(
      'INSERT IGNORE INTO database_container_links (database_id, container_id) VALUES (?, ?)',
      [databaseId, containerId]
    );
  }

  /**
   * Parar database
   */
  async stopDatabase(databaseId) {
    const dbInfo = await database.query(
      'SELECT docker_compose_path FROM `databases` WHERE id = ?',
      [databaseId]
    );

    if (!dbInfo.length) {
      throw new Error('Database not found');
    }

    const dbPath = dbInfo[0].docker_compose_path;
    await execAsync(`cd ${dbPath} && docker compose stop`);

    await database.query(
      'UPDATE `databases` SET status = ? WHERE id = ?',
      ['stopped', databaseId]
    );
  }

  /**
   * Iniciar database
   */
  async startDatabase(databaseId) {
    const dbInfo = await database.query(
      'SELECT docker_compose_path FROM `databases` WHERE id = ?',
      [databaseId]
    );

    if (!dbInfo.length) {
      throw new Error('Database not found');
    }

    const dbPath = dbInfo[0].docker_compose_path;
    await execAsync(`cd ${dbPath} && docker compose start`);

    await database.query(
      'UPDATE `databases` SET status = ? WHERE id = ?',
      ['running', databaseId]
    );
  }

  /**
   * Deletar database
   */
  async deleteDatabase(databaseId) {
    const dbInfo = await database.query(
      'SELECT docker_compose_path FROM `databases` WHERE id = ?',
      [databaseId]
    );

    if (!dbInfo.length) {
      throw new Error('Database not found');
    }

    const dbPath = dbInfo[0].docker_compose_path;

    // Desligar containers de bots da rede do database, senão ela não é removida
    try {
      const net = this.docker.getNetwork(this.getNetworkName(databaseId));
      const info = await net.inspect();
      for (const id of Object.keys(info.Containers || {})) {
        if (info.Containers[id].Name !== this.getContainerName(databaseId)) {
          await net.disconnect({ Container: id, Force: true }).catch(() => {});
        }
      }
    } catch (e) { /* rede inexistente (database antigo) */ }
    // Parar e remover containers
    try {
      await execAsync(`cd ${dbPath} && docker compose down -v`);
    } catch (e) {
      console.error('Error stopping database:', e);
    }

    // Remover do banco
    await database.query('DELETE FROM `databases` WHERE id = ?', [databaseId]);

    // Remover arquivos
    try {
      await fs.remove(dbPath);
    } catch (error) {
      if (error.code === 'EACCES') {
        await execAsync(`sudo rm -rf ${dbPath}`);
      }
    }
  }
}

module.exports = new DockerDatabaseManager();
