import { useCallback, useEffect, useRef, useState } from 'react'
import { Camera, Fingerprint, LoaderCircle, Lock, ShieldCheck, X } from 'lucide-react'
import { SkeletonRows } from './components/LoadingState'
import {
  CHALLENGE_LABEL,
  compareFaceDescriptors,
  detectSingleFaceWithLandmarks,
  evaluateMetrics,
  extractFaceDescriptor,
  loadFaceEngine,
  pickRandomChallenge,
  type LivenessChallenge,
} from './lib/face-engine'

export type BiometricCredential = {
  id: string
  credential_id: string
  device_label: string
  transports?: string[]
  status: string
  created_at: string
  last_used_at: string | null
}

export type FaceCaptureResult = {
  sha256: string
  dataUrl: string
  descriptor?: number[] | null
  matchScore?: number | null
  challenge?: LivenessChallenge
  matched?: boolean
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
    const err = new Error(payload.error || 'Passkey request failed.') as Error & { code?: string }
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
    throw new Error('This device or browser does not support platform passkeys.')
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

  if (!created) throw new Error('Passkey setup was cancelled.')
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
    attestationObject: bufToB64Url(res.attestationObject),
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

export function friendlyBioError(err: unknown, fallback = 'Verification cancelled or denied.'): string {
  const text = err instanceof Error ? err.message : String(err || '')
  if (/NotAllowedError|AbortError|timed out|not allowed|w3\.org/i.test(text)) {
    return 'Device passkey cancelled or timed out. Tap again to retry.'
  }
  return text || fallback
}

/* ---------------- Guided Live Face KYC / Verification Modal ---------------- */
export function CameraFaceCapture({
  mode = 'check',
  enrolledDescriptor,
  onCapture,
  onClose,
}: {
  mode?: 'check' | 'enroll'
  enrolledDescriptor?: number[] | null
  onCapture: (result: FaceCaptureResult) => void
  onClose: () => void
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const loopRef = useRef<number | null>(null)
  const challengeRef = useRef<LivenessChallenge>(pickRandomChallenge())
  const baselineRef = useRef<{ ear: number; smile: number; pitch: number; samples: number } | null>(null)
  const blinkDropRef = useRef(false)
  const busyRef = useRef(false)
  const closedRef = useRef(false)

  const [step, setStep] = useState<'loading_model' | 'align' | 'challenge' | 'matching' | 'done' | 'failed'>('loading_model')
  const [statusText, setStatusText] = useState('Loading face scanner…')
  const [error, setError] = useState('')
  const [challenge] = useState<LivenessChallenge>(challengeRef.current)
  const [cameraReady, setCameraReady] = useState(false)
  const [faceGood, setFaceGood] = useState(false)

  const stopAll = useCallback(() => {
    closedRef.current = true
    if (loopRef.current !== null) {
      window.clearTimeout(loopRef.current)
      loopRef.current = null
    }
    streamRef.current?.getTracks().forEach(t => t.stop())
    streamRef.current = null
  }, [])

  const finishCapture = useCallback(async (faceapi: Awaited<ReturnType<typeof loadFaceEngine>>) => {
    const video = videoRef.current
    if (!video || closedRef.current) return
    setStep('matching')
    setStatusText(mode === 'enroll' ? 'Locking face template…' : 'Comparing with your registered face…')

    const vw = video.videoWidth || 640
    const vh = video.videoHeight || 480
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      setError('Could not read camera frame.')
      setStep('failed')
      return
    }
    const side = Math.min(vw, vh)
    const sx = Math.max(0, (vw - side) / 2)
    const sy = Math.max(0, (vh - side) / 2)
    canvas.width = 256
    canvas.height = 256
    ctx.drawImage(video, sx, sy, side, side, 0, 0, 256, 256)

    const extracted = await extractFaceDescriptor(faceapi, video)
    if (!extracted) {
      setError('Face not clear enough. Hold steady in good light and try again.')
      setStep('failed')
      return
    }

    let matchScore: number | null = null
    let matched = true
    if (mode === 'check' && Array.isArray(enrolledDescriptor) && enrolledDescriptor.length === 128) {
      const cmp = compareFaceDescriptors(extracted.descriptor, enrolledDescriptor)
      matchScore = cmp.similarity
      matched = cmp.matched
      if (!matched) {
        setError(`Face did not match your registered profile (match ${Math.round(cmp.similarity * 100)}%). Retry in better light — friends cannot check in for you.`)
        setStep('failed')
        return
      }
    }

    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.78))
    if (!blob) {
      setError('Could not capture image.')
      setStep('failed')
      return
    }
    const sha256 = await sha256Hex(blob)
    const dataUrl = canvas.toDataURL('image/jpeg', 0.78)
    stopAll()
    setStep('done')
    onCapture({
      sha256,
      dataUrl,
      descriptor: extracted.descriptor,
      matchScore,
      challenge: challengeRef.current,
      matched,
    })
  }, [enrolledDescriptor, mode, onCapture, stopAll])

  const start = useCallback(async () => {
    closedRef.current = false
    baselineRef.current = null
    blinkDropRef.current = false
    setError('')
    setFaceGood(false)
    setStep('loading_model')
    setStatusText('Loading face scanner…')

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Camera is not available in this browser.')
      setStep('failed')
      return
    }

    try {
      const [faceapi, stream] = await Promise.all([
        loadFaceEngine(),
        navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        }),
      ])
      if (closedRef.current) {
        stream.getTracks().forEach(t => t.stop())
        return
      }
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
      }
      setCameraReady(true)
      setStep('align')
      setStatusText('Center your face inside the oval')

      const tick = async () => {
        if (closedRef.current || !videoRef.current || busyRef.current) return
        busyRef.current = true
        try {
          const video = videoRef.current
          if (video.readyState >= 2) {
            const found = await detectSingleFaceWithLandmarks(faceapi, video)
            if (found.count === 0) {
              setFaceGood(false)
              setStatusText('No face detected — look at the camera')
            } else if (found.count > 1) {
              setFaceGood(false)
              setStatusText('Only one person should be in frame')
            } else if (found.detection) {
              const m = evaluateMetrics(video, found.detection.detection.box, found.detection.detection.score, found.detection.landmarks)
              setFaceGood(m.ok)
              if (!m.ok) {
                setStatusText(m.hint)
              } else {
                const base = baselineRef.current
                if (!base || base.samples < 4) {
                  const next = base ?? { ear: 0, smile: 0, pitch: 0, samples: 0 }
                  const n = next.samples
                  baselineRef.current = {
                    ear: (next.ear * n + m.eyesOpenRatio) / (n + 1),
                    smile: (next.smile * n + m.smileRatio) / (n + 1),
                    pitch: (next.pitch * n + m.headPitchRatio) / (n + 1),
                    samples: n + 1,
                  }
                  setStep('align')
                  setStatusText('Hold steady…')
                } else {
                  setStep('challenge')
                  const ch = challengeRef.current
                  let passed = false
                  if (ch === 'smile') {
                    setStatusText('Now smile clearly')
                    passed = m.smileRatio >= Math.max(0.78, base.smile * 1.14)
                  } else if (ch === 'blink') {
                    setStatusText('Now blink both eyes')
                    if (m.eyesOpenRatio < base.ear * 0.72) blinkDropRef.current = true
                    passed = blinkDropRef.current && m.eyesOpenRatio >= base.ear * 0.85
                  } else {
                    setStatusText('Now tilt your head slightly up')
                    passed = m.headPitchRatio <= base.pitch - 0.045
                  }
                  if (passed) {
                    await finishCapture(faceapi)
                    return
                  }
                }
              }
            }
          }
        } catch {
          // Keep trying on transient frame errors.
        } finally {
          busyRef.current = false
        }
        if (!closedRef.current) {
          loopRef.current = window.setTimeout(() => void tick(), 160)
        }
      }

      loopRef.current = window.setTimeout(() => void tick(), 220)
    } catch {
      if (!closedRef.current) {
        setError('Could not start camera or face scanner. Allow camera permission and retry.')
        setStep('failed')
      }
    }
  }, [finishCapture])

  useEffect(() => {
    void start()
    return () => stopAll()
  }, [start, stopAll])

  return (
    <div className="bio-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="face-capture-title">
      <div className="bio-modal">
        <div className="bio-modal-head">
          <h3 id="face-capture-title">{mode === 'enroll' ? 'Face KYC registration' : 'Live face verification'}</h3>
          <button type="button" className="wk-icon-btn" onClick={() => { stopAll(); onClose() }} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="bio-camera-frame">
          <video ref={videoRef} playsInline muted style={{ transform: 'scaleX(-1)' }} />
          {cameraReady && (
            <div
              className="bio-face-oval"
              style={{
                borderColor: step === 'challenge' ? '#2563eb' : faceGood ? '#16a34a' : 'rgba(255,255,255,0.85)',
                boxShadow: step === 'challenge' ? '0 0 0 999px rgba(15,23,42,0.48), 0 0 0 3px rgba(37,99,235,0.5)' : undefined,
              }}
              aria-hidden="true"
            />
          )}
          {(step === 'loading_model' || step === 'matching') && (
            <div className="bio-camera-loading">
              <LoaderCircle size={18} className="spin" /> {statusText}
            </div>
          )}
        </div>

        <div style={{ display: 'grid', gap: 6, textAlign: 'center' }}>
          <b style={{ fontSize: 15 }}>
            {step === 'challenge' ? CHALLENGE_LABEL[challenge] : step === 'done' ? 'Verified' : statusText}
          </b>
          <span className="wk-hint" style={{ margin: 0, fontSize: 12 }}>
            {mode === 'enroll'
              ? 'Once completed, your face template is locked to your account.'
              : 'Live liveness check + match against your locked registration face.'}
          </span>
        </div>

        {error && <p className="wk-msg wk-msg-bad" role="alert" style={{ margin: 0 }}>{error}</p>}

        <div className="bio-modal-actions" style={{ justifyContent: 'center' }}>
          {step === 'failed' ? (
            <>
              <button type="button" className="wk-btn wk-ghost" onClick={() => { stopAll(); onClose() }}>Cancel</button>
              <button type="button" className="wk-btn" onClick={() => void start()}>
                <Camera size={15} /> Try again
              </button>
            </>
          ) : (
            <button type="button" className="wk-btn wk-ghost" onClick={() => { stopAll(); onClose() }}>
              Cancel
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/* ---------------- Locked Reset Request Dialog ---------------- */
function ResetRequestModal({
  kind,
  token,
  organizationId,
  onDone,
  onClose,
}: {
  kind: 'face' | 'passkey' | 'both'
  token: string
  organizationId: string
  onDone: () => void
  onClose: () => void
}) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (reason.trim().length < 5) {
      setErr('Explain briefly why you need a reset (e.g. new phone).')
      return
    }
    setBusy(true); setErr('')
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        credentials: 'omit',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId, action: 'requestBiometricReset', params: { kind, reason: reason.trim() } }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (!res.ok || !body.ok) throw new Error(body.error || 'Could not submit reset request.')
      onDone()
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not submit request.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bio-modal-backdrop" role="dialog" aria-modal="true" onClick={onClose}>
      <form className="bio-modal" onClick={e => e.stopPropagation()} onSubmit={e => void submit(e)}>
        <div className="bio-modal-head">
          <h3>Request {kind === 'face' ? 'face KYC' : kind === 'passkey' ? 'passkey' : 'biometric'} reset</h3>
          <button type="button" className="wk-icon-btn" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <p className="wk-hint" style={{ margin: 0 }}>
          Locked credentials can only be cleared by your organisation owner, admin, or HR manager.
        </p>
        <label className="wk-field">
          <span>Reason</span>
          <input
            required
            minLength={5}
            maxLength={500}
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder="e.g. Lost phone / switched device"
          />
        </label>
        {err && <p className="wk-msg wk-msg-bad" role="alert" style={{ margin: 0 }}>{err}</p>}
        <div className="bio-modal-actions">
          <button type="button" className="wk-btn wk-ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="wk-btn" disabled={busy}>{busy ? 'Sending…' : 'Send request'}</button>
        </div>
      </form>
    </div>
  )
}

