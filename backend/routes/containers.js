// routes/containers.js
const express = require('express');
const { body, validationResult } = require('express-validator');
const authMiddleware = require('../middleware/auth');
const database = require('../models/database');
const dockerManager = require('../utils/docker-manager');
const databaseManager = require('../utils/docker-database-manager');
const subscriptionService = require('../services/subscriptionService');

// ✨ NOVO: Importar NotificationManager
const notificationManager = require('../utils/notification-manager');

const router = express.Router();

const { isOwner } = require('../utils/owner');

router.use(authMiddleware);

// Listar containers do usuário
router.get('/', async (req, res) => {
  try {
    const containers = await database.query(`
      SELECT * FROM containers
      WHERE user_id = ?
      ORDER BY created_at DESC
    `, [req.user.userId]);

    const containersWithSubs = await Promise.all(containers.map(async (container) => {
      const subStatus = await subscriptionService.getSubscriptionStatus(container.id);
      return {
        ...container,
        subscription: subStatus
      };
    }));

    const userInfo = await database.query(
      `SELECT u.max_storage_mb, u.coins, u.suspended_at, u.free_trial_ends,
              (SELECT b.expires_at FROM billing b
               WHERE b.user_id = u.id AND b.status = 'active' AND b.expires_at > NOW()
               ORDER BY b.expires_at DESC LIMIT 1) AS billing_expires
       FROM users u WHERE u.id = ?`,
      [req.user.userId]
    );
    const accountHasAccess = isOwner(req.user.userId) || (userInfo.length > 0 && !userInfo[0].suspended_at &&
      (userInfo[0].billing_expires || (userInfo[0].free_trial_ends && new Date(userInfo[0].free_trial_ends) > new Date())));
    const maxMB = userInfo.length ? userInfo[0].max_storage_mb : 1024;
    const storageAlerts = containers
      .filter(c => (c.storage_used_mb || 0) >= Math.floor(maxMB * 0.9))
      .map(c => ({ id: c.id, name: c.name, usedMB: c.storage_used_mb, maxMB }));

    res.json({
      containers: containersWithSubs,
      total: containersWithSubs.length,
      storageAlerts,
      coins: userInfo.length ? userInfo[0].coins : 0
    });

  } catch (error) {
    console.error('Error listing containers:', error);
    res.status(500).json({
      error: 'Failed to list containers'
    });
  }
});

// Obter stats de todos os containers running
router.get('/stats/all', async (req, res) => {
  try {
    const containers = await database.query(
      `SELECT id, name, type FROM containers 
       WHERE user_id = ? AND status = 'running'`,
      [req.user.userId]
    );

    const statsPromises = containers.map(async (container) => {
      try {
        const stats = await dockerManager.getContainerStats(container.id);
        return {
          id: container.id,
          name: container.name,
          type: container.type,
          stats
        };
      } catch {
        return {
          id: container.id,
          name: container.name,
          type: container.type,
          stats: null
        };
      }
    });

    const results = await Promise.all(statsPromises);

    res.json({ stats: results });

  } catch (error) {
    console.error('Error getting all stats:', error);
    res.status(500).json({ error: 'Failed to get stats' });
  }
});


// Nota: upgrade de armazenamento por coins foi removido — o armazenamento é
// definido pelo plano escolhido (billing). Para mais espaço, o usuário faz
// upgrade do plano em /api/billing.

// Obter detalhes de um container específico
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const containers = await database.query(
      'SELECT * FROM containers WHERE id = ? AND user_id = ?',
      [id, req.user.userId]
    );

    if (containers.length === 0) {
      return res.status(404).json({
        error: 'Container not found'
      });
    }

    const container = containers[0];

    let stats = null;
    if (container.status === 'running') {
      try {
        stats = await dockerManager.getContainerStats(id);
      } catch (statsError) {
        console.log('Could not get container stats:', statsError.message);
      }
    }

    res.json({
      container,
      stats
    });

  } catch (error) {
    console.error('Error getting container details:', error);
    res.status(500).json({
      error: 'Failed to get container details'
    });
  }
});

