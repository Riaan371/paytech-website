import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { corsHeaders, createClient, serviceClient } from '../_shared/xero.ts'
import {
  b64decode,
  BUCKET,
  encryptSecret,
  loadCreds,
  paySpaceToken,
  randomToken,
  sendEmail,
  sha256Hex,
  signRequestEmail,
  SITE_URL,
  uploadSignedToPaySpace,
  maybeNotifyBatchComplete,
} from '../_shared/letters.ts'

// Admin-only. Every call re-verifies the caller's own session is a Paytech admin — the role is never
// taken from the request body. Deployed WITH JWT verification (the default).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const LINK_DAYS = 30

serve(async (req) => {
  const cors = corsHeaders(req.headers.get('origin'))
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

  try {
    const callerClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
    })
    const { data: { user: caller }, error: callerErr } = await callerClient.auth.getUser()
    if (callerErr || !caller) return json({ error: 'Not authenticated.' }, 401)
    if (caller.user_metadata?.role !== 'admin') return json({ error: 'Admin access required.' }, 403)

    const { action, ...p } = (await req.json()) as Record<string, any>
    const admin = serviceClient()

    // ── PaySpace credentials (stored encrypted, per client) ───────────────────
    if (action === 'cred-status') {
      const c = await loadCreds(admin, String(p.clientId))
      if (!c) return json({ configured: false })
      const { data: row } = await admin.from('payspace_credentials').select('updated_at').eq('client_id', p.clientId).maybeSingle()
      return json({
        configured: true,
        environment: c.environment, tokenUrl: c.token_url, apiUrl: c.api_url, companyId: c.company_id,
        scope: c.scope, psClientId: c.ps_client_id, updatedAt: row?.updated_at ?? null,
      })
    }

    if (action === 'save-creds') {
      const clientId = String(p.clientId || '')
      if (!clientId) return json({ error: 'Choose a client first.' }, 400)
      for (const f of ['tokenUrl', 'apiUrl', 'companyId', 'psClientId']) {
        if (!String(p[f] || '').trim()) return json({ error: `${f} is required.` }, 400)
      }
      const existing = await loadCreds(admin, clientId)
      const newSecret = String(p.psClientSecret || '').trim()
      if (!newSecret && !existing) return json({ error: 'Client Secret is required.' }, 400)
      const row = {
        client_id: clientId,
        environment: p.environment === 'staging' ? 'staging' : 'production',
        token_url: String(p.tokenUrl).trim(),
        api_url: String(p.apiUrl).trim(),
        company_id: String(p.companyId).trim(),
        scope: String(p.scope || '').trim() || null,
        ps_client_id: String(p.psClientId).trim(),
        ps_client_secret_enc: newSecret ? await encryptSecret(newSecret) : existing!.ps_client_secret_enc,
        updated_at: new Date().toISOString(),
      }
      // Prove they work before keeping them — a typo here would otherwise only show up after signing.
      try { await paySpaceToken(row) } catch (err) {
        return json({ error: `Not saved — PaySpace rejected these credentials: ${err instanceof Error ? err.message : err}` }, 400)
      }
      const { error } = await admin.from('payspace_credentials').upsert(row, { onConflict: 'client_id' })
      if (error) return json({ error: error.message }, 500)
      return json({ saved: true })
    }

    // ── Use the SAVED credentials (so the secret never has to be typed again) ──
    // test-creds: does the saved login still work?  get-token: a fresh short-lived PaySpace token for the
    // admin's browser-side "upload directly" flow. Admin-only; the secret itself is never returned.
    if (action === 'test-creds' || action === 'get-token') {
      const c = await loadCreds(admin, String(p.clientId || ''))
      if (!c) return json({ error: 'No PaySpace credentials are saved for this client yet.' }, 404)
      try {
        const token = await paySpaceToken(c)
        return action === 'get-token' ? json({ accessToken: token }) : json({ ok: true })
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 400)
      }
    }

    // ── Batches ───────────────────────────────────────────────────────────────
    if (action === 'create-batch') {
      if (!p.clientId) return json({ error: 'Choose a client first.' }, 400)
      const creds = await loadCreds(admin, String(p.clientId))
      if (!creds) return json({ error: 'Save this client\'s PaySpace credentials first (step 4) — they are needed to upload the signed letters automatically.' }, 400)
      const notify = ((p.notifyEmails as string[]) ?? []).map((e) => String(e).trim()).filter((e) => EMAIL_RE.test(e))
      const { data, error } = await admin.from('letter_batches').insert({
        client_id: p.clientId,
        title: String(p.title || 'Letter').slice(0, 200),
        classification: String(p.classification || 'General'),
        description: p.description ? String(p.description).slice(0, 300) : null,
        created_by: caller.email ?? null,
        notify_emails: notify,
      }).select('id').single()
      if (error) return json({ error: error.message }, 500)
      return json({ batchId: data.id })
    }

    if (action === 'add-letter') {
      const { data: batch } = await admin.from('letter_batches').select('id, client_id').eq('id', p.batchId).maybeSingle()
      if (!batch) return json({ error: 'Batch not found.' }, 404)
      const bytes = b64decode(String(p.pdfBase64 || ''))
      if (bytes.length < 100) return json({ error: 'Empty PDF.' }, 400)
      const path = `${batch.client_id}/${batch.id}/${crypto.randomUUID()}.pdf`
      const up = await admin.storage.from(BUCKET).upload(path, bytes, { contentType: 'application/pdf', upsert: false })
      if (up.error) return json({ error: `Storage: ${up.error.message}` }, 500)
      const email = String(p.email || '').trim()
      const valid = EMAIL_RE.test(email)
      const { data, error } = await admin.from('letter_requests').insert({
        batch_id: batch.id, client_id: batch.client_id,
        employee_number: String(p.empNo), employee_name: p.name ? String(p.name) : null,
        employee_email: email || null, file_name: String(p.fileName || 'letter.pdf'),
        pdf_path: path, doc_hash: await sha256Hex(bytes),
        status: valid ? 'pending' : 'send_failed',
        send_error: valid ? null : (email ? 'Email address is not valid.' : 'No email address for this employee.'),
      }).select('id').single()
      if (error) return json({ error: error.message }, 500)
      return json({ requestId: data.id, validEmail: valid })
    }

    // ── Send / remind (call with small chunks of ids) ─────────────────────────
    if (action === 'send') {
      const ids = ((p.requestIds as string[]) ?? []).slice(0, 25)
      if (!ids.length) return json({ error: 'Nothing to send.' }, 400)
      const { data: rows } = await admin.from('letter_requests')
        .select('*, letter_batches(title, clients(company_name))').in('id', ids)
      let sent = 0
      const failed: Array<{ id: string; employee: string; error: string }> = []
      for (const r of rows ?? []) {
        const okStatus = p.reminder ? ['sent', 'viewed'] : ['pending', 'send_failed', 'sent', 'viewed']
        if (!okStatus.includes(r.status)) continue
        if (!r.employee_email || !EMAIL_RE.test(r.employee_email)) {
          await admin.from('letter_requests').update({ status: 'send_failed', send_error: 'No valid email address.' }).eq('id', r.id)
          failed.push({ id: r.id, employee: r.employee_name || r.employee_number, error: 'No valid email address.' })
          continue
        }
        const token = randomToken()
        const expires = new Date(Date.now() + LINK_DAYS * 86_400_000)
        const mail = signRequestEmail({
          name: (r.employee_name || '').split(' ')[0],
          company: r.letter_batches?.clients?.company_name ?? 'Your employer',
          title: r.letter_batches?.title ?? 'Letter',
          url: `${SITE_URL}/sign/?t=${token}`,
          reminder: Boolean(p.reminder),
          expires: expires.toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric' }),
        })
        const res = await sendEmail(r.employee_email, mail.subject, mail.html)
        if (!res.ok) {
          await admin.from('letter_requests').update({ status: 'send_failed', send_error: res.error }).eq('id', r.id)
          failed.push({ id: r.id, employee: r.employee_name || r.employee_number, error: res.error ?? 'Send failed' })
          continue
        }
        await admin.from('letter_requests').update({
          token_hash: await sha256Hex(token),
          expires_at: expires.toISOString(),
          status: p.reminder ? r.status : 'sent',
          sent_at: p.reminder ? r.sent_at : new Date().toISOString(),
          send_error: null,
          ...(p.reminder ? { reminder_count: (r.reminder_count ?? 0) + 1, last_reminder_at: new Date().toISOString() } : {}),
        }).eq('id', r.id)
        sent++
      }
      return json({ sent, failed })
    }

    // ── Fix a wrong email address, then it can be re-sent ─────────────────────
    if (action === 'update-email') {
      const email = String(p.email || '').trim()
      if (!EMAIL_RE.test(email)) return json({ error: 'That is not a valid email address.' }, 400)
      const { error } = await admin.from('letter_requests').update({ employee_email: email }).eq('id', p.requestId).in('status', ['pending', 'sent', 'viewed', 'send_failed'])
      if (error) return json({ error: error.message }, 500)
      return json({ ok: true })
    }

    if (action === 'cancel') {
      const { error } = await admin.from('letter_requests')
        .update({ status: 'expired', token_hash: null }).eq('id', p.requestId).in('status', ['pending', 'sent', 'viewed', 'send_failed'])
      if (error) return json({ error: error.message }, 500)
      await maybeNotifyBatchComplete(admin, String(p.batchId || ''))
      return json({ ok: true })
    }

    // ── Retry the PaySpace upload of signed letters ───────────────────────────
    if (action === 'retry-upload') {
      const ids = ((p.requestIds as string[]) ?? []).slice(0, 25)
      const results: Array<{ id: string; ok: boolean; message: string }> = []
      for (const id of ids) {
        const r = await uploadSignedToPaySpace(admin, id)
        results.push({ id, ...r })
      }
      const { data: first } = ids.length ? await admin.from('letter_requests').select('batch_id').eq('id', ids[0]).maybeSingle() : { data: null }
      if (first) await maybeNotifyBatchComplete(admin, first.batch_id)
      return json({ results })
    }

    // ── Short-lived download link for the admin ───────────────────────────────
    if (action === 'download') {
      const { data: r } = await admin.from('letter_requests').select('pdf_path, signed_pdf_path').eq('id', p.requestId).maybeSingle()
      const path = p.which === 'signed' ? r?.signed_pdf_path : r?.pdf_path
      if (!path) return json({ error: 'File not available.' }, 404)
      const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(path, 300)
      if (error) return json({ error: error.message }, 500)
      return json({ url: data.signedUrl })
    }

    return json({ error: 'Unknown action.' }, 400)
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 500)
  }
})
