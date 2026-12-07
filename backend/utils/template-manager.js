// utils/template-manager.js
const fs = require('fs-extra');
const path = require('path');

class TemplateManager {
  constructor() {
    this.templatesPath = path.join(__dirname, '../templates');
  }

  /**
   * Obter template baseado no tipo
   * @param {string} type - 'api', 'bot-baileys', 'bot-wwebjs'
   */
  async getTemplate(type) {
    const templates = {
      'api': this.getApiTemplate(),
      'bot-baileys': this.getBaileysTemplate(),
      'bot-wwebjs': this.getWWEBJSTemplate(),
      'bot-telegram': this.getTelegramTemplate(),
      'bot-discord': this.getDiscordTemplate()
    };

    if (!templates[type]) {
      throw new Error(`Template type "${type}" not found`);
    }

    return templates[type];
  }

  /**
   * Aplicar template ao container
   * @param {string} containerPath - Caminho do container
   * @param {string} templateType - Tipo do template
   */
  async applyTemplate(containerPath, templateType) {
    const template = await this.getTemplate(templateType);

    // Criar diretórios necessários
    for (const dir of template.directories || []) {
      await fs.ensureDir(path.join(containerPath, dir));
    }

    // Criar arquivos
    for (const [filename, content] of Object.entries(template.files)) {
      const filePath = path.join(containerPath, filename);
      await fs.writeFile(filePath, content);
    }

    console.log(`✅ Template "${templateType}" aplicado em ${containerPath}`);

    return {
      packageJson: template.packageJson,
      startCommand: template.startCommand,
      readme: template.readme
    };
  }

  // ============================================
  // TEMPLATE: API (Express)
  // ============================================
  getApiTemplate() {
    return {
      directories: [],
      files: {
        'index.js': `
        require('dotenv').config()
        const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

app.get('/', (req, res) => {
  res.json({
    message: 'Hello from MozHost!',
    timestamp: new Date().toISOString(),
    status: 'online'
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    uptime: process.uptime(),
    memory: process.memoryUsage()
  });
});

app.listen(PORT, () => {
  console.log(\`🚀 Server running on port \${PORT}\`);
});`,

        'package.json': JSON.stringify({
          name: 'mozhost-api',
          version: '1.0.0',
          main: 'index.js',
          scripts: {
            start: 'node index.js',
            dev: 'nodemon index.js'
          },
          dependencies: {
            express: '^4.18.2',
            dotenv: '^16.0.0'
          },
          devDependencies: {
            nodemon: '^3.0.1'
          }
        }, null, 2),

        'README.md': `# MozHost API

API criada automaticamente pelo MozHost.

## Endpoints

- \`GET /\` - Endpoint principal
- \`GET /health\` - Status da aplicação

## Como usar

1. Adicione suas rotas no arquivo \`index.js\`
2. Instale dependências: \`npm install <pacote>\`
3. Reinicie o container para aplicar mudanças

## Documentação

- [Express.js](https://expressjs.com/)
- [MozHost Docs](https://docs.mozhost.shop)
`
      },
      packageJson: {
        name: 'mozhost-api',
        version: '1.0.0',
        main: 'index.js',
        scripts: {
          start: 'node index.js'
        },
        dependencies: {
          express: '^4.18.2',
          dotenv: '^16.0.0'
        }
      },
      startCommand: 'npm start',
      readme: 'API Express básica criada pelo MozHost'
    };
  }

