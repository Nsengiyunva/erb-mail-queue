// Licence verification. Mounted at /api/erb/verify
//
//   POST /issue        STAFF   body { reg_no, year } → { code, url, … }
//                              (called when a licence draft is opened; the
//                              QR printed on the licence encodes `url`)
//   POST /status       STAFF   body { reg_no, year, status: REVOKED|ACTIVE, reason }
//   GET  /:code        PUBLIC  what the QR opens — an HTML page for people,
//                              JSON with ?format=json (or Accept: application/json)
//
// See utils/licence-verify.js for how the codes are made unforgeable.
//
// Staff identity comes ONLY from a signature-verified login token (its e-mail,
// checked against an allow-list in the server env)
// (ERB_JWT_SECRET, the secret data.erb.go.ug signs logins with); the
// holder's details are re-read from the licence register with the caller's
// own token, so nothing the browser sends about the licence is trusted.
import express from 'express'
import crypto  from 'crypto'
import {
  verifyConfigured, verifyBaseUrl, issueVerification, setVerificationStatus,
  parseCode, makeCode, byId, recordScan, evaluate, publicView,
} from '../utils/licence-verify.js'
import { findPaidRecords } from '../utils/licence-status.js'

const router = express.Router()

// ── staff auth ───────────────────────────────────────────────────────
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

const list = (v) => String(v).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
// Who may create a licence's QR / who may revoke.
// The login token only carries { id, email }, so staff are identified by the
// (signature-verified) e-mail in it. Set the lists in the server env:
//   ERB_VERIFY_ISSUE_EMAILS   = a@erb.go.ug,b@erb.go.ug,...   (create QRs)
//   ERB_VERIFY_REVOKE_EMAILS  = registrar@erb.go.ug,...        (revoke / reinstate)
// If a token ever does carry a level, ERB_VERIFY_*_LEVELS also works.
const ISSUE_LEVELS  = () => list(process.env.ERB_VERIFY_ISSUE_LEVELS  || 'REGISTRAR,REGISTRATION,CHAIRMAN')
const REVOKE_LEVELS = () => list(process.env.ERB_VERIFY_REVOKE_LEVELS || 'REGISTRAR,CHAIRMAN')
const ISSUE_EMAILS  = () => list(process.env.ERB_VERIFY_ISSUE_EMAILS  || '').map((e) => e.toLowerCase())
const REVOKE_EMAILS = () => list(process.env.ERB_VERIFY_REVOKE_EMAILS || '').map((e) => e.toLowerCase())

// The staff level(s) a login token claims (level / user_level / role …).
function levelsOf(claims) {
  const who = claims && typeof claims.user === 'object' && claims.user ? claims.user : claims
  return ['level', 'user_level', 'role', 'user_type']
    .flatMap((k) => [who?.[k], claims?.[k]])
    .filter((v) => typeof v === 'string' && v)
    .map((v) => v.toUpperCase())
}

const requireStaff = (allowed, allowedEmails) => (req, res, next) => {
  const jwtSecret = process.env.ERB_JWT_SECRET
  if (!jwtSecret) return res.status(503).json({ message: 'Sign-in checking is not configured on the server.' })
  if (!verifyConfigured()) return res.status(503).json({ message: 'Licence verification is not configured on the server (ERB_VERIFY_SECRET).' })
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  const claims = verifyToken(token, jwtSecret)
  if (!claims) return res.status(401).json({ message: 'Please sign in again.' })
  const who = typeof claims.user === 'object' && claims.user ? claims.user : claims
  const email = String(who.email || claims.email || '').trim().toLowerCase()
  const permitted = levelsOf(claims).some((l) => allowed().includes(l)) || (email && allowedEmails().includes(email))
  if (!permitted) {
    console.warn(`[verify] refused ${email || 'unknown user'} — add it to ERB_VERIFY_ISSUE_EMAILS / ERB_VERIFY_REVOKE_EMAILS to allow`)
    return res.status(403).json({ message: 'Your account is not allowed to do this. Ask the system administrator to add your e-mail to the licence QR staff list.' })
  }
  req.staff = { email: email || null }
  next()
}

const parseYear = (v) => {
  const y = Number(v)
  return Number.isInteger(y) && y >= 2000 && y <= new Date().getFullYear() + 1 ? y : null
}

