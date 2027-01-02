// Shared SSRF-safe Google Maps short/full link coordinate extractor.
// Strictly allow-lists HTTPS Google Maps hosts on the initial URL and every redirect hop.
// Distinguishes exact place/pin markers (!3d/!4d) from query coordinates (?q=) and map-camera viewports (@lat,lng).

export type MapsCoordKind = 'pin' | 'query' | 'viewport'

const ALLOWED_EXACT_HOSTS = new Set([
  'maps.app.goo.gl',
])

const ALLOWED_GOOGLE_DOMAIN_RE = /^(?:(?:www|maps)\.)?google\.(?:com|com\.ng|co\.uk|co\.za|com\.gh|co\.ke|com\.eg|fr|de|es|it|ca|com\.au)$/

export function isAllowedMapsHost(host: string, pathname: string): boolean {
  const h = host.toLowerCase()
  if (ALLOWED_EXACT_HOSTS.has(h)) return true
  if (h === 'goo.gl' || h === 'g.co') return pathname.startsWith('/maps')
  if (ALLOWED_GOOGLE_DOMAIN_RE.test(h)) {
    if (h.startsWith('maps.')) return true
    return pathname.startsWith('/maps') || pathname === '/maps'
  }
  return false
}

export function parseMapsUrlCoords(u: string): { lat: number; lng: number; coordKind: MapsCoordKind } | null {
  let decoded = u
  try { decoded = decodeURIComponent(u) } catch { /* keep raw */ }
  const ok = (lat: number, lng: number) =>
    Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
    !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)

  // 1. Exact place/building pin (!3dLAT!4dLNG)
  const pin3d = decoded.match(/!3d(-?\d{1,2}\.\d{3,})!4d(-?\d{1,3}\.\d{3,})/)
  if (pin3d) {
    const lat = Number(pin3d[1]), lng = Number(pin3d[2])
    if (ok(lat, lng)) return { lat, lng, coordKind: 'pin' }
  }
  // 2. Explicit query / search / markers parameter
  const qp = decoded.match(/[?&](?:q|query|ll|center|destination|markers)=(?:loc:|color:[a-z]+\|)?(-?\d{1,2}\.\d{3,})[,\s+|]+(-?\d{1,3}\.\d{3,})/)
  if (qp) {
    const lat = Number(qp[1]), lng = Number(qp[2])
    if (ok(lat, lng)) return { lat, lng, coordKind: 'query' }
  }
  // 3. /maps/search/lat,lng or /maps/place/lat,lng
  const pathCoord = decoded.match(/\/maps\/(?:search|place)\/(-?\d{1,2}\.\d{3,})[,\s+|]+(-?\d{1,3}\.\d{3,})/)
  if (pathCoord) {
    const lat = Number(pathCoord[1]), lng = Number(pathCoord[2])
    if (ok(lat, lng)) return { lat, lng, coordKind: 'query' }
  }
  // 4. Map camera viewport center (@lat,lng) — may differ from the intended building pin!
  const at = decoded.match(/@(-?\d{1,2}\.\d{3,}),(-?\d{1,3}\.\d{3,})/)
  if (at) {
    const lat = Number(at[1]), lng = Number(at[2])
    if (ok(lat, lng)) return { lat, lng, coordKind: 'viewport' }
  }
  return null
}

function extractPlusCode(u: string): string | null {
  let decoded = u
  try { decoded = decodeURIComponent(u) } catch { /* keep raw */ }
  const m = decoded.match(/\b([23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,5})\b/i)
  return m ? m[1].toUpperCase() : null
}

export async function resolveGoogleMapsLink(rawUrl: string): Promise<
  | { ok: true; status: 200; data: { lat: number | null; lng: number | null; coordKind: MapsCoordKind | null; url: string; plusCode: string | null } }
  | { ok: false; status: number; error: string }
> {
  const raw = rawUrl.trim()
  if (raw.length < 10 || raw.length > 2048) {
    return { ok: false, status: 400, error: 'Paste a valid Google Maps link.' }
  }
  let current: URL
  try { current = new URL(raw) } catch { return { ok: false, status: 400, error: 'Invalid link format.' } }
  if (current.protocol !== 'https:' || current.username || current.password || current.port || !isAllowedMapsHost(current.hostname, current.pathname)) {
    return { ok: false, status: 400, error: 'Only Google Maps links (maps.app.goo.gl or google.com/maps) are supported.' }
  }

  const quick = parseMapsUrlCoords(current.href)
  if (quick) {
    return { ok: true, status: 200, data: { ...quick, url: current.href, plusCode: extractPlusCode(current.href) } }
  }

  try {
    let hops = 0
    while (hops < 5) {
      hops += 1
      const res = await fetch(current.href, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; Registafy/1.0)',
          'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(6000),
      })
      const loc = res.headers.get('location')
      if (loc && res.status >= 300 && res.status < 400) {
        const next = new URL(loc, current.href)
        if (next.protocol !== 'https:' || next.username || next.password || next.port || !isAllowedMapsHost(next.hostname, next.pathname)) {
          return { ok: false, status: 400, error: 'That link redirected outside Google Maps.' }
        }
        const found = parseMapsUrlCoords(next.href)
        if (found) {
          return { ok: true, status: 200, data: { ...found, url: next.href, plusCode: extractPlusCode(next.href) } }
        }
        current = next
        continue
      }

      const reader = res.body?.getReader()
      let html = ''
      if (reader) {
        const decoder = new TextDecoder()
        while (html.length < 180_000) {
          const { value, done } = await reader.read()
          if (done) break
          html += decoder.decode(value, { stream: true })
        }
        await reader.cancel().catch(() => undefined)
      }
      const htmlPin = html.match(/!3d(-?\d{1,2}\.\d{3,})!4d(-?\d{1,3}\.\d{3,})/)
      const ogCenter = htmlPin
        || html.match(/center=(-?\d{1,2}\.\d{3,})(?:%2C|,)(-?\d{1,3}\.\d{3,})/)
        || html.match(/\[null,null,(-?\d{1,2}\.\d{4,}),(-?\d{1,3}\.\d{4,})\]/)
      if (ogCenter) {
        const lat = Number(ogCenter[1]), lng = Number(ogCenter[2])
        if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)) {
          return {
            ok: true,
            status: 200,
            data: {
              lat,
              lng,
              coordKind: htmlPin ? 'pin' : 'viewport',
              url: current.href,
              plusCode: extractPlusCode(current.href) || extractPlusCode(html),
            },
          }
        }
      }
      const code = extractPlusCode(current.href) || extractPlusCode(html)
      if (code) {
        return { ok: true, status: 200, data: { lat: null, lng: null, coordKind: null, url: current.href, plusCode: code } }
      }
      break
    }
    return { ok: false, status: 422, error: 'Could not find coordinates inside that Google Maps link. Try copying the Plus Code or lat, lng.' }
  } catch {
    return { ok: false, status: 502, error: 'Could not open that Google Maps link right now. Please try again.' }
  }
}
