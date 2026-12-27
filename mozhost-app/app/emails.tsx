import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  TextInput,
  Linking,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Stack } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { api } from '@/services/api';
import { Colors } from '@/constants/Colors';

const WEBMAIL_URL = 'https://mail.eliobrostech.site';
const MAIL_SERVER = 'mail.eliobrostech.site';
const SPF_VALUE = 'v=spf1 ip4:13.121.82.195 ~all';

type Stage = 'idle' | 'checking' | 'inactive' | 'pending' | 'active';
type MailAccount = { id: number; email: string; quota_gb?: number | string | null };

const normalizeDomain = (value: string) =>
  value.trim().toLowerCase().replace(/^@+/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const isValidDomain = (value: string) =>
  /^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/.test(value);

export default function EmailsScreen() {
  const [domainInput, setDomainInput] = useState('');
  const [stage, setStage] = useState<Stage>('idle');
  const [token, setToken] = useState<string | null>(null);
  const [message, setMessage] = useState({ type: '', text: '' });
  const [busy, setBusy] = useState('');
  const [suggestions, setSuggestions] = useState<string[]>([]);

  const [accounts, setAccounts] = useState<MailAccount[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [prefix, setPrefix] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);

  const domain = normalizeDomain(domainInput);
  const domainValid = isValidDomain(domain);

  const showMsg = (type: string, text: string) => setMessage({ type, text });

  // Sugestões: domínios dos containers do utilizador
  useEffect(() => {
    (async () => {
      try {
        const data = await api.get('/containers');
        const names = (data.containers || [])
          .map((c: any) => c.domain)
          .filter(Boolean)
          .map((d: string) => String(d).replace(/^https?:\/\//, '').split('/')[0]);
        setSuggestions(Array.from(new Set(names)));
      } catch {
        // sugestões são opcionais
      }
    })();
  }, []);

  const loadAccounts = useCallback(async (target: string) => {
    setLoadingAccounts(true);
    try {
      const data = await api.get(`/emails/corporate/accounts/${encodeURIComponent(target)}`);
      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
    } catch (err: any) {
      setAccounts([]);
      showMsg('error', err.error || err.message || 'Não foi possível carregar as contas de e-mail.');
    } finally {
      setLoadingAccounts(false);
    }
  }, []);

  const checkStatus = async () => {
    if (!domainValid) {
      showMsg('error', 'Informe um domínio válido, por exemplo: seunegocio.com');
      return;
    }
    setBusy('check');
    setStage('checking');
    showMsg('', '');
    try {
      const data = await api.get(
        `/emails/corporate/domain/status/${encodeURIComponent(domain)}`
      );
      setToken(data.token || null);
      if (data.verified) {
        setStage('active');
        loadAccounts(domain);
      } else if (data.exists) {
        setStage('pending');
      } else {
        setStage('inactive');
      }
    } catch (err: any) {
      setStage('idle');
      showMsg('error', err.error || err.message || 'Erro ao consultar o status do domínio.');
    } finally {
      setBusy('');
    }
  };

  const activate = async () => {
    setBusy('activate');
    showMsg('', '');
    try {
      const data = await api.post('/emails/corporate/domain/add', { domainName: domain });
      setToken(data.txtRecordValue || token);
      setStage('pending');
      showMsg('success', data.message || 'Domínio registado! Adicione os registos DNS abaixo e verifique.');
    } catch (err: any) {
      if (/j[áa] (est[áa]|se encontra) cadastrad/i.test(err.error || err.message || '')) {
        showMsg('warning', 'Este domínio já estava cadastrado. Confira os registos DNS e clique em "Verificar".');
        setStage('pending');
      } else {
        showMsg('error', err.error || err.message || 'Não foi possível activar o e-mail corporativo.');
      }
    } finally {
      setBusy('');
    }
  };

  const verify = async () => {
    setBusy('verify');
    showMsg('', '');
    try {
      const data = await api.post('/emails/corporate/domain/verify', { domainName: domain });
      if (data.success) {
        setStage('active');
        showMsg('success', data.message || `Domínio ${domain} verificado! Já podes criar as contas.`);
        loadAccounts(domain);
      } else {
        showMsg('error', data.error || 'Registos DNS ainda não encontrados. Aguarde a propagação e tente de novo.');
      }
    } catch (err: any) {
      showMsg('error', err.error || err.message || 'Ainda não encontramos os registos DNS. Aguarde a propagação (minutos a algumas horas) e tente novamente.');
    } finally {
      setBusy('');
    }
  };

  const createAccount = async () => {
    const cleanPrefix = prefix.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(cleanPrefix)) {
      showMsg('error', 'Prefixo inválido. Use letras, números, ponto, hífen ou underline.');
      return;
    }
    if (accountPassword.length < 8) {
      showMsg('error', 'A senha deve ter no mínimo 8 caracteres.');
      return;
    }
    setCreating(true);
    showMsg('', '');
    try {
      const data = await api.post('/emails/corporate/account/create', {
        domainName: domain,
        emailPrefix: cleanPrefix,
        plainPassword: accountPassword,
      });
      setPrefix('');
      setAccountPassword('');
      showMsg('success', data.message || `Conta ${cleanPrefix}@${domain} criada com sucesso!`);
      loadAccounts(domain);
    } catch (err: any) {
      showMsg('error', err.error || err.message || 'Não foi possível criar a conta de e-mail.');
    } finally {
      setCreating(false);
    }
  };

  const deleteAccount = (email: string) => {
    Alert.alert('Excluir conta', `Excluir ${email}? Todos os e-mails dessa caixa serão removidos.`, [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: 'Excluir',
        style: 'destructive',
        onPress: async () => {
          setDeleting(email);
          try {
            await api.delete('/emails/corporate/account/delete', { email });
            setAccounts((prev) => prev.filter((a) => a.email !== email));
            showMsg('success', `Conta ${email} excluída.`);
          } catch (err: any) {
            showMsg('error', err.error || err.message || 'Não foi possível excluir a conta.');
          } finally {
            setDeleting(null);
          }
        },
      },
    ]);
  };

  const copyValue = async (value: string, label: string) => {
    await Clipboard.setStringAsync(value);
    Alert.alert('Copiado', `${label} copiado!`);
  };

  const dnsRecords = [
    { key: 'verify', type: 'TXT', label: 'Verificação', value: token || 'Gerado ao activar o domínio', copyable: !!token },
    { key: 'mx', type: 'MX', label: 'MX (prioridade 10)', value: MAIL_SERVER, copyable: true },
    { key: 'spf', type: 'TXT', label: 'SPF', value: SPF_VALUE, copyable: true },
  ];

  return (
    <>
      <Stack.Screen
        options={{
          title: 'Emails Pro',
          headerShown: true,
          headerStyle: { backgroundColor: Colors.surface },
          headerTintColor: Colors.text,
          headerTitleStyle: { fontWeight: '700' },
        }}
      />
      <ScrollView style={styles.container}>
        <Text style={styles.intro}>
          Caixas de e-mail profissionais no formato nome@{domain || 'oseudominio.com'} — o mesmo
          E-mail Corporativo da web.
        </Text>

        <TouchableOpacity
          style={styles.webmailBtn}
          onPress={() => Linking.openURL(WEBMAIL_URL).catch(() => Alert.alert('Erro', 'Não foi possível abrir o webmail'))}>
          <Ionicons name="mail-open" size={18} color="#fff" />
          <Text style={styles.webmailBtnText}>Acessar Webmail</Text>
        </TouchableOpacity>

        {/* Domínio */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Domínio</Text>
          <TextInput
            style={styles.input}
            placeholder="seudominio.com"
            placeholderTextColor={Colors.textMuted}
            value={domainInput}
            onChangeText={(v) => {
              setDomainInput(v);
              setStage('idle');
              setMessage({ type: '', text: '' });
            }}
            autoCapitalize="none"
            autoCorrect={false}
          />
          {suggestions.length > 0 && (
            <View style={styles.chipsRow}>
              {suggestions.map((s) => (
                <TouchableOpacity key={s} style={styles.chip} onPress={() => setDomainInput(s)}>
                  <Text style={styles.chipText}>{s}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
          <TouchableOpacity
            style={[styles.primaryBtn, (busy === 'check' || !domainValid) && { opacity: 0.5 }]}
            onPress={checkStatus}
            disabled={busy === 'check' || !domainValid}>
            {busy === 'check' || stage === 'checking' ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.primaryBtnText}>Consultar domínio</Text>
            )}
          </TouchableOpacity>
        </View>

        {message.text ? (
          <View
            style={[
              styles.messageBox,
              message.type === 'success'
                ? styles.successBox
                : message.type === 'warning'
                  ? styles.warningBox
                  : styles.errorBox,
            ]}>
            <Ionicons
              name={message.type === 'success' ? 'checkmark-circle' : 'alert-circle'}
              size={16}
              color={message.type === 'success' ? Colors.success : message.type === 'warning' ? Colors.warning : Colors.error}
            />
            <Text
              style={[
                styles.messageText,
                { color: message.type === 'success' ? Colors.success : message.type === 'warning' ? '#b45309' : Colors.error },
              ]}>
              {message.text}
            </Text>
          </View>
        ) : null}

        {/* Domínio por activar */}
        {stage === 'inactive' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Activar E-mail Corporativo</Text>
            <Text style={styles.cardText}>
              O domínio {domain} ainda não está no serviço de e-mail. Activa para gerar os
              registos DNS de verificação.
            </Text>
            <TouchableOpacity
              style={[styles.primaryBtn, busy === 'activate' && { opacity: 0.5 }]}
              onPress={activate}
              disabled={busy === 'activate'}>
              {busy === 'activate' ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.primaryBtnText}>Activar para {domain}</Text>
              )}
            </TouchableOpacity>
          </View>
        )}

        {/* DNS + verificação */}
        {stage === 'pending' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Registos DNS</Text>
            <Text style={styles.cardText}>
              Adiciona estes registos no painel do teu domínio e depois verifica. A propagação
              pode levar de minutos a algumas horas.
            </Text>
            {dnsRecords.map((r) => (
              <View key={r.key} style={styles.dnsRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.dnsLabel}>
                    {r.type} · {r.label}
                  </Text>
                  <Text selectable style={styles.dnsValue}>
                    {r.value}
                  </Text>
                </View>
                {r.copyable && (
                  <TouchableOpacity style={styles.copyBtn} onPress={() => copyValue(r.value, r.label)}>
                    <Ionicons name="copy" size={16} color={Colors.primary} />
                  </TouchableOpacity>
                )}
              </View>
            ))}
            <Text style={styles.cardText}>
              Nameservers da MozHost: ns1.mozhost.shop · ns2.mozhost.shop
            </Text>
            <TouchableOpacity
              style={[styles.primaryBtn, busy === 'verify' && { opacity: 0.5 }]}
              onPress={verify}
              disabled={busy === 'verify'}>
              {busy === 'verify' ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.primaryBtnText}>Verificar Registos de DNS</Text>
              )}
            </TouchableOpacity>
          </View>
        )}

        {/* Contas (domínio verificado) */}
        {stage === 'active' && (
          <>
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Criar conta de e-mail</Text>
              <View style={styles.prefixRow}>
                <TextInput
                  style={[styles.input, { flex: 1, marginBottom: 0 }]}
                  placeholder="nome"
                  placeholderTextColor={Colors.textMuted}
                  value={prefix}
                  onChangeText={(v) => setPrefix(v.toLowerCase())}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <Text style={styles.atDomain}>@{domain}</Text>
              </View>
              <TextInput
                style={[styles.input, { marginTop: 10 }]}
                placeholder="Senha (mínimo 8 caracteres)"
                placeholderTextColor={Colors.textMuted}
                value={accountPassword}
                onChangeText={setAccountPassword}
                secureTextEntry
              />
              <TouchableOpacity
                style={[styles.primaryBtn, { marginTop: 12 }, creating && { opacity: 0.5 }]}
                onPress={createAccount}
                disabled={creating}>
                {creating ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.primaryBtnText}>Criar conta</Text>
                )}
              </TouchableOpacity>
            </View>

            <Text style={styles.sectionTitle}>Contas de {domain}</Text>
            {loadingAccounts ? (
              <ActivityIndicator color={Colors.primary} style={{ marginTop: 16 }} />
            ) : accounts.length === 0 ? (
              <View style={styles.emptyCard}>
                <Ionicons name="mail-outline" size={40} color={Colors.textMuted} />
                <Text style={styles.emptyText}>Nenhuma conta criada ainda</Text>
              </View>
            ) : (
              accounts.map((acc) => (
                <View key={acc.id} style={styles.accountRow}>
                  <Ionicons name="mail" size={18} color={Colors.primary} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.accountEmail}>{acc.email}</Text>
                    {acc.quota_gb != null && (
                      <Text style={styles.accountQuota}>{acc.quota_gb} GB</Text>
                    )}
                  </View>
                  <TouchableOpacity
                    style={styles.deleteBtn}
                    disabled={deleting === acc.email}
                    onPress={() => deleteAccount(acc.email)}>
                    {deleting === acc.email ? (
                      <ActivityIndicator size="small" color={Colors.error} />
                    ) : (
                      <Ionicons name="trash" size={16} color={Colors.error} />
                    )}
                  </TouchableOpacity>
                </View>
              ))
            )}
          </>
        )}
        <View style={{ height: 32 }} />
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background, padding: 16 },
  intro: { fontSize: 14, color: Colors.textSecondary, lineHeight: 20, marginBottom: 12 },
  webmailBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: Colors.primary, borderRadius: 10, paddingVertical: 13, marginBottom: 16 },
  webmailBtnText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  card: { backgroundColor: Colors.surface, borderRadius: 12, padding: 16, marginBottom: 16, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 3, elevation: 2 },
  cardTitle: { fontSize: 16, fontWeight: '700', color: Colors.text, marginBottom: 10 },
  cardText: { fontSize: 13, color: Colors.textSecondary, lineHeight: 19, marginBottom: 12 },
  input: { borderWidth: 1, borderColor: Colors.border, borderRadius: 10, padding: 14, fontSize: 15, color: Colors.text, backgroundColor: Colors.surfaceVariant, marginBottom: 12, fontFamily: 'monospace' },
  chipsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  chip: { backgroundColor: Colors.primary + '12', borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6 },
  chipText: { fontSize: 12, fontWeight: '600', color: Colors.primary },
  primaryBtn: { backgroundColor: Colors.primary, borderRadius: 10, paddingVertical: 14, alignItems: 'center' },
  primaryBtnText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  messageBox: { flexDirection: 'row', alignItems: 'center', gap: 6, padding: 12, borderRadius: 10, marginBottom: 16 },
  successBox: { backgroundColor: '#f0fdf4' },
  warningBox: { backgroundColor: '#fffbeb' },
  errorBox: { backgroundColor: '#fef2f2' },
  messageText: { fontSize: 13, flex: 1, lineHeight: 18 },
  dnsRow: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: Colors.surfaceVariant, borderRadius: 10, padding: 12, marginBottom: 8 },
  dnsLabel: { fontSize: 11, fontWeight: '700', color: Colors.textMuted, textTransform: 'uppercase', marginBottom: 3 },
  dnsValue: { fontSize: 12.5, color: Colors.text, fontFamily: 'monospace' },
  copyBtn: { padding: 8 },
  prefixRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  atDomain: { fontSize: 14, fontWeight: '600', color: Colors.textSecondary, fontFamily: 'monospace' },
  sectionTitle: { fontSize: 17, fontWeight: '700', color: Colors.text, marginBottom: 12 },
  emptyCard: { backgroundColor: Colors.surface, borderRadius: 12, padding: 28, alignItems: 'center', shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 3, elevation: 2 },
  emptyText: { fontSize: 14, color: Colors.textSecondary, marginTop: 10 },
  accountRow: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: Colors.surface, borderRadius: 12, padding: 14, marginBottom: 8, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 3, elevation: 2 },
  accountEmail: { fontSize: 14, fontWeight: '600', color: Colors.text },
  accountQuota: { fontSize: 12, color: Colors.textMuted, marginTop: 2 },
  deleteBtn: { padding: 8 },
});
