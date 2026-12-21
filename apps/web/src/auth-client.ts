import { createAuthClient } from '@neon/auth'
import { SupabaseAuthAdapter } from '@neon/auth/vanilla/adapters'

const authUrl = import.meta.env.VITE_NEON_AUTH_URL?.trim()

export const authConfigurationReady = Boolean(authUrl)

export const authClient = authUrl
  ? createAuthClient(authUrl, { adapter: SupabaseAuthAdapter() })
  : null
