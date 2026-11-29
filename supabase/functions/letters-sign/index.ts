import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { PDFDocument, rgb, StandardFonts } from 'https://esm.sh/pdf-lib@1.17.1'
import { corsHeaders, serviceClient } from '../_shared/xero.ts'
import {
  b64decode,
  BUCKET,
  maybeNotifyBatchComplete,
  notify,
  sendEmail,
  sha256Hex,
  signedCopyEmail,
  uploadSignedToPaySpace,
  esc,
} from '../_shared/letters.ts'

// PUBLIC (deploy with --no-verify-jwt): employees have no Paytech login. The only credential is the
// one-time token in their emailed link; the database stores just its SHA-256, so a leaked database
// can't be used to sign anything. A token is 256 bits of randomness and can't be guessed.

declare const EdgeRuntime: { waitUntil?: (p: Promise<unknown>) => void } | undefined
const background = (p: Promise<unknown>) => {
  const safe = p.catch((e) => console.error('background task failed', e))
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(safe)
  return safe
}

const OPEN = ['pending', 'sent', 'viewed']
// pdf-lib's built-in fonts only cover Latin-1; anything else would throw, so replace it.
const latin = (s: string) => [...s].map((c) => (c.charCodeAt(0) <= 255 ? c : '?')).join('')

