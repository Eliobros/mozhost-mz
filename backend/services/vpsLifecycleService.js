// services/vpsLifecycleService.js
// Rotina de vencimento e carência das VPS. Roda de hora em hora (server.js) e também
// por POST /api/vps/admin/lifecycle/run.
//
// Ciclo de uma VPS:  running/stopped --(vence)--> grace (PARADA, 3 dias)
//                    grace --(1 dia antes de apagar: e-mail + WhatsApp)--> aviso
//                    grace --(prazo acabou E avisado há >= 24 h)--> deleting --> deleted
//
// Regras de segurança:
//   - Nunca apaga sem ter avisado: a exclusão exige delete_warning_sent_at com pelo menos
//     24 h. Se o aviso atrasou (rotina parada), o prazo é empurrado para 24 h depois do aviso.
//   - A reserva de cada passo é um UPDATE condicional, então uma renovação que chega no meio
//     (que tira a VPS de "grace") ganha da exclusão, e duas rodadas não repetem o trabalho.
//   - Não apaga VPS com renovação em andamento (pagamento aberto há menos de 2 h).
//   - Se a AWS falhar ao apagar, a VPS fica "deleting" e é tentada de novo na rodada seguinte.
const database = require('../models/database');
const lightsail = require('./lightsailService');
const vpsPayments = require('./vpsPaymentService');
const { notifyUser, alertAdmins, sendDeletionWarning } = require('./vpsNotify');
const { VPS_RULES } = require('../config/vpsPlans');

const q = (sql, params) => database.query(sql, params);
const GRACE_DAYS = Number(VPS_RULES.graceDays);
const WARN_HOURS = Number(VPS_RULES.deleteWarningHours);
const ORPHAN_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const STUCK_DELETING_HOURS = 6;
const link = () => `${process.env.FRONTEND_URL || 'https://mozhost.shop'}/vps`;

let running = false;
let lastOrphanCheck = 0;
const alertedStuck = new Set();

// VPS que já pode ser apagada: carência acabou, aviso dado há >= 24 h e sem renovação a caminho.
const DELETABLE = `
  status = 'grace' AND grace_ends_at <= NOW()
  AND delete_warning_sent_at IS NOT NULL
  AND delete_warning_sent_at <= DATE_SUB(NOW(), INTERVAL ${WARN_HOURS} HOUR)
  AND NOT EXISTS (
    SELECT 1 FROM vps_payments p
    WHERE p.vps_id = vps_instances.id AND p.kind = 'renewal'
      AND p.status IN ('pending','processing','activating')
      AND p.created_at > DATE_SUB(NOW(), INTERVAL 2 HOUR)
  )`;

/** Venceu: marca como "grace" (carência de GRACE_DAYS dias) e para a VPS na AWS. */
async function expireDue() {
  const due = await q(
    `SELECT id, user_id, name, aws_name FROM vps_instances
     WHERE status IN ('running','stopped') AND expires_at IS NOT NULL AND expires_at <= NOW()
     ORDER BY expires_at ASC LIMIT 50`
  );
  let count = 0;
  for (const vps of due) {
    const claim = await q(
      `UPDATE vps_instances
       SET status = 'grace', grace_ends_at = DATE_ADD(NOW(), INTERVAL ${GRACE_DAYS} DAY), delete_warning_sent_at = NULL
       WHERE id = ? AND status IN ('running','stopped') AND expires_at <= NOW()`,
      [vps.id]
    );
    if (!claim.affectedRows) continue; // renovada ou alterada no meio
    count += 1;
    try {
      await lightsail.stopInstance(vps.aws_name);
    } catch (error) {
      // O banco já diz "grace"; reconcileGrace() volta a tentar parar.
      console.error(`[VPS] não consegui parar a VPS ${vps.id} vencida:`, error.message);
    }
    await notifyUser(vps.user_id, {
      type: 'warning',
      title: `A sua VPS "${vps.name}" venceu`,
      message: `A VPS foi parada por falta de renovação. Você tem ${GRACE_DAYS} dias para renovar em ${link()} antes de ela ser apagada definitivamente.`
    });
    console.log(`[VPS] VPS ${vps.id} venceu: parada, carência de ${GRACE_DAYS} dias`);
  }
  return count;
}

