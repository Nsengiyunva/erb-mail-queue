// ── Licence verification (QR codes that cannot be faked) ───────────
//
// Every licence PDF carries a QR code. The QR holds only a URL:
//
//     <ERB_VERIFY_BASE_URL>/<code>            code = <id>.<sig>
//
//   id   16 random chars (96 bits) — picked by the server, unguessable
//   sig  22 chars — HMAC-SHA256(ERB_VERIFY_SECRET, "code:" + id), truncated
//
// Nothing about the holder is inside the QR. When it is scanned the server
//   1. recomputes the signature  → a made-up or edited code is rejected
//      before the database is even touched,
//   2. loads the row for that id → the page shows ERB's own record (name,
//      number, field, year, expiry, status), never what is printed on the
//      paper, so editing the PDF cannot change what a scan says,
//   3. re-checks the row's seal  → a row edited directly in the database
//      (identity fields or status) no longer verifies.
//
// ERB_VERIFY_SECRET (32+ chars) lives only in the server environment. If it
// is missing the feature refuses to work — there is deliberately no default
// secret, because a known secret would let anyone mint valid codes.
//
// One row per (engineer, licence year): re-opening a draft returns the SAME
// code, so a QR that was already printed never stops working.
import crypto from 'crypto'
import { QueryTypes } from 'sequelize'
import { sequelize } from '../config/database.js'

const TABLE = 'erb_licence_verifications'

export const verifyBaseUrl = () =>
  (process.env.ERB_VERIFY_BASE_URL || 'https://helper.erb.go.ug/api/erb/verify').replace(/\/+$/, '')

function secret() {
  const s = process.env.ERB_VERIFY_SECRET
  return s && s.length >= 32 ? s : null
}
export const verifyConfigured = () => Boolean(secret())

const mac = (data) => crypto.createHmac('sha256', secret()).update(data).digest()

// "TR 271", "tr-271", "TR/0271" → "TR271"  (same rule as licence-numbers.js)
export const compactReg = (v) =>
  String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^([A-Z]*)0+(\d)/, '$1$2')

// ── codes ────────────────────────────────────────────────────────────
export const makeCode = (id) => `${id}.${mac('code:' + id).subarray(0, 16).toString('base64url')}`

const CODE_RE = /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}$/
// Returns the id if (and only if) the signature is genuine.
export function parseCode(code) {
  if (!secret() || typeof code !== 'string' || !CODE_RE.test(code)) return null
  const [id, sig] = code.split('.')
  const expected = Buffer.from(makeCode(id).split('.')[1])
  const given = Buffer.from(sig)
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? id : null
}

// ── row integrity seal ───────────────────────────────────────────────
const SEALED = ['id', 'reg_key', 'licence_year', 'reg_no', 'licence_no', 'holder_name',
  'field_of_practice', 'licence_type', 'valid_until', 'status']
const sealOf = (row) =>
  mac('seal:' + JSON.stringify(SEALED.map((k) => String(row[k] ?? '')))).toString('hex')