// Criar novo container
router.post('/', [
  body('name')
    .isLength({ min: 3, max: 100 })
    .matches(/^[a-zA-Z0-9_-\s]+$/)
    .withMessage('Name must be 3-100 characters and contain only letters, numbers, spaces, _ or -'),
  body('type')
  .isIn(['nodejs', 'python', 'php', 'api', 'bot-baileys', 'bot-wwebjs', 'bot-telegram', 'bot-discord', 'static'])
  .withMessage('Type must be nodejs, python, php, api, bot-baileys, bot-wwebjs, bot-telegram, bot-discord, or static'),  body('template')
    .optional()
    .isIn([
      'api', 'bot-baileys', 'bot-wwebjs', 'bot-telegram', 'bot-discord', 'static',
      'nodejs', 'python', 'php'
    ])
    .withMessage('Template must be api, bot-baileys, bot-wwebjs, bot-telegram, bot-discord, static, nodejs, python or php'),
  body('environment')
    .optional()
    .isObject()
    .withMessage('Environment must be an object'),
  // Sessão do bot Baileys: arquivos locais (padrão) ou MongoDB (URI própria ou banco automático)
  body('sessionStorage')
    .optional()
    .isIn(['files', 'mongodb'])
    .withMessage('sessionStorage must be files or mongodb'),
  body('mongoUri')
    .optional({ values: 'falsy' })
    .isString()
    .isLength({ max: 2048 })
    .matches(/^mongodb(\+srv)?:\/\/\S+$/)
    .withMessage('mongoUri must start with mongodb:// or mongodb+srv:// and contain no spaces'),
  body('autoCreateMongo')
    .optional()
    .isBoolean()
    .withMessage('autoCreateMongo must be a boolean')
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        error: 'Validation failed',
        details: errors.array()
      });
    }

    const { name, type, environment, template, sessionStorage, mongoUri } = req.body;
    const autoCreateMongo = req.body.autoCreateMongo === true || req.body.autoCreateMongo === 'true';
    const templateType = template || (type === 'nodejs' ? 'api' : type);
    const isBaileys = templateType === 'bot-baileys';
    const useMongo = isBaileys && sessionStorage === 'mongodb';
    if (useMongo && !!mongoUri === autoCreateMongo) {
      const msg = 'Para usar MongoDB, informe a URI do banco ou escolha criar o banco automaticamente (apenas uma das duas).';
      return res.status(400).json({ error: msg, message: msg });
    }

    const userContainers = await database.query(
      'SELECT COUNT(*) as count FROM containers WHERE user_id = ?',
      [req.user.userId]
    );

    const userInfo = await database.query(
      `SELECT u.max_containers, u.coins, u.plan, u.suspended_at, u.free_trial_ends,
              (SELECT b.expires_at FROM billing b
               WHERE b.user_id = u.id AND b.status = 'active' AND b.expires_at > NOW()
               ORDER BY b.expires_at DESC LIMIT 1) AS billing_expires
       FROM users u WHERE u.id = ?`,
      [req.user.userId]
    );

    // O billing/trial da conta é a única autoridade para criar containers.
    const accountHasAccess = isOwner(req.user.userId) || (userInfo.length > 0 && !userInfo[0].suspended_at &&
      (userInfo[0].billing_expires || (userInfo[0].free_trial_ends && new Date(userInfo[0].free_trial_ends) > new Date())));
    if (!accountHasAccess) {
      return res.status(402).json({
        error: 'Account suspended',
        message: 'Sua conta está suspensa. Renove seu plano para criar containers.',
        suspended: true
      });
    }

    if (userContainers[0].count >= userInfo[0].max_containers) {
      return res.status(403).json({
        error: 'Container limit reached',
        message: `Seu plano ${userInfo[0].plan} permite no máximo ${userInfo[0].max_containers} container(s).`
      });
    }

    const existingContainer = await database.query(
      'SELECT id FROM containers WHERE user_id = ? AND name = ?',
      [req.user.userId, name]
    );

    if (existingContainer.length > 0) {
      return res.status(409).json({
        error: 'Container name already exists'
      });
    }

    // A criação agora é limitada pelo plano (max_containers), não por coins.
    // Coins continuam sendo usados para extras (databases, upgrade de storage).
    // Bot Baileys: define onde a sessão do WhatsApp é guardada.
    // - arquivos (padrão): pasta persistente montada em /app/session
    // - mongodb: URI informada pelo usuário ou banco criado automaticamente
    const sessionEnv = {};
    let autoDb = null;
    if (isBaileys) {
      sessionEnv.SESSION_DIR = '/app/session';
      if (useMongo && autoCreateMongo) {
        // O banco automático conta na cota de databases do plano.
        const quota = await databaseManager.checkDatabaseQuota(req.user.userId);
        if (!quota.allowed) {
          const msg = `O seu plano ${quota.plan} permite no máximo ${quota.limit} database(s) e você já tem ${quota.used}. Use "Arquivo local" ou informe a URI de um MongoDB externo.`;
          return res.status(403).json({ error: msg, message: msg, limit: quota.limit, used: quota.used });
        }
        autoDb = await databaseManager.createDatabase(req.user.userId, {
          name: `${name}-sessao`.slice(0, 100),
          type: 'mongodb'
        });
        // Hostname interno do container do banco (rede Docker), não o IP público.
        sessionEnv.MONGO_URI = autoDb.internal_connection_string;
        sessionEnv.DB_NAME = autoDb.database_name;
      } else if (useMongo) {
        sessionEnv.MONGO_URI = mongoUri;
        sessionEnv.DB_NAME = 'mozhost_bot';
      }
    }
    const finalEnvironment = { ...(environment || {}), ...sessionEnv };
    let containerData;
    try {
      containerData = await dockerManager.createUserContainer(req.user.userId, {
        name,
        type: templateType, // Usar o template selecionado
        environment: finalEnvironment
      });
      if (isBaileys) {
        // Guarda no banco para o editor de variáveis e as recriações manterem estes valores.
        await database.query('UPDATE containers SET environment = ? WHERE id = ?', [
          JSON.stringify(finalEnvironment), containerData.id
        ]);
      }
      if (autoDb) {
        await databaseManager.linkToContainer(autoDb.id, containerData.id);
        // Liga o container à rede privada do banco (sem isto o hostname interno não resolve).
        await dockerManager.docker
          .getNetwork(databaseManager.getNetworkName(autoDb.id))
          .connect({ Container: containerData.dockerId });
      }
    } catch (createError) {
      // Desfaz o que foi criado para não deixar banco ou container órfãos.
      if (containerData?.id) {
        try { await dockerManager.deleteContainer(containerData.id); } catch (_e) {}
      }
      if (autoDb) {
        try { await databaseManager.deleteDatabase(autoDb.id); } catch (_e) {}
      }
      throw createError;
    }

    const subscription = await subscriptionService.getSubscriptionStatus(containerData.id);

    const responseData = {
      message: 'Container created successfully',
      container: {
        id: containerData.id,
        name,
        type,
        status: 'stopped',
        port: containerData.port,
        domain: containerData.domain,
        dockerId: containerData.dockerId
      },
      session: isBaileys ? {
        storage: useMongo ? 'mongodb' : 'files',
        database: autoDb ? { id: autoDb.id, name: autoDb.name } : null
      } : undefined,
      subscription: {
        scope: 'account',
        expiresAt: subscription.expiresAt,
        daysLeft: subscription.daysLeft,
        expired: subscription.expired
      }
    };

    console.log('📤 Resposta da API de criação:', responseData);
    res.status(201).json(responseData);

  } catch (error) {
    console.error('Error creating container:', error);
    res.status(500).json({
      error: 'Failed to create container',
      message: error.message
    });
  }
});

