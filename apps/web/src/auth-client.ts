import { createAuthClient } from '@neon/auth'
import { SupabaseAuthAdapter } from '@neon/auth/vanilla/adapters'

const authUrl = import.meta.env.VITE_NEON_AUTH_URL?.trim()

export const authConfigurationReady = Boolean(authUrl)

export const authClient = authUrl
  ? createAuthClient(authUrl, { adapter: SupabaseAuthAdapter() })
  : null

// Native Better Auth client used for sign-up & email OTP verification.
// The Supabase adapter requires an immediate session on sign-up, which fails
// when email verification intentionally holds the session until confirmed.
export const registrationAuthClient = authUrl ? createAuthClient(authUrl) : null

export async function getAccessToken(): Promise<string | null> {
  if (!authClient) return null
  const result = await authClient.getSession()
  return result.data?.session?.access_token ?? null
}

export async function registerAccount(input: {
  name: string
  email: string
  password: string
  callbackURL?: string
}): Promise<{ ok: true; hasSession: boolean } | { ok: false; error: string }> {
  if (!registrationAuthClient || !authConfigurationReady) {
    return { ok: false, error: 'Account registration is not configured for this deployment.' }
  }
  const email = input.email.trim().toLowerCase()
  const name = input.name.trim()
  const result = await registrationAuthClient.signUp.email({
    email,
    password: input.password,
    name,
    ...(input.callbackURL ? { callbackURL: input.callbackURL } : {}),
  })
  if (result.error) {
    const detail = result.error.message || 'Could not create your account.'
    if (/already exists|already registered|user already/i.test(detail)) {
      return { ok: false, error: 'An account already exists for this email. Sign in or reset your password.' }
    }
    return { ok: false, error: detail }
  }
  const token = await getAccessToken()
  return { ok: true, hasSession: Boolean(token) }
}

export async function verifyEmailCode(
  email: string,
  otp: string,
): Promise<{ ok: true; hasSession: boolean } | { ok: false; error: string }> {
  if (!authUrl) return { ok: false, error: 'Authentication is not configured.' }
  const normalized = email.trim().toLowerCase()
  const code = otp.replace(/\D/g, '').slice(0, 8)
  if (code.length < 4) return { ok: false, error: 'Enter the 6-digit code from your email.' }

  try {
    const response = await fetch(`${authUrl.replace(/\/+$/, '')}/email-otp/verify-email`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: normalized, otp: code }),
    })
    const payload = await response.json().catch(() => ({})) as { message?: string; error?: string; code?: string }
    if (!response.ok) {
      return {
        ok: false,
        error: payload.message || payload.error || 'Invalid or expired code. Check your email or request a new code.',
      }
    }
    const token = await getAccessToken()
    return { ok: true, hasSession: Boolean(token) }
  } catch {
    if (authClient) {
      const res = await authClient.verifyOtp({ email: normalized, token: code, type: 'signup' })
      if (res.error) return { ok: false, error: res.error.message || 'Invalid or expired code.' }
      const token = await getAccessToken()
      return { ok: true, hasSession: Boolean(token) }
    }
    return { ok: false, error: 'Could not verify code. Please try again.' }
  }
}

export async function resendVerificationEmail(
  email: string,
  callbackURL?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!authUrl) return { ok: false, error: 'Verification service is not configured.' }
  const normalized = email.trim().toLowerCase()
  try {
    const response = await fetch(`${authUrl.replace(/\/+$/, '')}/email-otp/send-verification-otp`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: normalized, type: 'email-verification' }),
    })
    if (response.ok) return { ok: true }
  } catch {
    // Fall through to link-based resend
  }
  if (registrationAuthClient) {
    try {
      const client = registrationAuthClient as unknown as {
        sendVerificationEmail?: (args: { email: string; callbackURL?: string }) => Promise<{ error?: { message?: string } | null }>
      }
      if (typeof client.sendVerificationEmail === 'function') {
        const res = await client.sendVerificationEmail({
          email: normalized,
          ...(callbackURL ? { callbackURL } : {}),
        })
        if (!res?.error) return { ok: true }
      }
    } catch {
      // Fall through
    }
  }
  if (authClient) {
    const res = await authClient.resend({ type: 'signup', email: normalized })
    if (!res.error) return { ok: true }
    return { ok: false, error: res.error.message || 'Could not resend verification code.' }
  }
  return { ok: false, error: 'Could not resend verification code.' }
}

export async function requestPasswordReset(
  email: string,
  redirectTo: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!authClient) return { ok: false, error: 'Password reset is not configured.' }
  const res = await authClient.resetPasswordForEmail(email.trim().toLowerCase(), { redirectTo })
  if (res.error) return { ok: false, error: res.error.message || 'Could not send reset link.' }
  return { ok: true }
}
