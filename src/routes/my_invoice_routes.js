// An engineer's own SENT invoices. Mounted at /api/erb/invoice/mine
//   GET /          list
//   GET /:id/pdf   the PDF exactly as it was emailed
//
// Unlike the soft-auth routes, identity comes ONLY from a signature-verified
// login token (ERB_JWT_SECRET = the secret data.erb.go.ug signs logins with).
// Nothing the browser says about who it is (headers, query) is trusted.
import express from 'express'
import crypto  from 'crypto'
import fs      from 'fs'
import path    from 'path'
import { DataTypes, Op } from 'sequelize'
import { sequelize }  from '../config/database.js'
import InvoiceModel   from '../models/Invoice.js'
import OldUserModel   from '../models/OldUser.js'

const router  = express.Router()
const Invoice = sequelize.models.Invoice || InvoiceModel(sequelize, DataTypes)
const OldUser = sequelize.models.OldUser || OldUserModel(sequelize, DataTypes)

// Same folder invoice_routes.js writes the emailed PDFs to.
const FILE_DIR = process.env.ERB_INVOICE_DIR || '/home/user1/ERB/uploads'

const HASH = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' }
const fromB64 = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))

function verifyToken(token, secret) {
  try {
    const parts = String(token).split('.')
    if (parts.length !== 3) return null
    const [head, body, signature] = parts
    const alg = HASH[fromB64(head).alg]
    if (!alg) return null
    const expected = crypto.createHmac(alg, secret).update(`${head}.${body}`).digest()
    const given = Buffer.from(signature, 'base64url')
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
    const claims = fromB64(body)
    if (claims.exp && claims.exp * 1000 <= Date.now()) return null
    return claims
  } catch {
    return null
  }
}

const lower = (v) => String(v || '').trim().toLowerCase()
const emailsIn = (v) => lower(v).split(/[;,]/).map(s => s.trim()).filter(Boolean)
// "TR 271", "tr-271", "TR/0271" → "TR271"
const compact = (v) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^([A-Z]*)0+(\d)/, '$1$2')

// Token → the account row in old_users. The database, not the token or the
// browser, supplies the licence number.
async function requireEngineer(req, res, next) {
  const secret = process.env.ERB_JWT_SECRET
  if (!secret) {
    console.error('[my-invoices] ERB_JWT_SECRET is not set')
    return res.status(503).json({ message: 'Invoices are not available yet. Please contact ERB.' })
  }
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  const claims = verifyToken(token, secret)
  if (!claims) {
    return res.status(401).json({ message: 'Please sign in again with your email and password to view invoices.' })
  }

  try {
    const who = typeof claims.user === 'object' && claims.user ? claims.user : claims
    const id = Number(who.id ?? who.user_id ?? who.userId ?? claims.sub)
    const email = lower(who.email)

    let user = null
    if (Number.isInteger(id) && id > 0) user = await OldUser.findByPk(id)
    else if (email) user = await OldUser.findOne({ where: { email } })

    // An id that points at someone else's email means the token's id is not
    // an old_users id — refuse rather than show the wrong person's invoices.
    if (!user || (email && lower(user.email) !== email)) {
      return res.status(403).json({ message: 'We could not match your login to an engineer account. Please contact ERB.' })
    }
    req.engineer = { email: lower(user.email), licenceNo: compact(user.licence_no) }
    next()
  } catch (err) {
    console.error('[my-invoices] account lookup failed:', err.message)
    res.status(500).json({ message: 'Could not check your account' })
  }
}

// The signed-in engineer's sent invoices, newest first.
//  • by ERB number (primary)
//  • by email, for invoices saved without an ERB number
//  • an account with no licence number yet matches by email, but only when
//    that address was billed for a single engineer (shared office addresses
//    must not expose colleagues' invoices).
async function invoicesFor({ email, licenceNo }) {
  const or = []
  if (licenceNo) {
    const column = ['-', '/', '.', ' '].reduce(
      (expr, ch) => sequelize.fn('REPLACE', expr, ch, ''), sequelize.col('erb_no'))
    const digits = licenceNo.replace(/^[A-Z]*/, '')
    // Broad SQL match; compact() below makes it exact.
    or.push(sequelize.where(sequelize.fn('UPPER', column), { [Op.like]: `%${digits || licenceNo}` }))
  }
  if (email) or.push({ email: { [Op.like]: `%${email}%` } })
  if (!or.length) return []

  const rows = await Invoice.findAll({
    where: { [Op.and]: [{ status: 'sent' }, { [Op.or]: or }] },
    order: [['sent_at', 'DESC'], ['id', 'DESC']],
  })
  const byEmail = rows.filter(r => email && emailsIn(r.email).includes(email))

  if (licenceNo) {
    return rows.filter(r => {
      const no = compact(r.erb_no)
      return no ? no === licenceNo : byEmail.includes(r)
    })
  }
  return new Set(byEmail.map(r => compact(r.erb_no))).size > 1 ? [] : byEmail
}

// Only ever serve a file from the invoice folder.
const pdfPath = (invoice) => {
  if (!invoice.file_path) return null
  const full = path.join(FILE_DIR, path.basename(invoice.file_path))
  return fs.existsSync(full) ? full : null
}

router.use(requireEngineer)
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next() })

router.get('/', async (req, res) => {
  try {
    const rows = await invoicesFor(req.engineer)
    res.json({
      data: rows.map(r => ({
        id:             r.id,
        invoice_no:     r.invoice_no,
        invoice_date:   r.invoice_date,
        invoice_type:   r.invoice_type,
        financial_year: r.financial_year,
        total_amount:   Number(r.total_amount),
        sent_at:        r.sent_at,
        has_pdf:        !!pdfPath(r),
      })),
    })
  } catch (err) {
    console.error('[my-invoices] list failed:', err.message)
    res.status(500).json({ message: 'Failed to load your invoices' })
  }
})

router.get('/:id/pdf', async (req, res) => {
  try {
    const invoice = (await invoicesFor(req.engineer)).find(r => String(r.id) === req.params.id)
    if (!invoice) return res.status(404).json({ message: 'Invoice not found' })
    const file = pdfPath(invoice)
    if (!file) return res.status(404).json({ message: 'The PDF for this invoice is not on the server. Please ask ERB Accounts to resend it.' })
    res.type('application/pdf')
    res.sendFile(path.resolve(file))
  } catch (err) {
    console.error('[my-invoices] pdf failed:', err.message)
    res.status(500).json({ message: 'Failed to open the invoice' })
  }
})

export default router