// Iniciar container
router.post('/:id/start', async (req, res) => {
  try {
    const { id } = req.params;

    const containers = await database.query(
      'SELECT id, name, status, plan_blocked FROM containers WHERE id = ? AND user_id = ?',
      [id, req.user.userId]
    );

    if (containers.length === 0) {
      return res.status(404).json({
        error: 'Container not found'
      });
    }

    const container = containers[0];

    // Conta suspensa (trial free expirado ou plano pago sem renovação) → não inicia containers
    const users = await database.query(
      `SELECT u.suspended_at, u.plan, u.free_trial_ends,
              (SELECT b.expires_at FROM billing b
               WHERE b.user_id = u.id AND b.status = 'active' AND b.expires_at > NOW()
               ORDER BY b.expires_at DESC LIMIT 1) as billing_expires
       FROM users u WHERE u.id = ?`,
      [req.user.userId]
    );
    const acc = users.length ? users[0] : null;
    const accountHasAccess = isOwner(req.user.userId) || (acc && !acc.suspended_at &&
      (acc.billing_expires || (acc.free_trial_ends && new Date(acc.free_trial_ends) > new Date())));

    if (!accountHasAccess) {
      return res.status(402).json({
        error: 'Account suspended',
        message: 'Sua conta está suspensa. Renove o plano para reativar seus containers.',
        suspended: true
      });
    }
    if (container.plan_blocked) {
      return res.status(403).json({
        error: 'Container blocked by plan',
        message: 'Este container foi preservado, mas excede o limite do plano atual. Faça upgrade para iniciá-lo.',
        planBlocked: true
      });
    }

    if (container.status === 'running') {
      return res.status(400).json({
        error: 'Container is already running'
      });
    }

    try {
      await dockerManager.startContainer(id);
    } catch (startError) {
      // Container Docker perdido (ex: migração de VPS, limpeza do Docker, crash)?
      // Recuperação automática: recria a partir da config no banco + arquivos do
      // usuário (que sobrevivem à migração). Só recria se o container Docker
      // realmente não existir mais — outros erros seguem o fluxo normal de erro.
      const missingDockerContainer = /no such container|not found|doesn't exist|não existe/i.test(
        `${startError.message} ${startError.statusCode || ''} ${startError.reason || ''}`
      );
      if (!missingDockerContainer) {
        throw startError;
      }

      try {
        const result = await dockerManager.recreateContainer(id);
        await notificationManager.notify(req.user.userId, {
          type: 'info',
          category: 'container',
          title: '🛠️ Container Recuperado',
          message: `Container "${container.name}" foi recriado automaticamente a partir dos seus arquivos.`
        });
        return res.json({
          message: result.reason || 'Container foi recriado automaticamente e está pronto para uso.',
          recreated: true,
          container: {
            id: container.id,
            name: container.name,
            status: 'running'
          }
        });
      } catch (recreateError) {
        return res.status(500).json({
          error: 'Container Docker não encontrado',
          message: `O container não existe mais e a recuperação automática falhou: ${recreateError.message}`
        });
      }
    }

    res.json({
      message: 'Container started successfully',
      container: {
        id: container.id,
        name: container.name,
        status: 'running'
      }
    });

  } catch (error) {
    console.error('Error starting container:', error);
    res.status(500).json({
      error: 'Failed to start container',
      message: error.message
    });
  }
});

