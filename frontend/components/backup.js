import React, { useState, useEffect } from 'react';
import { 
  Server, 
  Plus, 
  Play, 
  Square, 
  RotateCcw, 
  Trash2, 
  Settings, 
  Eye,
  EyeOff,
  Edit3,
  Copy,
  ExternalLink,
  Activity,
  HardDrive,
  Cpu,
  MemoryStick,
  Calendar,
  Clock,
  AlertCircle,
  CheckCircle,
  Loader,
  X,
  Globe,
  Coins,
  Phone,
  Database
} from 'lucide-react';

const ContainersPage = () => {
  const [containers, setContainers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState({});
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [selectedContainer, setSelectedContainer] = useState(null);
  const [createForm, setCreateForm] = useState({
    name: '',
    type: 'nodejs',
    environment: {}
  });
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [coins, setCoins] = useState(0);
  const [storageAlerts, setStorageAlerts] = useState([]);
  const REQUIRED_COINS = 500;

  useEffect(() => {
    loadContainers();
  }, []);

  const loadContainers = async () => {
    try {
      const token = localStorage.getItem('mozhost_token');
      const response = await fetch((process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop') + '/api/containers', {
        headers: { 'Authorization': `Bearer ${token}` }
      });

      if (response.ok) {
        const data = await response.json();
        setContainers(data.containers);
        setCoins(data.coins || 0);
        setStorageAlerts(Array.isArray(data.storageAlerts) ? data.storageAlerts : []);
      }
    } catch (error) {
      console.error('Erro ao carregar containers:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleUpgradeStorage = async (containerId) => {
    const input = prompt('Adicionar quanto de armazenamento? (em MB, mínimo 100)');
    if (!input) return;
    const addMb = parseInt(input, 10);
    if (isNaN(addMb) || addMb < 100) {
      alert('Valor inválido. Informe um número em MB (>= 100).');
      return;
    }
    try {
      const token = localStorage.getItem('mozhost_token');
      const resp = await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop'}/api/containers/${containerId}/upgrade-storage`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ addMb })
      });
      if (resp.ok) {
        const data = await resp.json();
        alert(`Armazenamento atualizado! Novo limite: ${data.maxStorageMb} MB. Coins restantes: ${data.coins}.`);
        await loadContainers();
      } else {
        const err = await resp.json();
        alert(`Falha no upgrade: ${err.error || 'erro'}`);
      }
    } catch (e) {
      alert('Erro de conexão');
    }
  };

  const handleContainerAction = async (containerId, action) => {
    setActionLoading(prev => ({ ...prev, [containerId]: action }));

    try {
      const token = localStorage.getItem('mozhost_token');
      const response = await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop'}/api/containers/${containerId}/${action}`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      });

      if (response.ok) {
        await loadContainers();
      } else {
        const error = await response.json();
        alert(`Erro: ${error.error || 'Falha na operação'}`);
      }
    } catch (error) {
      console.error(`Erro ao executar ${action}:`, error);
      alert('Erro de conexão');
    } finally {
      setActionLoading(prev => ({ ...prev, [containerId]: null }));
    }
  };

  const handleCreateContainer = async () => {
    if (!createForm.name.trim()) {
      alert('Por favor, insira um nome para o container');
      return;
    }

    try {
      const token = localStorage.getItem('mozhost_token');
      const response = await fetch((process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop') + '/api/containers', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(createForm)
      });

      if (response.ok) {
        setShowCreateModal(false);
        setCreateForm({ name: '', type: 'nodejs', environment: {} });
        await loadContainers();
      } else {
        const error = await response.json();
        alert(`Erro ao criar container: ${error.error || error.message}`);
      }
    } catch (error) {
      console.error('Erro ao criar container:', error);
      alert('Erro de conexão');
    }
  };

  const handleDeleteContainer = async (container) => {
    if (!confirm(`Tem certeza que deseja deletar "${container.name}"?\n\nEsta ação não pode ser desfeita.`)) {
      return;
    }

    setActionLoading(prev => ({ ...prev, [container.id]: 'deleting' }));

    try {
      const token = localStorage.getItem('mozhost_token');
      const response = await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop'}/api/containers/${container.id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}` }
      });

      if (response.ok) {
        await loadContainers();
      } else {
        const error = await response.json();
        alert(`Erro ao deletar: ${error.error || 'Falha na operação'}`);
      }
    } catch (error) {
      console.error('Erro ao deletar container:', error);
      alert('Erro de conexão');
    } finally {
      setActionLoading(prev => ({ ...prev, [container.id]: null }));
    }
  };

  const filteredContainers = containers.filter(container => {
    const matchesFilter = filter === 'all' || container.status === filter;
    const matchesSearch = container.name.toLowerCase().includes(search.toLowerCase());
    return matchesFilter && matchesSearch;
  });

  const containerStats = {
    total: containers.length,
    running: containers.filter(c => c.status === 'running').length,
    stopped: containers.filter(c => c.status === 'stopped').length,
    error: containers.filter(c => c.status === 'error').length
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 p-6">
        <div className="flex items-center justify-center min-h-96">
          <div className="text-center">
            <div className="w-16 h-16 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
            <p className="text-gray-600">Carregando containers...</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 p-6">
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold leading-7 text-gray-900">
              Containers
            </h1>
            <p className="mt-1 text-sm text-gray-500">
              Gerencie todos os seus containers em um só lugar
            </p>
            <div className="mt-2 inline-flex items-center text-sm text-gray-700 bg-yellow-50 border border-yellow-200 rounded-md px-3 py-1">
              <Coins className="w-4 h-4 text-yellow-600 mr-2" />
              <span className="font-semibold">Coins:</span>
              <span className="ml-1">{coins}</span>
              <a
                href="https://api.whatsapp.com/send?phone=258862840075&text=Ola+quero+comprar+coins"
                target="_blank" rel="noopener noreferrer"
                className="ml-3 inline-flex items-center text-green-700 hover:text-green-800 hover:underline"
              >
                <Phone className="w-3 h-3 mr-1" /> Comprar coins
              </a>
            </div>
          </div>
          <button
            onClick={() => setShowCreateModal(true)}
            className="inline-flex items-center justify-center rounded-md bg-gradient-to-r from-blue-600 to-purple-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:from-blue-700 hover:to-purple-700"
          >
            <Plus className="w-4 h-4 mr-2" />
            Novo Container
          </button>
        </div>

        {/* Storage Alerts */}
        {storageAlerts.length > 0 && (
          <div className="bg-orange-50 border border-orange-200 text-orange-800 rounded-md p-4">
            <div className="font-semibold mb-1">Armazenamento quase cheio</div>
            <ul className="list-disc list-inside text-sm">
              {storageAlerts.map(a => (
                <li key={a.id}>
                  {a.name}: {a.usedMB}MB de {a.maxMB}MB usados. Considere fazer upgrade.
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Stats Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white p-4 rounded-lg shadow-lg border border-gray-200 hover:shadow-xl transition-all duration-200">
            <div className="flex items-center">
              <Server className="w-8 h-8 text-blue-600" />
              <div className="ml-4">
                <p className="text-sm font-semibold text-gray-700">Total</p>
                <p className="text-2xl font-bold text-gray-900">{containerStats.total}</p>
              </div>
            </div>
          </div>

          <div className="bg-white p-4 rounded-lg shadow-lg border border-gray-200 hover:shadow-xl transition-all duration-200">
            <div className="flex items-center">
              <Play className="w-8 h-8 text-green-600" />
              <div className="ml-4">
                <p className="text-sm font-semibold text-gray-700">Em Execução</p>
                <p className="text-2xl font-bold text-gray-900">{containerStats.running}</p>
              </div>
            </div>
          </div>

          <div className="bg-white p-4 rounded-lg shadow-lg border border-gray-200 hover:shadow-xl transition-all duration-200">
            <div className="flex items-center">
              <Square className="w-8 h-8 text-gray-600" />
              <div className="ml-4">
                <p className="text-sm font-semibold text-gray-700">Parados</p>
                <p className="text-2xl font-bold text-gray-900">{containerStats.stopped}</p>
              </div>
            </div>
          </div>

          <div className="bg-white p-4 rounded-lg shadow-lg border border-gray-200 hover:shadow-xl transition-all duration-200">
            <div className="flex items-center">
              <AlertCircle className="w-8 h-8 text-red-600" />
              <div className="ml-4">
                <p className="text-sm font-semibold text-gray-700">Com Erro</p>
                <p className="text-2xl font-bold text-gray-900">{containerStats.error}</p>
              </div>
            </div>
          </div>
        </div>

        {/* Filters */}
        <div className="bg-white p-4 rounded-lg shadow border">
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="flex-1">
              <input
                type="text"
                placeholder="Buscar containers..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div className="flex gap-2">
              {['all', 'running', 'stopped', 'error'].map(status => (
                <button
                  key={status}
                  onClick={() => setFilter(status)}
                  className={`px-4 py-2 rounded-md text-sm font-medium transition-colors ${
                    filter === status
                      ? 'bg-blue-100 text-blue-800 border border-blue-200'
                      : 'bg-gray-100 text-gray-700 border border-gray-200 hover:bg-gray-200'
                  }`}
                >
                  {status === 'all' ? 'Todos' : 
                   status === 'running' ? 'Rodando' :
                   status === 'stopped' ? 'Parado' : 'Erro'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Containers Grid */}
        {filteredContainers.length === 0 ? (
          <div className="text-center py-12 bg-white rounded-lg shadow border">
            <Server className="mx-auto h-12 w-12 text-gray-400" />
            <h3 className="mt-4 text-sm font-medium text-gray-900">
              {containers.length === 0 ? 'Nenhum container encontrado' : 'Nenhum container corresponde aos filtros'}
            </h3>
            <p className="mt-2 text-sm text-gray-500">
              {containers.length === 0 
                ? 'Comece criando seu primeiro container para hospedar seus bots.'
                : 'Tente ajustar os filtros ou criar um novo container.'
              }
            </p>
            <div className="mt-6">
              <button
                onClick={() => setShowCreateModal(true)}
                className="inline-flex items-center rounded-md bg-gradient-to-r from-blue-600 to-purple-600 px-3 py-2 text-sm font-semibold text-white shadow-sm hover:from-blue-700 hover:to-purple-700"
              >
                <Plus className="w-4 h-4 mr-2" />
                Criar Primeiro Container
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {filteredContainers.map((container) => (
              <ContainerCard
                key={container.id}
                container={container}
                actionLoading={actionLoading[container.id]}
                onAction={handleContainerAction}
                onDelete={() => handleDeleteContainer(container)}
                onEdit={(container) => {
                  setSelectedContainer(container);
                  setShowSettingsModal(true);
                }}
                onUpgrade={handleUpgradeStorage}
                isNearLimit={!!storageAlerts.find(a => a.id === container.id)}
              />
            ))}
          </div>
        )}

        {/* Create Modal */}
        {showCreateModal && (
          <CreateContainerModal
            form={createForm}
            setForm={setCreateForm}
            coins={coins}
            requiredCoins={REQUIRED_COINS}
            onSubmit={handleCreateContainer}
            onClose={() => {
              setShowCreateModal(false);
              setCreateForm({ name: '', type: 'nodejs', environment: {} });
            }}
          />
        )}
      </div>
    </div>
  );
};

const ContainerCard = ({ container, actionLoading, onAction, onDelete, onEdit, onUpgrade, isNearLimit }) => {
  const [showPassword, setShowPassword] = useState(false);
  
  const statusConfig = {
    running: { color: 'green', icon: CheckCircle, text: 'Rodando' },
    stopped: { color: 'gray', icon: Square, text: 'Parado' },
    error: { color: 'red', icon: AlertCircle, text: 'Erro' }
  };

  const status = statusConfig[container.status] || statusConfig.stopped;
  const StatusIcon = status.icon;

  const copyToClipboard = (text, label) => {
    navigator.clipboard.writeText(text);
    alert(`${label} copiado!`);
  };

  return (
    <div className="bg-white rounded-lg shadow-lg border border-gray-200 hover:shadow-xl transition-all duration-200">
      <div className="p-6">
        {/* Header */}
        <div className="flex items-start justify-between mb-4">
          <div className="flex items-center">
            <div className={`w-3 h-3 rounded-full mr-3 ${
              status.color === 'green' ? 'bg-green-500' :
              status.color === 'red' ? 'bg-red-500' : 'bg-gray-500'
            }`}></div>
            <div>
              <h3 className="text-lg font-semibold text-gray-900 truncate">{container.name}</h3>
              <div className="flex items-center mt-1">
                <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-semibold border ${
                  status.color === 'green' ? 'bg-green-100 text-green-800 border-green-200' :
                  status.color === 'red' ? 'bg-red-100 text-red-800 border-red-200' :
                  'bg-gray-100 text-gray-800 border-gray-200'
                }`}>
                  <StatusIcon className="w-3 h-3 mr-1" />
                  {status.text}
                </span>
                <span className="ml-2 text-xs text-gray-600 uppercase font-medium">{container.type}</span>
              </div>
            </div>
          </div>
          <button
            onClick={() => onEdit(container)}
            className="text-gray-500 hover:text-blue-600 transition-colors"
          >
            <Settings className="w-5 h-5" />
          </button>
        </div>

        {/* Info */}
        <div className="space-y-3 mb-6">
          <div className="flex items-center text-sm text-gray-700">
            <Server className="w-4 h-4 mr-2 text-gray-600" />
            <span className="font-medium">ID: {container.id.substring(0, 8)}</span>
          </div>

          {container.port && (
            <div className="flex items-center text-sm text-gray-700">
              <ExternalLink className="w-4 h-4 mr-2 text-gray-600" />
              <span className="font-medium">Porta: {container.port}</span>
            </div>
          )}

          {container.domain && (
            <div className="flex items-center text-sm text-gray-700">
              <Globe className="w-4 h-4 mr-2 text-gray-600" />
              <a 
                href={`http://${container.domain}`} 
                target="_blank" 
                rel="noopener noreferrer"
                className="text-blue-700 hover:text-blue-800 hover:underline font-medium"
              >
                {container.domain}
              </a>
            </div>
          )}

          {/* MySQL Credentials (apenas para PHP) */}
          {container.type === 'php' && container.db_name && (
            <div className="mt-4 p-3 bg-blue-50 border border-blue-200 rounded-md">
              <div className="flex items-center mb-2">
                <Database className="w-4 h-4 mr-2 text-blue-700" />
                <span className="text-xs font-semibold text-blue-900">Credenciais MySQL</span>
              </div>
              
              <div className="space-y-2 text-xs">
                <div className="flex justify-between items-center">
                  <span className="text-gray-600">Host:</span>
                  <div className="flex items-center gap-1">
                    <code className="bg-white px-2 py-1 rounded border border-blue-200">mysql</code>
                    <button
                      onClick={() => copyToClipboard('mysql', 'Host')}
                      className="p-1 hover:bg-blue-100 rounded"
                      title="Copiar host"
                    >
                      <Copy className="w-3 h-3 text-blue-700" />
                    </button>
                  </div>
                </div>
                
                <div className="flex justify-between items-center">
                  <span className="text-gray-600">Banco:</span>
                  <div className="flex items-center gap-1">
                    <code className="bg-white px-2 py-1 rounded border border-blue-200">{container.db_name}</code>
                    <button
                      onClick={() => copyToClipboard(container.db_name, 'Nome do banco')}
                      className="p-1 hover:bg-blue-100 rounded"
                      title="Copiar banco"
                    >
                      <Copy className="w-3 h-3 text-blue-700" />
                    </button>
                  </div>
                </div>
                
                <div className="flex justify-between items-center">
                  <span className="text-gray-600">Usuário:</span>
                  <div className="flex items-center gap-1">
                    <code className="bg-white px-2 py-1 rounded border border-blue-200">{container.db_user}</code>
                    <button
                      onClick={() => copyToClipboard(container.db_user, 'Usuário')}
                      className="p-1 hover:bg-blue-100 rounded"
                      title="Copiar usuário"
                    >
                      <Copy className="w-3 h-3 text-blue-700" />
                    </button>
                  </div>
                </div>
                
                <div className="flex justify-between items-center">
                  <span className="text-gray-600">Senha:</span>
                  <div className="flex items-center gap-1">
                    <code className="bg-white px-2 py-1 rounded border border-blue-200 text-[10px] max-w-[120px] overflow-hidden">
                      {showPassword 
                        ? container.db_password 
                        : '••••••••••••••••'}
                    </code>
                    <button
                      onClick={() => setShowPassword(!showPassword)}
                      className="p-1 hover:bg-blue-100 rounded"
                      title={showPassword ? "Ocultar senha" : "Mostrar senha"}
                    >
                      {showPassword ? (
                        <EyeOff className="w-3 h-3 text-blue-700" />
                      ) : (
                        <Eye className="w-3 h-3 text-blue-700" />
                      )}
                    </button>
                    <button
                      onClick={() => copyToClipboard(container.db_password, 'Senha')}
                      className="p-1 hover:bg-blue-100 rounded"
                      title="Copiar senha"
                    >
                      <Copy className="w-3 h-3 text-blue-700" />
                    </button>
                  </div>
                </div>
              </div>
              
              {container.pma_domain && (
                <div className="mt-3 pt-2 border-t border-blue-200">
                  <a 
                    href={`http://${container.pma_domain}`} 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="inline-flex items-center text-xs text-blue-700 hover:text-blue-800 hover:underline font-medium"
                  >
                    <ExternalLink className="w-3 h-3 mr-1" />
                    Abrir PHPMyAdmin
                  </a>
                </div>
              )}
            </div>
          )}

          <div className="flex items-center text-sm text-gray-700">
            <Calendar className="w-4 h-4 mr-2 text-gray-600" />
            <span className="font-medium">Criado: {new Date(container.created_at).toLocaleDateString()}</span>
          </div>

          <div className="flex items-center text-sm text-gray-700">
            <Clock className="w-4 h-4 mr-2 text-gray-600" />
            <span className="font-medium">Atualizado: {new Date(container.updated_at).toLocaleString()}</span>
          </div>
        </div>

        {/* Near-limit banner */}
        {isNearLimit && (
          <div className="mb-4 p-3 rounded-md bg-orange-50 border border-orange-200 text-orange-800 text-xs">
            Armazenamento quase cheio. Considere fazer upgrade.
          </div>
        )}

        {/* Actions */}
        <div className="flex items-center justify-between pt-4 border-t border-gray-200">
          <div className="flex space-x-2">
            {container.status === 'stopped' ? (
              <button
                onClick={() => onAction(container.id, 'start')}
                disabled={actionLoading === 'start'}
                className="inline-flex items-center px-3 py-1 border border-transparent text-xs font-medium rounded text-white bg-green-600 hover:bg-green-700 disabled:opacity-50"
              >
                {actionLoading === 'start' ? (
                  <Loader className="w-3 h-3 animate-spin mr-1" />
                ) : (
                  <Play className="w-3 h-3 mr-1" />
                )}
                Iniciar
              </button>
            ) : container.status === 'running' ? (
              <>
                <button
                  onClick={() => onAction(container.id, 'stop')}
                  disabled={actionLoading === 'stop'}
                  className="inline-flex items-center px-3 py-1 border border-transparent text-xs font-medium rounded text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-50"
                >
                  {actionLoading === 'stop' ? (
                    <Loader className="w-3 h-3 animate-spin mr-1" />
                  ) : (
                    <Square className="w-3 h-3 mr-1" />
                  )}
                  Parar
                </button>
                <button
                  onClick={() => onAction(container.id, 'restart')}
                  disabled={actionLoading === 'restart'}
                  className="inline-flex items-center px-3 py-1 border border-transparent text-xs font-medium rounded text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50"
                >
                  {actionLoading === 'restart' ? (
                    <Loader className="w-3 h-3 animate-spin mr-1" />
                  ) : (
                    <RotateCcw className="w-3 h-3 mr-1" />
                  )}
                  Restart
                </button>
              </>
            ) : (
              <button
                onClick={() => onAction(container.id, 'start')}
                disabled={actionLoading === 'start'}
                className="inline-flex items-center px-3 py-1 border border-transparent text-xs font-medium rounded text-white bg-green-600 hover:bg-green-700 disabled:opacity-50"
              >
                {actionLoading === 'start' ? (
                  <Loader className="w-3 h-3 animate-spin mr-1" />
                ) : (
                  <Play className="w-3 h-3 mr-1" />
                )}
                Iniciar
              </button>
            )}
          </div>

          <div className="flex space-x-2">
            <button
              onClick={() => onUpgrade(container.id)}
              className="inline-flex items-center px-3 py-1 border border-transparent text-xs font-medium rounded text-white bg-blue-600 hover:bg-blue-700"
            >
              <HardDrive className="w-3 h-3 mr-1" /> Upgrade
            </button>
            <button
              onClick={onDelete}
              disabled={actionLoading === 'deleting'}
              className="inline-flex items-center px-3 py-1 border border-transparent text-xs font-medium rounded text-white bg-red-600 hover:bg-red-700 disabled:opacity-50"
            >
              {actionLoading === 'deleting' ? (
                <Loader className="w-3 h-3 animate-spin mr-1" />
              ) : (
                <Trash2 className="w-3 h-3 mr-1" />
              )}
              Deletar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const CreateContainerModal = ({ form, setForm, onSubmit, onClose, coins, requiredCoins }) => (
  <div className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center p-4 z-50">
    <div className="bg-white rounded-lg shadow-xl max-w-md w-full">
      <div className="flex items-center justify-between p-6 border-b border-gray-200">
        <h3 className="text-lg font-medium text-gray-900">Criar Novo Container</h3>
        <button onClick={onClose} className="text-gray-400 hover:text-gray-600">
          <X className="w-6 h-6" />
        </button>
      </div>

      <div className="p-6 space-y-4">
        <div className="text-sm">
          <div className="inline-flex items-center bg-yellow-50 border border-yellow-200 text-yellow-800 rounded-md px-3 py-1">
            <Coins className="w-4 h-4 mr-2" />
            Coins disponíveis: <span className="font-semibold ml-1">{coins}</span>
          </div>
          <p className="mt-2 text-xs text-gray-600">É necessário <span className="font-semibold">{requiredCoins} coins</span> para criar um container.</p>
          {coins < requiredCoins && (
            <p className="mt-2 text-xs text-red-600">Você não possui coins suficientes. <a href="https://api.whatsapp.com/send?phone=258862840075&text=Ola+quero+comprar+coins" target="_blank" rel="noopener noreferrer" className="underline">Comprar coins</a></p>
          )}
        </div>
        
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-2">
            Nome do Container
          </label>
          <input
            type="text"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            placeholder="meu-bot-whatsapp"
          />
          <p className="mt-1 text-xs text-gray-500">
            Use apenas letras, números, hífens e underscores
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-2">
            Tipo de Aplicação
          </label>
          <select
            value={form.type}
            onChange={(e) => setForm({ ...form, type: e.target.value })}
            className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="nodejs">Node.js</option>
            <option value="python">Python</option>
            <option value="php">PHP</option>
          </select>
          <p className="mt-1 text-xs text-gray-500">
            {form.type === 'nodejs' ? 'Para bots em JavaScript/TypeScript' : 
             form.type === 'python' ? 'Para bots em Python' : 
             'Para aplicações PHP'}
          </p>
        </div>

        <div className="flex items-center justify-end space-x-3 pt-6 border-t border-gray-200">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={onSubmit}
            disabled={coins < requiredCoins}
            className={`px-4 py-2 text-white text-sm font-medium rounded-md ${coins < requiredCoins ? 'bg-gray-400 cursor-not-allowed' : 'bg-gradient-to-r from-blue-600 to-blue-700 hover:from-blue-700 hover:to-blue-800'}`}
          >
            Criar Container
          </button>
        </div>
      </div>
    </div>
  </div>
);

export default ContainersPage;
