import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  Alert,
  Modal,
  TextInput,
  Linking,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Stack } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { api, getToken, API_BASE_URL } from '@/services/api';
import { Colors } from '@/constants/Colors';

type VpsPlan = {
  id: string;
  name: string;
  vcpu: number;
  ramGb: number;
  diskGb: number;
  transferGb: number;
  price_by_method: { mpesa: number; emola: number; visa_mastercard: number };
};

type Vps = {
  id: number;
  name: string;
  plan: string;
  planName: string;
  specs: { vcpu: number; ramGb: number; diskGb: number; transferGb: number } | null;
  region: string;
  publicIp: string | null;
  status: string;
  liveState: string | null;
  expiresAt: string | null;
  daysLeft: number | null;
  expired: boolean;
  keyAvailable: boolean;
  paymentId: number | null;
  createdAt: string;
};

type Method = 'mpesa' | 'emola' | 'visa_mastercard';
const METHODS: { id: Method; label: string; icon: string }[] = [
  { id: 'mpesa', label: 'M-Pesa', icon: 'phone-portrait' },
  { id: 'emola', label: 'e-Mola', icon: 'phone-portrait' },
  { id: 'visa_mastercard', label: 'Cartão', icon: 'card' },
];

const fmtMt = (n: number) => `${Number(n || 0).toLocaleString('pt-PT')} MT`;
const POLL_MS = 4000;
const MAX_POLLS = 40;

