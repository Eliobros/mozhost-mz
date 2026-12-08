// migrations/create_vps_tables.js
// Venda de VPS (AWS Lightsail, região eu-west-1).
//
// Tabelas:
//   - vps_payments  : uma linha por cobrança (compra nova ou renovação). Guarda o
//                     código enviado ao gateway, o estado do pagamento e as
//                     tentativas de criação na AWS (incluindo "refund_required").
//   - vps_instances : uma linha por VPS. Nunca é apagada de verdade: ao excluir
//                     a VPS o estado passa a 'deleted', para manter o histórico.
//
// Garantias no banco:
//   - vps_instances.payment_id é UNIQUE: o mesmo pagamento nunca gera duas VPS.
//   - reference_code é UNIQUE: o mesmo pedido ao gateway não se repete.
//   - Renovação (kind = 'renewal') exige vps_id: ela só estende o vencimento da
//     mesma VPS, nunca cria outra. (CHECK exige MySQL 8.0.16+ ou MariaDB 10.2+;
//     em versões antigas é aceito e ignorado, e a regra fica só no código.)
//   - FKs com RESTRICT: não dá para apagar um usuário que ainda tem VPS (evita
//     deixar instâncias órfãs a gerar custo na AWS).
//
// Chave privada (.pem): fica CRIPTOGRAFADA (AES-256-GCM, segredo VPS_KEY_SECRET) em
// vps_instances.pending_key_enc só até o cliente concluir o primeiro download; depois a
// coluna é zerada. Nunca guarda a chave em texto puro.
//
// Roda sozinha a cada início do backend (models/database.js -> initTables).
// Para rodar à mão: `node backend/migrations/create_vps_tables.js`
const database = require('../models/database');

// Uma FK só funciona se as duas colunas tiverem tipo idêntico (inclusive o
// "unsigned"). Em vez de supor int(11), lemos o tipo real de users.id.
async function getUsersIdType() {
  const cols = await database.query(
    `SELECT COLUMN_TYPE AS columnType FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'id'`
  );
  if (!cols.length) throw new Error('Tabela users (coluna id) não encontrada neste banco');
  const columnType = String(cols[0].columnType).toLowerCase();
  if (!/^(tiny|small|medium|big)?int(\(\d+\))?( unsigned)?$/.test(columnType)) {
    throw new Error(`Tipo inesperado em users.id: ${columnType}`);
  }
  const engines = await database.query(
    `SELECT ENGINE AS engine FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`
  );
  if (engines[0] && String(engines[0].engine).toLowerCase() !== 'innodb') {
    throw new Error(`users usa o motor ${engines[0].engine}; chaves estrangeiras exigem InnoDB`);
  }
  return columnType;
}

async function ensureColumn(table, column, definition) {
  const found = await database.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if (found.length) return;
  await database.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  console.log(`✅ Coluna ${table}.${column} adicionada`);
}

