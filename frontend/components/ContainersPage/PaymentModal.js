import React, { useState, useMemo, useEffect, useRef } from 'react';
import { X, CreditCard, Smartphone, Loader, CheckCircle, AlertCircle, ExternalLink } from 'lucide-react';


const getFriendlyError = (message) => {
  if (!message) return 'Erro inesperado. Tenta novamente.';
  
  const errors = {
    'Invalid input': 'Dados inválidos. Verifica o número e o valor.',
    'Unauthorized': 'Sessão expirada. Faz login novamente.',
    'Payment failed': 'Pagamento recusado. Verifica o saldo.',
    'Insufficient funds': 'Saldo insuficiente.',
    'Invalid phone': 'Número de telefone inválido.',
    'Too many requests': 'Muitas tentativas. Aguarda um momento.',
    'Network error': 'Sem conexão. Verifica a internet.',
    'timeout': 'Tempo esgotado. Tenta novamente.',
    'not found': 'Pagamento não encontrado.',
  };

  // Procura por match parcial
  const key = Object.keys(errors).find(k => 
    message.toLowerCase().includes(k.toLowerCase())
  );

  return key ? errors[key] : 'Erro ao processar pagamento. Tenta novamente.';
};

const PaymentModal = ({ onClose, onSuccess, amount: initialAmount, description = 'Pagamento MozHost', purpose = 'payment', planId, planName }) => {
  const [paymentId, setPaymentId] = useState(null);
  const [step, setStep] = useState(initialAmount ? 'method' : 'amount');
  const [amount, setAmount] = useState(initialAmount ? String(initialAmount) : '');
  const [paymentMethod, setPaymentMethod] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [paymentResult, setPaymentResult] = useState(null);
  const [mercadoPagoUrl, setMercadoPagoUrl] = useState('');
  // Modo billing: o pagamento ativa um plano via /api/billing/subscribe + polling
  const [billingId, setBillingId] = useState(null);
  const [billingInfo, setBillingInfo] = useState(null);
  const billingMode = typeof planId !== 'undefined' && planId !== undefined && planId !== null;
  const billingRef = useRef(null);
  // Sincroniza refs com props (evita stale closure no polling)
  useEffect(() => { billingRef.current = billingId; }, [billingId]);

  const API_URL = process.env.NEXT_PUBLIC_API_URL || (process.env.NEXT_PUBLIC_API_URL || 'https://api.mozhost.shop');
  const ALAUDA_API_URL = process.env.NEXT_PUBLIC_ALAUDA_API_URL || 'https://alauda-api.mozhost.shop';
  // Para onde voltar depois de pagar (ex: /billing); padrão: página atual.
  const returnTo = (typeof window !== 'undefined' && window.location.pathname) || '/';
  
  // Polling em modo billing: verifica o status do billing criado
  useEffect(() => {
    if (step !== 'processing' || !billingId) return;

    let attempts = 0;
    const token = localStorage.getItem('mozhost_token');
    const interval = setInterval(async () => {
      attempts++;
      try {
        const res = await fetch(`${API_URL}/api/billing/${billingId}/status`, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        const data = await res.json();
        const status = data.billing?.status;

        if (status === 'active' || status === 'scheduled') {
          clearInterval(interval);
          setStep('success');
          if (onSuccess) onSuccess();
        } else if (status === 'failed') {
          clearInterval(interval);
          setError(getFriendlyError('Payment failed'));
          setStep('error');
        } else if (['expired', 'cancelled'].includes(status)) {
          clearInterval(interval);
          setError(getFriendlyError('not found'));
          setStep('error');
        } else if (attempts >= 60) {
          // ~3 minutos sem confirmação: orienta o usuário em vez de rodar eternamente
          clearInterval(interval);
          setError('Não recebemos a confirmação do pagamento em 3 minutos. Se você concluiu o pagamento, o plano será ativado automaticamente em alguns minutos — verifique em Planos & Pagamentos.');
          setStep('error');
        }
      } catch (err) {
        console.error('Erro ao verificar status do billing:', err);
      }
    }, 3000);

    const timeout = setTimeout(() => clearInterval(interval), 300000);
    return () => { clearInterval(interval); clearTimeout(timeout); };
  }, [step, billingId]);

  useEffect(() => {
  if (step !== 'processing' || !paymentId) return;

  const interval = setInterval(async () => {
    try {
      const res = await fetch(`${ALAUDA_API_URL}/api/payment/zumbopay/status/${paymentId}`, {
        headers: {
          'X-API-Key': process.env.NEXT_PUBLIC_ALAUDA_API_KEY
        }
      });
      const data = await res.json();

      if (data.success && data.data?.payment?.status === 'completed') {
        clearInterval(interval);
        setStep('success');
        if (onSuccess) onSuccess();
      } else if (data.success && ['failed', 'expired'].includes(data.data?.payment?.status)) {
        clearInterval(interval);
        setError('Pagamento não foi concluído. Tenta novamente.');
        setStep('error');
      }
    } catch (err) {
      console.error('Erro ao verificar status:', err);
    }
  }, 3000); // verifica a cada 3 segundos

  // Timeout de segurança: para de tentar depois de 2 minutos
  const timeout = setTimeout(() => {
    clearInterval(interval);
  }, 120000);

  return () => {
    clearInterval(interval);
    clearTimeout(timeout);
  };
}, [step, paymentId]);

  // Configuração de moedas
  const currencies = {
    MZN: {
      symbol: 'MT',
      name: 'Metical Moçambicano',
      minDeposit: 10,
      flag: '🇲🇿'
    },
    BRL: {
      symbol: 'R$',
      name: 'Real Brasileiro',
      minDeposit: 10,
      flag: '🇧🇷'
    }
  };

  const paymentMethods = [
    {
      id: 'mpesa',
      name: 'M-Pesa',
      icon: '📱',
      color: 'red',
      prefix: ['84', '85'],
      description: 'Vodacom (Moçambique)',
      requiresPhone: true,
      currency: 'MZN'
    },
    {
      id: 'emola',
      name: 'e-Mola',
      icon: '💳',
      color: 'blue',
      prefix: ['86', '87'],
      description: 'Movitel (Moçambique)',
      requiresPhone: true,
      currency: 'MZN'
    },
    {
    id: 'visa_mastercard',
    name: 'Visa/Mastercard',
    icon: '💳',
    color: 'indigo',
    prefix: [],
    description: 'Cartão internacional (3D Secure)',
    requiresPhone: false,
    requiresEmail: true,
    currency: 'MZN'
  },
    {
      id: 'mercadopago',
      name: 'MercadoPago',
      icon: '💰',
      color: 'cyan',
      prefix: [],
      description: 'PIX, Cartão, Boleto (Brasil)',
      requiresPhone: false,
      requiresEmail: true,
      currency: 'BRL'
    }
  ];

  // Usar useMemo pra evitar re-renderizações desnecessárias
  const selectedMethodData = useMemo(() => {
    return paymentMethods.find(m => m.id === paymentMethod);
  }, [paymentMethod]);

  const currentCurrency = useMemo(() => {
    return selectedMethodData?.currency || 'MZN';
  }, [selectedMethodData]);

  const currencyConfig = useMemo(() => {
    return currencies[currentCurrency];
  }, [currentCurrency]);

  // Pacotes removidos: quem chama o modal define o valor (ex: preço do plano).
  // Sem valor inicial, o usuário digita o valor personalizado.

  // Valida valor
  const validateAmount = () => {
    const numAmount = parseFloat(amount);
    const minDeposit = currencyConfig.minDeposit;

    if (!amount || numAmount < minDeposit) {
      setError(`Valor mínimo: ${currencyConfig.symbol} ${minDeposit}`);
      return false;
    }
    return true;
  };

  const handleCustomAmount = () => {
    if (!validateAmount()) return;
    setError('');
    setStep('method');
  };

  // Quando muda método de pagamento, reseta amount
  const handleMethodChange = (methodId) => {
    setPaymentMethod(methodId);
    setError('');
  };

  const validatePhone = (phone, method) => {
    const phoneRegex = /^(84|85|86|87)\d{7}$/;
    if (!phoneRegex.test(phone)) {
      return false;
    }
    const selectedMethod = paymentMethods.find(m => m.id === method);
    if (!selectedMethod?.prefix?.length) return true;
    const prefix = phone.substring(0, 2);
    return selectedMethod.prefix.includes(prefix);
  };

  const validateEmail = (email) => {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  };

  const handlePayment = async () => {
    setError('');

    if (!paymentMethod) {
      setError('Escolha um método de pagamento');
      setStep('method');
      return;
    }

    if (selectedMethodData?.requiresPhone && !phoneNumber) {
      setError('Número de telefone é obrigatório');
      return;
    }

    if (selectedMethodData?.requiresPhone && !validatePhone(phoneNumber, paymentMethod)) {
      setError(`Número inválido para ${selectedMethodData.name}. Use: ${selectedMethodData.prefix.join(' ou ')}`);
      return;
    }

    if (selectedMethodData?.requiresEmail && !validateEmail(email)) {
      setError('Email inválido');
      return;
    }

    setLoading(true);
    setStep('processing');

    try {
      const token = localStorage.getItem('mozhost_token');
      const userData = JSON.parse(localStorage.getItem('mozhost_user') || '{}');
      const userId = userData.id;

      if (billingMode) {
        // Modo billing: cria a cobrança do plano via /api/billing/subscribe
        // (mpesa/emola direto; visa_mastercard → checkout ZumboPay;
        // mercadopago → checkout MercadoPago) e faz polling do billing.
        const res = await fetch(`${API_URL}/api/billing/subscribe`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            planId,
            method: paymentMethod,
            phone: selectedMethodData?.requiresPhone ? `258${phoneNumber}` : undefined,
            email: selectedMethodData?.requiresEmail ? email : undefined
          })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || 'Erro ao iniciar pagamento do plano');
        }
        setBillingId(data.billing_id);
        billingRef.current = data.billing_id;
        setBillingInfo({
          reference: data.payment_details?.zp_reference || data.payment_details?.transaction_id || data.reference_code,
          phone: data.payment_details?.phone,
          provider: data.payment_details?.provider,
          amount: data.amount,
          currency: data.currency
        });
        if (data.payment_url) {
          // Métodos com checkout externo (ZumboPay/MercadoPago): abre o link
          setMercadoPagoUrl(data.payment_url);
          setStep('mercadopago');
          setLoading(false);
          return;
        }
        setStep('processing'); // polling do billing abaixo
        setLoading(false);
        return;
      }

      if (paymentMethod === 'mercadopago') {
        await handleMercadoPagoPayment(token, userId);
      } else if (paymentMethod === 'visa_mastercard') {
  await handleCardPayment(token, userData);
} else {
        await handleMobilePayment(token, userData);
      }

} catch (err) {
  console.error('Erro no pagamento:', err); 
  setError(getFriendlyError(err.message)); 
  setStep('error');
  setLoading(false);
}
  };