  // ============================================
  // TEMPLATE: Bot Baileys (ATUALIZADO)
  // ============================================
  getBaileysTemplate() {
    return {
      directories: ['commands', 'utils'],
      files: {
        'index.js': `
        require('dotenv').config();
        const { default: makeWASocket, DisconnectReason, initAuthCreds, BufferJSON, proto, useMultiFileAuthState } = require('baileys');
const P = require('pino');
const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode');

const prefix = process.env.PREFIX || '!';
const ownerNumber = process.env.OWNER_NUMBER || '';
const MONGO_URI = process.env.MONGO_URI || '';
const DB_NAME = process.env.DB_NAME || 'mozhost_bot';
const COLLECTION_NAME = 'sessao';
// Sessão do WhatsApp: MongoDB se MONGO_URI estiver definida, senão arquivos locais.
const USE_MONGO = !!MONGO_URI;
// Pasta de sessão persistente (montada pelo MozHost em /app/session, fora do código,
// para sobreviver a reinício, recriação e deploy). Sem a montagem, usa ./auth.
const SESSION_DIR = process.env.SESSION_DIR || (fs.existsSync('/app/session') ? '/app/session' : './auth');

// Arquivos de estado
const QR_FILE = './qr.txt';
const STATE_FILE = './bot-state.json';

// ============================================
// MONGO AUTH STATE
// ============================================
const useMongoAuthState = async (collection) => {
  const readData = async (id) => {
    const data = await collection.findOne({ _id: id });
    if (!data) return null;
    return JSON.parse(JSON.stringify(data.value), BufferJSON.reviver);
  };

  const writeData = async (id, value) => {
    await collection.updateOne(
      { _id: id },
      { $set: { value: JSON.parse(JSON.stringify(value, BufferJSON.replacer)) } },
      { upsert: true }
    );
  };

  const removeData = async (id) => {
    await collection.deleteOne({ _id: id });
  };

  const creds = (await readData('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(\`\${type}-\${id}\`);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const key = \`\${category}-\${id}\`;
              tasks.push(value ? writeData(key, value) : removeData(key));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: async () => {
      await writeData('creds', creds);
    },
  };
};

// ============================================
// SALVAR ESTADO
// ============================================
function saveState(state) {
  try {
    const dataToSave = { ...state, timestamp: new Date().toISOString() };
    fs.writeFileSync(STATE_FILE, JSON.stringify(dataToSave, null, 2));
    console.log('💾 Estado salvo:', dataToSave.connected ? 'Conectado' : 'Desconectado');
  } catch (error) {
    console.error('❌ Erro ao salvar estado:', error);
  }
}

// ============================================
// SALVAR QR CODE
// ============================================
async function saveQRCode(qr) {
  try {
    console.log('🔄 Gerando QR Code...');
    const qrDataURL = await qrcode.toDataURL(qr);
    fs.writeFileSync(QR_FILE, qrDataURL);
    console.log('✅ QR Code salvo em qr.txt');
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      connected: false,
      qr: qrDataURL,
      timestamp: new Date().toISOString()
    }, null, 2));
    console.log('📱 QR Code disponível! Verifique o painel.');
  } catch (error) {
    console.error('❌ Erro ao salvar QR Code:', error);
  }
}

// ============================================
// CARREGAR COMANDOS DINAMICAMENTE
// ============================================
const commands = new Map();

function loadCommands() {
  const commandsPath = path.join(__dirname, 'commands');

  if (!fs.existsSync(commandsPath)) {
    console.warn('⚠️ Pasta de comandos não encontrada. Criando...');
    fs.mkdirSync(commandsPath, { recursive: true });
    return;
  }

  const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

  if (commandFiles.length === 0) {
    console.warn('⚠️ Nenhum comando encontrado');
    return;
  }

  for (const file of commandFiles) {
    try {
      const command = require(path.join(commandsPath, file));
      commands.set(command.name, command);
      console.log(\`✅ Comando carregado: \${command.name}\`);
    } catch (error) {
      console.error(\`❌ Erro ao carregar comando \${file}:\`, error.message);
    }
  }
}

// ============================================
// HANDLER DE MENSAGENS
// ============================================
async function handleMessage(sock, msg) {
  if (!msg.message || msg.key.fromMe) return;

  const text = msg.message.conversation ||
               msg.message.extendedTextMessage?.text || '';

  if (!text.startsWith(prefix)) return;

  const [cmdName, ...args] = text.slice(prefix.length).trim().split(' ');
  const command = commands.get(cmdName.toLowerCase());

  if (!command) return;

  try {
    console.log(\`📨 Executando comando: \${cmdName}\`);
    await command.execute(sock, msg, args);
  } catch (error) {
    console.error(\`❌ Erro ao executar comando \${cmdName}:\`, error);
    await sock.sendMessage(msg.key.remoteJid, {
      text: \`❌ Erro ao executar comando: \${error.message}\`
    });
  }
}

// ============================================
// CONEXÃO COM WHATSAPP
// ============================================
async function connectToWhatsApp(collection) {
  // Sessão salva no MongoDB (se configurado) ou em arquivos locais persistentes
  const { state, saveCreds } = USE_MONGO
    ? await useMongoAuthState(collection)
    : await useMultiFileAuthState(SESSION_DIR);

  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    logger: P({ level: 'silent' }),
    browser: ['MozHost Bot', 'Chrome', '1.0.0']
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('📱 Novo QR Code gerado!');
      await saveQRCode(qr);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log('❌ Conexão fechada.');
      console.log('🔄 Reconectar?', shouldReconnect);

      saveState({
        connected: false,
        reason: lastDisconnect?.error?.message || 'Desconectado'
      });

      if (fs.existsSync(QR_FILE)) {
        fs.unlinkSync(QR_FILE);
        console.log('🗑️ QR Code antigo removido');
      }

      if (shouldReconnect) {
        console.log('⏳ Reconectando em 3 segundos...');
        setTimeout(() => connectToWhatsApp(collection), 3000);
      } else {
        // Limpar a sessão ao deslogar
        console.log('Bot deslogado. Limpando sessão...');
        if (USE_MONGO) {
          await collection.deleteMany({});
        } else {
          // Apaga o conteúdo (a pasta pode ser um volume montado e não pode ser removida)
          for (const entry of fs.readdirSync(SESSION_DIR)) {
            fs.rmSync(path.join(SESSION_DIR, entry), { recursive: true, force: true });
          }
        }
        console.log('Sessão removida. Reinicie o bot para escanear novo QR.');
      }
    }

    else if (connection === 'open') {
      console.log('✅ Conectado ao WhatsApp!');

      const me = sock.user;
      const botNumber = me.id.split(':')[0];
      const botName = me.name || me.verifiedName || 'Bot';

      console.log(\`📱 Número: \${botNumber}\`);
      console.log(\`👤 Nome: \${botName}\`);

      saveState({
        connected: true,
        number: botNumber,
        name: botName,
        device: 'WhatsApp'
      });

      if (fs.existsSync(QR_FILE)) {
        fs.unlinkSync(QR_FILE);
        console.log('🗑️ QR Code removido (já conectado)');
      }
    }

    else if (connection === 'connecting') {
      console.log('🔄 Conectando...');
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    const msg = messages[0];
    await handleMessage(sock, msg);
  });

  return sock;
}

// ============================================
// INICIALIZAÇÃO
// ============================================
async function start() {
  console.log('');
  console.log('╔════════════════════════════════════╗');
  console.log('║   🤖 MozHost Bot (Baileys)        ║');
  console.log('╚════════════════════════════════════╝');
  console.log('');
  console.log(\`📌 Prefix: \${prefix}\`);
  console.log(\`👤 Owner: \${ownerNumber || 'Não configurado'}\`);
  console.log('');

  // Sessão: MongoDB (se MONGO_URI definida) ou arquivos locais
  let collection = null;
  if (USE_MONGO) {
    let MongoClient;
    try {
      ({ MongoClient } = require('mongodb'));
    } catch (e) {
      console.error('❌ Pacote "mongodb" não instalado. Rode: npm install mongodb');
      process.exit(1);
    }
    console.log('🔄 Sessão: MongoDB. Conectando...');
    try {
      const client = new MongoClient(MONGO_URI);
      await client.connect();
      collection = client.db(DB_NAME).collection(COLLECTION_NAME);
      console.log('✅ MongoDB conectado!');
    } catch (e) {
      console.error('❌ Falha ao conectar ao MongoDB. Confira a MONGO_URI no .env: ' + e.message);
      process.exit(1);
    }
  } else {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    console.log('🔄 Sessão: arquivos locais (' + SESSION_DIR + ')');
  }

  // Criar diretórios necessários
  if (!fs.existsSync('./commands')) {
    fs.mkdirSync('./commands', { recursive: true });
    console.log('📁 Criado: ./commands');
  }

  // Carregar comandos
  loadCommands();
  console.log(\`✅ \${commands.size} comando(s) carregado(s)\`);
  console.log('');

  // Conectar ao WhatsApp
  console.log('🔄 Iniciando conexão...');
  await connectToWhatsApp(collection);
}

process.on('uncaughtException', (err) => {
  console.error('❌ Erro não capturado:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('❌ Promise rejeitada:', err);
});

start().catch(err => {
  console.error('❌ Erro fatal ao iniciar bot:', err);
  process.exit(1);
});

        `,

        'commands/ping.js': `module.exports = {
  name: 'ping',
  description: 'Testa a velocidade de resposta do bot',

  async execute(sock, msg, args) {
    const start = Date.now();

    const sentMsg = await sock.sendMessage(msg.key.remoteJid, {
      text: '🏓 Pong!'
    });

    const latency = Date.now() - start;

    await sock.sendMessage(msg.key.remoteJid, {
      text: \`🏓 Pong!\\n⏱️ Latência: \${latency}ms\`,
      edit: sentMsg.key
    });
  }
};`,

        'commands/menu.js': `module.exports = {
  name: 'menu',
  description: 'Mostra o menu de comandos',

  async execute(sock, msg, args) {
    const prefix = process.env.PREFIX || '!';

    const menuText = \`
╭─「 📋 MENU DO BOT 」
│
│ 📌 *Comandos Disponíveis:*
│
│ • \${prefix}ping
│   └ Testa a velocidade do bot
│
│ • \${prefix}menu
│   └ Mostra este menu
│
│ • \${prefix}info
│   └ Informações do bot
│
╰────────────────────

🤖 *Bot criado com MozHost*
🌐 mozhost.shop
    \`.trim();

    await sock.sendMessage(msg.key.remoteJid, {
      text: menuText
    });
  }
};`,

        'commands/info.js': `module.exports = {
  name: 'info',
  description: 'Informações sobre o bot',

  async execute(sock, msg, args) {
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const seconds = Math.floor(uptime % 60);

    const infoText = \`
╭─「 ℹ️ INFORMAÇÕES 」
│
│ 🤖 *Bot:* MozHost Baileys
│ ⏱️ *Uptime:* \${hours}h \${minutes}m \${seconds}s
│ 📦 *Versão:* 1.0.0
│ 🔧 *Plataforma:* Baileys
│ 🌐 *Host:* MozHost
│
╰────────────────────
    \`.trim();

    await sock.sendMessage(msg.key.remoteJid, {
      text: infoText
    });
  }
};`,

        'utils/helper.js': `/**
 * Funções auxiliares para o bot
 */

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  return \`\${days}d \${hours}h \${minutes}m \${secs}s\`;
}

function isOwner(number, ownerNumber) {
  return number.includes(ownerNumber);
}

module.exports = {
  sleep,
  formatUptime,
  isOwner
};`,

        '.env.example': `# Configurações do Bot
PREFIX=!
OWNER_NUMBER=5511999999999

# MozHost
BOT_NAME=MozHost Bot
BOT_VERSION=1.0.0

# Sessão do WhatsApp
# Padrão: arquivos locais em pasta persistente (não precisa configurar nada).
# Para guardar a sessão no MongoDB, preencha MONGO_URI (e opcionalmente DB_NAME).
# Deixe MONGO_URI vazia para usar arquivos.
# MONGO_URI=mongodb+srv://usuario:senha@cluster.mongodb.net
# DB_NAME=mozhost_bot`,

        'package.json': JSON.stringify({
          name: 'mozhost-baileys-bot',
          version: '1.0.0',
          main: 'index.js',
          scripts: {
            start: 'node index.js'
          },
          dependencies: {
            'baileys': 'latest',
            'pino': '^8.16.1',
            'qrcode-terminal': '^0.12.0',
            'qrcode': '^1.5.3',
            'dotenv': '^16.0.0',
            'mongodb': '^6.12.0'
          }
        }, null, 2),

        'README.md': `# MozHost Bot - Baileys

Bot de WhatsApp criado com Baileys pelo MozHost.

## 🚀 Como Usar

1. Acesse a aba **QR Code** no painel
2. Escaneie o QR Code com seu WhatsApp
3. Pronto! Seu bot está online

## 📋 Comandos Disponíveis

- \`!ping\` - Testa a velocidade do bot
- \`!menu\` - Mostra o menu de comandos
- \`!info\` - Informações do bot

## 🔧 Adicionar Novos Comandos

1. Crie um arquivo em \`commands/seucomando.js\`
2. Use este template:

\`\`\`javascript
module.exports = {
  name: 'seucomando',
  description: 'Descrição do comando',

  async execute(sock, msg, args) {
    await sock.sendMessage(msg.key.remoteJid, {
      text: 'Resposta do comando'
    });
  }
};
\`\`\`

3. Reinicie o bot

## 📚 Documentação

- [Baileys](https://github.com/WhiskeySockets/Baileys)
- [MozHost](https://mozhost.shop)

## 🆘 Suporte

Dúvidas? Entre em contato pelo painel MozHost!
`
      },
      packageJson: {
        name: 'mozhost-baileys-bot',
        version: '1.0.0',
        main: 'index.js',
        scripts: {
          start: 'node index.js'
        },
        dependencies: {
          'baileys': 'latest',
          'pino': '^8.16.1',
          'qrcode-terminal': '^0.12.0',
          'qrcode': '^1.5.3',
          'dotenv': '^16.0.0',
          'mongodb': '^6.12.0'
        }
      },
      startCommand: 'npm start',
      readme: 'Bot de WhatsApp usando Baileys'
    };
  }

