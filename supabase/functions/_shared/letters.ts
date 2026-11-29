import { serviceClient } from './xero.ts'

// Plain base64 helpers (chunked so large PDFs don't overflow the call stack).
export function b64encode(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
export function b64decode(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

type Admin = ReturnType<typeof serviceClient>

export const SITE_URL = 'https://www.paytech.org.za'
export const BUCKET = 'letters'

// ───────────────────────────── crypto ─────────────────────────────

const enc = new TextEncoder()
const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? enc.encode(data) : data
  return toHex(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
}

// 32 random bytes → URL-safe token. Only its SHA-256 is ever stored.
export function randomToken(): string {
  return b64encode(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function aesKey(): Promise<CryptoKey> {
  const secret = Deno.env.get('LETTERS_ENCRYPTION_KEY')
  if (!secret || secret.length < 16) throw new Error('LETTERS_ENCRYPTION_KEY is not set (needs 16+ characters) as a Supabase secret.')
  return crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode(secret)), 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export async function encryptSecret(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(), enc.encode(plain)))
  const out = new Uint8Array(iv.length + ct.length)
  out.set(iv)
  out.set(ct, iv.length)
  return b64encode(out)
}

export async function decryptSecret(packed: string): Promise<string> {
  const all = b64decode(packed)
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await aesKey(), all.slice(12))
  return new TextDecoder().decode(pt)
}

// ───────────────────────────── PaySpace ─────────────────────────────

export type PsCreds = {
  environment: string
  token_url: string
  api_url: string
  company_id: string
  scope: string | null
  ps_client_id: string
  ps_client_secret_enc: string
}

export async function loadCreds(admin: Admin, clientId: string): Promise<PsCreds | null> {
  const { data } = await admin.from('payspace_credentials').select('*').eq('client_id', clientId).maybeSingle()
  return (data as PsCreds | null) ?? null
}

export async function paySpaceToken(c: PsCreds): Promise<string> {
  const params: Record<string, string> = {
    grant_type: 'client_credentials',
    client_id: c.ps_client_id,
    client_secret: await decryptSecret(c.ps_client_secret_enc),
  }
  if (c.scope) params.scope = c.scope
  const res = await fetch(c.token_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || !json.access_token) throw new Error(json.error_description || json.error || `PaySpace authentication failed (HTTP ${res.status})`)
  return json.access_token as string
}

// Same endpoint and payload shape the Letter Uploader already uses from the browser.
export async function postAttachment(
  c: PsCreds,
  token: string,
  a: { empNo: string; classification: string; description: string; fileName: string; bytes: Uint8Array },
): Promise<{ ok: true; id: string } | { ok: false; message: string }> {
  const url = `${c.api_url.replace(/\/$/, '')}/odata/v2.0/${c.company_id}/EmployeeAttachment`
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      EmployeeNumber: a.empNo,
      Classification: a.classification,
      AttachmentDescription: a.description,
      AttachmentName: a.fileName,
      AttachmentUrl: null,
      Attachment: b64encode(a.bytes),
    }),
  })
  const text = await res.text()
  if (res.ok) {
    let id = ''
    try { id = String(JSON.parse(text)?.Id ?? '') } catch { /* body optional */ }
    return { ok: true, id }
  }
  let msg = `HTTP ${res.status}`
  try {
    const j = JSON.parse(text)
    const d = (j.Details || j.details || []).find((x: Record<string, string>) => x.Field || x.field)
    msg = d ? `${d.Field || d.field}: ${d.Message || d.message}` : j.Message || j.message || msg
  } catch { /* keep HTTP status */ }
  return { ok: false, message: msg }
}

