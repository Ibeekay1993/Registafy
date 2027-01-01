import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto'
import { neon } from '@neondatabase/serverless'
import { getAccessConfigError, getConfig, json, verifyIdentity, type VerifiedIdentity } from '../lib/auth.mts'

// Real WebAuthn (Passkey / Fingerprint / Face ID / Windows Hello) enrollment & verification.
// Zero mock verification: registration & authentication verify origin, RP ID hash, UP+UV flags,
// single-use challenge nonce, ES256/RS256 cryptographic signature, and monotonic signCount.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PURPOSES = ['authenticate', 'clock_in', 'clock_out', 'break_start', 'break_end', 'device_verify'] as const
type Purpose = (typeof PURPOSES)[number]

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(value: string): Buffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  return Buffer.from(padded, 'base64')
}

function sha256(buf: Buffer | string): Buffer {
  return createHash('sha256').update(buf).digest()
}

function resolveRp(request: Request): { rpId: string; expectedOrigin: string } {
  const url = new URL(request.url)
  const originHeader = request.headers.get('origin')?.trim()
  const envOrigin = process.env.REGISTAFY_WEBAUTHN_ORIGIN?.trim()
    || process.env.REGISTAFY_APP_URL?.trim()
    || process.env.URL?.trim()
  const envRpId = process.env.REGISTAFY_WEBAUTHN_RP_ID?.trim()

  // Never trust an arbitrary Origin header; only accept localhost during non-production dev.
  let expectedOrigin = envOrigin || url.origin
  if (!envOrigin && originHeader && process.env.CONTEXT !== 'production') {
    try {
      const parsed = new URL(originHeader)
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
        expectedOrigin = parsed.origin
      }
    } catch { /* ignore invalid origin */ }
  }
  try { expectedOrigin = new URL(expectedOrigin).origin } catch { expectedOrigin = url.origin }

  let rpId = envRpId
  if (!rpId) {
    try {
      rpId = new URL(expectedOrigin).hostname
    } catch {
      rpId = url.hostname
    }
  }
  return { rpId, expectedOrigin }
}

function checkClientData(
  clientDataB64: string,
  expectedType: 'webauthn.create' | 'webauthn.get',
  expectedOrigin: string,
): { challenge: string } | null {
  try {
    const raw = fromBase64Url(clientDataB64).toString('utf8')
    const data = JSON.parse(raw) as { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown }
    if (data.type !== expectedType) return null
    if (typeof data.challenge !== 'string' || data.challenge.length < 24) return null
    if (typeof data.origin !== 'string' || data.origin !== expectedOrigin) return null
    if (data.crossOrigin === true) return null
    return { challenge: data.challenge }
  } catch {
    return null
  }
}

function parseAuthenticatorData(authData: Buffer): { rpIdHash: Buffer; flags: number; signCount: number } | null {
  if (authData.length < 37) return null
  return {
    rpIdHash: authData.subarray(0, 32),
    flags: authData[32],
    signCount: authData.readUInt32BE(33),
  }
}

function verifyRpIdHash(rpIdHash: Buffer, rpId: string): boolean {
  const expected = sha256(rpId)
  return rpIdHash.length === expected.length && rpIdHash.equals(expected)
}

function extractCredentialIdFromAuthData(authData: Buffer): string | null {
  // Bit 6 (0x40) = attestedCredentialData included
  if (authData.length < 55 || (authData[32] & 0x40) === 0) return null
  const credLen = authData.readUInt16BE(53)
  if (credLen < 12 || authData.length < 55 + credLen) return null
  return toBase64Url(authData.subarray(55, 55 + credLen))
}