/* ---------------- Device passkey panel (Locked — no self-remove!) ---------------- */
export function BiometricsPanel({
  token,
  organizationId,
  onUpdated,
}: {
  token: string
  organizationId: string
  onUpdated?: () => void
}) {
  const [supported, setSupported] = useState<boolean | null>(null)
  const [items, setItems] = useState<BiometricCredential[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [label, setLabel] = useState('')
  const [showReset, setShowReset] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [sup, creds] = await Promise.all([isPlatformBiometricSupported(), listBiometrics(token)])
      setSupported(sup)
      setItems(creds)
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not load passkey settings.' })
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
      setMsg({ ok: true, text: 'Device passkey enrolled and locked on this device.' })
      await load()
      onUpdated?.()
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

  return (
    <>
      {showReset && (
        <ResetRequestModal
          kind="passkey"
          token={token}
          organizationId={organizationId}
          onDone={() => setMsg({ ok: true, text: 'Reset request sent to your admin.' })}
          onClose={() => setShowReset(false)}
        />
      )}
      <section className="wk-card">
        <div className="wk-card-head">
          <h3>Device passkey</h3>
          {items.length > 0 && (
            <button type="button" className="wk-btn wk-ghost wk-small" disabled={busy} onClick={() => void onTest()}>
              <ShieldCheck size={15} /> Test verify
            </button>
          )}
        </div>

        <p className="wk-hint">
          When your phone asks to <b>create a passkey</b>, tap <b>Use screen lock</b> to link your fingerprint or Face ID. Once linked, it cannot be removed without admin approval.
        </p>

        {loading ? (
          <SkeletonRows rows={2} />
        ) : (
          <>
            {supported === false && (
              <p className="wk-msg wk-msg-warn">
                No passkey sensor in this browser
              </p>
            )}

            {items.length === 0 && (
              <div className="wk-form wk-inline" style={{ marginTop: 14 }}>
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
                  {busy ? <LoaderCircle size={16} className="spin" /> : <Fingerprint size={16} />} Link this device
                </button>
              </div>
            )}

            {msg && <p className={`wk-msg ${msg.ok ? 'wk-msg-ok' : 'wk-msg-bad'}`} role="status">{msg.text}</p>}

            {items.length > 0 && (
              <div className="wk-list-rows" style={{ marginTop: 14 }}>
                {items.map(item => (
                  <div className="wk-list-row" key={item.id}>
                    <div>
                      <b style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Lock size={13} /> {item.device_label}
                      </b>
                      <small style={{ display: 'block' }}>
                        Locked {new Date(item.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                        {item.last_used_at ? ` · Last used ${new Date(item.last_used_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}` : ''}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="wk-btn wk-ghost wk-small"
                      disabled={busy}
                      onClick={() => setShowReset(true)}
                    >
                      Request reset
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </section>
    </>
  )
}

/* ---------------- Locked Face KYC profile card (no raw photo preview, no self-delete!) ---------------- */
export function FaceProfileCard({
  token,
  organizationId,
  onUpdated,
}: {
  token: string
  organizationId: string
  onUpdated?: () => void
}) {
  const [profile, setProfile] = useState<{
    enrolled: boolean
    applicable?: boolean
    locked?: boolean
    has_descriptor?: boolean
    has_pending_reset?: boolean
    updated_at?: string
  } | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [consent, setConsent] = useState(false)
  const [showCamera, setShowCamera] = useState(false)
  const [showReset, setShowReset] = useState(false)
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
      const body = await res.json().catch(() => ({})) as { ok?: boolean; data?: typeof profile }
      if (res.ok && body.ok && body.data) setProfile(body.data)
    } catch { /* ignore */ } finally {
      setLoading(false)
    }
  }, [token, organizationId])

  useEffect(() => { void load() }, [load])

  const save = async (capture: FaceCaptureResult) => {
    setBusy(true); setMsg(null)
    try {
      const res = await fetch('/api/workspace', {
        method: 'POST',
        credentials: 'omit',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          organizationId,
          action: 'saveMyFacePhoto',
          params: {
            dataUrl: capture.dataUrl,
            sha256: capture.sha256,
            consent: true,
            descriptor: capture.descriptor ?? null,
          },
        }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (!res.ok || !body.ok) throw new Error(body.error || 'Could not save face KYC.')
      setMsg({ ok: true, text: 'Face KYC verified and permanently locked to your account.' })
      await load()
      onUpdated?.()
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : 'Could not save face KYC.' })
    } finally {
      setBusy(false)
    }
  }

  if (loading) return <section className="wk-card"><h3>Face KYC verification</h3><SkeletonRows rows={2} /></section>
  if (profile && profile.applicable === false) return null

  return (
    <>
      {showCamera && (
        <CameraFaceCapture
          mode="enroll"
          onCapture={capture => { setShowCamera(false); void save(capture) }}
          onClose={() => setShowCamera(false)}
        />
      )}
      {showReset && (
        <ResetRequestModal
          kind="face"
          token={token}
          organizationId={organizationId}
          onDone={() => { setMsg({ ok: true, text: 'Face reset request sent to your admin.' }); void load() }}
          onClose={() => setShowReset(false)}
        />
      )}
      <section className="wk-card">
        <div className="wk-card-head">
          <h3>Face KYC verification</h3>
          <span className={`wk-chip ${profile?.enrolled ? 'wk-ok' : 'wk-warn'}`}>
            {profile?.enrolled ? 'Verified & locked' : 'Required'}
          </span>
        </div>

        <div className="face-profile-row">
          <div className="face-avatar face-avatar-empty" aria-hidden="true" style={profile?.enrolled ? { background: '#ecfdf5', color: '#047857', borderColor: '#a7f3d0' } : undefined}>
            {profile?.enrolled ? <Lock size={22} /> : <Camera size={22} />}
          </div>
          <div style={{ display: 'grid', gap: 8, flex: 1, minWidth: 0 }}>
            {profile?.enrolled ? (
              <>
                <p className="wk-hint" style={{ margin: 0 }}>
                  Locked {profile.updated_at ? new Date(profile.updated_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''} · hidden for security. Used to verify your face at clock-in.
                </p>
                <div className="wk-btn-row">
                  {profile.has_pending_reset ? (
                    <span className="wk-chip wk-warn">Reset request pending</span>
                  ) : (
                    <button type="button" className="wk-btn wk-ghost wk-small" disabled={busy} onClick={() => setShowReset(true)}>
                      Request reset
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <p className="wk-hint" style={{ margin: 0 }}>
                  Complete a quick live check (blink, smile, or look up). Once verified, it is locked to your account.
                </p>
                <label className="bio-consent">
                  <input type="checkbox" checked={consent} disabled={busy} onChange={e => setConsent(e.target.checked)} />
                  <span>I consent to storing my encrypted face verification template for attendance</span>
                </label>
                <div className="wk-btn-row">
                  <button type="button" className="wk-btn wk-small" disabled={busy || !consent} onClick={() => setShowCamera(true)}>
                    <Camera size={14} /> Start face KYC
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
        {msg && <p className={`wk-msg ${msg.ok ? 'wk-msg-ok' : 'wk-msg-bad'}`} role="status">{msg.text}</p>}
      </section>
    </>
  )
}
