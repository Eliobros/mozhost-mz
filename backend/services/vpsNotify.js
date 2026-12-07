// services/vpsNotify.js
// Avisos da VPS: ao cliente, aos admins e o aviso de exclusão (e-mail + WhatsApp).
const database = require('../models/database');
const { ADMIN_USER_IDS } = require('../utils/admin');

const q = (sql, params) => database.query(sql, params);

/**
 * Aviso ao cliente. Categoria 'billing': o NotificationManager grava no painel, envia
 * push, e-mail e WhatsApp (se vinculado), sem bloquear.
 */
async function notifyUser(userId, { type = 'info', title, message }) {
  try {
    await require('../utils/notification-manager').notify(userId, { type, category: 'billing', title, message });
  } catch (error) {
    console.error('[VPS] não consegui notificar o usuário:', error.message);
  }
}

async function alertAdmins(title, message) {
  console.error(`[VPS][ADMIN] ${title}: ${message}`);
  for (const adminId of ADMIN_USER_IDS) await notifyUser(adminId, { type: 'error', title, message });
  try {
    const admins = await q(`SELECT email, username FROM users WHERE id IN (${ADMIN_USER_IDS.map(() => '?').join(',')})`, ADMIN_USER_IDS);
    const email = require('../utils/email');
    for (const admin of admins) {
      if (!admin.email) continue;
      await email.sendEmail({
        toEmail: admin.email,
        toName: admin.username,
        subject: `[MozHost] ${title}`,
        textContent: message,
        htmlContent: `<p>${String(message).replace(/[<>&]/g, '')}</p>`
      }).catch((e) => console.error('[VPS] e-mail ao admin falhou:', e.message));
    }
  } catch (error) {
    console.error('[VPS] não consegui avisar os admins por e-mail:', error.message);
  }
}

const formatDate = (date) =>
  new Intl.DateTimeFormat('pt-PT', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Africa/Maputo' }).format(new Date(date));

/**
 * Aviso de exclusão (1 dia antes). Envia por e-mail e por WhatsApp (se o cliente tem um
 * número verificado) e grava no painel. As duas mensagens são ESPERADAS (await) para
 * sabermos se chegaram. Devolve { email: boolean, whatsapp: boolean | null }.
 * (WhatsApp null = o cliente não tem WhatsApp vinculado.)
 */
async function sendDeletionWarning({ userId, email, username, vpsName, deleteAt }) {
  const when = formatDate(deleteAt);
  const link = `${process.env.FRONTEND_URL || 'https://mozhost.shop'}/vps`;
  const subject = `A sua VPS "${vpsName}" será apagada em 1 dia`;
  const text = `A sua VPS "${vpsName}" está parada por falta de renovação e será APAGADA definitivamente em ${when} (hora de Maputo). `
    + `Depois disso não é possível recuperar os dados. Para manter a VPS, renove em ${link} antes dessa data.`;

  const result = { email: false, whatsapp: null };
  try {
    if (email) {
      await require('../utils/email').sendEmail({
        toEmail: email,
        toName: username,
        subject,
        textContent: text,
        htmlContent: `<p>${text.replace(/[<>&]/g, '')}</p><p>Equipe MozHost</p>`
      });
      result.email = true;
    }
  } catch (error) {
    console.error(`[VPS] aviso de exclusão por e-mail falhou (usuário ${userId}):`, error.message);
  }

  try {
    const accounts = await q('SELECT whatsapp_number FROM whatsapp_accounts WHERE user_id = ? AND verified = TRUE LIMIT 1', [userId]);
    if (accounts.length) {
      const { sendWhatsAppMessage } = require('../utils/whatsapp');
      let sent = null;
      for (let attempt = 0; attempt < 2 && !sent; attempt += 1) {
        sent = await sendWhatsAppMessage({ phone: accounts[0].whatsapp_number, message: `*${subject}*\n\n${text}` }).catch(() => null);
      }
      result.whatsapp = !!sent;
      if (!sent) console.error(`[VPS] aviso de exclusão por WhatsApp não foi entregue (usuário ${userId})`);
    }
  } catch (error) {
    result.whatsapp = false;
    console.error(`[VPS] aviso de exclusão por WhatsApp falhou (usuário ${userId}):`, error.message);
  }

  // Também no painel (sem reenviar e-mail/WhatsApp, que já foram tratados acima).
  try {
    await q('INSERT INTO notifications (user_id, type, category, title, message) VALUES (?, ?, ?, ?, ?)', [userId, 'warning', 'billing', subject, text]);
  } catch (error) {
    console.error('[VPS] não consegui gravar o aviso no painel:', error.message);
  }
  return result;
}

module.exports = { notifyUser, alertAdmins, sendDeletionWarning, formatDate };