function verifyAssertionSignature(
  publicKeySpkiB64: string,
  algorithm: number,
  authData: Buffer,
  clientDataJson: Buffer,
  signature: Buffer,
): boolean {
  if (algorithm !== -7 && algorithm !== -257) return false
  const spkiDer = fromBase64Url(publicKeySpkiB64)
  const keyObj = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' })
  const signedData = Buffer.concat([authData, sha256(clientDataJson)])
  return cryptoVerify('sha256', signedData, keyObj, signature)
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405)
  if (process.env.REGISTAFY_ACCESS_ENABLED !== 'true') {
    return json({ ok: false, error: 'Biometric services are not enabled yet. Apply the database migrations first.' }, 503)
  }
  const cfgError = getAccessConfigError()
  if (cfgError) return json({ ok: false, ...cfgError }, 503)
  const config = getConfig()!

  let identity: VerifiedIdentity | null
  try {
    identity = await verifyIdentity(request, config)
  } catch {
    return json({ ok: false, error: 'Invalid or expired session' }, 401)
  }
  if (!identity) return json({ ok: false, error: 'Authentication required' }, 401)

  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    return json({ ok: false, error: 'Content-Type must be application/json' }, 415)
  }

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return json({ ok: false, error: 'Invalid request body' }, 400)
  }

  const action = typeof body.action === 'string' ? body.action : ''
  const sql = neon(config.databaseUrl)
  const { rpId, expectedOrigin } = resolveRp(request)

  try {
    if (action === 'list') {
      const result = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.list_my_biometrics() as r`,
      ])
      const credentials = (result[1] as Array<{ r: unknown }>)[0]?.r ?? []
      return json({ ok: true, credentials })
    }

    if (action === 'revoke') {
      const credentialUuid = typeof body.credentialUuid === 'string' ? body.credentialUuid : ''
      if (!UUID.test(credentialUuid)) return json({ ok: false, error: 'Invalid credential id.' }, 400)
      await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.revoke_my_biometric(${credentialUuid}::uuid)`,
      ])
      return json({ ok: true })
    }

    if (action === 'registerOptions') {
      const orgId = typeof body.organizationId === 'string' && UUID.test(body.organizationId) ? body.organizationId : null
      const challenge = toBase64Url(randomBytes(32))
      const result = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.create_biometric_challenge(${challenge}, 'register', ${orgId}::uuid)`,
        sql`select app.list_my_biometrics() as r`,
      ])
      const existing = ((result[2] as Array<{ r: Array<{ credential_id: string }> }>)[0]?.r ?? [])
      return json({
        ok: true,
        options: {
          challenge,
          rp: { name: 'Registafy', id: rpId },
          user: {
            id: toBase64Url(sha256(identity.subject).subarray(0, 32)),
            name: identity.email || identity.subject,
            displayName: identity.name || identity.email || 'Registafy user',
          },
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },   // ES256 (standard on phones & Windows Hello)
            { type: 'public-key', alg: -257 }, // RS256 fallback
          ],
          timeout: 60000,
          attestation: 'none',
          authenticatorSelection: {
            authenticatorAttachment: 'platform',
            userVerification: 'required',
            residentKey: 'preferred',
          },
          excludeCredentials: existing.map(item => ({ id: item.credential_id, type: 'public-key' })),
        },
      })
    }

    if (action === 'registerVerify') {
      const credentialId = typeof body.credentialId === 'string' ? body.credentialId.trim() : ''
      const clientDataJSON = typeof body.clientDataJSON === 'string' ? body.clientDataJSON : ''
      const authenticatorDataB64 = typeof body.authenticatorData === 'string' ? body.authenticatorData : ''
      const publicKeySpki = typeof body.publicKey === 'string' ? body.publicKey.trim() : ''
      const algorithm = typeof body.publicKeyAlgorithm === 'number' ? body.publicKeyAlgorithm : -7
      const deviceLabel = typeof body.deviceLabel === 'string' ? body.deviceLabel.trim().slice(0, 80) : 'This device'
      const transports = Array.isArray(body.transports)
        ? body.transports.filter((t): t is string => typeof t === 'string' && t.length <= 24).slice(0, 6)
        : ['internal']

      if (!credentialId || !clientDataJSON || !authenticatorDataB64 || !publicKeySpki) {
        return json({ ok: false, error: 'Missing biometric registration data.' }, 400)
      }
      if (algorithm !== -7 && algorithm !== -257) {
        return json({ ok: false, error: 'Unsupported biometric key algorithm on this device.' }, 400)
      }

      const clientData = checkClientData(clientDataJSON, 'webauthn.create', expectedOrigin)
      if (!clientData) return json({ ok: false, error: 'Biometric origin or challenge mismatch.' }, 400)

      const authData = fromBase64Url(authenticatorDataB64)
      const parsed = parseAuthenticatorData(authData)
      if (!parsed || !verifyRpIdHash(parsed.rpIdHash, rpId)) {
        return json({ ok: false, error: 'Biometric device proof did not match this domain.' }, 400)
      }
      // Require User Present (0x01) and User Verified (0x04)
      if ((parsed.flags & 0x05) !== 0x05) {
        return json({ ok: false, error: 'Fingerprint or face verification was not completed.' }, 400)
      }
      const embeddedCredId = extractCredentialIdFromAuthData(authData)
      if (embeddedCredId && embeddedCredId !== credentialId) {
        return json({ ok: false, error: 'Credential identifier mismatch.' }, 400)
      }

      // Validate that publicKeySpki is a real parseable DER SPKI key.
      try {
        createPublicKey({ key: fromBase64Url(publicKeySpki), format: 'der', type: 'spki' })
      } catch {
        return json({ ok: false, error: 'Invalid biometric public key format.' }, 400)
      }

      const result = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.consume_biometric_challenge(${clientData.challenge}, 'register')`,
        sql`select app.register_biometric_credential(${credentialId}, ${publicKeySpki}, ${algorithm}, ${deviceLabel || 'This device'}, ${transports}::text[], ${parsed.signCount}) as id`,
      ])
      const id = (result[2] as Array<{ id: string }>)[0]?.id
      return json({ ok: true, credentialUuid: id }, 201)
    }

    if (action === 'authOptions') {
      const purposeRaw = typeof body.purpose === 'string' ? body.purpose : 'authenticate'
      const purpose: Purpose = (PURPOSES as readonly string[]).includes(purposeRaw) ? (purposeRaw as Purpose) : 'authenticate'
      const orgId = typeof body.organizationId === 'string' && UUID.test(body.organizationId) ? body.organizationId : null
      const challenge = toBase64Url(randomBytes(32))

      const result = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.list_my_biometrics() as r`,
        sql`select app.create_biometric_challenge(${challenge}, ${purpose}, ${orgId}::uuid)`,
      ])
      const existing = ((result[1] as Array<{ r: Array<{ credential_id: string; transports?: string[] }> }>)[0]?.r ?? [])
      if (existing.length === 0) {
        return json({ ok: false, code: 'NO_BIOMETRIC_ENROLLED', error: 'No fingerprint or Face ID is set up on this account yet.' }, 404)
      }

      return json({
        ok: true,
        options: {
          challenge,
          rpId,
          timeout: 60000,
          userVerification: 'required',
          allowCredentials: existing.map(item => ({
            id: item.credential_id,
            type: 'public-key',
            transports: Array.isArray(item.transports) && item.transports.length ? item.transports : ['internal'],
          })),
        },
      })
    }

    if (action === 'authVerify') {
      const purposeRaw = typeof body.purpose === 'string' ? body.purpose : 'authenticate'
      const purpose: Purpose = (PURPOSES as readonly string[]).includes(purposeRaw) ? (purposeRaw as Purpose) : 'authenticate'
      const orgId = typeof body.organizationId === 'string' && UUID.test(body.organizationId) ? body.organizationId : null
      const credentialId = typeof body.credentialId === 'string' ? body.credentialId.trim() : ''
      const clientDataB64 = typeof body.clientDataJSON === 'string' ? body.clientDataJSON : ''
      const authDataB64 = typeof body.authenticatorData === 'string' ? body.authenticatorData : ''
      const signatureB64 = typeof body.signature === 'string' ? body.signature : ''

      if (!credentialId || !clientDataB64 || !authDataB64 || !signatureB64) {
        return json({ ok: false, error: 'Missing biometric verification proof.' }, 400)
      }
      const clientData = checkClientData(clientDataB64, 'webauthn.get', expectedOrigin)
      if (!clientData) return json({ ok: false, error: 'Biometric verification origin or challenge mismatch.' }, 400)

      const authData = fromBase64Url(authDataB64)
      const parsed = parseAuthenticatorData(authData)
      if (!parsed || !verifyRpIdHash(parsed.rpIdHash, rpId)) {
        return json({ ok: false, error: 'Biometric verification did not match this domain.' }, 400)
      }
      if ((parsed.flags & 0x05) !== 0x05) {
        return json({ ok: false, error: 'Device did not confirm fingerprint or face verification.' }, 400)
      }

      const lookup = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.get_biometric_credential_for_auth(${credentialId}) as r`,
      ])
      const cred = (lookup[1] as Array<{ r: { id: string; public_key_spki: string; algorithm: number; sign_count: number; device_label: string } | null }>)[0]?.r
      if (!cred) return json({ ok: false, error: 'This biometric credential is not active for your account.' }, 403)

      const validSig = verifyAssertionSignature(
        cred.public_key_spki,
        cred.algorithm,
        authData,
        fromBase64Url(clientDataB64),
        fromBase64Url(signatureB64),
      )
      if (!validSig) {
        return json({ ok: false, error: 'Biometric signature verification failed.' }, 401)
      }

      const recorded = await sql.transaction([
        sql`select set_config('app.auth_user_id', ${identity.subject}, true)`,
        sql`select app.consume_biometric_challenge(${clientData.challenge}, ${purpose})`,
        sql`select app.record_biometric_verification(${cred.id}::uuid, ${parsed.signCount}, ${purpose}, ${orgId}::uuid, true) as id`,
      ])
      const verificationId = (recorded[2] as Array<{ id: string }>)[0]?.id
      return json({
        ok: true,
        verified: true,
        userVerified: true,
        verificationId,
        deviceLabel: cred.device_label,
      })
    }

    return json({ ok: false, error: 'Unknown biometric action.' }, 400)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    const msg = error instanceof Error ? error.message : ''
    if (msg.includes('CHALLENGE_INVALID')) return json({ ok: false, error: 'Verification challenge expired. Try again.' }, 400)
    if (msg.includes('SIGN_COUNT_REPLAY')) return json({ ok: false, error: 'Security replay check failed. Re-enroll this device.' }, 401)
    if (msg.includes('CREDENTIAL_LIMIT_REACHED')) return json({ ok: false, error: 'Maximum 5 biometric devices reached. Remove an old one first.' }, 409)
    if (code === '54000') return json({ ok: false, error: 'Too many biometric attempts. Wait a few minutes and try again.' }, 429)
    if (code === '42501') return json({ ok: false, error: 'Not authorised for this biometric credential.' }, 403)
    if (code === '23505') return json({ ok: false, error: 'This device credential is already registered.' }, 409)
    if (code === '42883' || code === '42P01' || code === '3F000') {
      return json({ ok: false, error: 'Biometric tables are not installed yet. Run migration 013 and grants 014.' }, 503)
    }
    return json({ ok: false, error: 'Could not complete biometric verification.' }, 503)
  }
}