// Uploads the signed PDF of one request to PaySpace and records the outcome on the row.
// Safe to call again (retry): it only ever moves upload_status forward to uploaded / failed.
export async function uploadSignedToPaySpace(admin: Admin, requestId: string): Promise<{ ok: boolean; message: string }> {
  const { data: r } = await admin.from('letter_requests').select('*, letter_batches(classification, description, title)').eq('id', requestId).maybeSingle()
  if (!r || !r.signed_pdf_path) return { ok: false, message: 'No signed letter to upload.' }
  if (r.upload_status === 'uploaded') return { ok: true, message: 'Already uploaded.' }

  const attempts = (r.upload_attempts ?? 0) + 1
  const fail = async (message: string) => {
    await admin.from('letter_requests').update({ upload_status: 'failed', upload_message: message, upload_attempts: attempts }).eq('id', requestId)
    if (attempts === 1) {
      await notify(admin, r.batch_id, `PaySpace upload failed — ${r.employee_name || r.employee_number}`,
        `<p>The signed letter for <strong>${esc(r.employee_name || '')}</strong> (employee ${esc(r.employee_number)}) was signed but could not be uploaded to PaySpace.</p>
         <p><strong>Reason:</strong> ${esc(message)}</p>
         <p>It will be retried automatically each day, or press <em>Retry upload</em> in the Signing Report.</p>`)
    }
    return { ok: false, message }
  }

  try {
    const creds = await loadCreds(admin, r.client_id)
    if (!creds) return await fail('PaySpace credentials are not saved for this client (Letter Uploader → step 4 → Save for auto-upload).')
    const { data: file, error: dlErr } = await admin.storage.from(BUCKET).download(r.signed_pdf_path)
    if (dlErr || !file) return await fail(`Could not read the signed letter: ${dlErr?.message ?? 'missing'}`)
    const bytes = new Uint8Array(await file.arrayBuffer())

    const token = await paySpaceToken(creds)
    const batch = r.letter_batches as { classification: string; description: string | null; title: string }
    const res = await postAttachment(creds, token, {
      empNo: r.employee_number,
      classification: batch.classification || 'General',
      description: `Signed: ${batch.description || batch.title}`.slice(0, 200),
      fileName: r.file_name.replace(/\.pdf$/i, '') + '_signed.pdf',
      bytes,
    })
    if (!res.ok) return await fail(res.message)

    await admin.from('letter_requests').update({
      upload_status: 'uploaded', upload_message: res.id ? `ID: ${res.id}` : 'OK', upload_attempts: attempts,
      uploaded_at: new Date().toISOString(), payspace_attachment_id: res.id || null,
    }).eq('id', requestId)
    return { ok: true, message: res.id ? `ID: ${res.id}` : 'OK' }
  } catch (err) {
    return await fail(err instanceof Error ? err.message : String(err))
  }
}

// ───────────────────────────── email (Resend) ─────────────────────────────

export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export async function sendEmail(to: string | string[], subject: string, html: string): Promise<{ ok: boolean; id?: string; error?: string }> {
  const key = Deno.env.get('RESEND_API_KEY')
  if (!key) return { ok: false, error: 'RESEND_API_KEY is not set as a Supabase secret.' }
  const from = Deno.env.get('LETTERS_FROM_EMAIL') || 'Paytech Consulting <letters@paytech.org.za>'
  const replyTo = Deno.env.get('LETTERS_REPLY_TO') || 'johan@paytech.org.za'
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: Array.isArray(to) ? to : [to], reply_to: replyTo, subject, html }),
  })
  const j = await res.json().catch(() => ({}))
  if (!res.ok) return { ok: false, error: j.message || j.error || `Resend HTTP ${res.status}` }
  return { ok: true, id: j.id }
}

const wrap = (inner: string) => `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px;"><tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:10px;overflow:hidden;">
<tr><td style="background:#0f2744;padding:18px 28px;color:#ffffff;font-size:18px;font-weight:700;">Paytech Consulting Solutions</td></tr>
<tr><td style="padding:28px;color:#1e293b;font-size:15px;line-height:1.6;">${inner}</td></tr>
<tr><td style="padding:16px 28px;background:#f8fafc;color:#94a3b8;font-size:12px;">This message and the link in it are personal to you. Please do not forward it.</td></tr>
</table></td></tr></table></body></html>`

const button = (url: string, label: string) =>
  `<p style="margin:26px 0;"><a href="${url}" style="background:#16a34a;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 26px;border-radius:8px;display:inline-block;">${esc(label)}</a></p>
   <p style="font-size:12px;color:#64748b;">If the button doesn't work, copy this link into your browser:<br>${esc(url)}</p>`