/** VPS em carência que a AWS ainda mostra ligada (falha ao parar): para de novo. */
async function reconcileGrace() {
  const rows = await q("SELECT id, aws_name FROM vps_instances WHERE status = 'grace'");
  if (!rows.length) return 0;
  const live = new Map((await lightsail.listAllInstances()).map((i) => [i.name, i.state?.name]));
  let count = 0;
  for (const vps of rows) {
    if (['running', 'pending'].includes(live.get(vps.aws_name))) {
      try {
        await lightsail.stopInstance(vps.aws_name);
        count += 1;
      } catch (error) {
        console.error(`[VPS] não consegui parar a VPS ${vps.id} em carência:`, error.message);
      }
    }
  }
  return count;
}

/** 1 dia antes de apagar: avisa por e-mail e WhatsApp. */
async function sendDueWarnings() {
  const rows = await q(
    `SELECT v.id, v.user_id, v.name, u.email, u.username
     FROM vps_instances v JOIN users u ON u.id = v.user_id
     WHERE v.status = 'grace' AND v.delete_warning_sent_at IS NULL
       AND v.grace_ends_at <= DATE_ADD(NOW(), INTERVAL ${WARN_HOURS} HOUR)
     LIMIT 50`
  );
  let count = 0;
  for (const vps of rows) {
    // Reserva o aviso (evita enviar duas vezes) e garante >= 24 h até a exclusão.
    const claim = await q(
      `UPDATE vps_instances
       SET delete_warning_sent_at = NOW(), grace_ends_at = GREATEST(grace_ends_at, DATE_ADD(NOW(), INTERVAL ${WARN_HOURS} HOUR))
       WHERE id = ? AND status = 'grace' AND delete_warning_sent_at IS NULL`,
      [vps.id]
    );
    if (!claim.affectedRows) continue;
    const deleteAt = (await q('SELECT grace_ends_at FROM vps_instances WHERE id = ?', [vps.id]))[0].grace_ends_at;
    const sent = await sendDeletionWarning({
      userId: vps.user_id, email: vps.email, username: vps.username, vpsName: vps.name, deleteAt
    });
    if (!sent.email) {
      // O e-mail é o canal garantido: sem ele, desfaz a reserva e tenta de novo na próxima rodada.
      await q("UPDATE vps_instances SET delete_warning_sent_at = NULL WHERE id = ? AND status = 'grace'", [vps.id]);
      if (!vps.email) await alertAdmins('VPS em carência sem e-mail do cliente', `A VPS ${vps.id} (usuário ${vps.user_id}) está para ser apagada, mas o cliente não tem e-mail para receber o aviso. A exclusão fica suspensa.`);
      continue;
    }
    count += 1;
    console.log(`[VPS] aviso de exclusão enviado: VPS ${vps.id} (e-mail ok, WhatsApp ${sent.whatsapp === null ? 'sem número' : sent.whatsapp ? 'ok' : 'FALHOU'})`);
  }
  return count;
}