async function up() {
  console.log('🔧 Migração: criar tabelas da VPS (vps_payments, vps_instances)...');
  const userIdType = await getUsersIdType();
  console.log(`🔍 users.id é ${userIdType}; user_id usará exatamente o mesmo tipo`);

  // 1) Pagamentos da VPS. vps_id não tem FK para evitar dependência circular
  //    com vps_instances.payment_id; a integridade é garantida pelo UNIQUE abaixo.
  await database.query(`
    CREATE TABLE IF NOT EXISTS vps_payments (
      id INT PRIMARY KEY AUTO_INCREMENT,
      user_id ${userIdType} NOT NULL,
      vps_id INT NULL,
      kind ENUM('new', 'renewal') NOT NULL,
      plan_id VARCHAR(30) NOT NULL,
      bundle_id VARCHAR(50) NOT NULL,
      vps_label VARCHAR(100) NULL,
      amount DECIMAL(10,2) NOT NULL,
      currency VARCHAR(5) NOT NULL DEFAULT 'MZN',
      method ENUM('mpesa', 'emola', 'visa_mastercard') NOT NULL,
      reference_code VARCHAR(100) NOT NULL,
      transaction_id VARCHAR(100) NULL,
      status ENUM('pending', 'processing', 'activating', 'paid', 'failed', 'refund_required', 'refunded')
        NOT NULL DEFAULT 'pending',
      provision_attempts INT NOT NULL DEFAULT 0,
      next_retry_at DATETIME NULL,
      last_error VARCHAR(500) NULL,
      admin_notified_at TIMESTAMP NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      paid_at TIMESTAMP NULL,
      refunded_at TIMESTAMP NULL,
      UNIQUE KEY uq_vps_payments_reference (reference_code),
      INDEX idx_vps_payments_user (user_id),
      INDEX idx_vps_payments_status (status),
      INDEX idx_vps_payments_vps (vps_id),
      INDEX idx_vps_payments_transaction (transaction_id),
      CONSTRAINT fk_vps_payments_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
      CONSTRAINT chk_vps_payments_renewal_has_vps CHECK (kind = 'new' OR vps_id IS NOT NULL)
    )
  `);
  console.log('✅ Tabela vps_payments pronta');

  // 2) Instâncias.
  await database.query(`
    CREATE TABLE IF NOT EXISTS vps_instances (
      id INT PRIMARY KEY AUTO_INCREMENT,
      user_id ${userIdType} NOT NULL,
      payment_id INT NULL,
      name VARCHAR(100) NOT NULL,
      aws_name VARCHAR(100) NOT NULL,
      key_pair_name VARCHAR(100) NULL,
      plan_id VARCHAR(30) NOT NULL,
      bundle_id VARCHAR(50) NOT NULL,
      blueprint_id VARCHAR(50) NOT NULL DEFAULT 'ubuntu_24_04',
      region VARCHAR(30) NOT NULL DEFAULT 'eu-west-1',
      availability_zone VARCHAR(30) NOT NULL DEFAULT 'eu-west-1a',
      public_ip VARCHAR(45) NULL,
      status ENUM('provisioning', 'running', 'stopped', 'grace', 'deleting', 'deleted', 'failed')
        NOT NULL DEFAULT 'provisioning',
      admin_hold TINYINT(1) NOT NULL DEFAULT 0,
      admin_hold_reason VARCHAR(255) NULL,
      activated_at DATETIME NULL,
      expires_at DATETIME NULL,
      grace_ends_at DATETIME NULL,
      delete_warning_sent_at DATETIME NULL,
      deleted_at DATETIME NULL,
      pending_key_enc MEDIUMTEXT NULL,
      pending_key_lease_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_vps_instances_aws_name (aws_name),
      UNIQUE KEY uq_vps_instances_payment (payment_id),
      INDEX idx_vps_instances_user (user_id),
      INDEX idx_vps_instances_status (status),
      INDEX idx_vps_instances_expires (expires_at),
      INDEX idx_vps_instances_grace (grace_ends_at),
      CONSTRAINT fk_vps_instances_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
      CONSTRAINT fk_vps_instances_payment FOREIGN KEY (payment_id) REFERENCES vps_payments(id) ON DELETE RESTRICT
    )
  `);
  console.log('✅ Tabela vps_instances pronta');

  // Bancos que já tinham a tabela sem as colunas da chave (ADD COLUMN IF NOT EXISTS não
  // existe no MySQL, por isso conferimos antes).
  await ensureColumn('vps_instances', 'pending_key_enc', 'MEDIUMTEXT NULL');
  await ensureColumn('vps_instances', 'pending_key_lease_at', 'DATETIME NULL');
  console.log('✅ Migração concluída!');
}

// Só para desenvolvimento: apaga as tabelas (e o histórico). Nunca usar em produção
// com VPS ativas: as instâncias na AWS continuariam a gerar custo sem registro.
async function down() {
  await database.query('DROP TABLE IF EXISTS vps_instances');
  await database.query('DROP TABLE IF EXISTS vps_payments');
  console.log('✅ Migração revertida (tabelas da VPS removidas)');
}

if (require.main === module) {
  up()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error('💥 Falha:', e);
      process.exit(1);
    });
}

module.exports = { up, down };
