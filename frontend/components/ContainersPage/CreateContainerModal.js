import React from 'react';
import { X, Loader2 } from 'lucide-react';

const CreateContainerModal = ({
  form,
  setForm,
  onSubmit,
  onClose,
  isCreating = false
}) => {
  // Bots que exigem token (Telegram / Discord)
  const needsToken = form.template === 'bot-telegram' || form.template === 'bot-discord';
  const tokenKey = needsToken
    ? (form.template === 'bot-telegram' ? 'TELEGRAM_BOT_TOKEN' : 'DISCORD_BOT_TOKEN')
    : null;
  const hasToken = !!((tokenKey && form.environment?.[tokenKey]) || '').toString().trim();
  // Sessão do bot Baileys: arquivos locais (padrão) ou MongoDB
  const isBaileys = form.template === 'bot-baileys';
  const useMongo = isBaileys && form.sessionStorage === 'mongodb';
  const uriOk = /^mongodb(\+srv)?:\/\/\S+$/.test((form.mongoUri || '').trim());
  const sessionInvalid = useMongo && !form.autoCreateMongo && !uriOk;

  return (
    <div className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center p-2 sm:p-4 z-50">
      <div className="bg-white rounded-lg shadow-xl max-w-md w-full flex flex-col max-h-[calc(100dvh-2rem)]">
        <div className="flex items-center justify-between p-4 sm:p-6 border-b border-gray-200 shrink-0">
          <h3 className="text-lg font-medium text-gray-900">Criar Novo Container</h3>
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600"
            disabled={isCreating}
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        {/* Só o corpo rola; cabeçalho e botões ficam sempre visíveis */}
        <div className="p-4 sm:p-6 space-y-4 overflow-y-auto overscroll-contain flex-1 min-h-0">
          <div className="text-sm">
            <p className="text-xs text-gray-600">
              A criação é limitada pelo <span className="font-semibold">seu plano</span> (quantidade de containers).
            </p>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Nome do Container
            </label>
            <input
              type="text"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              disabled={isCreating}
              className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:cursor-not-allowed"
              placeholder="meu-bot-whatsapp"
            />
            <p className="mt-1 text-xs text-gray-500">
              Use apenas letras, números, hífens e underscores
            </p>
          </div>

          {/* Seleção: API ou BOT */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              O que deseja criar?
            </label>
            <div className="grid grid-cols-3  gap-3">
              <button
                type="button"
                onClick={() => setForm({ ...form, projectType: 'api', type: 'api', template: 'api' })}
                disabled={isCreating}
                className={`p-4 border-2 rounded-lg text-center transition-all ${
                  form.projectType === 'api'
                    ? 'border-blue-500 bg-blue-50'
                    : 'border-gray-300 hover:border-blue-300'
                } disabled:opacity-50 disabled:cursor-not-allowed`}
              >
                <div className="text-2xl mb-2">🚀</div>
                <div className="font-medium text-sm">API</div>
                <div className="text-xs text-gray-500 mt-1">REST API básica</div>
              </button>
              
              <button
                type="button"
                onClick={() => setForm({ ...form, projectType: 'bot', type: 'bot-baileys', template: 'bot-baileys', environment: {} })}
                disabled={isCreating}
                className={`p-4 border-2 rounded-lg text-center transition-all ${
                  form.projectType === 'bot'
                    ? 'border-blue-500 bg-blue-50'
                    : 'border-gray-300 hover:border-blue-300'
                } disabled:opacity-50 disabled:cursor-not-allowed`}
              >
                <div className="text-2xl mb-2">🤖</div>
                <div className="font-medium text-sm">BOT</div>
                <div className="text-xs text-gray-500 mt-1">WhatsApp • Telegram • Discord</div>
              </button >

	    {/* ← adiciona aqui o card Site */}
<button
  type="button"
  onClick={() => setForm({ ...form, projectType: 'static', type: 'static', template: 'static' })}
  disabled={isCreating}
  className={`p-4 border-2 rounded-lg text-center transition-all ${
    form.projectType === 'static'
      ? 'border-blue-500 bg-blue-50'
      : 'border-gray-300 hover:border-blue-300'
  } disabled:opacity-50 disabled:cursor-not-allowed`}
>
  <div className="text-2xl mb-2">🌐</div>
  <div className="font-medium text-sm">Site</div>
  <div className="text-xs text-gray-500 mt-1">HTML, CSS, JS ou Next.js</div>
</button>
            </div>

	

          </div>

          {/* Template de BOT (apenas se BOT selecionado) */}
          {form.projectType === 'bot' && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Escolha o Template
              </label>
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => setForm({ ...form, type: 'bot-baileys', template: 'bot-baileys', environment: {} })}
                  disabled={isCreating}
                  className={`w-full p-3 border-2 rounded-lg text-left transition-all ${
                    form.template === 'bot-baileys'
                      ? 'border-green-500 bg-green-50'
                      : 'border-gray-300 hover:border-green-300'
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  <div className="flex items-start">
                    <div className="text-2xl mr-3">📱</div>
                    <div className="flex-1">
                      <div className="font-medium text-sm">Baileys</div>
                      <div className="text-xs text-gray-600 mt-1">
                        Multi-device • Mais leve • Ideal para iniciantes
                      </div>
                    </div>
                    {form.template === 'bot-baileys' && (
                      <div className="text-green-500">✓</div>
                    )}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setForm({ ...form, type: 'bot-wwebjs', template: 'bot-wwebjs', environment: {} })}
                  disabled={isCreating}
                  className={`w-full p-3 border-2 rounded-lg text-left transition-all ${
                    form.template === 'bot-wwebjs'
                      ? 'border-green-500 bg-green-50'
                      : 'border-gray-300 hover:border-green-300'
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  <div className="flex items-start">
                    <div className="text-2xl mr-3">💬</div>
                    <div className="flex-1">
                      <div className="font-medium text-sm">WWEB.JS</div>
                      <div className="text-xs text-gray-600 mt-1">
                        Recursos avançados • Stickers • Grupos
                      </div>
                    </div>
                    {form.template === 'bot-wwebjs' && (
                      <div className="text-green-500">✓</div>
                    )}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setForm({
                    ...form,
                    type: 'bot-telegram',
                    template: 'bot-telegram',
                    environment: { TELEGRAM_BOT_TOKEN: form.environment?.TELEGRAM_BOT_TOKEN || '' }
                  })}
                  disabled={isCreating}
                  className={`w-full p-3 border-2 rounded-lg text-left transition-all ${
                    form.template === 'bot-telegram'
                      ? 'border-sky-500 bg-sky-50'
                      : 'border-gray-300 hover:border-sky-300'
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  <div className="flex items-start">
                    <div className="text-2xl mr-3">✈️</div>
                    <div className="flex-1">
                      <div className="font-medium text-sm">Telegram</div>
                      <div className="text-xs text-gray-600 mt-1">
                        Comandos com / • Polling • Rápido de configurar
                      </div>
                    </div>
                    {form.template === 'bot-telegram' && (
                      <div className="text-sky-500">✓</div>
                    )}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setForm({
                    ...form,
                    type: 'bot-discord',
                    template: 'bot-discord',
                    environment: { DISCORD_BOT_TOKEN: form.environment?.DISCORD_BOT_TOKEN || '' }
                  })}
                  disabled={isCreating}
                  className={`w-full p-3 border-2 rounded-lg text-left transition-all ${
                    form.template === 'bot-discord'
                      ? 'border-indigo-500 bg-indigo-50'
                      : 'border-gray-300 hover:border-indigo-300'
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                >
                  <div className="flex items-start">
                    <div className="text-2xl mr-3">🎮</div>
                    <div className="flex-1">
                      <div className="font-medium text-sm">Discord</div>
                      <div className="text-xs text-gray-600 mt-1">
                        discord.js • Mensagens • Servidores
                      </div>
                    </div>
                    {form.template === 'bot-discord' && (
                      <div className="text-indigo-500">✓</div>
                    )}
                  </div>
                </button>
              </div>

              {/* Campo de Token (Telegram / Discord) */}
              {(form.template === 'bot-telegram' || form.template === 'bot-discord') && (
                <div className="mt-4">
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    {form.template === 'bot-telegram'
                      ? 'Token do Bot do Telegram'
                      : 'Token do Bot do Discord'}
                  </label>
                  <input
                    type="password"
                    value={form.environment?.[form.template === 'bot-telegram' ? 'TELEGRAM_BOT_TOKEN' : 'DISCORD_BOT_TOKEN'] || ''}
                    onChange={(e) => setForm({
                      ...form,
                      environment: {
                        ...(form.environment || {}),
                        [form.template === 'bot-telegram' ? 'TELEGRAM_BOT_TOKEN' : 'DISCORD_BOT_TOKEN']: e.target.value
                      }
                    })}
                    disabled={isCreating}
                    className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:cursor-not-allowed"
                    placeholder={form.template === 'bot-telegram'
                      ? '123456789:AAHxxxx...'
                      : 'MTIzNDU2Nzg5...'}
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    {form.template === 'bot-telegram' ? (
                      <>Crie seu bot com{' '}
                        <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer" className="underline text-blue-600">@BotFather</a>
                        {' '}e cole o token aqui.</>
                    ) : (
                      <>Gere o token em{' '}
                        <a href="https://discord.com/developers/applications" target="_blank" rel="noopener noreferrer" className="underline text-blue-600">Discord Developer Portal</a>
                        {' '}e cole aqui.</>
                    )}
                  </p>
                  {!hasToken && (
                    <p className="mt-1 text-xs text-red-600">
                      ⚠️ Informe o token para o bot funcionar.
                    </p>
                  )}
                  <p className="mt-1 text-xs text-gray-400">
                    🔒 Seu token fica salvo como variável de ambiente e pode ser alterado depois nas configurações.
                  </p>
                </div>
              )}

              {/* Onde guardar a sessão do WhatsApp (somente Baileys) */}
              {isBaileys && (
                <div className="mt-4">
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    Onde guardar a sessão do WhatsApp?
                  </label>
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() => setForm({ ...form, sessionStorage: 'files' })}
                      disabled={isCreating}
                      className={`w-full p-3 border-2 rounded-lg text-left transition-all ${
                        !useMongo ? 'border-green-500 bg-green-50' : 'border-gray-300 hover:border-green-300'
                      } disabled:opacity-50 disabled:cursor-not-allowed`}
                    >
                      <div className="flex items-start">
                        <div className="flex-1">
                          <div className="font-medium text-sm">
                            Arquivo local <span className="text-green-700 text-xs font-semibold">(recomendado)</span>
                          </div>
                          <div className="text-xs text-gray-600 mt-1">
                            Sem configuração. A sessão fica numa pasta que não é apagada ao reiniciar, recriar ou fazer deploy.
                          </div>
                        </div>
                        {!useMongo && <div className="text-green-500">✓</div>}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setForm({ ...form, sessionStorage: 'mongodb', autoCreateMongo: form.autoCreateMongo ?? true })}
                      disabled={isCreating}
                      className={`w-full p-3 border-2 rounded-lg text-left transition-all ${
                        useMongo ? 'border-green-500 bg-green-50' : 'border-gray-300 hover:border-green-300'
                      } disabled:opacity-50 disabled:cursor-not-allowed`}
                    >
                      <div className="flex items-start">
                        <div className="flex-1">
                          <div className="font-medium text-sm">MongoDB</div>
                          <div className="text-xs text-gray-600 mt-1">
                            Para quem precisa da sessão num banco de dados.
                          </div>
                        </div>
                        {useMongo && <div className="text-green-500">✓</div>}
                      </div>
                    </button>
                  </div>
                  {useMongo && (
                    <div className="mt-3 space-y-3">
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => setForm({ ...form, autoCreateMongo: true })}
                          disabled={isCreating}
                          className={`p-2 border-2 rounded-md text-xs font-medium transition-all ${
                            form.autoCreateMongo ? 'border-blue-500 bg-blue-50' : 'border-gray-300 hover:border-blue-300'
                          }`}
                        >
                          Criar banco automaticamente
                        </button>
                        <button
                          type="button"
                          onClick={() => setForm({ ...form, autoCreateMongo: false })}
                          disabled={isCreating}
                          className={`p-2 border-2 rounded-md text-xs font-medium transition-all ${
                            !form.autoCreateMongo ? 'border-blue-500 bg-blue-50' : 'border-gray-300 hover:border-blue-300'
                          }`}
                        >
                          Já tenho uma URI
                        </button>
                      </div>
                      {form.autoCreateMongo ? (
                        <p className="text-xs text-gray-600 bg-blue-50 border border-blue-200 rounded-md p-2">
                          Criamos um MongoDB só para o seu bot e ligamos ao container. Ele conta como 1 database do seu plano.
                        </p>
                      ) : (
                        <div>
                          <input
                            type="password"
                            value={form.mongoUri || ''}
                            onChange={(e) => setForm({ ...form, mongoUri: e.target.value })}
                            disabled={isCreating}
                            autoComplete="off"
                            className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100"
                            placeholder="mongodb+srv://usuario:senha@cluster.mongodb.net"
                          />
                          {form.mongoUri && !uriOk && (
                            <p className="mt-1 text-xs text-red-600">
                              ⚠ A URI deve começar por mongodb:// ou mongodb+srv:// e não ter espaços.
                            </p>
                          )}
                          <p className="mt-1 text-xs text-gray-500">
                            Pode usar o MongoDB Atlas (plano gratuito). A URI fica guardada como variável de ambiente.
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              <p className="mt-2 text-xs text-gray-500">
                ✨ Bots vêm prontos com comandos básicos (!ping, !menu, !info)
              </p>
            </div>
          )}

          {/* Tipo de linguagem (apenas se API selecionado) */}
          {form.projectType === 'api' && (
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">
                Linguagem
              </label>
              <select
                value={form.type}
                onChange={(e) => setForm({ ...form, type: e.target.value, template: e.target.value })}
                disabled={isCreating}
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-100 disabled:cursor-not-allowed"
              >
                <option value="api">Node.js (Express)</option>
                <option value="python">Python (Flask)</option>
                <option value="php">PHP + MySQL</option>
              </select>
            </div>
          )}

          {/* ✨ LOADING MESSAGE */}
          {isCreating && (
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
              <div className="flex items-center">
                <Loader2 className="w-5 h-5 text-blue-600 animate-spin mr-3" />
                <div>
                  <p className="text-sm font-medium text-blue-900">
                    🚀 Criando seu {form.projectType === 'bot' ? 'bot' : 'container'}...
                  </p>
                  <p className="text-xs text-blue-700 mt-1">
                    Por favor aguarde, isso pode levar alguns segundos.
                  </p>
                </div>
              </div>
            </div>
          )}

        </div>
        <div className="flex items-center justify-end space-x-3 p-4 sm:px-6 border-t border-gray-200 shrink-0 bg-white rounded-b-lg">
            <button
              type="button"
              onClick={onClose}
              disabled={isCreating}
              className="px-4 py-2 border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={onSubmit}
              disabled={isCreating || (needsToken && !hasToken) || sessionInvalid}
              className={`px-4 py-2 text-white text-sm font-medium rounded-md flex items-center ${
                isCreating || (needsToken && !hasToken) || sessionInvalid
                  ? 'bg-gray-400 cursor-not-allowed'
                  : 'bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800'
              }`}
            >
              {isCreating ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Criando...
                </>
              ) : (
                `Criar ${form.projectType === 'bot' ? 'Bot' : 'Container'}`
              )}
            </button>
        </div>
      </div>
    </div>
  );
};

export default CreateContainerModal;