const handleMercadoPagoPayment = async (token, userId) => {
    const response = await fetch(`${ALAUDA_API_URL}/api/payment/mercadopago`, {
      method: 'POST',
      headers: {
        'Authorization': `ApiKey ${process.env.NEXT_PUBLIC_ALAUDA_API_KEY || 'sua_api_key'}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        email: email,
        amount: parseFloat(amount),
        description: `${description} - MozHost`,
        usuario_id: userId?.toString() || 'guest',
        back_urls: {
          success: `${window.location.origin}${returnTo}?payment=success`,
          failure: `${window.location.origin}${returnTo}?payment=failed`,
          pending: `${window.location.origin}${returnTo}?payment=pending`
        }
      })
    });

    const data = await response.json();

    if (!data.success && !data.data?.init_point) {
      throw new Error(data.message || data.error || 'Erro ao criar pagamento MercadoPago');
    }

    const paymentData = data.data || data;

    await fetch(`${API_URL}/api/payment/initiate`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        amount: parseFloat(amount),
        currency: 'BRL',
        description,
        purpose,
        paymentMethod: 'mercadopago',
        phoneNumber: null,
        external_payment_id: paymentData.id || paymentData.external_reference,
        provider: 'mercadopago'
      })
    });

    setMercadoPagoUrl(paymentData.init_point || paymentData.sandbox_init_point);
    setStep('mercadopago');
    setLoading(false);
  };
  
  const handleCardPayment = async (token, userData) => {
  const response = await fetch(`${API_URL}/api/payment/create`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      userId: userData.id,
      method: 'visa_mastercard',
      amount: parseFloat(amount),
      description,
      purpose,
      email: email,
      returnUrl: `${window.location.origin}${returnTo}?payment=result`
    })
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.error || 'Erro ao criar pagamento');
  }

  if (!data.paymentUrl) {
    throw new Error('URL de pagamento não recebida');
  }

  setPaymentId(data.id);
  setMercadoPagoUrl(data.paymentUrl); // reaproveitando o mesmo state do MP, é só a URL de redirect
  setStep('mercadopago'); // reaproveita a mesma tela de "clique pra pagar"
  setLoading(false);
};


  const handleMobilePayment = async (token, userData) => {
  const response = await fetch(`${ALAUDA_API_URL}/api/payment/${paymentMethod}`, {
    method: 'POST',
    headers: {
  'X-API-Key': process.env.NEXT_PUBLIC_ALAUDA_API_KEY,
  'Content-Type': 'application/json'
},
    body: JSON.stringify({
      valor: amount,
      numero_celular: phoneNumber,
      usuario_id: String(userData.id)
    })
  });

  const data = await response.json();

  if (!data.success) {
    throw new Error(data.message || data.error || 'Erro ao processar pagamento');
  }

  const checkoutUrl = data.data?.payment?.checkout_url;

  if (checkoutUrl) {
    setMercadoPagoUrl(checkoutUrl);
    setStep('mercadopago');
    setLoading(false);
    return;
  }

  // M-Pesa/Emola: sucesso direto, sem checkout externo.
  // Confirmação chega via polling/webhook quando a Débito Pay processar.
  setPaymentId(data.data?.payment?.payment_id);
  setStep('processing');
  setLoading(false);
};

  const downloadReceipt = async () => {
  try {
    const token = localStorage.getItem('mozhost_token');
    
    const response = await fetch(`${API_URL}/api/payment/receipt/${paymentId}`, {
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });

    if (!response.ok) {
      throw new Error('Erro ao baixar recibo');
    }

    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `recibo_mozhost_${paymentId}.pdf`;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
  } catch (error) {
    console.error('Erro ao baixar recibo:', error);
    alert('Erro ao baixar recibo. Tente novamente.');
  }
};

  return (
    <div className="fixed inset-0 bg-gray-600 bg-opacity-50 flex items-center justify-center p-4 z-50">
      <div className="bg-white rounded-lg shadow-xl max-w-md w-full max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between p-6 border-b border-gray-200 sticky top-0 bg-white">
          <div>
            <h3 className="text-lg font-medium text-gray-900">{description}</h3>
            {paymentMethod && (
              <p className="text-xs text-gray-500 mt-1">
                {currencyConfig.flag} Pagando em {currencyConfig.name}
              </p>
            )}
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600">
            <X className="w-6 h-6" />
          </button>
        </div>

        <div className="p-6">
          {/* STEP 1b: METHOD - Seleção de método (quando o valor já vem definido) */}
          {step === 'method' && !paymentMethod && (
            <div className="space-y-4">
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 flex justify-between items-center">
                <span className="text-sm text-blue-900 font-medium">{description}</span>
                <span className="text-lg font-bold text-blue-700">{amount} MT</span>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-3">
                  Método de pagamento
                </label>
                <div className="space-y-2">
                  {paymentMethods.map((method) => (
                    <button
                      key={method.id}
                      onClick={() => handleMethodChange(method.id)}
                      className={`w-full p-3 border-2 rounded-lg text-left flex items-center justify-between transition-all ${
                        paymentMethod === method.id ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300'
                      }`}
                    >
                      <div className="flex items-center">
                        <span className="text-2xl mr-3">{method.icon}</span>
                        <div>
                          <div className="font-medium">{method.name}</div>
                          <div className="text-xs text-gray-500">{method.description}</div>
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs text-gray-500">
                          {currencies[method.currency].flag}
                        </div>
                        <div className="text-xs font-medium text-gray-700">
                          {currencies[method.currency].symbol}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
              {error && (
                <div className="flex items-center text-sm text-red-600 bg-red-50 border border-red-200 rounded p-2">
                  <AlertCircle className="w-4 h-4 mr-2" />
                  {error}
                </div>
              )}
            </div>
          )}

          {/* STEP 1: AMOUNT - Escolher método e valor */}
          {step === 'amount' && (
            <div className="space-y-4">
              {!paymentMethod && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                  <div className="flex items-start">
                    <div className="flex-shrink-0">
                      <CreditCard className="w-5 h-5 text-blue-600 mt-0.5" />
                    </div>
                    <div className="ml-3">
                      <h4 className="text-sm font-medium text-blue-900">
                        Primeiro, escolha como pagar
                      </h4>
                      <p className="mt-1 text-xs text-blue-700">
                        Os valores serão exibidos na moeda do método escolhido
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {!paymentMethod && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-3">
                    Método de pagamento
                  </label>
                  <div className="space-y-2">
                    {paymentMethods.map((method) => (
                      <button
                        key={method.id}
                        onClick={() => handleMethodChange(method.id)}
                        className="w-full p-3 border-2 border-gray-200 hover:border-gray-300 rounded-lg text-left flex items-center justify-between transition-all"
                      >
                        <div className="flex items-center">
                          <span className="text-2xl mr-3">{method.icon}</span>
                          <div>
                            <div className="font-medium">{method.name}</div>
                            <div className="text-xs text-gray-500">{method.description}</div>
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="text-xs text-gray-500">
                            {currencies[method.currency].flag}
                          </div>
                          <div className="text-xs font-medium text-gray-700">
                            {currencies[method.currency].symbol}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {paymentMethod && (
                <>
                  <div className="relative">
                    <div className="absolute inset-0 flex items-center">
                      <div className="w-full border-t border-gray-300"></div>
                    </div>
                    <div className="relative flex justify-center text-sm">
                      <span className="px-2 bg-white text-gray-500">ou valor personalizado</span>
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Valor (mín. {currencyConfig.symbol} {currencyConfig.minDeposit})
                    </label>
                    <div className="flex">
                      <span className="inline-flex items-center px-3 rounded-l-md border border-r-0 border-gray-300 bg-gray-50 text-gray-500 text-sm">
                        {currencyConfig.symbol}
                      </span>
                      <input
                        type="number"
                        min={currencyConfig.minDeposit}
                        step="0.01"
                        value={amount}
                        onChange={(e) => setAmount(e.target.value)}
                        className="flex-1 px-3 py-2 border border-gray-300 rounded-r-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                        placeholder={`Ex: ${currencyConfig.minDeposit * 3}`}
                      />
                    </div>
                    {amount && parseFloat(amount) >= currencyConfig.minDeposit && (
                      <div className="mt-2 p-2 bg-blue-50 border border-blue-200 rounded">
                        <p className="text-sm font-medium text-gray-900">
                          Total a pagar: <span className="text-lg font-bold text-blue-600">
                            {currencyConfig.symbol} {amount}
                          </span>
                        </p>
                      </div>
                    )}
                  </div>

                  {error && (
                    <div className="flex items-center text-sm text-red-600 bg-red-50 border border-red-200 rounded p-2">
                      <AlertCircle className="w-4 h-4 mr-2" />
                      {error}
                    </div>
                  )}

                  <div className="flex gap-2">
                    <button
                      onClick={() => {
                        setPaymentMethod('');
                        setAmount('');
                        setError('');
                      }}
                      className="flex-1 bg-gray-200 hover:bg-gray-300 text-gray-700 py-2 rounded-md font-medium"
                    >
                      Trocar Método
                    </button>
                    <button
                      onClick={handleCustomAmount}
                      disabled={!amount}
                      className="flex-1 bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 text-white py-2 rounded-md font-medium disabled:opacity-50"
                    >
                      Continuar
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* STEP 2: METHOD - Pedir telefone ou email */}
          {step === 'method' && (
            <div className="space-y-4">
              <div className="bg-blue-50 border border-blue-200 rounded p-3 text-sm">
                <div className="font-medium text-blue-900">Resumo:</div>
                <div className="text-blue-700 mt-1">
                  {description}: <span className="font-bold">{currencyConfig.symbol} {amount}</span>
                </div>
                <div className="text-xs text-blue-600 mt-1">
                  {currencyConfig.flag} {currencyConfig.name}
                </div>
              </div>

              {selectedMethodData?.requiresPhone && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    Número {selectedMethodData.name}
                  </label>
                  <div className="flex">
                    <span className="inline-flex items-center px-3 rounded-l-md border border-r-0 border-gray-300 bg-gray-50 text-gray-500 text-sm">
                      +258
                    </span>
                    <input
                      type="tel"
                      value={phoneNumber}
                      onChange={(e) => setPhoneNumber(e.target.value.replace(/\D/g, ''))}
                      maxLength="9"
                      className="flex-1 px-3 py-2 border border-gray-300 rounded-r-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                      placeholder={`${selectedMethodData.prefix.join(' ou ')}XXXXXXX`}
                    />
                  </div>
                  <p className="mt-1 text-xs text-gray-500">
                    Exemplo: {selectedMethodData.prefix[0]}1234567
                  </p>
                </div>
              )}

              {selectedMethodData?.requiresEmail && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">
                    Email para receber comprovante
                  </label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="seu@email.com"
                  />
                </div>
              )}

              {error && (
                <div className="flex items-center text-sm text-red-600 bg-red-50 border border-red-200 rounded p-2">
                  <AlertCircle className="w-4 h-4 mr-2 flex-shrink-0" />
                  {error}
                </div>
              )}

              <div className="flex gap-2">
                <button
                  onClick={() => {
                    setStep('amount');
                    setError('');
                  }}
                  className="flex-1 bg-gray-200 hover:bg-gray-300 text-gray-700 py-2 rounded-md font-medium"
                >
                  Voltar
                </button>
                <button
                  onClick={handlePayment}
                  disabled={loading}
                  className="flex-1 bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 text-white py-2 rounded-md font-medium disabled:opacity-50"
                >
                  {loading ? 'Processando...' : 'Pagar'}
                </button>
              </div>
            </div>
          )}

          {/* STEP 3: PROCESSING - Aguardando confirmação */}
          {step === 'processing' && (
            <div className="text-center py-8">
              <Loader className="w-16 h-16 text-blue-600 animate-spin mx-auto mb-4" />
              <h4 className="text-lg font-medium text-gray-900 mb-2">Aguarde...</h4>
              <p className="text-sm text-gray-600 mb-4">
                Processando pagamento via {billingInfo?.provider || selectedMethodData?.name}
              </p>
              {billingMode && billingInfo && (
                <div className="bg-blue-50 border border-blue-200 rounded p-3 text-sm text-blue-900 mb-4">
                  <div className="flex justify-between mb-1">
                    <span>Valor:</span>
                    <span className="font-bold">{billingInfo.currency === 'BRL' ? 'R$' : ''} {billingInfo.amount} {billingInfo.currency === 'MZN' ? 'MT' : ''}</span>
                  </div>
                  {billingInfo.phone && (
                    <div className="flex justify-between mb-1">
                      <span>Número:</span>
                      <span className="font-mono">{billingInfo.phone}</span>
                    </div>
                  )}
                  {billingInfo.reference && (
                    <div className="flex justify-between">
                      <span>Referência:</span>
                      <span className="font-mono text-xs">{billingInfo.reference}</span>
                    </div>
                  )}
                </div>
              )}
              {selectedMethodData?.requiresPhone && (
                <div className="bg-yellow-50 border border-yellow-200 rounded p-4 text-sm text-yellow-800">
                  <Smartphone className="inline w-5 h-5 mr-2" />
                  <div className="font-medium mb-2">Confirme no seu telefone</div>
                  <div className="text-xs">
                    1. Verifique a notificação no celular<br />
                    2. Insira seu PIN para confirmar<br />
                    3. Aguarde a confirmação
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 4: MERCADOPAGO - Link externo */}
{step === 'mercadopago' && (
  <div className="text-center py-8">
    <div className="w-16 h-16 bg-cyan-100 rounded-full flex items-center justify-center mx-auto mb-4">
      <CreditCard className="w-10 h-10 text-cyan-600" />
    </div>
    <h4 className="text-lg font-medium text-gray-900 mb-2">Quase lá!</h4>
    <p className="text-sm text-gray-600 mb-4">
      Clique para finalizar o pagamento via {selectedMethodData?.name}
    </p>
    <a
      href={mercadoPagoUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center justify-center w-full bg-cyan-600 hover:bg-cyan-700 text-white py-3 rounded-md font-medium mb-4"
    >
      <ExternalLink className="w-5 h-5 mr-2" />
      Pagar com {selectedMethodData?.name}
    </a>
    <p className="text-xs text-gray-500">
      Após o pagamento, a confirmação é automática.
    </p>
    <button
      onClick={onClose}
      className="mt-4 text-sm text-gray-600 hover:text-gray-800"
    >
      Fechar e aguardar
    </button>
  </div>
)}

          {/* STEP 5: SUCCESS - Pagamento confirmado */}
          {step === 'success' && (
  <div className="text-center py-8">
    <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
      <CheckCircle className="w-10 h-10 text-green-600" />
    </div>
    <h4 className="text-lg font-medium text-gray-900 mb-2">Pagamento confirmado!</h4>
    <p className="text-sm text-gray-600 mb-4">
      {description} pago com sucesso ({currencyConfig.symbol} {amount})
    </p>
    <div className="bg-green-50 border border-green-200 rounded p-3 text-sm text-green-800 mb-4">
      Obrigado pela preferência!
    </div>
    
    {/* BOTÃO DE DOWNLOAD DO RECIBO */}
    {paymentId && (
      <button
        onClick={downloadReceipt}
        className="w-full bg-blue-600 hover:bg-blue-700 text-white py-3 px-4 rounded-md font-medium flex items-center justify-center gap-2 transition-colors"
      >
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
        Baixar Recibo (PDF)
      </button>
    )}
  </div>
)}

          {/* STEP 6: ERROR - Erro no pagamento */}
          {step === 'error' && (
            <div className="text-center py-8">
              <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <AlertCircle className="w-10 h-10 text-red-600" />
              </div>
              <h4 className="text-lg font-medium text-gray-900 mb-2">Pagamento não concluído</h4>
              <p className="text-sm text-gray-600 mb-4">{error}</p>
              <div className="bg-yellow-50 border border-yellow-200 rounded p-3 text-xs text-yellow-800 mb-4 text-left">
                Causas comuns: saldo insuficiente no celular, PIN errado ou tempo
                esgotado. Confira o saldo e tenta de novo.
              </div>
              <div className="space-y-2">
                <button
                  onClick={() => { setStep('method'); setError(''); }}
                  className="w-full bg-blue-600 hover:bg-blue-700 text-white py-2 rounded-md font-medium"
                >
                  Tentar Novamente
                </button>
                <button
                  onClick={onClose}
                  className="w-full bg-gray-200 hover:bg-gray-300 text-gray-700 py-2 rounded-md font-medium"
                >
                  Fechar
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default PaymentModal;
