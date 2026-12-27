import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '@/contexts/AuthContext';
import { Colors } from '@/constants/Colors';

/** Ecrã de código 2FA ao reabrir o app com a sessão salva (contas com 2FA activo). */
export default function TotpGate() {
  const { user, verifyTotpUnlock, logout } = useAuth();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleVerify = async () => {
    const clean = code.replace(/\s+/g, '');
    if (clean.length !== 6) {
      setError('Digite o código de 6 dígitos do Authenticator');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await verifyTotpUnlock(clean);
    } catch (err: any) {
      setError(err.error || err.message || 'Código inválido ou já usado. Aguarde o próximo código.');
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = () => {
    Alert.alert('Sair', 'Tem certeza que deseja sair?', [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Sair', style: 'destructive', onPress: logout },
    ]);
  };

  return (
    <View style={styles.container}>
      <View style={styles.card}>
        <Ionicons name="shield-checkmark" size={48} color={Colors.primary} />
        <Text style={styles.title}>Verificação em dois passos</Text>
        <Text style={styles.subtitle}>
          Olá, {user?.username || 'utilizador'}! Digite o código de 6 dígitos do seu app
          Authenticator para continuar.
        </Text>
        <TextInput
          style={styles.input}
          placeholder="000000"
          placeholderTextColor={Colors.textMuted}
          value={code}
          onChangeText={(v) => {
            setCode(v.replace(/[^\d]/g, ''));
            if (error) setError('');
          }}
          keyboardType="number-pad"
          maxLength={6}
          editable={!busy}
          onSubmitEditing={handleVerify}
          textContentType="oneTimeCode"
          autoFocus
        />
        {error ? (
          <View style={styles.errorBox}>
            <Ionicons name="alert-circle" size={16} color={Colors.error} />
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        <TouchableOpacity
          style={[styles.btn, busy && { opacity: 0.5 }]}
          onPress={handleVerify}
          disabled={busy}>
          {busy ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.btnText}>Entrar</Text>
          )}
        </TouchableOpacity>
        <TouchableOpacity style={styles.logoutBtn} onPress={handleLogout} disabled={busy}>
          <Text style={styles.logoutText}>Sair da conta</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.background,
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    backgroundColor: Colors.surface,
    borderRadius: 16,
    padding: 32,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 8,
    elevation: 4,
  },
  title: { fontSize: 20, fontWeight: '800', color: Colors.text, marginTop: 16, marginBottom: 8, textAlign: 'center' },
  subtitle: { fontSize: 14, color: Colors.textSecondary, textAlign: 'center', marginBottom: 24, lineHeight: 20 },
  input: {
    width: '100%',
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 10,
    padding: 14,
    fontSize: 24,
    fontWeight: '700',
    letterSpacing: 8,
    textAlign: 'center',
    color: Colors.text,
    backgroundColor: Colors.surfaceVariant,
    marginBottom: 16,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#fef2f2',
    borderRadius: 8,
    padding: 10,
    marginBottom: 16,
    width: '100%',
  },
  errorText: { fontSize: 13, color: Colors.error, flex: 1 },
  btn: {
    width: '100%',
    backgroundColor: Colors.primary,
    borderRadius: 10,
    padding: 16,
    alignItems: 'center',
  },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  logoutBtn: { marginTop: 16, padding: 8 },
  logoutText: { fontSize: 14, color: Colors.textSecondary, fontWeight: '600' },
});
