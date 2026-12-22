import { createAuthClient } from '@neon/auth'
import { SupabaseAuthAdapter } from '@neon/auth/vanilla/adapters'

const authUrl = import.meta.env.VITE_NEON_AUTH_URL?.trim()

export const authConfigurationReady = Boolean(authUrl)

export const authClient = authUrl
  ? createAuthClient(authUrl, { adapter: SupabaseAuthAdapter() })
  : null

// Use Neon Auth's native Better Auth API for registration. The Supabase adapter's
// signUp implementation requires an immediate session, which is incompatible with
// email-verification flows that intentionally withhold sessions until verification.
export const registrationAuthClient = authUrl ? createAuthClient(authUrl) : null
