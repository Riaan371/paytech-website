import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { serviceClient } from '../_shared/xero.ts'
import { maybeNotifyBatchComplete, uploadSignedToPaySpace } from '../_shared/letters.ts'

// Called every couple of hours by pg_cron (sql/schedule_letters_cron.sql). No user session exists, so the
// caller proves itself with the same shared secret as the Xero job. Deploy with --no-verify-jwt.

const safeEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

const MAX_ATTEMPTS = 12 // ~a day of two-hourly retries, then it waits for a manual "Retry upload"

serve(async (req) => {
  const secret = Deno.env.get('XERO_CRON_SECRET') ?? ''
  if (!secret || !safeEqual(secret, req.headers.get('x-cron-secret') ?? '')) return new Response('Forbidden', { status: 403 })

  try {
    const admin = serviceClient()
    const batches = new Set<string>()

    // 1) Signed letters that haven't reached PaySpace: failed earlier, or the follow-through was cut off.
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString()
    const { data: due } = await admin.from('letter_requests')
      .select('id, batch_id, upload_status, upload_attempts, signed_at')
      .eq('status', 'signed')
      .in('upload_status', ['failed', 'pending'])
      .lt('upload_attempts', MAX_ATTEMPTS)
      .lt('signed_at', tenMinAgo)
      .limit(40)
    let uploaded = 0
    let stillFailing = 0
    for (const r of due ?? []) {
      const res = await uploadSignedToPaySpace(admin, r.id)
      res.ok ? uploaded++ : stillFailing++
      batches.add(r.batch_id)
    }

    // 2) Links that were never used and have run out.
    const { data: expired } = await admin.from('letter_requests')
      .update({ status: 'expired', token_hash: null })
      .in('status', ['sent', 'viewed'])
      .lt('expires_at', new Date().toISOString())
      .select('batch_id')
    for (const e of expired ?? []) batches.add(e.batch_id)

    for (const b of batches) await maybeNotifyBatchComplete(admin, b)

    const out = { retried: (due ?? []).length, uploaded, stillFailing, expired: (expired ?? []).length }
    console.log('letters-cron', JSON.stringify(out))
    return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json' } })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('letters-cron failed', msg)
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: { 'Content-Type': 'application/json' } })
  }
})
