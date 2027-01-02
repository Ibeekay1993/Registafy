// Precise location engine used by the Sites picker and the phone capture page.
//
// IMPORTANT: Never call getCurrentPosition({ enableHighAccuracy: false }) here — that injects a
// ±300 m – ±2 km cell-tower / Wi-Fi estimate (far from the user's actual road/house) into the buffer!
// Instead, we request ONLY hardware high-accuracy readings (enableHighAccuracy: true, maximumAge: 0),
// discard coarse readings once real GPS (< 100 m) locks on, remove spatial outliers, and return the
// accuracy-weighted mean (1 / accuracy²) of the tightest cluster.
//
// Also detects Android 12+ / iOS 14+ "Approximate location" browser permission immediately: when the
// OS fuzzes location to ~300 m – 2 km, Android often emits just ONE reading (~500 m) and stops.

export type LocationReading = { lat: number; lng: number; accuracy: number; at: number }

export type LocationProgress = {
  lat: number
  lng: number
  accuracy: number // best single-reading accuracy so far (metres)
  samples: number
  elapsedMs: number
  coarseOnly: boolean // best reading >= 150 m -> Approximate permission or no GPS fix yet
}

export type LocationFix = LocationProgress & { goodSamples: number }

export type LocationErrorCode = 'unsupported' | 'denied' | 'unavailable' | 'aborted' | 'insecure'