  // ============================================
  // TEMPLATE: Bot WWEB.JS (ATUALIZADO)
  // ============================================
  getWWEBJSTemplate() {
    return {
      directories: ['commands', 'utils'],
      files: {

        'index.js': `const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcodeTerminal = require('qrcode-terminal');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');

const prefix = process.env.PREFIX || '!';
const ownerNumber = process.env.OWNER_NUMBER || '';

// Arquivos de estado
const QR_FILE = './qr.txt';
const STATE_FILE = './bot-state.json';

// ============================================
// SALVAR ESTADO
// ============================================
function saveState(state) {
  try {
    const dataToSave = {
      ...state,
      timestamp: new Date().toISOString()
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(dataToSave, null, 2));
    console.log('💾 Estado salvo:', dataToSave.connected ? 'Conectado' : 'Desconectado');
  } catch (error) {
    console.error('❌ Erro ao salvar estado:', error);
  }
}

// ============================================
// SALVAR QR CODE
// ============================================
async function saveQRCode(qr) {
  try {
    console.log('🔄 Gerando QR Code...');
    
    // Gerar QR Code como Data URL
    const qrDataURL = await qrcode.toDataURL(qr);
    
    // Salvar em arquivo separado
    fs.writeFileSync(QR_FILE, qrDataURL);
    console.log('✅ QR Code salvo em qr.txt');

    // Atualizar estado
    const state = {
      connected: false,
      qr: qrDataURL,
      timestamp: new Date().toISOString()
    };
    
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    console.log('📱 QR Code disponível! Verifique o painel.');

  } catch (error) {
    console.error('❌ Erro ao salvar QR Code:', error);
  }
}

// ============================================
// CARREGAR COMANDOS DINAMICAMENTE
// ============================================
const commands = new Map();

function loadCommands() {
  const commandsPath = path.join(__dirname, 'commands');
  
  if (!fs.existsSync(commandsPath)) {
    console.warn('⚠️ Pasta de comandos não encontrada. Criando...');
    fs.mkdirSync(commandsPath, { recursive: true });
    return;
  }
  
  const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

  if (commandFiles.length === 0) {
    console.warn('⚠️ Nenhum comando encontrado');
    return;
  }

  for (const file of commandFiles) {
    try {
      const command = require(path.join(commandsPath, file));
      commands.set(command.name, command);
      console.log(\`✅ Comando carregado: \${command.name}\`);
    } catch (error) {
      console.error(\`❌ Erro ao carregar comando \${file}:\`, error.message);
    }
  }
}

// ============================================
// INICIALIZAR CLIENT
// ============================================
const client = new Client({
  authStrategy: new LocalAuth({
    dataPath: './auth'
  }),
  puppeteer: {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--single-process',
      '--disable-gpu'
    ]
  }
});

// ============================================
// EVENTOS
// ============================================
client.on('qr', async (qr) => {
  console.log('📱 QR Code gerado!');
  qrcodeTerminal.generate(qr, { small: true });
  await saveQRCode(qr);
});

client.on('ready', async () => {
  console.log('✅ Bot conectado ao WhatsApp!');

  // Obter informações do bot
  const info = client.info;
  const botNumber = info.wid.user;
  const botName = info.pushname || 'Bot';

  console.log(\`📱 Número: \${botNumber}\`);
  console.log(\`👤 Nome: \${botName}\`);

  // Salvar estado conectado
  saveState({
    connected: true,
    number: botNumber,
    name: botName,
    device: info.platform || 'WhatsApp'
  });

  // Limpar QR Code
  if (fs.existsSync(QR_FILE)) {
    fs.unlinkSync(QR_FILE);
    console.log('🗑️ QR Code removido (já conectado)');
  }

  console.log(\`📌 Prefix: \${prefix}\`);
});

client.on('authenticated', () => {
  console.log('🔐 Autenticado com sucesso!');
});

client.on('auth_failure', (msg) => {
  console.error('❌ Falha na autenticação:', msg);

  saveState({
    connected: false,
    error: 'Falha na autenticação',
    timestamp: new Date().toISOString()
  });
});

client.on('disconnected', (reason) => {
  console.log('❌ Bot desconectado:', reason);

  saveState({
    connected: false,
    reason: reason
  });

  // Limpar QR Code
  if (fs.existsSync(QR_FILE)) {
    fs.unlinkSync(QR_FILE);
  }
});

// ============================================
// HANDLER DE MENSAGENS
// ============================================
client.on('message', async (msg) => {
  if (!msg.body.startsWith(prefix)) return;

  const [cmdName, ...args] = msg.body.slice(prefix.length).trim().split(' ');
  const command = commands.get(cmdName.toLowerCase());

  if (!command) return;

  try {
    console.log(\`📨 Executando comando: \${cmdName}\`);
    await command.execute(client, msg, args);
  } catch (error) {
    console.error(\`❌ Erro ao executar comando \${cmdName}:\`, error);
    await msg.reply(\`❌ Erro ao executar comando: \${error.message}\`);
  }
});

// ============================================
// INICIALIZAÇÃO
// ============================================
async function start() {
  console.log('');
  console.log('╔════════════════════════════════════╗');
  console.log('║   🤖 MozHost Bot (WWEB.JS)        ║');
  console.log('╚════════════════════════════════════╝');
  console.log('');
  console.log(\`📌 Prefix: \${prefix}\`);
  console.log(\`👤 Owner: \${ownerNumber || 'Não configurado'}\`);
  console.log('');

  // Criar diretórios necessários
  const dirs = ['./auth', './commands'];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      console.log(\`📁 Criado: \${dir}\`);
    }
  }

  // Carregar comandos
  loadCommands();
  console.log(\`✅ \${commands.size} comando(s) carregado(s)\`);
  console.log('');

  // Inicializar cliente
  console.log('🔄 Inicializando cliente WhatsApp...');
  client.initialize();
}

// Tratamento de erros
process.on('uncaughtException', (err) => {
  console.error('❌ Erro não capturado:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('❌ Promise rejeitada:', err);
});

// Iniciar
start().catch(err => {
  console.error('❌ Erro fatal ao iniciar bot:', err);
  process.exit(1);
});`,

        'commands/ping.js': `module.exports = {
  name: 'ping',
  description: 'Testa a velocidade de resposta do bot',

  async execute(client, msg, args) {
    const start = Date.now();
    const sentMsg = await msg.reply('🏓 Pong!');
    const latency = Date.now() - start;

    await sentMsg.edit(\`🏓 Pong!\\n⏱️ Latência: \${latency}ms\`);
  }
};`,

        'commands/menu.js': `module.exports = {
  name: 'menu',
  description: 'Mostra o menu de comandos',

  async execute(client, msg, args) {
    const prefix = process.env.PREFIX || '!';

    const menuText = \`
╭─「 📋 MENU DO BOT 」
│
│ 📌 *Comandos Disponíveis:*
│
│ • \${prefix}ping
│   └ Testa a velocidade do bot
│
│ • \${prefix}menu
│   └ Mostra este menu
│
│ • \${prefix}info
│   └ Informações do bot
│
│ • \${prefix}sticker
│   └ Cria sticker (responda imagem)
│
╰────────────────────

🤖 *Bot criado com MozHost*
🌐 mozhost.shop
    \`.trim();

    await msg.reply(menuText);
  }
};`,

        'commands/info.js': `module.exports = {
  name: 'info',
  description: 'Informações sobre o bot',

  async execute(client, msg, args) {
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const seconds = Math.floor(uptime % 60);

    const info = await client.getState();

    const infoText = \`
╭─「 ℹ️ INFORMAÇÕES 」
│
│ 🤖 *Bot:* MozHost WWEB.JS
│ ⏱️ *Uptime:* \${hours}h \${minutes}m \${seconds}s
│ 📦 *Versão:* 1.0.0
│ 🔧 *Plataforma:* whatsapp-web.js
│ 📱 *Status:* \${info}
│ 🌐 *Host:* MozHost
│
╰────────────────────
    \`.trim();

    await msg.reply(infoText);
  }
};`,

        'commands/sticker.js': `const { MessageMedia } = require('whatsapp-web.js');

module.exports = {
  name: 'sticker',
  description: 'Cria um sticker a partir de uma imagem',

  async execute(client, msg, args) {
    if (!msg.hasQuotedMsg && !msg.hasMedia) {
      return msg.reply('❌ Responda uma imagem ou envie uma imagem com o comando!');
    }

    let media;

    if (msg.hasQuotedMsg) {
      const quotedMsg = await msg.getQuotedMessage();
      if (!quotedMsg.hasMedia) {
        return msg.reply('❌ A mensagem respondida precisa ser uma imagem!');
      }
      media = await quotedMsg.downloadMedia();
    } else {
      media = await msg.downloadMedia();
    }

    if (!media.mimetype.startsWith('image/')) {
      return msg.reply('❌ Apenas imagens são suportadas!');
    }

    await msg.reply('⏳ Criando sticker...');

    await client.sendMessage(msg.from, media, {
      sendMediaAsSticker: true,
      stickerName: 'MozHost Bot',
      stickerAuthor: 'mozhost.shop'
    });
  }
};`,

        'utils/helper.js': `/**
 * Funções auxiliares para o bot
 */

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  return \`\${days}d \${hours}h \${minutes}m \${secs}s\`;
}

function isOwner(number, ownerNumber) {
  return number.includes(ownerNumber);
}

module.exports = {
  sleep,
  formatUptime,
  isOwner
};`,

        '.env.example': `# Configurações do Bot
PREFIX=!
OWNER_NUMBER=5511999999999

# MozHost
BOT_NAME=MozHost Bot
BOT_VERSION=1.0.0`,

        'package.json': JSON.stringify({
          name: 'mozhost-wwebjs-bot',
          version: '1.0.0',
          main: 'index.js',
          scripts: {
            start: 'node index.js',
            dev: 'nodemon index.js'
          },
          dependencies: {
            'whatsapp-web.js': '^1.23.0',
            'qrcode-terminal': '^0.12.0',
            'qrcode': '^1.5.3',
            'dotenv': '^16.0.0'
          },
          devDependencies: {
            'nodemon': '^3.0.1'
          }
        }, null, 2),

        'README.md': `# MozHost Bot - WWEB.JS

Bot de WhatsApp criado com whatsapp-web.js pelo MozHost.

## 🚀 Como Usar

1. Acesse a aba **QR Code** no painel
2. Escaneie o QR Code com seu WhatsApp
3. Pronto! Seu bot está online

## 📋 Comandos Disponíveis

- \`!ping\` - Testa a velocidade do bot
- \`!menu\` - Mostra o menu de comandos
- \`!info\` - Informações do bot
- \`!sticker\` - Cria sticker (responda uma imagem)

## 🔧 Adicionar Novos Comandos

1. Crie um arquivo em \`commands/seucomando.js\`
2. Use este template:

\`\`\`javascript
module.exports = {
  name: 'seucomando',
  description: 'Descrição do comando',

  async execute(client, msg, args) {
    await msg.reply('Resposta do comando');
  }
};
\`\`\`

3. Reinicie o bot

## 📚 Documentação

- [whatsapp-web.js](https://wwebjs.dev/)
- [MozHost](https://mozhost.shop)

## 🆘 Suporte

Dúvidas? Entre em contato pelo painel MozHost!
`
      },
      packageJson: {
        name: 'mozhost-wwebjs-bot',
        version: '1.0.0',
        main: 'index.js',
        scripts: {
          start: 'node index.js'
        },
        dependencies: {
          'whatsapp-web.js': '^1.23.0',
          'qrcode-terminal': '^0.12.0',
          'qrcode': '^1.5.3',
          'dotenv': '^16.0.0'
        }
      },
      startCommand: 'npm start',
      readme: 'Bot de WhatsApp usando whatsapp-web.js'
    };
  }