serve(async (req) => {
  const cors = corsHeaders(req.headers.get('origin'))
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })

  try {
    const { action, token, ...p } = (await req.json()) as Record<string, any>
    if (!token || typeof token !== 'string' || token.length < 20 || token.length > 100) return json({ error: 'This link is not valid.' }, 404)
    const admin = serviceClient()

    const { data: r } = await admin
      .from('letter_requests')
      .select('*, letter_batches(title, clients(company_name))')
      .eq('token_hash', await sha256Hex(token))
      .maybeSingle()
    if (!r) return json({ error: 'This link is not valid, or it has been replaced by a newer email. Please use the most recent email you received.' }, 404)

    const title = r.letter_batches?.title ?? 'Letter'
    const company = r.letter_batches?.clients?.company_name ?? ''
    const expired = r.status === 'expired' || (r.expires_at && new Date(r.expires_at).getTime() < Date.now() && OPEN.includes(r.status))
    const head = { name: r.employee_name, title, company }

    // ── VIEW ──────────────────────────────────────────────────────────────────
    if (action === 'view') {
      if (r.status === 'signed') {
        let signedUrl: string | null = null
        if (r.signed_pdf_path) {
          const s = await admin.storage.from(BUCKET).createSignedUrl(r.signed_pdf_path, 1800)
          signedUrl = s.data?.signedUrl ?? null
        }
        return json({ state: 'signed', ...head, signedAt: r.signed_at, signedUrl })
      }
      if (r.status === 'declined') return json({ state: 'declined', ...head })
      if (expired) return json({ state: 'expired', ...head })
      if (!OPEN.includes(r.status)) return json({ state: 'unavailable', ...head })

      if (r.status !== 'viewed') {
        await admin.from('letter_requests').update({ status: 'viewed', viewed_at: new Date().toISOString() }).eq('id', r.id)
      }
      const s = await admin.storage.from(BUCKET).createSignedUrl(r.pdf_path, 1800)
      if (s.error) return json({ error: 'The letter could not be loaded. Please try again.' }, 500)
      return json({ state: 'open', ...head, pdfUrl: s.data.signedUrl })
    }

    if (!OPEN.includes(r.status) || expired) return json({ error: 'This letter can no longer be signed.' }, 409)

    // ── DECLINE ───────────────────────────────────────────────────────────────
    if (action === 'decline') {
      const reason = String(p.reason || '').trim().slice(0, 500)
      await admin.from('letter_requests').update({ status: 'declined', decline_reason: reason || null, upload_status: 'not_due' }).eq('id', r.id)
      await background((async () => {
        await notify(admin, r.batch_id, `Letter declined — ${r.employee_name || r.employee_number}`,
          `<p><strong>${esc(r.employee_name || '')}</strong> (employee ${esc(r.employee_number)}, ${esc(company)}) declined <strong>${esc(title)}</strong>.</p>
           <p><strong>Reason given:</strong> ${esc(reason || '—')}</p>`)
        await maybeNotifyBatchComplete(admin, r.batch_id)
      })())
      return json({ ok: true })
    }

    // ── SIGN ──────────────────────────────────────────────────────────────────
    if (action === 'sign') {
      const signerName = String(p.signerName || '').trim().slice(0, 120)
      const sigType = p.signatureType === 'drawn' ? 'drawn' : 'typed'
      if (signerName.length < 3) return json({ error: 'Please type your full name.' }, 400)
      if (p.consent !== true) return json({ error: 'Please tick the box to confirm you have read the letter.' }, 400)

      let sigPng: Uint8Array | null = null
      if (sigType === 'drawn') {
        const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(p.signatureImage || ''))
        if (!m || m[1].length > 400_000) return json({ error: 'Please draw your signature.' }, 400)
        sigPng = b64decode(m[1])
      }

      const { data: file, error: dlErr } = await admin.storage.from(BUCKET).download(r.pdf_path)
      if (dlErr || !file) return json({ error: 'The letter could not be loaded. Please try again.' }, 500)
      const original = new Uint8Array(await file.arrayBuffer())
      // The letter must be exactly what was sent — the certificate prints this fingerprint.
      const origHash = await sha256Hex(original)
      if (r.doc_hash && origHash !== r.doc_hash) return json({ error: 'This letter has changed since it was sent. Please contact your employer.' }, 409)

      const ip = req.headers.get('cf-connecting-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown'
      const ua = (req.headers.get('user-agent') || 'unknown').slice(0, 300)
      const now = new Date()
      const sast = now.toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', dateStyle: 'long', timeStyle: 'medium' })

      // ── Stamp the PDF ─────────────────────────────────────────────────────
      const pdf = await PDFDocument.load(original)
      const font = await pdf.embedFont(StandardFonts.Helvetica)
      const bold = await pdf.embedFont(StandardFonts.HelveticaBold)
      const script = await pdf.embedFont(StandardFonts.TimesRomanItalic)
      const grey = rgb(0.4, 0.45, 0.5)

      // Small footer on every original page, pointing to the certificate.
      for (const page of pdf.getPages()) {
        page.drawText(latin(`Electronically signed by ${signerName} on ${sast} - see signature certificate (last page)`), {
          x: 24, y: 10, size: 6.5, font, color: grey,
        })
      }

      const cert = pdf.addPage([595.28, 841.89])
      const L = 56
      let y = 780
      cert.drawRectangle({ x: 0, y: 800, width: 595.28, height: 42, color: rgb(0.06, 0.15, 0.27) })
      cert.drawText('Electronic Signature Certificate', { x: L, y: 814, size: 17, font: bold, color: rgb(1, 1, 1) })
      const line = (label: string, value: string, wrap = 70) => {
        cert.drawText(latin(label.toUpperCase()), { x: L, y, size: 7.5, font: bold, color: grey })
        y -= 12
        const v = latin(value)
        for (let i = 0; i < Math.max(v.length, 1); i += wrap) {
          cert.drawText(v.slice(i, i + wrap), { x: L, y, size: 10.5, font, color: rgb(0.1, 0.13, 0.18) })
          y -= 14
        }
        y -= 8
      }
      line('Document', `${title}  (${r.file_name})`)
      line('Company', company || '-')
      line('Employee', `${r.employee_name || ''}  -  Employee number ${r.employee_number}`)
      line('Signed by', signerName)
      line('Date and time signed', `${sast} (South African time)  /  ${now.toISOString()} (UTC)`)
      line('Signature method', sigType === 'drawn' ? 'Drawn signature' : 'Typed name')
      line('Sent to', r.employee_email || '-')
      line('IP address', ip)
      line('Device', ua, 80)
      line('Document fingerprint (SHA-256 of the letter as sent)', origHash, 64)

      y -= 6
      cert.drawText('SIGNATURE', { x: L, y, size: 7.5, font: bold, color: grey })
      y -= 10
      cert.drawRectangle({ x: L, y: y - 78, width: 300, height: 82, borderColor: rgb(0.8, 0.84, 0.88), borderWidth: 1 })
      if (sigPng) {
        const img = await pdf.embedPng(sigPng)
        const scaled = img.scaleToFit(280, 70)
        cert.drawImage(img, { x: L + 10, y: y - 74 + (70 - scaled.height) / 2, width: scaled.width, height: scaled.height })
      } else {
        cert.drawText(latin(signerName), { x: L + 14, y: y - 50, size: 26, font: script, color: rgb(0.06, 0.15, 0.4), maxWidth: 280 })
      }
      y -= 100
      const stmt = 'The signer confirmed they had read this letter and agreed to sign it electronically. This is a simple electronic signature under the Electronic Communications and Transactions Act 25 of 2002; the details above were captured automatically at the time of signing.'
      for (let i = 0; i < stmt.length; i += 95) {
        cert.drawText(stmt.slice(i, i + 95).trim(), { x: L, y, size: 8.5, font, color: grey })
        y -= 12
      }

      pdf.setTitle(`${title} - signed`)
      pdf.setProducer('Paytech Consulting Solutions')
      const signedBytes = await pdf.save()
      const signedHash = await sha256Hex(signedBytes)
      const signedPath = `${r.client_id}/${r.batch_id}/${r.id}_signed.pdf`
      const up = await admin.storage.from(BUCKET).upload(signedPath, signedBytes, { contentType: 'application/pdf', upsert: true })
      if (up.error) return json({ error: 'Could not save your signed letter. Please try again.' }, 500)

      // Claim it: only the first submission can flip an OPEN request to signed.
      const { data: claimed } = await admin.from('letter_requests').update({
        status: 'signed', signed_at: now.toISOString(), signer_name: signerName, signature_type: sigType,
        signer_ip: ip, signer_user_agent: ua, signed_pdf_path: signedPath, signed_hash: signedHash,
        upload_status: 'pending', upload_message: null,
      }).eq('id', r.id).in('status', OPEN).select('id')
      if (!claimed?.length) return json({ error: 'This letter has already been signed.' }, 409)

      // Everything after this is the automatic follow-through: PaySpace upload, copy to employee,
      // and the "batch complete" notice. The employee doesn't wait for it.
      await background((async () => {
        await uploadSignedToPaySpace(admin, r.id)
        if (r.employee_email) {
          const s = await admin.storage.from(BUCKET).createSignedUrl(signedPath, 7 * 86400)
          if (s.data?.signedUrl) {
            const mail = signedCopyEmail({ name: (r.employee_name || '').split(' ')[0], title, url: s.data.signedUrl })
            await sendEmail(r.employee_email, mail.subject, mail.html)
          }
        }
        await maybeNotifyBatchComplete(admin, r.batch_id)
      })())

      const dl = await admin.storage.from(BUCKET).createSignedUrl(signedPath, 1800)
      return json({ ok: true, signedUrl: dl.data?.signedUrl ?? null })
    }

    return json({ error: 'Unknown action.' }, 400)
  } catch (err) {
    console.error('letters-sign error', err)
    return json({ error: 'Something went wrong. Please try again in a moment.' }, 500)
  }
})