/** Apaga as VPS cuja carência acabou (e tenta de novo as que falharam). */
async function deleteDue() {
  const candidates = await q(
    `SELECT id, user_id, name, aws_name, key_pair_name, status, updated_at FROM vps_instances
     WHERE (${DELETABLE}) OR status = 'deleting' ORDER BY id ASC LIMIT 20`
  );
  let count = 0;
  for (const vps of candidates) {
    if (vps.status === 'grace') {
      const claim = await q(`UPDATE vps_instances SET status = 'deleting' WHERE id = ? AND ${DELETABLE}`, [vps.id]);
      if (!claim.affectedRows) continue; // renovada (ou renovação em andamento) no meio
    }
    try {
      await lightsail.deleteInstance(vps.aws_name, vps.key_pair_name);
    } catch (error) {
      console.error(`[VPS] não consegui apagar a VPS ${vps.id} na AWS (fica "deleting" e será tentada de novo):`, error.message);
      const stuckSince = vps.status === 'deleting' ? new Date(vps.updated_at).getTime() : Date.now();
      if (Date.now() - stuckSince > STUCK_DELETING_HOURS * 3600 * 1000 && !alertedStuck.has(vps.id)) {
        alertedStuck.add(vps.id);
        await alertAdmins('VPS que não consegue ser apagada', `A VPS ${vps.id} (${vps.aws_name}) está há mais de ${STUCK_DELETING_HOURS} h em "deleting": ${error.message}`);
      }
      continue;
    }
    await q(
      "UPDATE vps_instances SET status = 'deleted', deleted_at = NOW(), public_ip = NULL, pending_key_enc = NULL, pending_key_lease_at = NULL WHERE id = ?",
      [vps.id]
    );
    alertedStuck.delete(vps.id);
    count += 1;
    console.log(`[VPS] VPS ${vps.id} apagada (carência terminou)`);
    await notifyUser(vps.user_id, {
      type: 'info',
      title: `A sua VPS "${vps.name}" foi apagada`,
      message: 'A VPS foi apagada porque não foi renovada dentro do prazo. Se precisar, pode comprar uma nova em ' + link() + '.'
    });
  }
  return count;
}

/** Uma vez por dia: compara a AWS com o banco e avisa os admins se algo não bate. */
async function checkOrphans({ force = false } = {}) {
  if (!force && Date.now() - lastOrphanCheck < ORPHAN_CHECK_EVERY_MS) return null;
  lastOrphanCheck = Date.now();
  const r = await lightsail.findOrphans();
  const lines = [
    ...r.orphans.map((o) => `instância sem registro: ${o.awsName} (${o.state}, ${o.reason})`),
    ...r.orphanKeyPairs.map((k) => `par de chaves sem registro: ${k.keyPairName}`),
    ...r.orphanStaticIps.map((i) => `IP estático ${i.isAttached ? 'sem VPS' : 'solto'}: ${i.staticIpName} (${i.ip})`),
    ...r.missingInAws.map((m) => `no banco mas não na AWS: ${m.awsName} (${m.dbStatus})`)
  ];
  if (lines.length) {
    await alertAdmins(
      `VPS: ${lines.length} recurso(s) sem correspondência na AWS (${r.totals.region})`,
      `${lines.slice(0, 20).join('; ')}${lines.length > 20 ? `; e mais ${lines.length - 20}` : ''}. Recursos órfãos geram custo: confira no painel da AWS e apague ou corrija o banco.`
    );
  }
  return { found: lines.length };
}

async function step(name, fn) {
  try {
    return await fn();
  } catch (error) {
    console.error(`[VPS] erro na rotina (${name}):`, error.message);
    return null;
  }
}

/** Uma rodada completa. Não roda duas ao mesmo tempo. */
async function runLifecycle({ forceOrphanCheck = false } = {}) {
  if (running) return { skipped: true };
  running = true;
  try {
    const summary = {};
    summary.expired = await step('vencimento', expireDue);
    summary.stoppedStray = await step('reconciliar carência', reconcileGrace);
    summary.warned = await step('avisos', sendDueWarnings);
    summary.deleted = await step('exclusão', deleteDue);
    summary.keysPurged = await step('chaves antigas', () => vpsPayments.purgeStaleKeys());
    summary.orphans = await step('órfãos', () => checkOrphans({ force: forceOrphanCheck }));
    return summary;
  } finally {
    running = false;
  }
}

module.exports = { runLifecycle, expireDue, reconcileGrace, sendDueWarnings, deleteDue, checkOrphans };