// Parar container
router.post('/:id/stop', async (req, res) => {
  try {
    const { id } = req.params;

    const containers = await database.query(
      'SELECT id, name, status, plan_blocked FROM containers WHERE id = ? AND user_id = ?',
      [id, req.user.userId]
    );

    if (containers.length === 0) {
      return res.status(404).json({
        error: 'Container not found'
      });
    }

    const container = containers[0];

    if (container.status === 'stopped') {
      return res.status(400).json({
        error: 'Container is already stopped'
      });
    }

    await dockerManager.stopContainer(id);

    res.json({
      message: 'Container stopped successfully',
      container: {
        id: container.id,
        name: container.name,
        status: 'stopped'
      }
    });

  } catch (error) {
    console.error('Error stopping container:', error);
    res.status(500).json({
      error: 'Failed to stop container',
      message: error.message
    });
  }
});

// Reiniciar container
router.post('/:id/restart', async (req, res) => {
  try {
    const { id } = req.params;

    const containers = await database.query(
      'SELECT id, name, plan_blocked FROM containers WHERE id = ? AND user_id = ?',
      [id, req.user.userId]
    );

    if (containers.length === 0) {
      return res.status(404).json({
        error: 'Container not found'
      });
    }

    const container = containers[0];

    const accountAccess = await database.query(
      `SELECT u.suspended_at, u.free_trial_ends,
              (SELECT b.expires_at FROM billing b
               WHERE b.user_id = u.id AND b.status = 'active' AND b.expires_at > NOW()
               ORDER BY b.expires_at DESC LIMIT 1) AS billing_expires
       FROM users u WHERE u.id = ?`,
      [req.user.userId]
    );
    const accountHasAccess = isOwner(req.user.userId) || (accountAccess.length > 0 && !accountAccess[0].suspended_at &&
      (accountAccess[0].billing_expires || (accountAccess[0].free_trial_ends && new Date(accountAccess[0].free_trial_ends) > new Date())));
    if (!accountHasAccess) {
      return res.status(402).json({
        error: 'Account suspended',
        message: 'Sua conta está suspensa. Renove o plano para reativar seus containers.',
        suspended: true
      });
    }
    if (container.plan_blocked) {
      return res.status(403).json({
        error: 'Container blocked by plan',
        message: 'Este container excede o limite do plano atual. Faça upgrade para iniciá-lo.',
        planBlocked: true
      });
    }

    // Verificar se container Docker existe
    const containerData = await database.query(
      'SELECT docker_container_id, type FROM containers WHERE id = ?',
      [id]
    );

    if (containerData.length && containerData[0].docker_container_id) {
      try {
        const dockerContainer = dockerManager.docker.getContainer(containerData[0].docker_container_id);
        await dockerContainer.inspect();
      } catch (inspectError) {
        return res.status(500).json({
          error: 'Container Docker não encontrado',
          message: `O container Docker "${containerData[0].docker_container_id}" não existe mais. Use a opção "Recriar" ou clique em Iniciar para recuperá-lo automaticamente sem perder arquivos.`,
          missingDockerContainer: true
        });
      }
    }

    try {
      await dockerManager.stopContainer(id);
    } catch (stopError) {
      // Container já estava parado
    }

    await dockerManager.startContainer(id);

    // ✨ NOVO: Notificar restart
    await notificationManager.notify(req.user.userId, {
      type: 'info',
      category: 'container',
      title: '🔄 Container Reiniciado',
      message: `Container "${container.name}" foi reiniciado com sucesso.`
    });

    res.json({
      message: 'Container restarted successfully',
      container: {
        id: container.id,
        name: container.name,
        status: 'running'
      }
    });

  } catch (error) {
    console.error('Error restarting container:', error);
    res.status(500).json({
      error: 'Failed to restart container',
      message: error.message
    });
  }
});

