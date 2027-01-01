import { useCallback, useEffect, useRef, useState } from 'react'
import { Camera, CheckCircle2, Fingerprint, LoaderCircle, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react'
import { SkeletonRows } from './components/LoadingState'

export type BiometricCredential = {
  id: string
  credential_id: string
  device_label: string
  transports?: string[]
  status: string
  created_at: string
  last_used_at: string | null
}

function bufToB64Url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function b64UrlToBuf(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  const binary = atob(padded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out.buffer
}

async function sha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('')
}

export async function isPlatformBiometricSupported(): Promise<boolean> {
  if (typeof window === 'undefined' || !window.PublicKeyCredential) return false
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
  } catch {
    return false
  }
}

async function bioApi<T = Record<string, unknown>>(token: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch('/api/biometrics', {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; code?: string } & T
  if (!response.ok || !payload.ok) {
    const err = new Error(payload.error || 'Biometric request failed.') as Error & { code?: string }
    err.code = payload.code
    throw err
  }
  return payload
}

function defaultDeviceLabel(): string {
  const ua = navigator.userAgent || ''
  if (/iPhone/i.test(ua)) return 'iPhone Face ID / Touch ID'
  if (/iPad/i.test(ua)) return 'iPad'
  if (/Android/i.test(ua)) return 'Android phone'
  if (/Macintosh|Mac OS/i.test(ua)) return 'Mac Touch ID'
  if (/Windows/i.test(ua)) return 'Windows Hello'
  return 'This device'
}

export async function enrollBiometric(token: string, organizationId: string | null, label?: string): Promise<void> {
  const supported = await isPlatformBiometricSupported()
  if (!supported) {
    throw new Error('This device or browser does not support fingerprint or Face ID passkeys.')
  }
  const { options } = await bioApi<{
    options: {
      challenge: string
      rp: { name: string; id: string }
      user: { id: string; name: string; displayName: string }
      pubKeyCredParams: PublicKeyCredentialParameters[]
      timeout: number
      attestation: AttestationConveyancePreference
      authenticatorSelection: AuthenticatorSelectionCriteria
      excludeCredentials?: Array<{ id: string; type: 'public-key' }>
    }
  }>(token, { action: 'registerOptions', organizationId })

  const created = await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: b64UrlToBuf(options.challenge),
      user: { ...options.user, id: b64UrlToBuf(options.user.id) },
      excludeCredentials: (options.excludeCredentials ?? []).map(item => ({
        id: b64UrlToBuf(item.id),
        type: 'public-key',
      })),
    },
  }) as PublicKeyCredential | null

  if (!created) throw new Error('Biometric setup was cancelled.')
  const res = created.response as AuthenticatorAttestationResponse
  const spki = typeof res.getPublicKey === 'function' ? res.getPublicKey() : null
  const authData = typeof res.getAuthenticatorData === 'function' ? res.getAuthenticatorData() : null
  const alg = typeof res.getPublicKeyAlgorithm === 'function' ? res.getPublicKeyAlgorithm() : -7

  if (!spki || !authData) {
    throw new Error('This browser did not return a WebAuthn public key. Update your browser and try again.')
  }

  await bioApi(token, {
    action: 'registerVerify',
    credentialId: bufToB64Url(created.rawId),
    clientDataJSON: bufToB64Url(res.clientDataJSON),
    authenticatorData: bufToB64Url(authData),
    publicKey: bufToB64Url(spki),
    publicKeyAlgorithm: alg,
    transports: typeof res.getTransports === 'function' ? res.getTransports() : ['internal'],
    deviceLabel: label?.trim() || defaultDeviceLabel(),
  })
}

export async function verifyBiometric(
  token: string,
  purpose: 'authenticate' | 'clock_in' | 'clock_out' | 'break_start' | 'break_end' | 'device_verify',
  organizationId: string | null,
): Promise<{ verificationId: string; deviceLabel: string }> {
  const { options } = await bioApi<{
    options: {
      challenge: string
      rpId: string
      timeout: number
      userVerification: UserVerificationRequirement
      allowCredentials: Array<{ id: string; type: 'public-key'; transports?: AuthenticatorTransport[] }>
    }
  }>(token, { action: 'authOptions', purpose, organizationId })

  const assertion = await navigator.credentials.get({
    publicKey: {
      ...options,
      challenge: b64UrlToBuf(options.challenge),
      allowCredentials: options.allowCredentials.map(item => ({
        id: b64UrlToBuf(item.id),
        type: 'public-key',
        transports: item.transports,
      })),
    },
  }) as PublicKeyCredential | null

  if (!assertion) throw new Error('Verification was cancelled.')
  const res = assertion.response as AuthenticatorAssertionResponse
  const out = await bioApi<{ verificationId: string; deviceLabel: string }>(token, {
    action: 'authVerify',
    purpose,
    organizationId,
    credentialId: bufToB64Url(assertion.rawId),
    clientDataJSON: bufToB64Url(res.clientDataJSON),
    authenticatorData: bufToB64Url(res.authenticatorData),
    signature: bufToB64Url(res.signature),
  })
  return { verificationId: out.verificationId, deviceLabel: out.deviceLabel }
}