// ── POST /issue ──────────────────────────────────────────────────────
router.post('/issue', requireStaff(ISSUE_LEVELS, ISSUE_EMAILS), async (req, res) => {
  const regNo = String(req.body?.reg_no ?? '').trim()
  const year  = parseYear(req.body?.year)
  if (!regNo || regNo.length > 40) return res.status(400).json({ message: 'reg_no is required' })
  if (!year) return res.status(400).json({ message: 'year must be a valid licence year' })

  // Drafts awaiting signature are only returned when searched by status, so
  // try the status the page says the draft has (just a search hint — the data
  // still comes from the register), then the usual pre-signing statuses.
  const hint = String(req.body?.license_status ?? '').trim().toUpperCase()
  const statuses = [...new Set([
    /^[A-Z ]{1,30}$/.test(hint) ? hint : null,
    undefined, 'NOT SIGNED', 'PENDING CHAIRMAN', 'SIGNED',
  ])].filter((s) => s !== null)

  let record
  try {
    for (const licenseStatus of statuses) {
      record = (await findPaidRecords(regNo, [year], req.headers.authorization, { licenseStatus }))[year]
      if (record) break
    }
  } catch (err) {
    console.error('[verify] register lookup failed:', err.message)
    return res.status(502).json({ message: 'Could not read the licence register. Please try again.' })
  }
  if (!record) return res.status(404).json({ message: `No ${year} licence on the register for ${regNo}.` })

  try {
    const row = await issueVerification({ regNo, year, record, issuedBy: req.staff.email })
    res.json(shape(row))
  } catch (err) {
    console.error('[verify] issue failed:', err.message)
    res.status(err.code === 'NOT_CONFIGURED' ? 503 : 500).json({ message: 'Could not create the verification code.' })
  }
})

function shape(row) {
  const code = makeCode(row.id)
  return { code, url: `${verifyBaseUrl()}/${code}`, state: evaluate(row), ...publicView(row) }
}

// ── POST /status ─────────────────────────────────────────────────────
router.post('/status', requireStaff(REVOKE_LEVELS, REVOKE_EMAILS), async (req, res) => {
  const regNo  = String(req.body?.reg_no ?? '').trim()
  const year   = parseYear(req.body?.year)
  const status = String(req.body?.status || '').toUpperCase()
  if (!regNo || !year || !['REVOKED', 'ACTIVE'].includes(status)) {
    return res.status(400).json({ message: 'reg_no, year and status (REVOKED or ACTIVE) are required' })
  }
  if (status === 'REVOKED' && !String(req.body?.reason || '').trim()) {
    return res.status(400).json({ message: 'A reason is required to revoke a licence' })
  }
  try {
    const row = await setVerificationStatus({ regNo, year, status, reason: req.body?.reason })
    if (!row) return res.status(404).json({ message: 'That licence has no verification code yet.' })
    console.log(`[verify] ${req.staff.email || 'staff'} set ${regNo}/${year} → ${status}`)
    res.json(shape(row))
  } catch (err) {
    console.error('[verify] status change failed:', err.message)
    res.status(500).json({ message: 'Could not update the licence status.' })
  }
})

// ── GET /:code  (public) ─────────────────────────────────────────────
// Crude per-IP limiter: stops anyone brute-forcing codes or hammering the DB.
const hits = new Map()
setInterval(() => hits.clear(), 60_000).unref()
const limited = (req) => {
  const n = (hits.get(req.ip) || 0) + 1
  hits.set(req.ip, n)
  return n > 60
}

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

const dmy = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso.split('-').reverse().join('-') : iso)

const BANNER = {
  VALID:   { bg: '#e8f6ee', bd: '#1e8e4e', fg: '#14693a', icon: '✔', title: 'Valid licence',          text: 'This licence is registered with the Engineers Registration Board and is currently valid.' },
  EXPIRED: { bg: '#fff4e0', bd: '#d98200', fg: '#8a5200', icon: '!', title: 'Licence expired',        text: 'This licence is genuine but has passed its expiry date. The holder is not licensed for this period.' },
  REVOKED: { bg: '#fdeaea', bd: '#c8102e', fg: '#8f0b20', icon: '✖', title: 'Licence revoked',        text: 'This licence has been withdrawn by the Board and is no longer valid.' },
  INVALID: { bg: '#fdeaea', bd: '#c8102e', fg: '#8f0b20', icon: '✖', title: 'Could not be verified',  text: 'This code is not a genuine ERB licence code. Treat the document as not authentic and report it to ERB.' },
}