// Recriar container Docker perdido (ex: após migração de VPS)
// Os arquivos (user-data) e a config no banco sobrevivem; só o processo Docker morre.
router.post('/:id/recreate', async (req, res) => {
  try {
    const { id } = req.params;

    const containers = await database.query(
      'SELECT id, name, plan_blocked FROM containers WHERE id = ? AND user_id = ?',
      [id, req.user.userId]
    );

    if (containers.length === 0) {
      return res.status(404).json({
        error: 'Container not found'
      });
    }

    const result = await dockerManager.recreateContainer(id);

    await notificationManager.notify(req.user.userId, {
      type: 'info',
      category: 'container',
      title: '🛠️ Container Recriado',
      message: `Container "${containers[0].name}" foi recriado com sucesso a partir dos seus arquivos.`
    });

    res.json({
      message: result.reason || 'Container recriado com sucesso',
      ...result
    });

  } catch (error) {
    console.error('Error recreating container:', error);
    res.status(500).json({
      error: 'Failed to recreate container',
      message: error.message
    });
  }
});

// Obter logs do container
router.get('/:id/logs', async (req, res) => {
  try {
    const { id } = req.params;
    const { tail = 100 } = req.query;

    const containers = await database.query(
      'SELECT id FROM containers WHERE id = ? AND user_id = ?',
      [id, req.user.userId]
    );

    if (containers.length === 0) {
      return res.status(404).json({
        error: 'Container not found'
      });
    }

    const logs = await dockerManager.getContainerLogs(id, parseInt(tail));

    res.json({
      logs: logs.split('\n').filter(line => line.trim()).slice(-parseInt(tail))
    });

  } catch (error) {
    console.error('Error getting container logs:', error);
    res.status(500).json({
      error: 'Failed to get container logs',
      message: error.message
    });
  }
});