export async function listBiometrics(token: string): Promise<BiometricCredential[]> {
  const res = await bioApi<{ credentials: BiometricCredential[] }>(token, { action: 'list' })
  return Array.isArray(res.credentials) ? res.credentials : []
}

export async function revokeBiometric(token: string, credentialUuid: string): Promise<void> {
  await bioApi(token, { action: 'revoke', credentialUuid })
}

export function friendlyBioError(err: unknown, fallback = 'Verification cancelled or denied.'): string {
  const text = err instanceof Error ? err.message : String(err || '')
  if (/NotAllowedError|AbortError|timed out|not allowed|w3\.org/i.test(text)) {
    return 'Fingerprint or Face ID cancelled or timed out. Tap again to retry.'
  }
  return text || fallback
}

/* ---------------- Face capture modal (live camera) ---------------- */
export function CameraFaceCapture({
  mode = 'check',
  onCapture,
  onClose,
}: {
  mode?: 'check' | 'enroll'
  onCapture: (result: { sha256: string; dataUrl: string }) => void
  onClose: () => void
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  const [preview, setPreview] = useState<{ sha256: string; dataUrl: string } | null>(null)

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach(t => t.stop())
    streamRef.current = null
  }, [])

  const startCamera = useCallback(async () => {
    setError('')
    setReady(false)
    setPreview(null)
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Camera access is not available in this browser.')
      return
    }
    try {
      stopStream()
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      })
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
        setReady(true)
      }
    } catch {
      setError('Camera permission was blocked. Allow camera access and try again.')
    }
  }, [stopStream])

  useEffect(() => {
    void startCamera()
    return () => stopStream()
  }, [startCamera, stopStream])

  const takePhoto = async () => {
    const video = videoRef.current
    if (!video) return
    const vw = video.videoWidth || 640
    const vh = video.videoHeight || 480
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    if (mode === 'enroll') {
      // Compact 256x256 square crop centered on face guide (~15-25 KB JPEG for fast storage & review).
      const side = Math.min(vw, vh)
      const sx = Math.max(0, (vw - side) / 2)
      const sy = Math.max(0, (vh - side) / 2)
      canvas.width = 256
      canvas.height = 256
      ctx.drawImage(video, sx, sy, side, side, 0, 0, 256, 256)
    } else {
      const w = Math.min(vw, 640)
      const h = Math.round(w * (vh / vw))
      canvas.width = w
      canvas.height = h
      ctx.drawImage(video, 0, 0, w, h)
    }
    const quality = mode === 'enroll' ? 0.78 : 0.82
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (!blob) {
      setError('Could not capture frame. Try again.')
      return
    }
    const sha256 = await sha256Hex(blob)
    const dataUrl = canvas.toDataURL('image/jpeg', quality)
    stopStream()
    setPreview({ sha256, dataUrl })
  }

  return (
    <div className="bio-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="face-capture-title">
      <div className="bio-modal">
        <div className="bio-modal-head">
          <h3 id="face-capture-title">{mode === 'enroll' ? 'Reference face photo' : 'Face check'}</h3>
          <button type="button" className="wk-icon-btn" onClick={() => { stopStream(); onClose() }} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="bio-camera-frame">
          {preview ? (
            <img src={preview.dataUrl} alt="Captured face preview" />
          ) : (
            <>
              <video ref={videoRef} playsInline muted />
              {ready && <div className="bio-face-oval" aria-hidden="true" />}
              {!ready && !error && <div className="bio-camera-loading"><LoaderCircle size={18} className="spin" /> Starting camera</div>}
            </>
          )}
        </div>

        {error && <p className="wk-msg wk-msg-bad" role="alert">{error}</p>}
        <p className="wk-hint">
          {mode === 'enroll'
            ? 'Center your face in good light. This photo is saved securely to your profile for attendance verification.'
            : 'Center your face clearly. Compared against your profile for review; automated matching activates once a provider is enabled.'}
        </p>

        <div className="bio-modal-actions">
          {preview ? (
            <>
              <button type="button" className="wk-btn wk-ghost" onClick={() => void startCamera()}>
                <RefreshCw size={16} /> Retake
              </button>
              <button type="button" className="wk-btn" onClick={() => { onCapture(preview); onClose() }}>
                <CheckCircle2 size={16} /> Use photo
              </button>
            </>
          ) : (
            <>
              <button type="button" className="wk-btn wk-ghost" onClick={() => { stopStream(); onClose() }}>Cancel</button>
              <button type="button" className="wk-btn" disabled={!ready} onClick={() => void takePhoto()}>
                <Camera size={16} /> Capture
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/* ---------------- Biometrics management panel ---------------- */
export function BiometricsPanel({
  token,
  organizationId,
}: {
  token: string
  organizationId: string
}) {
  const [supported, setSupported] = useState<boolean | null>(null)
  const [items, setItems] = useState<BiometricCredential[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [label, setLabel] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [sup, creds] = await Promise.all([isPlatformBiometricSupported(), listBiometrics(token)])
      setSupported(sup)
      setItems(creds)
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not load biometric settings.' })
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => { void load() }, [load])

  const onEnroll = async () => {
    setBusy(true); setMsg(null)
    try {
      await enrollBiometric(token, organizationId, label)
      setLabel('')
      setMsg({ ok: true, text: 'Fingerprint / Face ID enrolled on this device.' })
      await load()
    } catch (e) {
      setMsg({ ok: false, text: friendlyBioError(e, 'Could not enroll this device.') })
    } finally {
      setBusy(false)
    }
  }

  const onTest = async () => {
    setBusy(true); setMsg(null)
    try {
      const out = await verifyBiometric(token, 'authenticate', organizationId)
      setMsg({ ok: true, text: `Verified with ${out.deviceLabel}.` })
      await load()
    } catch (e) {
      setMsg({ ok: false, text: friendlyBioError(e, 'Verification failed.') })
    } finally {
      setBusy(false)
    }
  }

  const onRemove = async (id: string) => {
    setBusy(true); setMsg(null)
    try {
      await revokeBiometric(token, id)
      setMsg({ ok: true, text: 'Device removed.' })
      await load()
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not remove device.' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="wk-card">
      <div className="wk-card-head">
        <h3>Fingerprint & Face ID</h3>
        {items.length > 0 && (
          <button type="button" className="wk-btn wk-ghost wk-small" disabled={busy} onClick={() => void onTest()}>
            <ShieldCheck size={15} /> Test verify
          </button>
        )}
      </div>

      <p className="wk-hint">
        Link this device’s fingerprint, Face ID, or Windows Hello for verified check-ins. Biometric data never leaves your device.
      </p>

      {loading ? (
        <SkeletonRows rows={2} />
      ) : (
        <>
          {supported === false && (
            <p className="wk-msg wk-msg-warn">
              This browser does not expose a built-in fingerprint or Face ID sensor. Use Chrome, Safari, or Edge on a supported device.
            </p>
          )}

          <div className="wk-form wk-inline" style={{ marginTop: 16 }}>
            <label className="wk-field">
              <span>Device name</span>
              <input
                maxLength={80}
                value={label}
                onChange={e => setLabel(e.target.value)}
                placeholder={defaultDeviceLabel()}
              />
            </label>
            <button type="button" className="wk-btn" disabled={busy || supported === false} onClick={() => void onEnroll()}>
              {busy ? <LoaderCircle size={16} className="spin" /> : <Fingerprint size={16} />} Set up on this device
            </button>
          </div>

          {msg && <p className={`wk-msg ${msg.ok ? 'wk-msg-ok' : 'wk-msg-bad'}`} role="status">{msg.text}</p>}

          {items.length > 0 ? (
            <div className="wk-list-rows" style={{ marginTop: 16 }}>
              {items.map(item => (
                <div className="wk-list-row" key={item.id}>
                  <div>
                    <b>{item.device_label}</b>
                    <small>
                      Added {new Date(item.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                      {item.last_used_at ? ` · Last used ${new Date(item.last_used_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}` : ''}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="wk-btn wk-ghost wk-small"
                    disabled={busy}
                    onClick={() => void onRemove(item.id)}
                    aria-label={`Remove ${item.device_label}`}
                  >
                    <Trash2 size={14} /> Remove
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="wk-empty" style={{ marginTop: 12 }}>No biometric device linked yet.</p>
          )}
        </>
      )}
    </section>
  )
}

/* ---------------- Enrolled reference face profile card ---------------- */
export function FaceProfileCard({ token, organizationId, onUpdated }: { token: string; organizationId: string; onUpdated?: () => void }) {
  const [profile, setProfile] = useState<{ enrolled: boolean; applicable?: boolean; photo_data_url?: string; updated_at?: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [consent, setConsent] = useState(false)
  const [showCamera, setShowCamera] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        credentials: 'omit',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId, action: 'myFaceProfile', params: {} }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; data?: { enrolled: boolean; applicable?: boolean; photo_data_url?: string; updated_at?: string } }
      if (res.ok && body.ok && body.data) setProfile(body.data)
    } catch { /* ignore */ } finally {
      setLoading(false)
    }
  }, [token, organizationId])

  useEffect(() => { void load() }, [load])

  const save = async (capture: { sha256: string; dataUrl: string }) => {
    setBusy(true); setMsg(null)
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        credentials: 'omit',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId, action: 'saveMyFacePhoto', params: { dataUrl: capture.dataUrl, sha256: capture.sha256, consent: true } }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (!res.ok || !body.ok) throw new Error(body.error || 'Could not save reference photo.')
      setMsg({ ok: true, text: 'Reference face photo saved to your profile.' })
      await load()
      onUpdated?.()
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not save reference photo.' })
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    setBusy(true); setMsg(null)
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        credentials: 'omit',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId, action: 'deleteMyFacePhoto', params: {} }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (!res.ok || !body.ok) throw new Error(body.error || 'Could not remove photo.')
      setConsent(false)
      setMsg({ ok: true, text: 'Reference photo removed from your profile.' })
      await load()
      onUpdated?.()
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not remove photo.' })
    } finally {
      setBusy(false)
    }
  }

  if (loading) return <section className="wk-card"><h3>Reference face photo</h3><SkeletonRows rows={2} /></section>
  if (profile && profile.applicable === false) return null

  return (
    <>
      {showCamera && (
        <CameraFaceCapture
          mode="enroll"
          onCapture={capture => void save(capture)}
          onClose={() => setShowCamera(false)}
        />
      )}
      <section className="wk-card">
        <div className="wk-card-head">
          <h3>Reference face photo</h3>
          <span className={`wk-chip ${profile?.enrolled ? 'wk-ok' : 'wk-warn'}`}>
            {profile?.enrolled ? 'Enrolled' : 'Action needed'}
          </span>
        </div>

        <div className="face-profile-row">
          {profile?.enrolled && profile.photo_data_url ? (
            <img className="face-avatar" src={profile.photo_data_url} alt="Your enrolled reference face" />
          ) : (
            <div className="face-avatar face-avatar-empty" aria-hidden="true"><Camera size={22} /></div>
          )}
          <div style={{ display: 'grid', gap: 8, flex: 1, minWidth: 0 }}>
            <p className="wk-hint" style={{ margin: 0 }}>
              {profile?.enrolled
                ? `Saved on ${new Date(profile.updated_at || '').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}. Used for visual verification by your organisation (automated AI face matching requires enabling an external provider).`
                : 'Add a clear front-facing photo so your organisation can verify your identity during check-ins.'}
            </p>
            <label className="bio-consent">
              <input
                type="checkbox"
                checked={profile?.enrolled ? true : consent}
                disabled={busy}
                onChange={e => setConsent(e.target.checked)}
              />
              <span>I consent to Registafy storing my reference photo with my employer for attendance verification (you can remove it anytime).</span>
            </label>
            <div className="wk-btn-row">
              <button
                type="button"
                className="wk-btn wk-small"
                disabled={busy || (!profile?.enrolled && !consent)}
                onClick={() => setShowCamera(true)}
              >
                <Camera size={14} /> {profile?.enrolled ? 'Retake photo' : 'Capture reference photo'}
              </button>
              {profile?.enrolled && (
                <button type="button" className="wk-btn wk-ghost wk-small" disabled={busy} onClick={() => void remove()}>
                  <Trash2 size={14} /> Remove photo
                </button>
              )}
            </div>
          </div>
        </div>
        {msg && <p className={`wk-msg ${msg.ok ? 'wk-msg-ok' : 'wk-msg-bad'}`} role="status">{msg.text}</p>}
      </section>
    </>
  )
}
