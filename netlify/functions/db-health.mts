import { neon } from '@neondatabase/serverless'

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'x-content-type-options': 'nosniff',
    },
  })

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'GET') {
    return json({ ok: false, error: 'Method not allowed' }, 405)
  }

  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    return json({ ok: false, error: 'Database connection is not configured' }, 503)
  }

  try {
    const sql = neon(connectionString)
    await sql`SELECT 1 AS connected`
    return json({ ok: true, database: 'connected' })
  } catch {
    // Do not return connection details, SQL errors, hostnames, usernames or credentials.
    return json({ ok: false, error: 'Database connection failed' }, 503)
  }
}