  // ============================================
  // TEMPLATE: Bot Telegram (node-telegram-bot-api)
  // ============================================
  getTelegramTemplate() {
    return {
      directories: ['commands', 'utils'],
      files: {
        'index.js': `require('dotenv').config();
const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = process.env.OWNER_ID || '';

if (!TOKEN) {
  console.error('❌ TELEGRAM_BOT_TOKEN não configurado!');
  console.error('👉 Coloque o token do seu bot nas Variáveis de Ambiente do container no painel MozHost.');
  process.exit(1);
}

const bot = new TelegramBot(TOKEN, { polling: true });

// ============================================
// CARREGAR COMANDOS DINAMICAMENTE
// ============================================
const commands = new Map();

function loadCommands() {
  const commandsPath = path.join(__dirname, 'commands');

  if (!fs.existsSync(commandsPath)) {
    console.warn('⚠️ Pasta de comandos não encontrada. Criando...');
    fs.mkdirSync(commandsPath, { recursive: true });
    return;
  }

  const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

  if (commandFiles.length === 0) {
    console.warn('⚠️ Nenhum comando encontrado');
    return;
  }

  for (const file of commandFiles) {
    try {
      const command = require(path.join(commandsPath, file));
      commands.set(command.name, command);
      console.log(\`✅ Comando carregado: /\${command.name}\`);
    } catch (error) {
      console.error(\`❌ Erro ao carregar comando \${file}:\`, error.message);
    }
  }
}

// ============================================
// HANDLER DE MENSAGENS
// ============================================
bot.on('message', async (msg) => {
  if (!msg.text || msg.from?.is_bot) return;

  const chatId = msg.chat.id;
  const text = msg.text.trim();

  if (!text.startsWith('/')) return;

  const [cmdName, ...args] = text.slice(1).split(' ');
  const command = commands.get(cmdName.toLowerCase());

  if (!command) return;

  try {
    console.log(\`📨 Executando comando: /\${cmdName}\`);
    await command.execute(bot, msg, args);
  } catch (error) {
    console.error(\`❌ Erro ao executar /\${cmdName}:\`, error);
    await bot.sendMessage(chatId, \`❌ Erro ao executar comando: \${error.message}\`);
  }
});

// ============================================
// INICIALIZAÇÃO
// ============================================
async function start() {
  console.log('');
  console.log('╔════════════════════════════════════╗');
  console.log('║   🤖 MozHost Bot (Telegram)       ║');
  console.log('╚════════════════════════════════════╝');
  console.log('');

  loadCommands();
  console.log(\`✅ \${commands.size} comando(s) carregado(s)\`);
  console.log('');

  const me = await bot.getMe();
  console.log(\`✅ Bot @\${me.username} conectado ao Telegram!\`);
  console.log(\`📌 Comandos: \${[...commands.keys()].map(c => '/' + c).join(', ')}\`);
}

process.on('uncaughtException', (err) => {
  console.error('❌ Erro não capturado:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('❌ Promise rejeitada:', err);
});

start().catch(err => {
  console.error('❌ Erro fatal ao iniciar bot:', err);
  process.exit(1);
});
`,

        'commands/ping.js': `module.exports = {
  name: 'ping',
  description: 'Testa a velocidade de resposta do bot',

  async execute(bot, msg, args) {
    const start = Date.now();
    const sentMsg = await bot.sendMessage(msg.chat.id, '🏓 Pong!');
    const latency = Date.now() - start;

    await bot.editMessageText(\`🏓 Pong!\\n⏱️ Latência: \${latency}ms\`, {
      chat_id: msg.chat.id,
      message_id: sentMsg.message_id
    });
  }
};`,

        'commands/menu.js': `module.exports = {
  name: 'menu',
  description: 'Mostra o menu de comandos',

  async execute(bot, msg, args) {
    const menuText = [
      '📋 *MENU DO BOT*',
      '',
      '• /ping — Testa a velocidade do bot',
      '• /menu — Mostra este menu',
      '• /info — Informações do bot',
      '• /echo <texto> — Repete uma mensagem',
      '',
      '🤖 *Bot criado com MozHost*',
      '🌐 mozhost.shop'
    ].join('\\n');

    await bot.sendMessage(msg.chat.id, menuText, { parse_mode: 'Markdown' });
  }
};`,

        'commands/info.js': `module.exports = {
  name: 'info',
  description: 'Informações sobre o bot',

  async execute(bot, msg, args) {
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const seconds = Math.floor(uptime % 60);

    const me = await bot.getMe();

    const infoText = [
      'ℹ️ *INFORMAÇÕES*',
      '',
      \`🤖 *Bot:* @\${me.username}\`,
      \`⏱️ *Uptime:* \${hours}h \${minutes}m \${seconds}s\`,
      '📦 *Versão:* 1.0.0',
      '🔧 *Plataforma:* Telegram',
      '🌐 *Host:* MozHost'
    ].join('\\n');

    await bot.sendMessage(msg.chat.id, infoText, { parse_mode: 'Markdown' });
  }
};`,

        'commands/echo.js': `module.exports = {
  name: 'echo',
  description: 'Repete uma mensagem',

  async execute(bot, msg, args) {
    const text = args.join(' ');

    if (!text) {
      return bot.sendMessage(msg.chat.id, '❌ Uso: /echo <texto>');
    }

    await bot.sendMessage(msg.chat.id, \`🔁 \${text}\`);
  }
};`,

        'utils/helper.js': `/**
 * Funções auxiliares para o bot
 */

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  return \`\${days}d \${hours}h \${minutes}m \${secs}s\`;
}

function isOwner(userId, ownerId) {
  return String(userId) === String(ownerId);
}

module.exports = {
  sleep,
  formatUptime,
  isOwner
};`,

        '.env.example': `# Token do bot (crie com @BotFather no Telegram)
TELEGRAM_BOT_TOKEN=123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Seu ID no Telegram (opcional)
OWNER_ID=`,

        'package.json': JSON.stringify({
          name: 'mozhost-telegram-bot',
          version: '1.0.0',
          main: 'index.js',
          scripts: {
            start: 'node index.js',
            dev: 'nodemon index.js'
          },
          dependencies: {
            'node-telegram-bot-api': '^0.64.0',
            'dotenv': '^16.0.0'
          },
          devDependencies: {
            'nodemon': '^3.0.1'
          }
        }, null, 2),

        'README.md': `# MozHost Bot - Telegram

Bot de Telegram criado com node-telegram-bot-api pelo MozHost.

## 🚀 Como Usar

1. Crie seu bot com **@BotFather** no Telegram e copie o token
2. Coloque o token na variável de ambiente \`TELEGRAM_BOT_TOKEN\`
3. Inicie o container
4. Pronto! Seu bot está online

## 📋 Comandos Disponíveis

- \`/ping\` - Testa a velocidade do bot
- \`/menu\` - Mostra o menu de comandos
- \`/info\` - Informações do bot
- \`/echo <texto>\` - Repete uma mensagem

## 🔧 Adicionar Novos Comandos

1. Crie um arquivo em \`commands/seucomando.js\`
2. Use este template:

\`\`\`javascript
module.exports = {
  name: 'seucomando',
  description: 'Descrição do comando',

  async execute(bot, msg, args) {
    await bot.sendMessage(msg.chat.id, 'Resposta do comando');
  }
};
\`\`\`

3. Reinicie o bot

## 📚 Documentação

- [node-telegram-bot-api](https://github.com/yagop/node-telegram-bot-api)
- [BotFather](https://t.me/BotFather)
- [MozHost](https://mozhost.shop)
`
      },
      packageJson: {
        name: 'mozhost-telegram-bot',
        version: '1.0.0',
        main: 'index.js',
        scripts: {
          start: 'node index.js'
        },
        dependencies: {
          'node-telegram-bot-api': '^0.64.0',
          'dotenv': '^16.0.0'
        }
      },
      startCommand: 'npm start',
      readme: 'Bot de Telegram usando node-telegram-bot-api'
    };
  }