export function signRequestEmail(o: { name: string; company: string; title: string; url: string; reminder?: boolean; expires: string }) {
  return {
    subject: `${o.reminder ? 'Reminder: ' : ''}Please sign your letter — ${o.title}`,
    html: wrap(`<p>Hi ${esc(o.name || 'there')},</p>
      <p>${o.reminder ? 'This is a friendly reminder that you still have' : '<strong>' + esc(o.company) + '</strong> has sent you'} a letter that needs your electronic signature: <strong>${esc(o.title)}</strong>.</p>
      <p>It takes about a minute: open the letter, read it, then sign with your finger or by typing your name.</p>
      ${button(o.url, 'Read and sign my letter')}
      <p style="font-size:13px;color:#64748b;">This link works until ${esc(o.expires)}. If you have questions about the letter, reply to this email.</p>`),
  }
}

export function signedCopyEmail(o: { name: string; title: string; url: string }) {
  return {
    subject: `Your signed letter — ${o.title}`,
    html: wrap(`<p>Hi ${esc(o.name || 'there')},</p>
      <p>Thank you — your signed copy of <strong>${esc(o.title)}</strong> is ready. A copy has also been filed on your employee profile.</p>
      ${button(o.url, 'Download my signed copy')}
      <p style="font-size:13px;color:#64748b;">This download link is valid for 7 days.</p>`),
  }
}

export async function notify(admin: Admin, batchId: string, subject: string, bodyHtml: string) {
  const { data: b } = await admin.from('letter_batches').select('notify_emails').eq('id', batchId).maybeSingle()
  const envList = (Deno.env.get('LETTERS_NOTIFY_EMAIL') || 'johan@paytech.org.za').split(',').map((s) => s.trim()).filter(Boolean)
  const to = [...new Set([...(b?.notify_emails ?? []), ...envList])]
  if (to.length) await sendEmail(to, subject, wrap(bodyHtml))
}

// Sent once, when nothing in the batch is waiting on an employee or on PaySpace any more.
export async function maybeNotifyBatchComplete(admin: Admin, batchId: string) {
  const { data: batch } = await admin.from('letter_batches').select('*, clients(company_name)').eq('id', batchId).maybeSingle()
  if (!batch || batch.completed_notified_at) return
  const { data: rows } = await admin.from('letter_requests').select('employee_number, employee_name, status, upload_status, upload_message').eq('batch_id', batchId)
  const list = rows ?? []
  if (!list.length) return
  const waiting = list.some((r) => ['pending', 'sent', 'viewed'].includes(r.status) || r.upload_status === 'pending')
  if (waiting) return

  const signed = list.filter((r) => r.status === 'signed')
  const uploaded = signed.filter((r) => r.upload_status === 'uploaded').length
  const problems = list.filter((r) => r.status !== 'signed' || r.upload_status === 'failed')
  const rowsHtml = problems.map((r) =>
    `<tr><td style="padding:4px 8px;border-bottom:1px solid #e2e8f0;">${esc(r.employee_number)}</td><td style="padding:4px 8px;border-bottom:1px solid #e2e8f0;">${esc(r.employee_name)}</td><td style="padding:4px 8px;border-bottom:1px solid #e2e8f0;">${esc(r.status === 'signed' ? 'Upload failed: ' + (r.upload_message ?? '') : r.status)}</td></tr>`).join('')

  await admin.from('letter_batches').update({ completed_notified_at: new Date().toISOString() }).eq('id', batchId)
  await notify(admin, batchId, `Letters complete — ${batch.clients?.company_name ?? ''}: ${batch.title}`,
    `<p><strong>${esc(batch.title)}</strong> for <strong>${esc(batch.clients?.company_name ?? '')}</strong> has finished.</p>
     <p>${list.length} letters sent · <strong>${signed.length} signed</strong> · <strong>${uploaded} uploaded to PaySpace</strong>${problems.length ? ` · <span style="color:#b91c1c;">${problems.length} need attention</span>` : ''}</p>
     ${problems.length ? `<table style="width:100%;border-collapse:collapse;font-size:13px;">${rowsHtml}</table>` : ''}
     <p>Full detail: Admin → Signing Report.</p>`)
}
