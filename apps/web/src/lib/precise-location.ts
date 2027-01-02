// Honest device positioning & provenance helpers used by Sites, Phone Capture, and Employee Clock-in.
//
// Architectural rules enforced here:
//   1. Separation of concerns:
//      - Device positioning (this module): samples browser Geolocation and reports honest uncertainty.
//      - Map rendering (SiteMapPicker / LocationCapture): displays coordinates, imagery, and geofence boundary.
//      - Reverse geocoding (reverseGeocodeLive): enriches human-readable address text ONLY; NEVER alters coordinates.
//      - Geofencing (Postgres app.site_presence / app.record_attendance_event): enforces boundary + uncertainty rules.
//   2. Honest uncertainty reporting:
//      - Multi-reading averaging reduces random scatter only; it CANNOT remove systematic Wi-Fi / multipath bias.
//      - Reported `accuracy` is `max(medianClusterSensorAccuracy, bestSensorAccuracy + clusterRmsSpread)` —
//        never artificially smaller than the sensor's own reported uncertainty, and never fabricated for manual/URL pins.

export type LocationSource =
  | 'device_gps'
  | 'phone_handoff'
  | 'google_maps_pin'
  | 'google_maps_query'
  | 'google_maps_viewport'
  | 'plus_code'
  | 'geocoded_search'
  | 'manual_pin'

export const LOCATION_SOURCE_LABEL: Record<LocationSource, string> = {
  device_gps: 'Device GPS reading',
  phone_handoff: 'Phone GPS handoff',
  google_maps_pin: 'Google Maps place pin',
  google_maps_query: 'Google Maps coordinate',
  google_maps_viewport: 'Google Maps camera view (@lat,lng)',
  plus_code: 'Plus Code grid cell',
  geocoded_search: 'Geocoded address/place',
  manual_pin: 'Manual map pin',
}

export function describeLocationProvenance(source: LocationSource, accuracyM?: number | null): string {
  if ((source === 'device_gps' || source === 'phone_handoff') && typeof accuracyM === 'number' && Number.isFinite(accuracyM)) {
    return `${LOCATION_SOURCE_LABEL[source]} (${formatAccuracy(accuracyM)} reported sensor uncertainty)`
  }
  if (source === 'google_maps_viewport') {
    return 'Google Maps camera center (@lat,lng) — may differ from the building pin; confirm visually'
  }
  if (source === 'google_maps_pin' || source === 'google_maps_query') {
    return `${LOCATION_SOURCE_LABEL[source]} (no GPS uncertainty value — confirm building visually)`
  }
  if (source === 'plus_code') {
    return 'Plus Code cell center (~14 m × 14 m area — confirm building visually)'
  }
  if (source === 'geocoded_search') {
    return 'Geocoded text match (approximate place centroid — confirm or move onto your building)'
  }
  return 'Manually positioned map pin (visual selection — not a GPS measurement)'
}

export type LocationReading = { lat: number; lng: number; accuracy: number; timestamp: number }

export type LocationProgress = {
  lat: number
  lng: number
  accuracy: number            // conservative uncertainty estimate in metres (never understated)
  bestSensorAccuracy: number  // smallest single-reading accuracy reported by OS
  spreadMeters: number        // RMS spatial spread across retained readings
  samples: number
  elapsedMs: number
  latestTimestamp: number     // epoch ms of newest retained OS reading
  coarseOnly: boolean         // best reading >= 150 m -> cell-tower / Approximate permission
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

export function isValidCoordinatePair(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
  )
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

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function summarize(readings: LocationReading[], startedAt: number): LocationFix | null {
  if (readings.length === 0) return null
  const best = Math.min(...readings.map(r => r.accuracy))
  const pool = best < 100 ? readings.filter(r => r.accuracy < 120) : readings
  let good = pool.filter(r => r.accuracy <= Math.max(best * 1.5, best + 6))
  const centre = weightedMean(good)
  good = good.filter(r => distanceMeters(r.lat, r.lng, centre.lat, centre.lng) <= Math.max(r.accuracy * 1.4, best * 1.8, 12))
  if (good.length === 0) good = [pool.reduce((a, b) => (a.accuracy <= b.accuracy ? a : b))]
  const mean = weightedMean(good)

  // Honest conservative uncertainty: combine median sensor uncertainty of the retained cluster
  // with observed RMS spatial scatter so we never report overly optimistic single-reading minimums.
  const sqDistSum = good.reduce((acc, r) => acc + distanceMeters(r.lat, r.lng, mean.lat, mean.lng) ** 2, 0)
  const rmsSpread = good.length > 1 ? Math.sqrt(sqDistSum / good.length) : 0
  const medianSensorAcc = median(good.map(r => r.accuracy))
  const conservativeAcc = Math.round(Math.max(medianSensorAcc, best + rmsSpread))
  const latestTimestamp = Math.max(...good.map(r => r.timestamp))

  return {
    lat: mean.lat,
    lng: mean.lng,
    accuracy: Math.max(1, conservativeAcc),
    bestSensorAccuracy: Math.round(best),
    spreadMeters: Math.round(rmsSpread * 10) / 10,
    samples: readings.length,
    goodSamples: good.length,
    elapsedMs: Date.now() - startedAt,
    latestTimestamp,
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
  const minMs = opts.minMs ?? 5000
  const maxMs = opts.maxMs ?? 20000
  const target = opts.targetAccuracy ?? 15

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
      } else if (elapsed >= minMs + 5000 && fix.accuracy <= 22 && fix.goodSamples >= 2) {
        finish()
      } else if (elapsed >= 8000 && fix.coarseOnly && readings.length <= 2) {
        finish()
      }
    }

    const recordReading = (pos: GeolocationPosition) => {
      if (done) return
      const now = Date.now()
      const ts = pos.timestamp && Number.isFinite(pos.timestamp) ? pos.timestamp : now
      if (ts < startedAt - 15_000) return
      const acc = pos.coords.accuracy
      if (!Number.isFinite(acc) || acc <= 0 || !isValidCoordinatePair(pos.coords.latitude, pos.coords.longitude)) return
      readings.push({
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: acc,
        timestamp: Math.min(ts, now),
      })
      if (readings.length > 200) readings.shift()
      maybeFinishEarly()
    }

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
    return 'Indoors, web browsers (especially Edge) often only receive cell-tower positioning (±500 m) rather than satellite GPS or Google’s Wi-Fi database. Do not save a ±500 m estimate — either place the pin visually on your workplace building or paste your building’s Google Maps place pin and confirm it on the map.'
  }
  if (p === 'ios') {
    return 'Indoors, mobile browsers often fall back to cell-tower positioning (±500 m) when satellite view is blocked or Precise Location is off. Either place the pin visually on your workplace building or paste your building’s Google Maps place pin and confirm it on the map.'
  }
  return 'Laptops & desktops have no GPS hardware, so browsers only estimate from ISP or Wi-Fi data. Place or confirm your workplace pin visually on the map before saving.'
}

export type LivePlaceLabel = {
  cleanAddress: string // enriches human-readable address label ONLY — never replaces coordinates
  streetHud: string
  nearHint?: string
}

export async function reverseGeocodeLive(lat: number, lng: number, signal?: AbortSignal): Promise<LivePlaceLabel | null> {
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
          return { cleanAddress: clean || hud, streetHud: hud || clean, nearHint }
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) return null
    void err
  }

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