  // ============================================
  // TEMPLATE: Bot Discord (discord.js)
  // ============================================
  getDiscordTemplate() {
    return {
      directories: ['commands', 'utils'],
      files: {
        'index.js': `require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client, GatewayIntentBits, Collection } = require('discord.js');

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const PREFIX = process.env.PREFIX || '!';

if (!TOKEN) {
  console.error('❌ DISCORD_BOT_TOKEN não configurado!');
  console.error('👉 Coloque o token do seu bot nas Variáveis de Ambiente do container no painel MozHost.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

client.commands = new Collection();

// ============================================
// CARREGAR COMANDOS DINAMICAMENTE
// ============================================
function loadCommands() {
  const commandsPath = path.join(__dirname, 'commands');

  if (!fs.existsSync(commandsPath)) {
    console.warn('⚠️ Pasta de comandos não encontrada. Criando...');
    fs.mkdirSync(commandsPath, { recursive: true });
    return;
  }

  const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

  if (commandFiles.length === 0) {
    console.warn('⚠️ Nenhum comando encontrado');
    return;
  }

  for (const file of commandFiles) {
    try {
      const command = require(path.join(commandsPath, file));
      client.commands.set(command.name, command);
      console.log(\`✅ Comando carregado: \${PREFIX}\${command.name}\`);
    } catch (error) {
      console.error(\`❌ Erro ao carregar comando \${file}:\`, error.message);
    }
  }
}

// ============================================
// HANDLER DE MENSAGENS
// ============================================
client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  if (!message.content.startsWith(PREFIX)) return;

  const [cmdName, ...args] = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = client.commands.get(cmdName.toLowerCase());

  if (!command) return;

  try {
    console.log(\`📨 Executando comando: \${PREFIX}\${cmdName}\`);
    await command.execute(client, message, args);
  } catch (error) {
    console.error(\`❌ Erro ao executar \${PREFIX}\${cmdName}:\`, error);
    await message.reply(\`❌ Erro ao executar comando: \${error.message}\`);
  }
});

// ============================================
// INICIALIZAÇÃO
// ============================================
async function start() {
  console.log('');
  console.log('╔════════════════════════════════════╗');
  console.log('║   🤖 MozHost Bot (Discord)        ║');
  console.log('╚════════════════════════════════════╝');
  console.log('');

  loadCommands();
  console.log(\`✅ \${client.commands.size} comando(s) carregado(s)\`);
  console.log('');

  await client.login(TOKEN);
}

client.once('ready', () => {
  console.log(\`✅ Bot @\${client.user.username} conectado ao Discord!\`);
  console.log(\`📌 Comandos: \${client.commands.map(c => PREFIX + c.name).join(', ')}\`);
});

process.on('uncaughtException', (err) => {
  console.error('❌ Erro não capturado:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('❌ Promise rejeitada:', err);
});

start().catch(err => {
  console.error('❌ Erro fatal ao iniciar bot:', err);
  process.exit(1);
});
`,

        'commands/ping.js': `module.exports = {
  name: 'ping',
  description: 'Testa a velocidade de resposta do bot',

  async execute(client, message, args) {
    const start = Date.now();
    const sentMsg = await message.reply('🏓 Pong!');
    const latency = Date.now() - start;

    await sentMsg.edit(\`🏓 Pong!\\n⏱️ Latência: \${latency}ms\`);
  }
};`,

        'commands/menu.js': `module.exports = {
  name: 'menu',
  description: 'Mostra o menu de comandos',

  async execute(client, message, args) {
    const prefix = process.env.PREFIX || '!';

    const menuText = [
      '📋 **MENU DO BOT**',
      '',
      \`• \${prefix}ping — Testa a velocidade do bot\`,
      \`• \${prefix}menu — Mostra este menu\`,
      \`• \${prefix}info — Informações do bot\`,
      '',
      '🤖 **Bot criado com MozHost**',
      '🌐 mozhost.shop'
    ].join('\\n');

    await message.reply(menuText);
  }
};`,

        'commands/info.js': `module.exports = {
  name: 'info',
  description: 'Informações sobre o bot',

  async execute(client, message, args) {
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const seconds = Math.floor(uptime % 60);

    const infoText = [
      'ℹ️ **INFORMAÇÕES**',
      '',
      \`🤖 **Bot:** @\${client.user.username}\`,
      \`⏱️ **Uptime:** \${hours}h \${minutes}m \${seconds}s\`,
      '📦 **Versão:** 1.0.0',
      '🔧 **Plataforma:** discord.js',
      '🌐 **Host:** MozHost'
    ].join('\\n');

    await message.reply(infoText);
  }
};`,

        'utils/helper.js': `/**
 * Funções auxiliares para o bot
 */

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  return \`\${days}d \${hours}h \${minutes}m \${secs}s\`;
}

module.exports = {
  sleep,
  formatUptime
};`,

        '.env.example': `# Token do bot (crie no Discord Developer Portal)
DISCORD_BOT_TOKEN=MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.Gxxxx.xxxxxxxxxxxxxxxxxxxx

# Prefixo dos comandos
PREFIX=!`,

        'package.json': JSON.stringify({
          name: 'mozhost-discord-bot',
          version: '1.0.0',
          main: 'index.js',
          scripts: {
            start: 'node index.js',
            dev: 'nodemon index.js'
          },
          dependencies: {
            'discord.js': '^14.15.3',
            'dotenv': '^16.0.0'
          },
          devDependencies: {
            'nodemon': '^3.0.1'
          }
        }, null, 2),

        'README.md': `# MozHost Bot - Discord

Bot de Discord criado com discord.js pelo MozHost.

## 🚀 Como Usar

1. Crie sua aplicação em **discord.com/developers/applications**
2. Crie um Bot e copie o **token**
3. Coloque o token na variável de ambiente \`DISCORD_BOT_TOKEN\`
4. Convide o bot para o seu servidor (scope: bot + applications.commands)
5. Inicie o container
6. Pronto! Seu bot está online

## 📋 Comandos Disponíveis

- \`!ping\` - Testa a velocidade do bot
- \`!menu\` - Mostra o menu de comandos
- \`!info\` - Informações do bot

## 🔧 Adicionar Novos Comandos

1. Crie um arquivo em \`commands/seucomando.js\`
2. Use este template:

\`\`\`javascript
module.exports = {
  name: 'seucomando',
  description: 'Descrição do comando',

  async execute(client, message, args) {
    await message.reply('Resposta do comando');
  }
};
\`\`\`

3. Reinicie o bot

## 📚 Documentação

- [discord.js](https://discord.js.org/)
- [Discord Developer Portal](https://discord.com/developers/applications)
- [MozHost](https://mozhost.shop)
`
      },
      packageJson: {
        name: 'mozhost-discord-bot',
        version: '1.0.0',
        main: 'index.js',
        scripts: {
          start: 'node index.js'
        },
        dependencies: {
          'discord.js': '^14.15.3',
          'dotenv': '^16.0.0'
        }
      },
      startCommand: 'npm start',
      readme: 'Bot de Discord usando discord.js'
    };
  }

