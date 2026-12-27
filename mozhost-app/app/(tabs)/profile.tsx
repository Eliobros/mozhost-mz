import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  RefreshControl,
  TextInput,
  Alert,
  Linking,
  ActivityIndicator,
  Image,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Ionicons } from '@expo/vector-icons';
import { useRouter, useFocusEffect } from 'expo-router';
import { useAuth } from '@/contexts/AuthContext';
import { api } from '@/services/api';
import { Colors } from '@/constants/Colors';

export default function ProfileScreen() {
  const router = useRouter();
  const { user, logout, refreshUser } = useAuth();
  const [coins, setCoins] = useState(0);
  const [stats, setStats] = useState({ total: 0, running: 0 });
  const [refreshing, setRefreshing] = useState(false);
  const [couponCode, setCouponCode] = useState('');
  const [redeemingCoupon, setRedeemingCoupon] = useState(false);
  const [couponMessage, setCouponMessage] = useState({ type: '', text: '' });
  const [showPasswordSection, setShowPasswordSection] = useState(false);
  const [passwordForm, setPasswordForm] = useState({ current: '', new: '', confirm: '' });
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordMsg, setPasswordMsg] = useState({ type: '', text: '' });
  // 2FA (TOTP)
  const [totpStatus, setTotpStatus] = useState<'loading' | 'off' | 'on'>('loading');
  const [totpSetup, setTotpSetup] = useState<{ secret: string; qrDataUrl: string | null } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpDisablePassword, setTotpDisablePassword] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);
  const [totpMsg, setTotpMsg] = useState({ type: '', text: '' });

  const loadData = useCallback(async () => {
    try {
      const data = await api.get('/containers');
      const containers = data.containers || [];
      setCoins(data.coins || 0);
      setStats({
        total: containers.length,
        running: containers.filter((c: any) => c.status === 'running').length,
      });
    } catch {
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Recarrega saldo ao voltar para a aba (ex: depois de comprar coins em /coins)
  useFocusEffect(
    useCallback(() => {
      loadData();
    }, [loadData])
  );

  const handleRedeemCoupon = async () => {
    if (!couponCode.trim()) {
      setCouponMessage({ type: 'error', text: 'Digite um código de cupom' });
      return;
    }
    setRedeemingCoupon(true);
    setCouponMessage({ type: '', text: '' });
    try {
      const data = await api.post('/coupons/redeem', { code: couponCode.trim() });
      setCouponMessage({ type: 'success', text: `🎉 ${data.message} Novo saldo: ${data.newBalance} coins` });
      setCoins(data.newBalance);
      setCouponCode('');
      setTimeout(() => setCouponMessage({ type: '', text: '' }), 5000);
    } catch (err: any) {
      setCouponMessage({ type: 'error', text: err.message || 'Erro ao resgatar cupom' });
    } finally {
      setRedeemingCoupon(false);
    }
  };

  const loadTotpStatus = useCallback(async () => {
    try {
      const data = await api.get('/auth/2fa/status');
      setTotpStatus(data.enabled ? 'on' : 'off');
    } catch {
      setTotpStatus('off');
    }
  }, []);

  useEffect(() => {
    loadTotpStatus();
  }, [loadTotpStatus]);

  const handleStartTotpSetup = async () => {
    setTotpBusy(true);
    setTotpMsg({ type: '', text: '' });
    try {
      const data = await api.post('/auth/2fa/setup');
      setTotpSetup({ secret: data.secret, qrDataUrl: data.qrDataUrl || null });
      setTotpCode('');
    } catch (err: any) {
      setTotpMsg({ type: 'error', text: err.error || err.message || 'Erro ao iniciar a configuração do 2FA' });
    } finally {
      setTotpBusy(false);
    }
  };

  const handleCopySetupCode = async () => {
    if (!totpSetup) return;
    await Clipboard.setStringAsync(totpSetup.secret);
    Alert.alert('Copiado', 'Código de configuração copiado. Cole-o no app Authenticator.');
  };

  const handleEnableTotp = async () => {
    const clean = totpCode.replace(/\s+/g, '');
    if (clean.length !== 6) {
      setTotpMsg({ type: 'error', text: 'Digite o código de 6 dígitos gerado pelo Authenticator' });
      return;
    }
    setTotpBusy(true);
    setTotpMsg({ type: '', text: '' });
    try {
      await api.post('/auth/2fa/enable', { code: clean });
      setTotpStatus('on');
      setTotpSetup(null);
      setTotpCode('');
      setTotpMsg({ type: 'success', text: '2FA activado! A partir do próximo login, o app vai pedir o código.' });
    } catch (err: any) {
      setTotpMsg({ type: 'error', text: err.error || err.message || 'Código inválido. Confira o Authenticator e tente de novo.' });
    } finally {
      setTotpBusy(false);
    }
  };

  const handleDisableTotp = async () => {
    const clean = totpCode.replace(/\s+/g, '');
    if (clean.length !== 6 && !totpDisablePassword) {
      setTotpMsg({ type: 'error', text: 'Digite o código actual do Authenticator (ou a senha da conta, se perdeu o acesso).' });
      return;
    }
    setTotpBusy(true);
    setTotpMsg({ type: '', text: '' });
    try {
      await api.post('/auth/2fa/disable', {
        code: clean.length === 6 ? clean : undefined,
        password: totpDisablePassword || undefined,
      });
      setTotpStatus('off');
      setTotpCode('');
      setTotpDisablePassword('');
      setTotpMsg({ type: 'success', text: '2FA desactivado.' });
    } catch (err: any) {
      setTotpMsg({ type: 'error', text: err.error || err.message || 'Confirmação inválida.' });
    } finally {
      setTotpBusy(false);
    }
  };

  const handleChangePassword = async () => {
    if (passwordForm.new !== passwordForm.confirm) {
      setPasswordMsg({ type: 'error', text: 'As senhas não coincidem' });
      return;
    }
    if (passwordForm.new.length < 6) {
      setPasswordMsg({ type: 'error', text: 'A nova senha deve ter pelo menos 6 caracteres' });
      return;
    }
    setSavingPassword(true);
    setPasswordMsg({ type: '', text: '' });
    try {
      await api.put('/auth/change-password', {
        currentPassword: passwordForm.current,
        newPassword: passwordForm.new,
      });
      setPasswordMsg({ type: 'success', text: 'Senha alterada com sucesso!' });
      setPasswordForm({ current: '', new: '', confirm: '' });
      setTimeout(() => setPasswordMsg({ type: '', text: '' }), 5000);
    } catch (err: any) {
      setPasswordMsg({ type: 'error', text: err.message || err.error || 'Erro ao alterar senha' });
    } finally {
      setSavingPassword(false);
    }
  };

  const handleLogout = () => {
    Alert.alert('Sair', 'Tem certeza que deseja sair?', [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Sair', style: 'destructive', onPress: logout },
    ]);
  };

  const getPlanInfo = (plan: string) => {
    const plans: Record<string, { name: string; icon: string; color: string }> = {
      free: { name: 'Gratuito', icon: 'star', color: Colors.textSecondary },
      basic: { name: 'Básico', icon: 'flash', color: Colors.primary },
      pro: { name: 'Pro', icon: 'diamond', color: Colors.secondary },
    };
    return plans[plan] || plans.free;
  };

  const planInfo = getPlanInfo(user?.plan || 'free');

  return (
    <ScrollView
      style={styles.container}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); loadData(); refreshUser(); }} />}>

      {/* Profile Header */}
      <View style={styles.profileHeader}>
        <View style={styles.avatarLarge}>
          <Ionicons name="person" size={40} color="#fff" />
        </View>
        <Text style={styles.userName}>{user?.username || 'Usuário'}</Text>
        <Text style={styles.userEmail}>{user?.email || ''}</Text>
        <View style={[styles.planBadge, { backgroundColor: planInfo.color + '20' }]}>
          <Ionicons name={planInfo.icon as any} size={16} color={planInfo.color} />
          <Text style={[styles.planBadgeText, { color: planInfo.color }]}>{planInfo.name}</Text>
        </View>
      </View>

      {/* Assinatura Section (modelo por plano) */}
      <View style={styles.section}>
        <View style={styles.coinsCard}>
          <View style={styles.coinsHeader}>
            <Ionicons name="diamond" size={24} color={Colors.primary} />
            <Text style={styles.planCardTitle}>Plano {planInfo.name}</Text>
          </View>
          <TouchableOpacity
            style={styles.buyCoinsBtn}
            onPress={() => router.push('/plans')}>
            <Ionicons name="card" size={16} color="#fff" />
            <Text style={styles.buyCoinsBtnText}>Planos & Pagamentos</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Coupon Section */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Resgatar Cupom</Text>
        {couponMessage.text ? (
          <View style={[styles.messageBox, couponMessage.type === 'success' ? styles.successBox : styles.errorBox]}>
            <Ionicons name={couponMessage.type === 'success' ? 'checkmark-circle' : 'alert-circle'} size={16} color={couponMessage.type === 'success' ? Colors.success : Colors.error} />
            <Text style={[styles.messageText, { color: couponMessage.type === 'success' ? Colors.success : Colors.error }]}>{couponMessage.text}</Text>
          </View>
        ) : null}
        <View style={styles.couponRow}>
          <TextInput
            style={styles.couponInput}
            placeholder="CÓDIGO"
            placeholderTextColor={Colors.textMuted}
            value={couponCode}
            onChangeText={(v) => setCouponCode(v.toUpperCase())}
            autoCapitalize="characters"
            onSubmitEditing={handleRedeemCoupon}
          />
          <TouchableOpacity style={styles.couponBtn} onPress={handleRedeemCoupon} disabled={redeemingCoupon || !couponCode.trim()}>
            <Ionicons name="pricetag" size={18} color="#fff" />
            <Text style={styles.couponBtnText}>Usar</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Stats */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Estatísticas</Text>
        <View style={styles.statsGrid}>
          <View style={styles.statItem}>
            <Ionicons name="server" size={20} color={Colors.primary} />
            <Text style={styles.statValue}>{stats.total}</Text>
            <Text style={styles.statLabel}>Containers</Text>
          </View>
          <View style={styles.statItem}>
            <Ionicons name="play-circle" size={20} color={Colors.success} />
            <Text style={styles.statValue}>{stats.running}</Text>
            <Text style={styles.statLabel}>Ativos</Text>
          </View>
          <View style={styles.statItem}>
            <Ionicons name="hardware-chip" size={20} color={Colors.secondary} />
            <Text style={styles.statValue}>{user?.maxRamMb || 0}MB</Text>
            <Text style={styles.statLabel}>RAM Máx</Text>
          </View>
        </View>
      </View>

      {/* Account Info */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Informações da Conta</Text>
        <View style={styles.infoCard}>
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Containers máx</Text>
            <Text style={styles.infoValue}>{user?.maxContainers || 2}</Text>
          </View>
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>RAM máx</Text>
            <Text style={styles.infoValue}>{user?.maxRamMb || 0}MB</Text>
          </View>
          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Storage máx</Text>
            <Text style={styles.infoValue}>{user?.maxStorageMb || 0}MB</Text>
          </View>
        </View>
      </View>

      {/* Change Password */}
      <View style={styles.section}>
        <TouchableOpacity onPress={() => setShowPasswordSection(!showPasswordSection)} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
          <Text style={styles.sectionTitle}>Alterar Senha</Text>
          <Ionicons name={showPasswordSection ? 'chevron-up' : 'chevron-down'} size={20} color={Colors.textMuted} />
        </TouchableOpacity>
        {showPasswordSection && (
          <View style={styles.infoCard}>
            {passwordMsg.text ? (
              <View style={[styles.messageBox, passwordMsg.type === 'success' ? styles.successBox : styles.errorBox]}>
                <Ionicons name={passwordMsg.type === 'success' ? 'checkmark-circle' : 'alert-circle'} size={16} color={passwordMsg.type === 'success' ? Colors.success : Colors.error} />
                <Text style={[styles.messageText, { color: passwordMsg.type === 'success' ? Colors.success : Colors.error }]}>{passwordMsg.text}</Text>
              </View>
            ) : null}
            <TextInput style={styles.couponInput} placeholder="Senha atual" placeholderTextColor={Colors.textMuted} value={passwordForm.current} onChangeText={v => setPasswordForm(p => ({ ...p, current: v }))} secureTextEntry />
            <TextInput style={[styles.couponInput, { marginTop: 10 }]} placeholder="Nova senha" placeholderTextColor={Colors.textMuted} value={passwordForm.new} onChangeText={v => setPasswordForm(p => ({ ...p, new: v }))} secureTextEntry />
            <TextInput style={[styles.couponInput, { marginTop: 10 }]} placeholder="Confirmar nova senha" placeholderTextColor={Colors.textMuted} value={passwordForm.confirm} onChangeText={v => setPasswordForm(p => ({ ...p, confirm: v }))} secureTextEntry />
            <TouchableOpacity
              style={[styles.couponBtn, { marginTop: 12, paddingVertical: 14, justifyContent: 'center', borderRadius: 10 }]}
              onPress={handleChangePassword}
              disabled={savingPassword}
            >
              {savingPassword ? <ActivityIndicator color="#fff" size="small" /> : (
                <>
                  <Ionicons name="lock-closed" size={18} color="#fff" />
                  <Text style={styles.couponBtnText}>Salvar Nova Senha</Text>
                </>
              )}
            </TouchableOpacity>
          </View>
        )}
      </View>

      {/* 2FA Section */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Segurança em dois passos (2FA)</Text>
        <View style={styles.infoCard}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <Ionicons
              name={totpStatus === 'on' ? 'shield-checkmark' : 'shield-outline'}
              size={20}
              color={totpStatus === 'on' ? Colors.success : Colors.textSecondary}
            />
            <Text style={{ fontSize: 14, fontWeight: '600', color: Colors.text, flex: 1 }}>
              {totpStatus === 'loading'
                ? 'A verificar...'
                : totpStatus === 'on'
                  ? '2FA activo — o app pede o código ao entrar'
                  : '2FA desactivado'}
            </Text>
          </View>
          <Text style={{ fontSize: 13, color: Colors.textSecondary, lineHeight: 19, marginBottom: 12 }}>
            Com o 2FA activo, além da senha, o app pede o código de 6 dígitos do Authenticator
            em cada login — mesmo com a sessão salva.
          </Text>

          {totpMsg.text ? (
            <View style={[styles.messageBox, totpMsg.type === 'success' ? styles.successBox : styles.errorBox]}>
              <Ionicons name={totpMsg.type === 'success' ? 'checkmark-circle' : 'alert-circle'} size={16} color={totpMsg.type === 'success' ? Colors.success : Colors.error} />
              <Text style={[styles.messageText, { color: totpMsg.type === 'success' ? Colors.success : Colors.error }]}>{totpMsg.text}</Text>
            </View>
          ) : null}

          {totpStatus === 'off' && !totpSetup && (
            <TouchableOpacity
              style={[styles.couponBtn, { paddingVertical: 14, justifyContent: 'center', borderRadius: 10 }]}
              onPress={handleStartTotpSetup}
              disabled={totpBusy}>
              {totpBusy ? <ActivityIndicator color="#fff" size="small" /> : (
                <>
                  <Ionicons name="shield-checkmark" size={18} color="#fff" />
                  <Text style={styles.couponBtnText}>Activar 2FA</Text>
                </>
              )}
            </TouchableOpacity>
          )}

          {totpStatus === 'off' && totpSetup && (
            <View>
              <Text style={{ fontSize: 13, color: Colors.textSecondary, lineHeight: 19, marginBottom: 12 }}>
                1. Abra o app <Text style={{ fontWeight: '700', color: Colors.text }}>Authenticator</Text> e
                leia o QR code abaixo (ou copie o código de configuração). 2. Digite aqui o código de 6 dígitos gerado e confirme.
              </Text>
              {totpSetup.qrDataUrl ? (
                <View style={{ alignItems: 'center', marginBottom: 12 }}>
                  <Image source={{ uri: totpSetup.qrDataUrl }} style={{ width: 220, height: 220 }} resizeMode="contain" />
                </View>
              ) : null}
              <View style={{ backgroundColor: Colors.surfaceVariant, borderRadius: 8, padding: 12, marginBottom: 10 }}>
                <Text selectable style={{ fontFamily: 'monospace', fontSize: 13, color: Colors.text, textAlign: 'center' }}>
                  {totpSetup.secret}
                </Text>
              </View>
              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10, marginBottom: 12 }}
                onPress={handleCopySetupCode}>
                <Ionicons name="copy" size={16} color={Colors.primary} />
                <Text style={{ fontSize: 13, fontWeight: '600', color: Colors.primary }}>
                  Não consegue ler o QR code? Copie o código de configuração
                </Text>
              </TouchableOpacity>
              <TextInput
                style={[styles.couponInput, { textAlign: 'center', fontSize: 20, fontWeight: '700', letterSpacing: 6 }]}
                placeholder="000000"
                placeholderTextColor={Colors.textMuted}
                value={totpCode}
                onChangeText={(v) => setTotpCode(v.replace(/[^\d]/g, ''))}
                keyboardType="number-pad"
                maxLength={6}
              />
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
                <TouchableOpacity
                  style={{ flex: 1, alignItems: 'center', paddingVertical: 14, borderRadius: 10, borderWidth: 1, borderColor: Colors.border }}
                  disabled={totpBusy}
                  onPress={() => { setTotpSetup(null); setTotpCode(''); setTotpMsg({ type: '', text: '' }); }}>
                  <Text style={{ fontSize: 14, fontWeight: '600', color: Colors.textSecondary }}>Cancelar</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.couponBtn, { flex: 1, paddingVertical: 14, justifyContent: 'center', borderRadius: 10 }]}
                  onPress={handleEnableTotp}
                  disabled={totpBusy}>
                  {totpBusy ? <ActivityIndicator color="#fff" size="small" /> : (
                    <Text style={styles.couponBtnText}>Confirmar e activar</Text>
                  )}
                </TouchableOpacity>
              </View>
            </View>
          )}

          {totpStatus === 'on' && (
            <View>
              <TextInput
                style={[styles.couponInput, { textAlign: 'center', fontSize: 20, fontWeight: '700', letterSpacing: 6 }]}
                placeholder="Código actual (6 dígitos)"
                placeholderTextColor={Colors.textMuted}
                value={totpCode}
                onChangeText={(v) => setTotpCode(v.replace(/[^\d]/g, ''))}
                keyboardType="number-pad"
                maxLength={6}
              />
              <TextInput
                style={[styles.couponInput, { marginTop: 10 }]}
                placeholder="Ou a senha da conta (se perdeu o Authenticator)"
                placeholderTextColor={Colors.textMuted}
                value={totpDisablePassword}
                onChangeText={setTotpDisablePassword}
                secureTextEntry
              />
              <TouchableOpacity
                style={{ marginTop: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, backgroundColor: '#fef2f2', paddingVertical: 14, borderRadius: 10 }}
                onPress={handleDisableTotp}
                disabled={totpBusy}>
                {totpBusy ? <ActivityIndicator color={Colors.error} size="small" /> : (
                  <>
                    <Ionicons name="shield-outline" size={18} color={Colors.error} />
                    <Text style={{ fontSize: 14, fontWeight: '700', color: Colors.error }}>Desactivar 2FA</Text>
                  </>
                )}
              </TouchableOpacity>
            </View>
          )}
        </View>
      </View>

      {/* Logout */}
      <View style={styles.section}>
        <TouchableOpacity style={styles.logoutBtn} onPress={handleLogout}>
          <Ionicons name="log-out" size={20} color={Colors.error} />
          <Text style={styles.logoutText}>Sair da Conta</Text>
        </TouchableOpacity>
      </View>

      <View style={{ height: 32 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  profileHeader: { alignItems: 'center', paddingVertical: 32, backgroundColor: Colors.gradient.start },
  avatarLarge: { width: 80, height: 80, borderRadius: 40, backgroundColor: Colors.primary, justifyContent: 'center', alignItems: 'center', marginBottom: 12 },
  userName: { fontSize: 22, fontWeight: '800', color: '#fff' },
  userEmail: { fontSize: 14, color: '#93c5fd', marginTop: 4 },
  planBadge: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 20, marginTop: 12, gap: 6 },
  planBadgeText: { fontSize: 13, fontWeight: '700' },
  section: { paddingHorizontal: 16, marginTop: 20 },
  sectionTitle: { fontSize: 17, fontWeight: '700', color: Colors.text, marginBottom: 12 },
  coinsCard: { backgroundColor: Colors.surface, borderRadius: 12, padding: 20, alignItems: 'center', shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 3, elevation: 2 },
  planCardTitle: { fontSize: 18, fontWeight: '800', color: Colors.text },
  coinsHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  buyCoinsBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: Colors.primary,
    paddingVertical: 12,
    paddingHorizontal: 20,
    borderRadius: 10,
    marginTop: 16,
    width: '100%',
  },
  buyCoinsBtnText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  messageBox: { flexDirection: 'row', alignItems: 'center', padding: 10, borderRadius: 8, marginBottom: 10, gap: 6 },
  successBox: { backgroundColor: '#f0fdf4' },
  errorBox: { backgroundColor: '#fef2f2' },
  messageText: { fontSize: 13, flex: 1 },
  couponRow: { flexDirection: 'row', gap: 10 },
  couponInput: { flex: 1, borderWidth: 1, borderColor: Colors.border, borderRadius: 10, padding: 14, fontSize: 15, color: Colors.text, backgroundColor: Colors.surfaceVariant },
  couponBtn: { flexDirection: 'row', alignItems: 'center', backgroundColor: Colors.secondary, paddingHorizontal: 20, borderRadius: 10, gap: 6 },
  couponBtnText: { color: '#fff', fontWeight: '600', fontSize: 14 },
  statsGrid: { flexDirection: 'row', gap: 10 },
  statItem: { flex: 1, backgroundColor: Colors.surface, borderRadius: 12, padding: 16, alignItems: 'center', shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 3, elevation: 2, gap: 4 },
  statValue: { fontSize: 20, fontWeight: '800', color: Colors.text },
  statLabel: { fontSize: 11, color: Colors.textSecondary },
  infoCard: { backgroundColor: Colors.surface, borderRadius: 12, padding: 16, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 3, elevation: 2 },
  infoRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: Colors.border },
  infoLabel: { fontSize: 14, color: Colors.textSecondary },
  infoValue: { fontSize: 14, fontWeight: '600', color: Colors.text },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', backgroundColor: '#fef2f2', padding: 16, borderRadius: 12, gap: 8 },
  logoutText: { fontSize: 16, fontWeight: '600', color: Colors.error },
});
