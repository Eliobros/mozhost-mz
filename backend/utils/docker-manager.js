// utils/docker-manager.js
const Docker = require('dockerode');
const tarFs = require('tar-fs'); // ← ADICIONA ISSO
const fs = require('fs-extra');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const database = require('../models/database');

const DockerFileManager = require('./docker-file-manager');
const DockerComposeManager = require('./docker-compose-manager');
const DockerNginxManager = require('./docker-nginx-manager');

// ✨ NOVO: Importar NotificationManager
const notificationManager = require('./notification-manager');

class DockerManager {
  constructor() {
    this.docker = new Docker({ socketPath: '/var/run/docker.sock' });
    this.userDataPath = process.env.USER_DATA_PATH ||
      (process.env.CONTAINERS_PATH ? path.dirname(process.env.CONTAINERS_PATH) : '/root/mozhost/user-data');
    this.containersPath = path.join(this.userDataPath, 'containers');

    this.basePort = 4000;
    this.portRange = { min: 4000, max: 5000 };

    this.fileManager = new DockerFileManager(this.userDataPath);
    this.composeManager = new DockerComposeManager();
    this.nginxManager = new DockerNginxManager();
  }

  async createUserContainer(userId, containerData) {
    const { name, type, environment = {} } = containerData;
    const containerId = uuidv4();

    try {
      const containerPath = path.join(this.containersPath, containerId);
      await this.fileManager.createContainerDir(containerPath);

      const port = await this.findAvailablePort();

      const userInfo = await database.query(
        'SELECT username FROM users WHERE id = ?',
        [userId]
      );
      const username = userInfo[0]?.username || 'user';

      const subdomain = `${username}-${name}`.toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');

      const domain = `${subdomain}.mozhost.shop`;

      let result;
      if (type === 'static') {
  result = await this.createStaticContainer(
    userId, containerId, containerPath, port,
    name, type, domain)
} else if (type === 'php') {
        result = await this.createPHPContainer(
          userId, containerId, containerPath, port,
          name, type, subdomain, domain, username
        );
      } else {
        result = await this.createNodePythonContainer(
          userId, containerId, containerPath, port,
          name, type, domain, environment
        );
      }

      // ✨ NOVO: Notificar criação do container
      await notificationManager.notifyContainerCreated(userId, name, domain);

      return result;

    } catch (error) {
      console.error('Error creating container:', error);
      
      // ✨ NOVO: Notificar erro na criação
      await notificationManager.notifyContainerError(
        userId, 
        name, 
        error.message
      );
      
      throw new Error(`Failed to create container: ${error.message}`);
    }
  }

