// Evidence verification boundary.
// External face match + liveness (PAD) and Play Integrity / App Attest MUST be verified
// server-side. Until a vetted PAD/face provider (D-009) is configured, the default verifier
// reports face/integrity honestly as unverified (fail closed). Platform biometric passkeys
// (WebAuthn fingerprint / Face ID / Windows Hello) are verified separately in /api/biometrics.

export type Evidence = {
  faceOk: boolean
  livenessOk: boolean
  integrityOk: boolean
  secondFactor: 'qr' | 'nfc' | null
  faceProvider: 'none' | 'web_capture_only' | 'external_pad' | 'dev_override'
}

export interface EvidenceVerifier {
  verify(input: {
    organizationId: string
    deviceId: string | null
    faceCaptureSha256: string | null
    tokens: Record<string, unknown>
  }): Promise<Evidence>
}

export const failClosedVerifier: EvidenceVerifier = {
  async verify(input) {
    return {
      faceOk: false,
      livenessOk: false,
      integrityOk: false,
      secondFactor: null,
      faceProvider: input.faceCaptureSha256 ? 'web_capture_only' : 'none',
    }
  },
}

// DEVELOPMENT ONLY. Treats checks as passed for non-production testing.
const devVerifier: EvidenceVerifier = {
  async verify() {
    return {
      faceOk: true,
      livenessOk: true,
      integrityOk: true,
      secondFactor: null,
      faceProvider: 'dev_override',
    }
  },
}

export function getVerifier(): EvidenceVerifier {
  if (process.env.REGISTAFY_DEV_EVIDENCE === 'true' && process.env.CONTEXT !== 'production') {
    return devVerifier
  }
  return failClosedVerifier
}