// Deletar container
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const containers = await database.query(
      'SELECT id, name FROM containers WHERE id = ? AND user_id = ?',
      [id, req.user.userId]
    );

    if (containers.length === 0) {
      return res.status(404).json({
        error: 'Container not found'
      });
    }

    await dockerManager.deleteContainer(id);

    res.json({
      message: 'Container deleted successfully'
    });

  } catch (error) {
    console.error('Error deleting container:', error);
    res.status(500).json({
      error: 'Failed to delete container',
      message: error.message
    });
  }
});

// Atualizar configurações do container
router.patch('/:id', [
  body('name')
    .optional()
    .isLength({ min: 3, max: 100 })
    .matches(/^[a-zA-Z0-9_-\s]+$/),
  body('environment')
    .optional()
    .isObject(),
  body('auto_restart')
    .optional()
    .isBoolean()
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        error: 'Validation failed',
        details: errors.array()
      });
    }

    const { id } = req.params;
    const { name, environment, auto_restart } = req.body;

    const containers = await database.query(
      'SELECT id FROM containers WHERE id = ? AND user_id = ?',
      [id, req.user.userId]
    );

    if (containers.length === 0) {
      return res.status(404).json({
        error: 'Container not found'
      });
    }

    const updates = [];
    const values = [];

    if (name) {
      updates.push('name = ?');
      values.push(name);
    }

    if (environment) {
      updates.push('environment = ?');
      values.push(JSON.stringify(environment));
    }

    if (typeof auto_restart !== 'undefined') {
      updates.push('auto_restart = ?');
      values.push(auto_restart);
    }

    if (updates.length === 0) {
      return res.status(400).json({
        error: 'No valid fields to update'
      });
    }

    updates.push('updated_at = NOW()');
    values.push(id);

    await database.query(
      `UPDATE containers SET ${updates.join(', ')} WHERE id = ?`,
      values
    );

    // ✨ NOVO: Auto-aplicar env vars (Vercel-like): recria container se necessário
    if (environment !== undefined) {
      try {
        await dockerManager.applyEnvironmentVariables(id, environment);
      } catch (error) {
        console.error(`⚠️ Configurações salvas, mas falhou ao reaplicar vars:`, error.message);
        return res.status(500).json({
          error: 'Configurações salvas no banco, mas falhou ao reaplicar no container',
          details: error.message
        });
      }
    }

    res.json({
      message: 'Container updated successfully'
    });

  } catch (error) {
    console.error('Error updating container:', error);
    res.status(500).json({
      error: 'Failed to update container'
    });
  }
});

// A renovação é feita no plano da conta (/api/billing), nunca em um container.
router.post('/:id/renew', (req, res) => {
    return res.status(410).json({
      error: 'Container renewal removed',
      message: 'Containers não possuem renovação individual. Renove o plano da conta em /billing.'
    });
});

module.exports = router;