export class LocationError extends Error {
  code: LocationErrorCode
  constructor(code: LocationErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

const R = 6371000
export function distanceMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180
  const dLat = toRad(bLat - aLat)
  const dLng = toRad(bLng - aLng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function isLikelyDesktop(): boolean {
  if (typeof window === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return false
  return !window.matchMedia?.('(pointer: coarse)').matches
}

export function platformHint(): 'android' | 'ios' | 'desktop' {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  if (/Android/i.test(ua)) return 'android'
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios'
  return 'desktop'
}

function weightedMean(rs: LocationReading[]): { lat: number; lng: number } {
  let wSum = 0
  let lat = 0
  let lng = 0
  for (const r of rs) {
    const w = 1 / Math.max(1, r.accuracy) ** 2
    wSum += w
    lat += r.lat * w
    lng += r.lng * w
  }
  return { lat: lat / wSum, lng: lng / wSum }
}

function summarize(readings: LocationReading[], startedAt: number): LocationFix | null {
  if (readings.length === 0) return null
  const best = Math.min(...readings.map(r => r.accuracy))
  // As soon as any real GPS reading (< 100 m) arrives, completely exclude coarse >= 150 m readings.
  const pool = best < 100 ? readings.filter(r => r.accuracy < 120) : readings
  let good = pool.filter(r => r.accuracy <= Math.max(best * 1.5, best + 6))
  const centre = weightedMean(good)
  good = good.filter(r => distanceMeters(r.lat, r.lng, centre.lat, centre.lng) <= Math.max(r.accuracy * 1.4, best * 1.8, 12))
  if (good.length === 0) good = [pool.reduce((a, b) => (a.accuracy <= b.accuracy ? a : b))]
  const mean = weightedMean(good)
  return {
    lat: mean.lat,
    lng: mean.lng,
    accuracy: Math.round(best),
    samples: readings.length,
    goodSamples: good.length,
    elapsedMs: Date.now() - startedAt,
    // Even a SINGLE >= 150 m reading (like Android's ±500 m Approximate mode) is flagged as coarse!
    coarseOnly: best >= 150,
  }
}

export function capturePreciseLocation(opts: {
  onProgress?: (p: LocationProgress) => void
  minMs?: number
  maxMs?: number
  targetAccuracy?: number
  signal?: AbortSignal
} = {}): Promise<LocationFix> {
  const minMs = opts.minMs ?? 6000
  const maxMs = opts.maxMs ?? 24000
  const target = opts.targetAccuracy ?? 12

  return new Promise((resolve, reject) => {
    if (typeof window !== 'undefined' && !window.isSecureContext) {
      reject(new LocationError('insecure', 'Location only works on a secure (https) page.'))
      return
    }
    if (!navigator.geolocation) {
      reject(new LocationError('unsupported', 'This browser does not support location.'))
      return
    }

    const startedAt = Date.now()
    const readings: LocationReading[] = []
    let watchId: number | null = null
    let done = false
    let lastErr: GeolocationPositionError | null = null

    const cleanup = () => {
      done = true
      if (watchId !== null) navigator.geolocation.clearWatch(watchId)
      window.clearTimeout(hardStop)
      window.clearInterval(ticker)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const finish = () => {
      if (done) return
      const fix = summarize(readings, startedAt)
      cleanup()
      if (fix) resolve(fix)
      else if (lastErr?.code === 1) reject(new LocationError('denied', 'Location permission is blocked.'))
      else reject(new LocationError('unavailable', 'No location reading was received from this device.'))
    }
    const onAbort = () => {
      if (done) return
      cleanup()
      reject(new LocationError('aborted', 'Stopped.'))
    }
    opts.signal?.addEventListener('abort', onAbort)

    const maybeFinishEarly = () => {
      const fix = summarize(readings, startedAt)
      if (!fix) return
      opts.onProgress?.(fix)
      const elapsed = Date.now() - startedAt
      if (elapsed >= minMs && fix.accuracy <= target && (fix.goodSamples >= 2 || elapsed >= minMs + 3500)) {
        finish()
      } else if (elapsed >= minMs + 5000 && fix.accuracy <= 20 && fix.goodSamples >= 2) {
        finish()
      } else if (elapsed >= 8000 && fix.coarseOnly && readings.length <= 2) {
        // Android/iOS "Approximate Location" mode emits 1-2 ~500 m readings and never improves.
        // Finish promptly at 8s so we can show the user the exact "Turn on Precise Location" fix or crosshair!
        finish()
      }
    }

    const recordReading = (pos: GeolocationPosition) => {
      if (done) return
      if (pos.timestamp && pos.timestamp < startedAt - 15_000) return
      const acc = pos.coords.accuracy
      if (!Number.isFinite(acc) || acc <= 0) return
      readings.push({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: acc, at: Date.now() })
      if (readings.length > 200) readings.shift()
      maybeFinishEarly()
    }

    // Pure high-accuracy hardware GPS stream ONLY — never pollute with enableHighAccuracy: false.
    watchId = navigator.geolocation.watchPosition(
      recordReading,
      err => {
        if (done) return
        lastErr = err
        if (err.code === err.PERMISSION_DENIED) {
          cleanup()
          reject(new LocationError('denied', 'Location permission is blocked.'))
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: maxMs },
    )

    const ticker = window.setInterval(() => {
      if (done) return
      const fix = summarize(readings, startedAt)
      if (fix) maybeFinishEarly()
    }, 1000)
    const hardStop = window.setTimeout(finish, maxMs)
  })
}

export function formatAccuracy(m: number): string {
  if (!Number.isFinite(m)) return '—'
  return m >= 1000 ? `±${(m / 1000).toFixed(1)} km` : `±${Math.round(m)} m`
}

export function preciseLocationHelp(): string {
  const p = platformHint()
  if (p === 'android') {
    return 'Indoors, web browsers (especially Edge) often only see the nearest cell tower (±500 m), unlike the Google Maps app which uses Google’s indoor Wi-Fi database. Stay indoors: tap "Open Google Maps" below → tap your blue dot → Share → Copy → tap "Paste location" here (or turn on Wi-Fi + Precise location in Chrome).'
  }
  if (p === 'ios') {
    return 'Indoors, mobile browsers often fall back to cell towers (±500 m) when Precise Location or Wi-Fi is off. Stay indoors: tap "Open Google Maps" below → tap your blue dot → Share → Copy → tap "Paste location" here.'
  }
  return 'Laptops & desktops have no GPS chip, so browsers only estimate from your internet provider or Wi-Fi. Stay at your desk: click "Open Google Maps" → right-click your building roof → click the coordinates to copy → click "Paste location".'
}

export type LivePlaceLabel = {
  cleanAddress: string // clean street/area for saving into the Site address field (no random shops/mosques)
  streetHud: string    // primary street/neighbourhood text shown live while dragging
  nearHint?: string    // optional nearby landmark hint so users recognize Nigerian junctions/schools while dragging
}

export async function reverseGeocodeLive(lat: number, lng: number, signal?: AbortSignal): Promise<LivePlaceLabel | null> {
  // 1. Fast Photon reverse lookup (~150 ms, rich OSM street + LGA + landmark data in Nigeria)
  try {
    const res = await fetch(`https://photon.komoot.io/reverse?lon=${lng.toFixed(6)}&lat=${lat.toFixed(6)}&lang=en`, { signal })
    if (res.ok) {
      const data = await res.json() as {
        features?: Array<{
          geometry?: { coordinates?: [number, number] }
          properties?: {
            name?: string
            street?: string
            district?: string
            locality?: string
            city?: string
            county?: string
            state?: string
            osm_key?: string
          }
        }>
      }
      const f = data.features?.[0]
      if (f?.properties) {
        const p = f.properties
        const area = p.district || p.locality || p.county || p.city || ''
        const state = p.state || ''
        const streetPart = p.street || ''
        const clean = [streetPart, area, state].filter(Boolean).join(', ').slice(0, 180)
        const hud = [streetPart || area, streetPart && area ? area : state].filter(Boolean).join(', ')
        let nearHint: string | undefined
        if (p.name && p.name !== streetPart && p.name !== area) {
          const coords = f.geometry?.coordinates
          const dist = coords ? distanceMeters(lat, lng, coords[1], coords[0]) : 0
          if (dist <= 120) nearHint = `near ${p.name}`
        }
        if (hud || clean) {
          return {
            cleanAddress: clean || hud,
            streetHud: hud || clean,
            nearHint,
          }
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) return null
    void err
  }

  // 2. Nominatim fallback
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}`,
      { headers: { 'Accept-Language': 'en' }, signal },
    )
    if (!res.ok) return null
    const data = await res.json() as { name?: string; display_name?: string; address?: Record<string, string> }
    const a = data.address || {}
    const road = a.road || a.pedestrian || a.residential || ''
    const sub = a.neighbourhood || a.suburb || a.quarter || a.village || ''
    const city = a.city || a.town || a.county || a.state_district || ''
    const state = a.state || ''
    const clean = [road, sub || city, state].filter(Boolean).join(', ') || (data.display_name || '').split(',').slice(0, 3).join(',').trim()
    const hud = [road || sub || city, road ? (sub || city) : state].filter(Boolean).join(', ') || clean
    const nearHint = data.name && data.name !== road && data.name !== sub ? `near ${data.name}` : undefined
    return clean ? { cleanAddress: clean.slice(0, 180), streetHud: hud.slice(0, 120), nearHint } : null
  } catch {
    return null
  }
}