  /**
   * Listar templates disponíveis
   */
  listAvailableTemplates() {
    return [
      {
        id: 'api',
        name: 'API Express',
        description: 'API REST básica com Express.js',
        language: 'nodejs',
        features: ['Express', 'Health Check', 'JSON API']
      },
      {
        id: 'bot-baileys',
        name: 'Bot WhatsApp (Baileys)',
        description: 'Bot de WhatsApp usando Baileys',
        language: 'nodejs',
        features: ['Sistema de Comandos', 'Multi-device', 'QR Code']
      },
      {
        id: 'bot-wwebjs',
        name: 'Bot WhatsApp (WWEB.JS)',
        description: 'Bot de WhatsApp usando whatsapp-web.js',
        language: 'nodejs',
        features: ['Sistema de Comandos', 'Stickers', 'QR Code']
      },
      {
        id: 'bot-telegram',
        name: 'Bot Telegram',
        description: 'Bot de Telegram usando node-telegram-bot-api',
        language: 'nodejs',
        features: ['Sistema de Comandos', 'Token via painel', 'Polling']
      },
      {
        id: 'bot-discord',
        name: 'Bot Discord',
        description: 'Bot de Discord usando discord.js',
        language: 'nodejs',
        features: ['Sistema de Comandos', 'Token via painel', 'Mensagens']
      }
    ];
  }
}

module.exports = new TemplateManager();