function renderPage(state, view, contact) {
  const b = BANNER[state]
  const rows = view ? [
    ['Name',                    view.holder_name],
    ['Licence No.',             view.licence_no],
    ['ERB Registration No.',    view.reg_no],
    ['Registration type',       view.licence_type],
    ['Field of practice',       view.field_of_practice ? `${view.field_of_practice} Engineering` : ''],
    ['Licence year',            view.licence_year],
    ['Valid until',             dmy(view.valid_until)],
  ].filter(([, v]) => v !== '') : []
  const checked = new Date().toLocaleString('en-GB', { timeZone: 'Africa/Kampala', dateStyle: 'medium', timeStyle: 'short' })

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>ERB Licence Verification</title>
<style>
 body{margin:0;background:#f3f4f6;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#111827}
 .top{height:6px;background:linear-gradient(90deg,#000 33%,#fcdc04 33% 66%,#d90000 66%)}
 main{max-width:520px;margin:0 auto;padding:20px 16px 40px}
 h1{font-size:15px;letter-spacing:.04em;text-transform:uppercase;margin:6px 0 2px;text-align:center}
 .sub{font-size:12px;color:#6b7280;text-align:center;margin-bottom:18px;letter-spacing:.08em;text-transform:uppercase}
 .banner{border:2px solid ${b.bd};background:${b.bg};color:${b.fg};border-radius:14px;padding:18px;text-align:center}
 .icon{width:46px;height:46px;border-radius:50%;background:${b.bd};color:#fff;font-size:26px;line-height:46px;margin:0 auto 8px;font-weight:700}
 .banner h2{margin:0 0 6px;font-size:22px}.banner p{margin:0;font-size:14px;line-height:1.45}
 .card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;margin-top:16px;overflow:hidden}
 .row{display:flex;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:1px solid #f1f5f9;font-size:14px}
 .row:last-child{border-bottom:0}.k{color:#6b7280;flex:0 0 42%}.v{font-weight:600;text-align:right;word-break:break-word}
 .note{font-size:12.5px;color:#4b5563;line-height:1.5;margin-top:16px}
 .note b{color:#111827}
</style></head><body><div class="top"></div><main>
<h1>Uganda Engineers Registration Board</h1><div class="sub">Licence verification</div>
<div class="banner" role="status"><div class="icon" aria-hidden="true">${b.icon}</div><h2>${b.title}</h2><p>${b.text}</p></div>
${rows.length ? `<div class="card">${rows.map(([k, v]) => `<div class="row"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join('')}</div>` : ''}
${view && state !== 'INVALID' ? `<p class="note"><b>Check it matches.</b> The name and numbers above come from ERB's register. If they differ from the licence you were shown, the licence is not genuine.</p>` : ''}
<p class="note">Checked against the ERB register on ${esc(checked)} (EAT). Make sure this page's address ends in <b>.erb.go.ug</b>. Questions or suspected forgeries: <b>${esc(contact)}</b></p>
</main></body></html>`
}

router.get('/:code', async (req, res) => {
  res.set({
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  })
  const wantsJson = req.query.format === 'json' || req.accepts(['html', 'json']) === 'json'
  const contact = process.env.ERB_VERIFY_CONTACT || 'licenses@erb.go.ug'
  const reply = (status, state, view = null) => {
    if (wantsJson) return res.status(status).json({ valid: state === 'VALID', state, licence: view })
    res.status(status).type('html').send(renderPage(state, view, contact))
  }

  if (limited(req)) return res.status(429).type('text/plain').send('Too many requests. Please wait a minute and try again.')
  if (!verifyConfigured()) return res.status(503).type('text/plain').send('Licence verification is temporarily unavailable.')

  const id = parseCode(req.params.code)
  if (!id) return reply(404, 'INVALID')

  try {
    const row = await byId(id)
    if (!row) return reply(404, 'INVALID')
    const state = evaluate(row)
    if (state === 'INVALID') return reply(404, 'INVALID')          // tampered row: show nothing about it
    recordScan(id)
    reply(200, state, publicView(row))
  } catch (err) {
    console.error('[verify] lookup failed:', err.message)
    res.status(503).type('text/plain').send('Verification is temporarily unavailable. Please try again shortly.')
  }
})

export default router