const sealOk = (row) => {
  const a = Buffer.from(String(row.seal || ''), 'hex')
  const b = Buffer.from(sealOf(row), 'hex')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// ── storage ──────────────────────────────────────────────────────────
let tableReady = null
function ensureTable() {
  if (!tableReady) {
    tableReady = sequelize.query(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        id                 CHAR(16)     NOT NULL PRIMARY KEY,
        reg_key            VARCHAR(40)  NOT NULL,
        licence_year       SMALLINT     NOT NULL,
        reg_no             VARCHAR(40)  NOT NULL,
        licence_no         VARCHAR(60)  NOT NULL,
        holder_name        VARCHAR(200) NOT NULL,
        field_of_practice  VARCHAR(120) NOT NULL DEFAULT '',
        licence_type       VARCHAR(30)  NOT NULL DEFAULT 'Permanent',
        valid_until        CHAR(10)     NOT NULL,
        status             VARCHAR(10)  NOT NULL DEFAULT 'ACTIVE',
        status_reason      VARCHAR(255) NULL,
        seal               CHAR(64)     NOT NULL,
        issued_by          VARCHAR(120) NULL,
        issued_at          DATETIME     NOT NULL,
        status_changed_at  DATETIME     NULL,
        scan_count         INT          NOT NULL DEFAULT 0,
        last_scanned_at    DATETIME     NULL,
        UNIQUE KEY uq_reg_year (reg_key, licence_year)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `).catch((err) => { tableReady = null; throw err })
  }
  return tableReady
}

const typeLabel = (raw) => {
  const t = String(raw || '').toUpperCase()
  if (t.includes('TEMP'))     return 'Temporary'
  if (t.includes('TECHNICI')) return 'Technician'
  if (t.includes('TECHNOLO')) return 'Technologist'
  return 'Permanent'
}
const clip = (v, n) => String(v ?? '').trim().slice(0, n)

const byKey = (regKey, year) => sequelize.query(
  `SELECT * FROM ${TABLE} WHERE reg_key = :regKey AND licence_year = :year LIMIT 1`,
  { replacements: { regKey, year }, type: QueryTypes.SELECT }
).then((r) => r[0] || null)

export const byId = async (id) => {
  await ensureTable()
  const rows = await sequelize.query(
    `SELECT * FROM ${TABLE} WHERE id = :id LIMIT 1`,
    { replacements: { id }, type: QueryTypes.SELECT }
  )
  return rows[0] || null
}

const save = (row) => sequelize.query(
  `UPDATE ${TABLE} SET reg_no=:reg_no, licence_no=:licence_no, holder_name=:holder_name,
     field_of_practice=:field_of_practice, licence_type=:licence_type, valid_until=:valid_until,
     status=:status, status_reason=:status_reason, status_changed_at=:status_changed_at, seal=:seal
   WHERE id = :id`,
  { replacements: row, type: QueryTypes.UPDATE }
)

// Create (or fetch) the verification row for one licence. `record` is the
// register row (paid-records) the SERVER fetched — never browser input.
// A revoked licence stays revoked when its draft is opened again.
export async function issueVerification({ regNo, year, record, issuedBy }) {
  if (!secret()) throw Object.assign(new Error('Licence verification is not configured'), { code: 'NOT_CONFIGURED' })
  await ensureTable()

  const regKey = compactReg(record.reg_no || regNo)
  const identity = {
    reg_no:            clip(record.reg_no || regNo, 40),
    licence_no:        clip(record.license_no || `${record.reg_no || regNo}/${year}`, 60),
    holder_name:       clip(record.name, 200),
    field_of_practice: clip(record.specialization, 120),
    licence_type:      typeLabel(record.base_field || record.type),
    valid_until:       `${year}-12-31`,
  }
  if (!identity.holder_name) throw Object.assign(new Error('The register row has no holder name'), { code: 'BAD_RECORD' })

  let row = await byKey(regKey, year)
  if (!row) {
    const fresh = {
      id: crypto.randomBytes(12).toString('base64url'),
      reg_key: regKey, licence_year: year, ...identity,
      status: 'ACTIVE', status_reason: null, status_changed_at: null,
    }
    fresh.seal = sealOf(fresh)
    try {
      await sequelize.query(
        `INSERT INTO ${TABLE} (id, reg_key, licence_year, reg_no, licence_no, holder_name,
           field_of_practice, licence_type, valid_until, status, seal, issued_by, issued_at)
         VALUES (:id, :reg_key, :licence_year, :reg_no, :licence_no, :holder_name,
           :field_of_practice, :licence_type, :valid_until, :status, :seal, :issued_by, NOW())`,
        { replacements: { ...fresh, issued_by: clip(issuedBy, 120) || null }, type: QueryTypes.INSERT }
      )
      return byKey(regKey, year)
    } catch (err) {
      // Two staff opened the same draft at once: the unique key picked a winner.
      if (err?.original?.code !== 'ER_DUP_ENTRY' && err?.parent?.code !== 'ER_DUP_ENTRY') throw err
      row = await byKey(regKey, year)
    }
  }

  // Register details changed since (name corrected, field changed…): refresh
  // them and re-seal, keeping the same id so printed QRs stay valid.
  const changed = Object.keys(identity).some((k) => row[k] !== identity[k])
  if (changed) {
    row = { ...row, ...identity }
    row.seal = sealOf(row)
    await save(row)
  }
  return row
}

// Revoke / reinstate a licence (e.g. misconduct, issued in error).
export async function setVerificationStatus({ regNo, year, status, reason }) {
  if (!secret()) throw Object.assign(new Error('Licence verification is not configured'), { code: 'NOT_CONFIGURED' })
  await ensureTable()
  const row = await byKey(compactReg(regNo), year)
  if (!row) return null
  const next = {
    ...row, status,
    status_reason: status === 'REVOKED' ? clip(reason, 255) || null : null,
    status_changed_at: new Date(),
  }
  next.seal = sealOf(next)
  await save(next)
  return next
}

export const recordScan = (id) => sequelize.query(
  `UPDATE ${TABLE} SET scan_count = scan_count + 1, last_scanned_at = NOW() WHERE id = :id`,
  { replacements: { id }, type: QueryTypes.UPDATE }
).catch(() => {})

// ── what a scan reports ──────────────────────────────────────────────
const todayKampala = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Kampala' }) // YYYY-MM-DD

// VALID | EXPIRED | REVOKED | INVALID (tampered row)
export function evaluate(row) {
  if (!sealOk(row))               return 'INVALID'
  if (row.status === 'REVOKED')   return 'REVOKED'
  if (todayKampala() > row.valid_until) return 'EXPIRED'
  return 'VALID'
}

// Only what a member of the public needs — no e-mail, phone or address.
export const publicView = (row) => ({
  holder_name:       row.holder_name,
  reg_no:            row.reg_no,
  licence_no:        row.licence_no,
  field_of_practice: row.field_of_practice,
  licence_type:      row.licence_type,
  licence_year:      row.licence_year,
  valid_until:       row.valid_until,
})