export default function VpsScreen() {
  const [myVps, setMyVps] = useState<Vps[]>([]);
  const [plans, setPlans] = useState<VpsPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<Record<number, string>>({});

  // Compra / renovação
  const [payTarget, setPayTarget] = useState<
    | { mode: 'new'; plan: VpsPlan }
    | { mode: 'renew'; vps: Vps }
    | null
  >(null);
  const [payName, setPayName] = useState('');
  const [payMethod, setPayMethod] = useState<Method>('mpesa');
  const [payPhone, setPayPhone] = useState('');
  const [paySubmitting, setPaySubmitting] = useState(false);
  const [paymentId, setPaymentId] = useState<number | null>(null);
  const [payStatus, setPayStatus] = useState('');
  const [payMessage, setPayMessage] = useState('');
  const pollCount = useRef(0);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const [vpsData, plansData] = await Promise.all([
        api.get('/vps'),
        api.get('/vps/plans'),
      ]);
      setMyVps(Array.isArray(vpsData.vps) ? vpsData.vps : []);
      setPlans(Array.isArray(plansData.plans) ? plansData.plans : []);
    } catch {
      // silencioso (pull-to-refresh tenta de novo)
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const closePayModal = () => {
    stopPolling();
    setPayTarget(null);
    setPaymentId(null);
    setPayStatus('');
    setPayMessage('');
    setPayPhone('');
    setPayName('');
    pollCount.current = 0;
  };

  const pollPayment = useCallback(
    (pid: number) => {
      stopPolling();
      pollCount.current = 0;
      pollTimer.current = setInterval(async () => {
        pollCount.current += 1;
        try {
          const data = await api.get(`/vps/payments/${pid}`);
          const p = data.payment;
          setPayStatus(p.status);
          setPayMessage(p.message || '');
          if (p.status === 'paid') {
            stopPolling();
            Alert.alert('Sucesso', 'Pagamento confirmado! A sua VPS está a ser preparada.');
            closePayModal();
            load();
          } else if (!['pending', 'processing'].includes(p.status)) {
            stopPolling();
          }
        } catch {
          // continua a tentar até ao limite
        }
        if (pollCount.current >= MAX_POLLS) stopPolling();
      }, POLL_MS);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stopPolling, load]
  );

  const submitPayment = async () => {
    if (!payTarget) return;
    if (payTarget.mode === 'new' && !payName.trim()) {
      Alert.alert('Erro', 'Dê um nome à VPS (ex.: meu-servidor)');
      return;
    }
    if (payMethod !== 'visa_mastercard' && payPhone.replace(/\D/g, '').length < 9) {
      Alert.alert('Erro', 'Digite o número de telefone para o pagamento');
      return;
    }
    setPaySubmitting(true);
    try {
      const body: any = { method: payMethod };
      if (payMethod !== 'visa_mastercard') body.phone = payPhone.trim();
      const data =
        payTarget.mode === 'new'
          ? await api.post('/vps/purchase', { ...body, planId: payTarget.plan.id, name: payName.trim() })
          : await api.post(`/vps/${payTarget.vps.id}/renew`, body);
      setPaymentId(data.paymentId);
      setPayStatus(data.status || 'processing');
      setPayMessage(
        payMethod === 'visa_mastercard'
          ? 'A abrir a página de pagamento...'
          : 'Confirme o pagamento no seu telemóvel (vai receber o pedido).'
      );
      if (data.paymentUrl) {
        Linking.openURL(data.paymentUrl).catch(() => {});
      }
      if (data.paymentId) pollPayment(data.paymentId);
    } catch (err: any) {
      Alert.alert('Erro', err.message || err.error || 'Falha ao iniciar o pagamento');
    } finally {
      setPaySubmitting(false);
    }
  };

  const handleAction = async (vps: Vps, action: 'start' | 'stop' | 'reboot') => {
    setBusy((prev) => ({ ...prev, [vps.id]: action }));
    try {
      await api.post(`/vps/${vps.id}/${action}`);
      await load();
    } catch (err: any) {
      Alert.alert('Erro', err.message || err.error || 'Falha na acção');
    } finally {
      setBusy((prev) => ({ ...prev, [vps.id]: '' }));
    }
  };

  const copyIp = async (ip: string) => {
    await Clipboard.setStringAsync(ip);
    Alert.alert('Copiado', 'Endereço IP copiado.');
  };

  const downloadKey = async (vps: Vps) => {
    if (!vps.paymentId) return;
    setBusy((prev) => ({ ...prev, [vps.id]: 'key' }));
    try {
      const token = await getToken();
      const res = await fetch(`${API_BASE_URL}/vps/payments/${vps.paymentId}/key`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Não foi possível baixar a chave');
      }
      const pem = await res.text();
      const uri = `${FileSystem.cacheDirectory}mozhost-vps-${vps.id}.pem`;
      await FileSystem.writeAsStringAsync(uri, pem);
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: 'application/x-pem-file' });
      } else {
        Alert.alert('Chave guardada', `Ficheiro salvo em: ${uri}`);
      }
    } catch (err: any) {
      Alert.alert('Erro', err.message || 'Falha ao baixar a chave');
    } finally {
      setBusy((prev) => ({ ...prev, [vps.id]: '' }));
    }
  };

  const priceOf = (plan: VpsPlan) =>
    plan.price_by_method?.[payMethod] ?? plan.price_by_method?.mpesa ?? 0;
  const modalPrice = !payTarget
    ? 0
    : payTarget.mode === 'new'
      ? priceOf(payTarget.plan)
      : (plans.find((p) => p.id === payTarget.vps.plan)?.price_by_method?.[payMethod] ?? 0);

  return (
    <>
      <Stack.Screen
        options={{
          title: 'VPS',
          headerShown: true,
          headerStyle: { backgroundColor: Colors.surface },
          headerTintColor: Colors.text,
          headerTitleStyle: { fontWeight: '700' },
        }}
      />
      <ScrollView
        style={styles.container}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              load();
            }}
          />
        }>
        {loading ? (
          <View style={{ paddingTop: 80, alignItems: 'center' }}>
            <ActivityIndicator size="large" color={Colors.primary} />
          </View>
        ) : (
          <>
            {/* Minhas VPS */}
            <Text style={styles.sectionTitle}>As minhas VPS</Text>
            {myVps.length === 0 ? (
              <View style={styles.emptyCard}>
                <Ionicons name="cloud-outline" size={48} color={Colors.textMuted} />
                <Text style={styles.emptyText}>Ainda não tens nenhuma VPS</Text>
                <Text style={styles.emptySub}>Escolhe um plano abaixo para começar.</Text>
              </View>
            ) : (
              myVps.map((vps) => {
                const running = vps.liveState === 'running';
                const actionBusy = busy[vps.id];
                return (
                  <View key={vps.id} style={styles.card}>
                    <View style={styles.cardHeader}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.cardName}>{vps.name}</Text>
                        <Text style={styles.cardPlan}>{vps.planName}</Text>
                      </View>
                      <View
                        style={[
                          styles.statusPill,
                          { backgroundColor: (running ? Colors.success : Colors.error) + '20' },
                        ]}>
                        <Text
                          style={[
                            styles.statusText,
                            { color: running ? Colors.success : Colors.error },
                          ]}>
                          {vps.liveState || vps.status}
                        </Text>
                      </View>
                    </View>

                    {vps.specs && (
                      <Text style={styles.specs}>
                        {vps.specs.vcpu} vCPU · {vps.specs.ramGb} GB RAM · {vps.specs.diskGb} GB
                        disco
                      </Text>
                    )}

                    {vps.publicIp ? (
                      <TouchableOpacity style={styles.ipRow} onPress={() => copyIp(vps.publicIp!)}>
                        <Ionicons name="globe" size={14} color={Colors.primary} />
                        <Text style={styles.ipText}>{vps.publicIp}</Text>
                        <Ionicons name="copy" size={14} color={Colors.textMuted} />
                      </TouchableOpacity>
                    ) : null}

                    <Text style={styles.meta}>
                      {vps.expired
                        ? '⚠️ Plano expirado'
                        : vps.daysLeft != null
                          ? `Expira em ${vps.daysLeft} ${vps.daysLeft === 1 ? 'dia' : 'dias'}`
                          : ''}
                      {vps.expiresAt
                        ? ` · ${new Date(vps.expiresAt).toLocaleDateString('pt-PT')}`
                        : ''}
                    </Text>

                    <View style={styles.actions}>
                      {running ? (
                        <>
                          <TouchableOpacity
                            style={[styles.chip, { backgroundColor: '#fef3c7' }]}
                            disabled={!!actionBusy}
                            onPress={() => handleAction(vps, 'reboot')}>
                            {actionBusy === 'reboot' ? (
                              <ActivityIndicator size="small" color={Colors.warning} />
                            ) : (
                              <>
                                <Ionicons name="refresh" size={15} color={Colors.warning} />
                                <Text style={[styles.chipText, { color: Colors.warning }]}>Reiniciar</Text>
                              </>
                            )}
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={[styles.chip, { backgroundColor: '#fee2e2' }]}
                            disabled={!!actionBusy}
                            onPress={() => handleAction(vps, 'stop')}>
                            {actionBusy === 'stop' ? (
                              <ActivityIndicator size="small" color={Colors.error} />
                            ) : (
                              <>
                                <Ionicons name="stop" size={15} color={Colors.error} />
                                <Text style={[styles.chipText, { color: Colors.error }]}>Desligar</Text>
                              </>
                            )}
                          </TouchableOpacity>
                        </>
                      ) : (
                        <TouchableOpacity
                          style={[styles.chip, { backgroundColor: '#dcfce7' }]}
                          disabled={!!actionBusy}
                          onPress={() => handleAction(vps, 'start')}>
                          {actionBusy === 'start' ? (
                            <ActivityIndicator size="small" color={Colors.success} />
                          ) : (
                            <>
                              <Ionicons name="play" size={15} color={Colors.success} />
                              <Text style={[styles.chipText, { color: Colors.success }]}>Ligar</Text>
                            </>
                          )}
                        </TouchableOpacity>
                      )}

                      <TouchableOpacity
                        style={[styles.chip, { backgroundColor: '#dbeafe' }]}
                        onPress={() => {
                          setPayMethod('mpesa');
                          setPayTarget({ mode: 'renew', vps });
                        }}>
                        <Ionicons name="card" size={15} color={Colors.primary} />
                        <Text style={[styles.chipText, { color: Colors.primary }]}>Renovar</Text>
                      </TouchableOpacity>

                      {vps.keyAvailable && (
                        <TouchableOpacity
                          style={[styles.chip, { backgroundColor: '#ede9fe' }]}
                          disabled={!!actionBusy}
                          onPress={() => downloadKey(vps)}>
                          {actionBusy === 'key' ? (
                            <ActivityIndicator size="small" color="#7c3aed" />
                          ) : (
                            <>
                              <Ionicons name="key" size={15} color="#7c3aed" />
                              <Text style={[styles.chipText, { color: '#7c3aed' }]}>Chave SSH</Text>
                            </>
                          )}
                        </TouchableOpacity>
                      )}
                    </View>
                  </View>
                );
              })
            )}

            {/* Planos */}
            <Text style={styles.sectionTitle}>Comprar VPS</Text>
            {plans.map((plan) => (
              <View key={plan.id} style={styles.planCard}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.planName}>{plan.name}</Text>
                  <Text style={styles.specs}>
                    {plan.vcpu} vCPU · {plan.ramGb} GB RAM · {plan.diskGb} GB disco ·{' '}
                    {plan.transferGb} GB tráfego
                  </Text>
                  <Text style={styles.planPrice}>
                    {fmtMt(plan.price_by_method?.mpesa || 0)}
                    <Text style={styles.planPer}>/mês</Text>
                  </Text>
                </View>
                <TouchableOpacity
                  style={styles.buyBtn}
                  onPress={() => {
                    setPayMethod('mpesa');
                    setPayTarget({ mode: 'new', plan });
                  }}>
                  <Text style={styles.buyBtnText}>Comprar</Text>
                </TouchableOpacity>
              </View>
            ))}
            <Text style={styles.rules}>
              Cada compra vale 30 dias. Máximo de 2 VPS por conta (como na web).
            </Text>
            <View style={{ height: 32 }} />
          </>
        )}
      </ScrollView>

      {/* Modal de pagamento (compra/renovação) */}
      <Modal visible={!!payTarget} animationType="slide" transparent>
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>
                {payTarget?.mode === 'renew'
                  ? `Renovar ${payTarget?.vps.name || ''}`
                  : `Comprar ${payTarget?.plan.name || ''}`}
              </Text>
              <TouchableOpacity onPress={closePayModal}>
                <Ionicons name="close" size={24} color={Colors.text} />
              </TouchableOpacity>
            </View>

            {payTarget?.mode === 'new' && (
              <View style={styles.formGroup}>
                <Text style={styles.formLabel}>Nome da VPS *</Text>
                <TextInput
                  style={styles.formInput}
                  placeholder="meu-servidor"
                  placeholderTextColor={Colors.textMuted}
                  value={payName}
                  onChangeText={setPayName}
                  autoCapitalize="none"
                />
              </View>
            )}

            <View style={styles.formGroup}>
              <Text style={styles.formLabel}>Método de pagamento</Text>
              <View style={styles.methodRow}>
                {METHODS.map((m) => (
                  <TouchableOpacity
                    key={m.id}
                    style={[styles.methodBtn, payMethod === m.id && styles.methodBtnActive]}
                    onPress={() => setPayMethod(m.id)}>
                    <Ionicons
                      name={m.icon as any}
                      size={20}
                      color={payMethod === m.id ? Colors.primary : Colors.textSecondary}
                    />
                    <Text
                      style={[
                        styles.methodLabel,
                        payMethod === m.id && { color: Colors.primary },
                      ]}>
                      {m.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            {payMethod !== 'visa_mastercard' && (
              <View style={styles.formGroup}>
                <Text style={styles.formLabel}>
                  Número {payMethod === 'mpesa' ? 'M-Pesa (84/85)' : 'e-Mola (86/87)'} *
                </Text>
                <TextInput
                  style={styles.formInput}
                  placeholder="84 123 4567"
                  placeholderTextColor={Colors.textMuted}
                  value={payPhone}
                  onChangeText={setPayPhone}
                  keyboardType="phone-pad"
                />
              </View>
            )}

            {paymentId ? (
              <View style={styles.payStatusBox}>
                {['pending', 'processing'].includes(payStatus) ? (
                  <ActivityIndicator color={Colors.primary} />
                ) : (
                  <Ionicons
                    name={payStatus === 'paid' ? 'checkmark-circle' : 'alert-circle'}
                    size={20}
                    color={payStatus === 'paid' ? Colors.success : Colors.error}
                  />
                )}
                <Text style={styles.payStatusText}>
                  {payMessage || 'A aguardar confirmação do pagamento...'}
                </Text>
              </View>
            ) : (
              <TouchableOpacity
                style={[styles.submitBtn, paySubmitting && { opacity: 0.5 }]}
                onPress={submitPayment}
                disabled={paySubmitting}>
                {paySubmitting ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.submitBtnText}>Pagar {fmtMt(modalPrice)}</Text>
                )}
              </TouchableOpacity>
            )}
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background, padding: 16 },
  sectionTitle: { fontSize: 17, fontWeight: '700', color: Colors.text, marginBottom: 12, marginTop: 8 },
  emptyCard: { backgroundColor: Colors.surface, borderRadius: 12, padding: 32, alignItems: 'center', marginBottom: 8, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 3, elevation: 2 },
  emptyText: { fontSize: 16, fontWeight: '700', color: Colors.text, marginTop: 12 },
  emptySub: { fontSize: 13, color: Colors.textSecondary, marginTop: 4 },
  card: { backgroundColor: Colors.surface, borderRadius: 12, padding: 16, marginBottom: 12, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 2 },
  cardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 },
  cardName: { fontSize: 16, fontWeight: '700', color: Colors.text },
  cardPlan: { fontSize: 12, color: Colors.textSecondary, marginTop: 2 },
  statusPill: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12 },
  statusText: { fontSize: 12, fontWeight: '700', textTransform: 'capitalize' },
  specs: { fontSize: 13, color: Colors.textSecondary, marginBottom: 8 },
  ipRow: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: Colors.surfaceVariant, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, marginBottom: 8, alignSelf: 'flex-start' },
  ipText: { fontSize: 13, fontWeight: '700', color: Colors.text, fontFamily: 'monospace' },
  meta: { fontSize: 12, color: Colors.textMuted, marginBottom: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8 },
  chipText: { fontSize: 13, fontWeight: '600' },
  planCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: Colors.surface, borderRadius: 12, padding: 16, marginBottom: 10, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 3, elevation: 2, gap: 12 },
  planName: { fontSize: 15, fontWeight: '700', color: Colors.text },
  planPrice: { fontSize: 16, fontWeight: '800', color: Colors.primary, marginTop: 4 },
  planPer: { fontSize: 12, fontWeight: '400', color: Colors.textMuted },
  buyBtn: { backgroundColor: Colors.primary, paddingHorizontal: 18, paddingVertical: 12, borderRadius: 10 },
  buyBtnText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  rules: { fontSize: 12, color: Colors.textMuted, marginTop: 8 },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalContent: { backgroundColor: Colors.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 24, maxHeight: '85%' },
  modalHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 },
  modalTitle: { fontSize: 19, fontWeight: '700', color: Colors.text, flex: 1 },
  formGroup: { marginBottom: 16 },
  formLabel: { fontSize: 14, fontWeight: '600', color: Colors.text, marginBottom: 8 },
  formInput: { borderWidth: 1, borderColor: Colors.border, borderRadius: 10, padding: 14, fontSize: 15, color: Colors.text, backgroundColor: Colors.surfaceVariant },
  methodRow: { flexDirection: 'row', gap: 8 },
  methodBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, borderWidth: 1, borderColor: Colors.border, borderRadius: 10, paddingVertical: 12, backgroundColor: Colors.surface },
  methodBtnActive: { borderColor: Colors.primary, backgroundColor: Colors.primary + '12' },
  methodLabel: { fontSize: 13, fontWeight: '600', color: Colors.textSecondary },
  submitBtn: { backgroundColor: Colors.primary, borderRadius: 10, padding: 16, alignItems: 'center', marginTop: 4 },
  submitBtnText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  payStatusBox: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: Colors.surfaceVariant, borderRadius: 10, padding: 14 },
  payStatusText: { fontSize: 13, color: Colors.text, flex: 1, lineHeight: 18 },
});