  async createPHPContainer(userId, containerId, containerPath, port, name, type, subdomain, domain, username) {
    await this.fileManager.createContainerDir(path.join(containerPath, 'php'));
    await this.fileManager.createContainerDir(path.join(containerPath, 'mysql'));
    await this.fileManager.createContainerDir(path.join(containerPath, 'mysql', 'data'));

    const dbInfo = await this.composeManager.createDockerCompose(containerPath, containerId, port, type);

    await this.fileManager.createMySQLInitScript(
      containerPath, dbInfo.dbUser, dbInfo.dbPassword, dbInfo.dbName
    );

    const pmaDomain = `pma-${subdomain}.mozhost.shop`;
    const mysqlDomain = `mysql.${subdomain}.mozhost.shop`;

    await this.fileManager.createInitialFiles(path.join(containerPath, 'php'), type);

    console.log(`🐳 Starting docker-compose for ${containerId}...`);
    await this.composeManager.startCompose(containerPath);

    console.log(`⏳ Aguardando MySQL inicializar...`);
    await new Promise(resolve => setTimeout(resolve, 10000));

    await this.composeManager.enableApacheModRewrite(containerId);

    try {
      await this.fileManager.createEnvFile(
        containerPath, containerId, dbInfo, domain, pmaDomain, mysqlDomain
      );
    } catch (error) {
      console.error(`⚠️  Erro ao criar .env:`, error.message);
    }

    try {
      await this.nginxManager.createNginxConfig(containerId, pmaDomain, dbInfo.pmaPort);
    } catch (error) {
      console.error('⚠️  Erro ao criar Nginx config:', error.message);
    }

    await database.query(`
      INSERT INTO containers
      (id, user_id, name, type, docker_container_id, port, domain, status,
       db_name, db_user, db_password, pma_port, pma_domain, mysql_port, mysql_domain)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)
    `, [
      containerId, userId, name, type, `mozhost_php_${containerId}`,
      port, domain,
      dbInfo.dbName, dbInfo.dbUser, dbInfo.dbPassword,
      dbInfo.pmaPort, pmaDomain, dbInfo.mysqlPort, mysqlDomain
    ]);

    console.log(`✅ PHP+MySQL container created:`, {
      id: containerId,
      domain,
      pmaDomain,
      mysqlDomain,
      port,
      pmaPort: dbInfo.pmaPort,
      mysqlPort: dbInfo.mysqlPort
    });

    return {
      id: containerId,
      dockerId: `mozhost_php_${containerId}`,
      port,
      domain,
      pmaDomain,
      pmaPort: dbInfo.pmaPort,
      mysqlDomain,
      mysqlPort: dbInfo.mysqlPort,
      dbInfo,
      path: containerPath,
      status: 'running'
    };
  }

async buildCustomImage(type, containerPath) {
  const imageTag = `mozhost-${type}:latest`;
  
  // Verificar se imagem já existe
  try {
    await this.docker.getImage(imageTag).inspect();
    console.log(`✅ Imagem ${imageTag} já existe, reutilizando...`);
    return imageTag;
  } catch {
    console.log(`📦 Criando imagem customizada ${imageTag}...`);
  }

  let dockerfileContent = '';
  
  if (type === 'nodejs') {
    dockerfileContent = `
FROM node:20-alpine

# Instalar git e outras ferramentas
RUN apk add --no-cache git python3 make g++

WORKDIR /app/code

# Instalar dependências globais úteis
RUN npm install -g nodemon pm2

EXPOSE 3000

CMD ["node", "index.js"]
`;
  } else if (type === 'python') {
    dockerfileContent = `
FROM python:3.11-alpine

# Instalar git
RUN apk add --no-cache git gcc musl-dev

WORKDIR /app/code

EXPOSE 5000

CMD ["python", "main.py"]
`;
  }

  // Criar diretório temporário para build
  const buildDir = path.join('/tmp', `mozhost-build-${type}-${Date.now()}`);
  await fs.ensureDir(buildDir);
  
  const dockerfilePath = path.join(buildDir, 'Dockerfile');
  await fs.writeFile(dockerfilePath, dockerfileContent.trim());

  try {
    // Build da imagem
    const tarStream = require('tar-fs').pack(buildDir);
    
    const stream = await this.docker.buildImage(tarStream, {
      t: imageTag,
      dockerfile: 'Dockerfile'
    });

    // Aguardar build com logs
    await new Promise((resolve, reject) => {
      this.docker.modem.followProgress(stream, 
        (err, res) => {
          if (err) {
            console.error('❌ Erro no build:', err);
            reject(err);
          } else {
            console.log('✅ Build concluído!');
            resolve(res);
          }
        },
        (event) => {
          if (event.stream) {
            process.stdout.write(event.stream);
          }
        }
      );
    });

    console.log(`✅ Imagem ${imageTag} criada com sucesso!`);
    return imageTag;

  } finally {
    // Limpar diretório temporário
    await fs.remove(buildDir);
  }
}


/*
async buildCustomImage(type, containerPath) {
  const imageTag = `mozhost-${type}:latest`;
  
  // Verificar se imagem já existe
  try {
    await this.docker.getImage(imageTag).inspect();
    return imageTag; // Imagem já existe
  } catch {
    // Imagem não existe, criar
  }

  let dockerfileContent = '';
  
  if (type === 'nodejs') {
    dockerfileContent = `
FROM node:18-alpine

# Instalar git e outras ferramentas
RUN apk add --no-cache git python3 make g++

WORKDIR /app/code

# Instalar dependências globais úteis
RUN npm install -g nodemon pm2

EXPOSE 3000

CMD ["node", "index.js"]
`;
  } else if (type === 'python') {
    dockerfileContent = `
FROM python:3.11-alpine

# Instalar git
RUN apk add --no-cache git gcc musl-dev

WORKDIR /app/code

EXPOSE 5000

CMD ["python", "main.py"]
`;
  }

  // Salvar Dockerfile temporário
  const dockerfilePath = path.join(containerPath, 'Dockerfile.custom');
  await fs.writeFile(dockerfilePath, dockerfileContent);

  // Build da imagem
  const stream = await this.docker.buildImage({
    context: containerPath,
    src: ['Dockerfile.custom']
  }, {
    t: imageTag
  });

  // Aguardar build
  await new Promise((resolve, reject) => {
    this.docker.modem.followProgress(stream, (err, res) => err ? reject(err) : resolve(res));
  });

  // Remover Dockerfile temporário
  await fs.unlink(dockerfilePath);

  return imageTag;
}
*/
/*

  async createNodePythonContainer(userId, containerId, containerPath, port, name, type, domain, environment) {
    const imageConfig = this.getImageConfig(type);
    const workingDir = '/app';
    const volumeMount = this.getBinds(containerId, containerPath, type);

    const containerConfig = {
      Image: imageConfig.image,
      name: `mozhost_${containerId}`,
      ExposedPorts: { [`${imageConfig.internalPort}/tcp`]: {} },
      HostConfig: {
        PortBindings: { [`${imageConfig.internalPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: port.toString() }] },
        Memory: parseInt(process.env.MAX_RAM_PER_CONTAINER) * 1024 * 1024 || 512 * 1024 * 1024,
        CpuQuota: parseInt(parseFloat(process.env.MAX_CPU_PER_CONTAINER || '0.5') * 100000),
        CpuPeriod: 100000,
        RestartPolicy: { Name: 'unless-stopped' },
        Binds: volumeMount,
        NetworkMode: 'mozhost_isolated'
      },
      Env: [
        `NODE_ENV=production`,
        `PORT=${imageConfig.internalPort}`,
        ...Object.entries(environment).map(([k, v]) => `${k}=${v}`)
      ],
      WorkingDir: workingDir,
      Cmd: imageConfig.cmd
    };

    const container = await this.docker.createContainer(containerConfig);

    await database.query(`
      INSERT INTO containers (id, user_id, name, type, docker_container_id, port, domain, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'stopped')
    `, [containerId, userId, name, type, container.id, port, domain]);

    await this.fileManager.createInitialFiles(containerPath, type);

    return {
      id: containerId,
      dockerId: container.id,
      port,
      domain,
      path: containerPath,
      status: 'stopped'
    };
  }
*/

async createNodePythonContainer(userId, containerId, containerPath, port, name, type, domain, environment) {
  // ✨ NOVO: Build imagem customizada com git

  
  const imageConfig = this.getImageConfig(type);

    // Buscar comando de inicialização personalizado do usuário
    const userCommands = await database.query(
      'SELECT startup_command_nodejs, startup_command_python FROM users WHERE id = ?',
      [userId]
    );
    
    if (userCommands.length > 0) {
      const userCmd = type === 'python' 
        ? userCommands[0].startup_command_python 
        : userCommands[0].startup_command_nodejs;
      
      if (userCmd && userCmd.trim()) {
        if (type === 'python') {
          const systemDeps = imageConfig.cmd[2].split('&&').filter(c => c.trim().startsWith('cd ')).map(c => c.trim());
          imageConfig.cmd = ['sh', '-c', [...systemDeps, userCmd.trim()].join(' && ')];
        } else {
          // Mantém o comando personalizado para projetos comuns, mas sempre
          // prioriza o fluxo build/start quando o package.json é Next.js.
          const systemDependencies = imageConfig.cmd[2].split(' && cd /app/code && ')[0];
          imageConfig.cmd = [
            'sh',
            '-c',
            this.getNodeStartupCommand(systemDependencies, userCmd.trim())
          ];
        }
      }
    }

  const workingDir = '/app';
  const volumeMount = this.getBinds(containerId, containerPath, type);

  const containerConfig = {
    Image: imageConfig.image,
    name: `mozhost_${containerId}`,
    ExposedPorts: { [`${imageConfig.internalPort}/tcp`]: {} },
    HostConfig: {
      PortBindings: { [`${imageConfig.internalPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: port.toString() }] },
      Memory: parseInt(process.env.MAX_RAM_PER_CONTAINER) * 1024 * 1024 || 512 * 1024 * 1024,
      CpuQuota: parseInt(parseFloat(process.env.MAX_CPU_PER_CONTAINER || '0.5') * 100000),
      CpuPeriod: 100000,
      RestartPolicy: { Name: 'unless-stopped' },
      Binds: volumeMount,
      NetworkMode: 'mozhost_isolated'
    },
    Env: [
      `NODE_ENV=production`,
      `PORT=${imageConfig.internalPort}`,
      ...Object.entries(environment).map(([k, v]) => `${k}=${v}`)
    ],
    WorkingDir: workingDir,
    Cmd: imageConfig.cmd
  };

  const container = await this.docker.createContainer(containerConfig);

  await database.query(`
    INSERT INTO containers (id, user_id, name, type, docker_container_id, port, domain, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'stopped')
  `, [containerId, userId, name, type, container.id, port, domain]);

  await this.fileManager.createInitialFiles(containerPath, type);

  // No final de createNodePythonContainer antes do return:
try {
  await this.nginxManager.createSiteNginxConfig(containerId, domain, port);
} catch (error) {
  console.error('⚠️ Erro ao criar Nginx config:', error.message);
}
 
  return {
    id: containerId,
    dockerId: container.id,
    port,
    domain,
    path: containerPath,
    status: 'stopped'
  };
}

/**
 * Converte um container estático em uma aplicação Next.js/Node.js.
 * O CLI pode criar um container static antes de saber o conteúdo do projeto;
 * neste caso a promoção acontece quando o ZIP de deploy contém Next.js.
 */
async promoteStaticToNextJs(containerId) {
  const rows = await database.query(
    'SELECT * FROM containers WHERE id = ? AND type = ?',
    [containerId, 'static']
  );

  if (!rows.length) {
    return { promoted: false, wasRunning: false };
  }

  const containerInfo = rows[0];
  const containerPath = path.join(this.containersPath, containerId);
  const oldContainer = this.docker.getContainer(containerInfo.docker_container_id);
  const wasRunning = containerInfo.status === 'running';

  // Tentar parar sempre, porque o status no banco pode estar defasado.
  try { await oldContainer.stop(); } catch (_error) { /* já parado ou removido */ }
  try { await oldContainer.remove(); } catch (_error) { /* já removido */ }
  await new Promise(resolve => setTimeout(resolve, 500));

  // O container static possui apenas um HTML inicial. Removê-lo evita que
  // arquivos antigos sejam misturados com o projeto Next.js no novo runtime.
  await fs.remove(path.join(containerPath, 'html'));

  let environment = {};
  try {
    const parsed = containerInfo.environment ? JSON.parse(containerInfo.environment) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      environment = parsed;
    }
  } catch (_error) {}

  const imageConfig = this.getImageConfig('nodejs');
  const containerConfig = {
    Image: imageConfig.image,
    name: `mozhost_${containerId}`,
    ExposedPorts: { [`${imageConfig.internalPort}/tcp`]: {} },
    HostConfig: {
      PortBindings: { [`${imageConfig.internalPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: containerInfo.port.toString() }] },
      Memory: parseInt(process.env.MAX_RAM_PER_CONTAINER) * 1024 * 1024 || 512 * 1024 * 1024,
      CpuQuota: parseFloat(process.env.MAX_CPU_PER_CONTAINER || '0.5') * 100000,
      CpuPeriod: 100000,
      Binds: [`${containerPath}:/app/code:rw`],
      NetworkMode: 'mozhost_isolated',
      RestartPolicy: { Name: 'unless-stopped' }
    },
    Env: [
      'NODE_ENV=production',
      `PORT=${imageConfig.internalPort}`,
      ...Object.entries(environment).map(([key, value]) => `${key}=${value}`)
    ],
    WorkingDir: '/app',
    Cmd: imageConfig.cmd
  };

  const newContainer = await this.docker.createContainer(containerConfig);
  await database.query(
    'UPDATE containers SET type = ?, docker_container_id = ?, status = ?, updated_at = NOW() WHERE id = ?',
    ['nodejs', newContainer.id, 'stopped', containerId]
  );

  try {
    await this.nginxManager.createSiteNginxConfig(containerId, containerInfo.domain, containerInfo.port);
  } catch (error) {
    console.warn('⚠️ Aviso ao atualizar Nginx para Next.js:', error.message);
  }

  console.log(`✅ Container ${containerId} promovido de static para Next.js`);
  return { promoted: true, wasRunning };
}

async createStaticContainer(userId, containerId, containerPath, port, name, type, domain) {
  // Criar pasta html onde o cliente vai colocar os arquivos
  const htmlPath = path.join(containerPath, 'html');
  await this.fileManager.createContainerDir(htmlPath);

  // Criar index.html padrão
  await fs.writeFile(
    path.join(htmlPath, 'index.html'),
    `<h1>Site no ar! Faça upload dos seus arquivos.</h1>`
  );

  // Config nginx que serve a pasta html
  const nginxConf = `
server {
  listen 80;
  root /usr/share/nginx/html;
  index index.html;
  location / {
    try_files $uri $uri/ /index.html;
  }
}`;

  await fs.writeFile(path.join(containerPath, 'nginx.conf'), nginxConf);

  const containerConfig = {
    Image: 'nginx:alpine',
    name: `mozhost_${containerId}`,
    ExposedPorts: { '80/tcp': {} },
    HostConfig: {
      PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: port.toString() }] },
      Binds: [
        `${htmlPath}:/usr/share/nginx/html:rw`,
        `${containerPath}/nginx.conf:/etc/nginx/conf.d/default.conf:ro`
      ],
      RestartPolicy: { Name: 'unless-stopped' },
      NetworkMode: 'mozhost_isolated'
    }
  };

  const container = await this.docker.createContainer(containerConfig);
  await container.start();

  await database.query(`
    INSERT INTO containers (id, user_id, name, type, docker_container_id, port, domain, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'running')
  `, [containerId, userId, name, type, container.id, port, domain]);

   try {
  await this.nginxManager.createSiteNginxConfig(containerId, domain, port);
} catch (error) {
  console.error('⚠️ Erro ao criar Nginx config:', error.message);
}


  return {
    id: containerId,
    dockerId: container.id,
    port,
    domain,
    path: containerPath,
    status: 'running'
  };
}

  /**
   * Aplica novas variáveis de ambiente ao container, recriando-o (Node/Python)
   * ou atualizando o compose (PHP). Similar ao auto-redeploy do Vercel.
   * @param {string} containerId - ID do container (linha do banco)
   * @param {object} newEnv - Objeto com as variáveis de ambiente {KEY: 'value', ...}
   */
  async applyEnvironmentVariables(containerId, newEnv = {}) {
    const containerInfo = await database.query(
      'SELECT * FROM containers WHERE id = ?',
      [containerId]
    );

    if (!containerInfo.length) {
      throw new Error('Container não encontrado');
    }

    const c = containerInfo[0];
    const containerPath = path.join(this.containersPath, containerId);
    await this.fileManager.createContainerDir(containerPath);

    // 1. Backup defensivo em arquivo .env.host (sempre)
    const envHostContent = Object.entries(newEnv)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    await fs.writeFile(path.join(containerPath, '.env.host'), envHostContent);

    if (c.type === 'php') {
      // 2. PHP: atualiza docker-compose.yml + reroda `docker-compose up -d`
      await this.composeManager.updateComposeEnvironment(containerPath, newEnv);

      if (c.status === 'running') {
        try {
          await this.composeManager.startCompose(containerPath);
        } catch (error) {
          await this._setStatus(containerId, 'error');
          throw new Error(`Falha ao reiniciar compose: ${error.message}`);
        }
      } else {
        // Apenas deixou o compose pronto; não inicia se estava parado
        console.log(`ℹ️ Compose atualizado; container permanece ${c.status}`);
      }
      return;
    }

    // 3. Node/Python/Static-API/Bot: stop → remove → create → start
    // IMPORTANTE: PORT e NODE_ENV são reservados — sobrescrevê-los quebra
    // o port-forwarding do Docker e o proxy Nginx. Usuário não deve definir esses.
    const oldContainer = this.docker.getContainer(c.docker_container_id);
    const wasRunning = c.status === 'running';

    if (wasRunning) {
      try { await oldContainer.stop(); } catch (_e) { /* já parado ok */ }
    }
    try { await oldContainer.remove(); } catch (_e) { /* já removido/inexistente ok */ }
    // 🛡️ Pequena pausa para o Docker liberar totalmente o nome — evita "name in use"
    await new Promise(resolve => setTimeout(resolve, 500));

    // Regenerar config (mesmo padrão do createNodePythonContainer)
    const imageConfig = this.getImageConfig(c.type);

    if (!c.port) {
      throw new Error('Container sem porta registrada. Recrie-o manualmente antes de atualizar variáveis.');
    }
    const port = c.port;

    const containerConfig = {
      Image: imageConfig.image,
      name: `mozhost_${containerId}`,
      ExposedPorts: { [`${imageConfig.internalPort}/tcp`]: {} },
      HostConfig: {
        PortBindings: { [`${imageConfig.internalPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: port.toString() }] },
        Memory: parseInt(process.env.MAX_RAM_PER_CONTAINER) * 1024 * 1024 || 512 * 1024 * 1024,
        CpuQuota: parseFloat(process.env.MAX_CPU_PER_CONTAINER || '0.5') * 100000,
        CpuPeriod: 100000,
        RestartPolicy: { Name: 'unless-stopped' },
        Binds: this.getBinds(containerId, containerPath, c.type),
        NetworkMode: 'mozhost_isolated'
      },
      Env: [
        `NODE_ENV=production`,
        `PORT=${imageConfig.internalPort}`,
        ...Object.entries(newEnv).map(([k, v]) => `${k}=${v}`)
      ],
      WorkingDir: '/app',
      Cmd: imageConfig.cmd
    };

    // 🛡️ RECUPERAÇÃO: se createContainer falhar após remover o antigo, recria
    // com as vars do banco para não deixar o usuário sem container.
    let newContainer;
    try {
      newContainer = await this.docker.createContainer(containerConfig);
    } catch (error) {
      console.error(`❌ Falha ao recriar com novas vars. Tentando restaurar...`);
      // Parse defensivo do JSON do banco (pode estar vazio/null/malformado)
      let oldEnv = {};
      try {
        const parsed = c.environment ? JSON.parse(c.environment) : {};
        oldEnv = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
      } catch (_envErr) {
        oldEnv = {};
      }
      const recoveryConfig = {
        ...containerConfig,
        Env: [
          `NODE_ENV=production`,
          `PORT=${imageConfig.internalPort}`,
          ...Object.entries(oldEnv).map(([k, v]) => `${k}=${v}`)
        ]
      };
      try {
        const recoveryContainer = await this.docker.createContainer(recoveryConfig);
        await database.query(
          'UPDATE containers SET docker_container_id = ?, port = ? WHERE id = ?',
          [recoveryContainer.id, port, containerId]
        );
        // Status reflete o estado real: restaurado, não erro
        await this._setStatus(containerId, wasRunning ? 'running' : 'stopped');
        if (wasRunning) {
          try { await recoveryContainer.start(); } catch (_sErr) { /* best-effort */ }
        }
        throw new Error(`Falha ao aplicar novas vars (estado anterior restaurado): ${error.message}`);
      } catch (e2) {
        await this._setStatus(containerId, 'error');
        throw new Error(`Falha crítica: container removido e impossível recriar. Causa original: ${error.message}`);
      }
    }

    await database.query(
      'UPDATE containers SET docker_container_id = ?, port = ? WHERE id = ?',
      [newContainer.id, port, containerId]
    );
    await this.attachLinkedDatabaseNetworks(containerId, newContainer.id);

    if (wasRunning) {
      try {
        await newContainer.start();
        await this._setStatus(containerId, 'running');
      } catch (error) {
        await this._setStatus(containerId, 'error');
        throw new Error(`Recriado, mas falhou ao iniciar: ${error.message}`);
      }
    } else {
      await this._setStatus(containerId, 'stopped');
    }

    if (c.type !== 'static') {
      try {
        await this.nginxManager.createSiteNginxConfig(containerId, c.domain, port);
      } catch (error) {
        console.warn('⚠️  Aviso ao atualizar Nginx:', error.message);
      }
    }

    console.log(`✅ Variáveis de ambiente aplicadas ao container ${containerId}`);
  }

  /**
   * Recria/recupera o container Docker a partir da config no banco + arquivos do usuário.
   *
   * Cenário: migração de VPS. O container Docker é efêmero (morre com a máquina),
   * mas os arquivos (user-data) e o registro no banco sobrevivem. Este método:
   *   1. Se o container Docker já existe e está rodando → nada a fazer.
   *   2. Se existe pelo nome determinístico (mozhost_<id>) mas o ID do banco está
   *      defasado → adota (atualiza docker_container_id no banco).
   *   3. PHP → `docker compose up -d` na pasta restaurada recria a stack inteira
   *      (php + mysql + phpmyadmin) com os MESMOS volumes, portas e credenciais.
   *   4. Node/Python/Static → recria o container com a mesma imagem/porta/env/volume
   *      e atualiza docker_container_id no banco. Os arquivos do usuário nunca são tocados.
   */
  async recreateContainer(containerId) {
    const rows = await database.query('SELECT * FROM containers WHERE id = ?', [containerId]);
    if (!rows.length) {
      throw new Error('Container not found');
    }
    const c = rows[0];
    const containerPath = path.join(this.containersPath, containerId);

    // Os arquivos do usuário precisam existir (backup user-data restaurado)
    if (!(await fs.pathExists(containerPath))) {
      throw new Error(`Pasta de arquivos ${containerPath} não encontrada. Restaura o backup da pasta user-data antes de recriar.`);
    }

    // 1. Container já existe pelo ID salvo? Só garante o estado certo.
    if (c.docker_container_id) {
      try {
        const info = await this.docker.getContainer(c.docker_container_id).inspect();
        if (info.State?.Running) {
          await this._setStatus(containerId, 'running');
          return { recreated: false, reason: 'Container Docker já existe e está rodando.' };
        }
        if (c.type !== 'php') {
          // Existe mas parado: iniciar já resolve
          await this.docker.getContainer(c.docker_container_id).start();
          await this._setStatus(containerId, 'running');
          return { recreated: false, reason: 'Container existia (parado) e foi iniciado.' };
        }
        // PHP parado: cai no compose up abaixo, que sobe a stack inteira
      } catch (_e) { /* não existe pelo ID salvo; segue */ }
    }

    // 2. Existe pelo nome determinístico? Adota e atualiza o ID no banco (só node/static,
    //    pois no PHP o docker_container_id já É o nome determinístico).
    if (c.type !== 'php') {
      try {
        const byName = await this.docker.getContainer(`mozhost_${containerId}`).inspect();
        await database.query(
          'UPDATE containers SET docker_container_id = ?, updated_at = NOW() WHERE id = ?',
          [byName.Id, containerId]
        );
        if (!byName.State?.Running) {
          await this.docker.getContainer(byName.Id).start();
        }
        await this._setStatus(containerId, 'running');
        return { recreated: false, adopted: true, reason: 'Container encontrado pelo nome; ID atualizado no banco e container iniciado.' };
      } catch (_e) { /* não existe; recria */ }
    }

    // 3. PHP: o docker-compose.yml restaurado na pasta tem tudo (volumes, portas,
    //    credenciais). `up -d` é idempotente e recria o que faltar.
    if (c.type === 'php') {
      const composePath = path.join(containerPath, 'docker-compose.yml');
      if (!(await fs.pathExists(composePath))) {
        throw new Error('docker-compose.yml não encontrado na pasta do container. Restaura o backup user-data completo (com docker-compose.yml) antes de recriar.');
      }
      await this.composeManager.startCompose(containerPath);
      await new Promise(resolve => setTimeout(resolve, 3000));
      await this.composeManager.enableApacheModRewrite(containerId);
      try {
        await this.nginxManager.createNginxConfig(containerId, c.pma_domain, c.pma_port);
      } catch (error) {
        console.warn('⚠️ Aviso ao recriar Nginx config (PHP):', error.message);
      }
      await database.query(
        'UPDATE containers SET status = "running", updated_at = NOW() WHERE id = ?',
        [containerId]
      );
      console.log(`✅ Stack PHP recriada para o container ${containerId}`);
      return { recreated: true, type: 'php', reason: 'Stack PHP (php + mysql + phpmyadmin) recriada com sucesso.' };
    }

    // 4. Node/Python/Static: recria o container do zero com a config do banco
    if (!c.port) {
      throw new Error('Container sem porta registrada no banco; não é possível recriar automaticamente.');
    }
    const port = c.port;

    let environment = {};
    try {
      const parsed = c.environment ? JSON.parse(c.environment) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        environment = parsed;
      }
    } catch (_e) {}

    let containerConfig;
    if (c.type === 'static') {
      const htmlPath = path.join(containerPath, 'html');
      await fs.ensureDir(htmlPath);
      const nginxConfPath = path.join(containerPath, 'nginx.conf');
      if (!(await fs.pathExists(nginxConfPath))) {
        const nginxConf = `\nserver {\n  listen 80;\n  root /usr/share/nginx/html;\n  index index.html;\n  location / {\n    try_files $uri $uri/ /index.html;\n  }\n}`;
        await fs.writeFile(nginxConfPath, nginxConf);
      }
      containerConfig = {
        Image: 'nginx:alpine',
        name: `mozhost_${containerId}`,
        ExposedPorts: { '80/tcp': {} },
        HostConfig: {
          PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: port.toString() }] },
          Binds: [
            `${htmlPath}:/usr/share/nginx/html:rw`,
            `${nginxConfPath}:/etc/nginx/conf.d/default.conf:ro`
          ],
          RestartPolicy: { Name: 'unless-stopped' },
          NetworkMode: 'mozhost_isolated'
        }
      };
    } else {
      const imageConfig = this.getImageConfig(c.type);
      containerConfig = {
        Image: imageConfig.image,
        name: `mozhost_${containerId}`,
        ExposedPorts: { [`${imageConfig.internalPort}/tcp`]: {} },
        HostConfig: {
          PortBindings: { [`${imageConfig.internalPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: port.toString() }] },
          Memory: parseInt(process.env.MAX_RAM_PER_CONTAINER) * 1024 * 1024 || 512 * 1024 * 1024,
          CpuQuota: parseFloat(process.env.MAX_CPU_PER_CONTAINER || '0.5') * 100000,
          CpuPeriod: 100000,
          RestartPolicy: { Name: 'unless-stopped' },
          Binds: this.getBinds(containerId, containerPath, c.type),
          NetworkMode: 'mozhost_isolated'
        },
        Env: [
          `NODE_ENV=production`,
          `PORT=${imageConfig.internalPort}`,
          ...Object.entries(environment).map(([k, v]) => `${k}=${v}`)
        ],
        WorkingDir: '/app',
        Cmd: imageConfig.cmd
      };
    }

    const wasRunning = c.status === 'running' || c.status === 'error';
    const container = await this.docker.createContainer(containerConfig);

    await database.query(
      'UPDATE containers SET docker_container_id = ?, port = ?, status = ?, updated_at = NOW() WHERE id = ?',
      [container.id, port, wasRunning ? 'running' : 'stopped', containerId]
    );

    await this.attachLinkedDatabaseNetworks(containerId, container.id);
    if (wasRunning) {
      try {
        await container.start();
      } catch (error) {
        await this._setStatus(containerId, 'error');
        throw new Error(`Container recriado, mas falhou ao iniciar: ${error.message}`);
      }
    }

    try {
      await this.nginxManager.createSiteNginxConfig(containerId, c.domain, port);
    } catch (error) {
      console.warn('⚠️ Aviso ao recriar Nginx config:', error.message);
    }

    console.log(`✅ Container ${containerId} (${c.type}) recriado a partir da config do banco`);
    return {
      recreated: true,
      type: c.type,
      dockerId: container.id,
      started: wasRunning,
      reason: 'Container recriado com sucesso a partir dos seus arquivos e configurações.'
    };
  }

  // Pasta de sessão persistente do bot Baileys. Fica fora de /app/code porque o
  // deploy (GitHub/ZIP) limpa o código; só é apagada quando o container é excluído.
  getSessionPath(containerId) {
    return path.join(this.userDataPath, 'sessions', containerId);
  }
  // Volumes do container: código + (bots Baileys) pasta de sessão em /app/session.
  getBinds(containerId, containerPath, type) {
    const binds = [`${containerPath}:/app/code:rw`];
    if (type === 'bot-baileys') {
      const sessionPath = this.getSessionPath(containerId);
      fs.ensureDirSync(sessionPath);
      binds.push(`${sessionPath}:/app/session:rw`);
    }
    return binds;
  }
  // Liga o container às redes privadas dos databases vinculados a ele, para
  // acessá-los pelo hostname interno (mozhost_db_<id>) em vez do IP público.
  // Conectar uma rede é perdido quando o container é recriado, por isso é
  // chamado após criar e antes de iniciar.
  async attachLinkedDatabaseNetworks(containerId, dockerContainerId) {
    try {
      const links = await database.query(
        'SELECT d.id FROM database_container_links l JOIN `databases` d ON d.id = l.database_id WHERE l.container_id = ?',
        [containerId]
      );
      for (const { id } of links) {
        try {
          await this.docker.getNetwork(`mozhost_dbnet_${id}`).connect({ Container: dockerContainerId });
        } catch (e) {
          if (!/already exists|already connected|No such network|not found/i.test(e.message)) {
            console.warn(`⚠ Não consegui ligar o container à rede do database ${id}: ${e.message}`);
          }
        }
      }
    } catch (e) {
      console.warn('⚠ Falha ao ligar redes de databases:', e.message);
    }
  }
  async _setStatus(containerId, status) {
    try {
      await database.query(
        'UPDATE containers SET status = ?, updated_at = NOW() WHERE id = ?',
        [status, containerId]
      );
    } catch (error) {
      console.error('Falha ao atualizar status:', error.message);
    }
  }

  async startContainer(containerId) {
    try {
      const containerInfo = await database.query(
        'SELECT docker_container_id, type, name, user_id FROM containers WHERE id = ?',
        [containerId]
      );

      if (!containerInfo.length) {
        throw new Error('Container not found');
      }

      const { docker_container_id, type, name, user_id } = containerInfo[0];

      if (type === 'php') {
        const containerPath = path.join(this.containersPath, containerId);
        await this.composeManager.startCompose(containerPath);
      } else {
        const container = this.docker.getContainer(docker_container_id);
        await this.attachLinkedDatabaseNetworks(containerId, docker_container_id);
        await container.start();
      }

      await database.query(
        'UPDATE containers SET status = "running", updated_at = NOW() WHERE id = ?',
        [containerId]
      );

      // ✨ NOVO: Notificar container iniciado
      await notificationManager.notifyContainerStarted(user_id, name, containerId);

      return { success: true, status: 'running' };
    } catch (error) {
      await database.query(
        'UPDATE containers SET status = "error" WHERE id = ?',
        [containerId]
      );

      // ✨ NOVO: Notificar erro
      const containerInfo = await database.query(
        'SELECT name, user_id FROM containers WHERE id = ?',
        [containerId]
      );
      
      if (containerInfo.length) {
        await notificationManager.notifyContainerError(
          containerInfo[0].user_id,
          containerInfo[0].name,
          error.message
        );
      }

      throw error;
    }
  }

  async stopContainer(containerId) {
    try {
      const containerInfo = await database.query(
        'SELECT docker_container_id, type, name, user_id FROM containers WHERE id = ?',
        [containerId]
      );

      if (!containerInfo.length) {
        throw new Error('Container not found');
      }

      const { docker_container_id, type, name, user_id } = containerInfo[0];

      if (type === 'php') {
        const containerPath = path.join(this.containersPath, containerId);
        await this.composeManager.stopCompose(containerPath);
      } else {
        const container = this.docker.getContainer(docker_container_id);
        await container.stop();
      }

      await database.query(
        'UPDATE containers SET status = "stopped", updated_at = NOW() WHERE id = ?',
        [containerId]
      );

      // ✨ NOVO: Notificar container parado
      await notificationManager.notifyContainerStopped(user_id, name, containerId);

      return { success: true, status: 'stopped' };
    } catch (error) {
      console.error('Error stopping container:', error);
      throw error;
    }
  }

  async deleteContainer(containerId) {
    try {
      const containerInfo = await database.query(
        'SELECT docker_container_id, type, name, user_id FROM containers WHERE id = ?',
        [containerId]
      );

      let containerName = 'Container';
      let userId = null;

      if (containerInfo.length) {
        const { docker_container_id, type, name, user_id } = containerInfo[0];
        containerName = name;
        userId = user_id;

        if (type === 'php') {
          await this.nginxManager.removeNginxConfig(containerId);
          const containerPath = path.join(this.containersPath, containerId);
          await this.composeManager.removeCompose(containerPath);
        } else {
          const container = this.docker.getContainer(docker_container_id);
          try {
            await container.stop();
            await new Promise(resolve => setTimeout(resolve, 1000));
          } catch (e) {}
          try {
            await container.remove();
          } catch (removeError) {
            // 404 = o container Docker já não existe: segue e remove o registro do banco.
            if (removeError.statusCode === 404) {
              console.warn(`⚠ Container Docker de ${containerId} já não existe (404); removendo só o registro.`);
            } else {
              throw removeError;
            }
          }
        }
      }

      await database.query('DELETE FROM containers WHERE id = ?', [containerId]);

      const containerPath = path.join(this.containersPath, containerId);

      try {
        await fs.remove(this.getSessionPath(containerId)).catch(() => {});
        await fs.remove(containerPath);
        console.log(`✅ Container ${containerId} deletado`);
      } catch (error) {
        if (error.code === 'EACCES' || error.code === 'EPERM') {
          console.log(`⚠️  Usando sudo para deletar ${containerId}...`);
          const { exec } = require('child_process');
          const { promisify } = require('util');
          const execAsync = promisify(exec);
          await execAsync(`sudo rm -rf ${containerPath}`);
          console.log(`✅ Container ${containerId} deletado com sudo`);
        } else {
          throw error;
        }
      }

      // ✨ NOVO: Notificar container deletado
      if (userId) {
        await notificationManager.notifyContainerDeleted(userId, containerName);
      }

      return { success: true };
    } catch (error) {
      console.error('Error deleting container:', error);
      throw error;
    }
  }

  async getContainerLogs(containerId, tail = 100) {
    try {
      const containerInfo = await database.query(
        'SELECT docker_container_id, type FROM containers WHERE id = ?',
        [containerId]
      );

      if (!containerInfo.length) {
        throw new Error('Container not found');
      }

      const { docker_container_id, type } = containerInfo[0];

      if (type === 'php') {
        const containerPath = path.join(this.containersPath, containerId);
        return await this.composeManager.getComposeLogs(containerPath, tail);
      } else {
        const container = this.docker.getContainer(docker_container_id);
        const logs = await container.logs({
          stdout: true,
          stderr: true,
          tail,
          timestamps: true
        });
        return logs.toString();
      }
    } catch (error) {
      console.error('Error getting logs:', error);
      throw error;
    }
  }

  async findAvailablePort() {
    for (let port = this.portRange.min; port <= this.portRange.max; port++) {
      const isUsed = await database.query(
        'SELECT id FROM containers WHERE port = ? OR pma_port = ? OR mysql_port = ?',
        [port, port, port]
      );
      if (!isUsed.length) {
        return port;
      }
    }
    throw new Error('No available ports');
  }

  getNodeStartupCommand(systemDependencies, fallbackCommand = 'npm install && npm start') {
    const isNextProject = "node -e \"const p=require('./package.json'); process.exit(Boolean(p.dependencies?.next || p.devDependencies?.next || p.peerDependencies?.next || p.optionalDependencies?.next) ? 0 : 1)\" 2>/dev/null";
    return `${systemDependencies} && cd /app/code && if ${isNextProject}; then npm install --include=dev && npm run build && npm start; else ${fallbackCommand}; fi`;
  }

  getImageConfig(type) {
    const nodeCommand = (systemDependencies, fallbackCommand) => [
      'sh',
      '-c',
      this.getNodeStartupCommand(systemDependencies, fallbackCommand)
    ];

    const configs = {
      nodejs: {
        image: 'node:20-alpine',
        internalPort: 3000,
        cmd: nodeCommand('apk add --no-cache git', 'npm install && npm start')
      },
      api: {
        image: 'node:20-alpine',
        internalPort: 3000,
        cmd: nodeCommand('apk add --no-cache git', 'npm install && npm start')
      },
      'bot-baileys': {
        image: 'node:20-alpine',
        internalPort: 3000,
        cmd: nodeCommand('apk add --no-cache git python3 make g++', 'npm install && npm start')
      },
      'bot-wwebjs': {
        image: 'node:20-alpine',
        internalPort: 3000,
        cmd: nodeCommand('apk add --no-cache git python3 make g++ chromium nss freetype harfbuzz ca-certificates ttf-freefont', 'npm install && npm start')
      },
      'bot-telegram': {
        image: 'node:20-alpine',
        internalPort: 3000,
        cmd: nodeCommand('apk add --no-cache git', 'npm install && npm start')
      },
      'bot-discord': {
        image: 'node:20-alpine',
        internalPort: 3000,
        cmd: nodeCommand('apk add --no-cache git python3 make g++', 'npm install && npm start')
      },
      python: {
        image: 'python:3.11-alpine',
        internalPort: 8000,
        cmd: ['sh', '-c', 'cd /app/code && pip install -r requirements.txt && python main.py']
      },
      static: {
        image: 'nginx:alpine',
        internalPort: 80,
        cmd: ['nginx', '-g', 'daemon off;']
      }
    };

    return configs[type] || configs.nodejs;
  }

  async getContainerStats(containerId) {
    try {
      const containerInfo = await database.query(
        'SELECT docker_container_id FROM containers WHERE id = ?',
        [containerId]
      );

      if (!containerInfo.length) {
        throw new Error('Container not found');
      }

      const container = this.docker.getContainer(containerInfo[0].docker_container_id);
      const stats = await container.stats({ stream: false });
      const maxRam = parseInt(process.env.MAX_RAM_PER_CONTAINER) * 1024 * 1024 || 512 * 1024 * 1024;

      return {
        cpu: this.calculateCpuPercent(stats),
        memory: {
          used: stats.memory_stats.usage,
          limit: maxRam,
          percent: (stats.memory_stats.usage / stats.memory_stats.limit) * 100
        },
        network: stats.networks
      };
    } catch (error) {
      console.error('Error getting container stats:', error);
      return null;
    }
  }

  calculateCpuPercent(stats) {
    const cpuDelta = stats.cpu_stats.cpu_usage.total_usage -
                     stats.precpu_stats.cpu_usage.total_usage;
    const systemDelta = stats.cpu_stats.system_cpu_usage -
                        stats.precpu_stats.system_cpu_usage;

    if (systemDelta > 0 && cpuDelta > 0) {
      return (cpuDelta / systemDelta) * stats.cpu_stats.online_cpus * 100;
    }
    return 0;
  }
}

module.exports = new DockerManager();
