// Precise location engine used by the Sites picker and the phone capture page.
//
// Why this exists: a single navigator.geolocation reading is often a cached or Wi-Fi/cell estimate
// (50 m - 3 km off). Phones need several seconds of high-accuracy readings for the GPS chip to
// settle, and the best result comes from averaging the tightest cluster of readings with outliers removed.

export type LocationReading = { lat: number; lng: number; accuracy: number; at: number }

export type LocationProgress = {
  lat: number
  lng: number
  accuracy: number // best single-reading accuracy so far (metres)
  samples: number
  elapsedMs: number
  coarseOnly: boolean // every reading >= 500 m -> Approximate permission / no GPS chip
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
  let good = readings.filter(r => r.accuracy <= Math.max(best * 1.6, best + 8))
  const centre = weightedMean(good)
  good = good.filter(r => distanceMeters(r.lat, r.lng, centre.lat, centre.lng) <= Math.max(r.accuracy * 1.5, best * 2, 15))
  if (good.length === 0) good = [readings.reduce((a, b) => (a.accuracy <= b.accuracy ? a : b))]
  const mean = weightedMean(good)
  return {
    lat: mean.lat,
    lng: mean.lng,
    accuracy: Math.round(best),
    samples: readings.length,
    goodSamples: good.length,
    elapsedMs: Date.now() - startedAt,
    coarseOnly: readings.length >= 2 && readings.every(r => r.accuracy >= 500),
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
  const maxMs = opts.maxMs ?? 25000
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
      if (elapsed >= minMs && fix.accuracy <= target && (fix.goodSamples >= 2 || elapsed >= minMs + 4000)) {
        finish()
      }
    }

    const recordReading = (pos: GeolocationPosition) => {
      if (done) return
      // Ignore stale fixes older than 20s before capture started, while accepting stationary OS fused fixes.
      if (pos.timestamp && pos.timestamp < startedAt - 20_000) return
      const acc = pos.coords.accuracy
      if (!Number.isFinite(acc) || acc <= 0) return
      readings.push({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: acc, at: Date.now() })
      if (readings.length > 200) readings.shift()
      maybeFinishEarly()
    }

    // Fast warm-up probe so stationary devices show immediate feedback while GPS satellites lock on.
    navigator.geolocation.getCurrentPosition(
      recordReading,
      err => {
        if (done) return
        lastErr = err
        if (err.code === err.PERMISSION_DENIED) {
          cleanup()
          reject(new LocationError('denied', 'Location permission is blocked.'))
        }
      },
      { enableHighAccuracy: false, maximumAge: 15_000, timeout: 5000 },
    )

    watchId = navigator.geolocation.watchPosition(
      recordReading,
      err => {
        if (done) return
        lastErr = err
        if (err.code === err.PERMISSION_DENIED) {
          cleanup()
          reject(new LocationError('denied', 'Location permission is blocked.'))
        }
        // POSITION_UNAVAILABLE / TIMEOUT are often transient while GPS warms up: keep waiting until maxMs.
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
    return 'Your phone is only sharing Approximate location with this browser. Open Settings → Apps → (Chrome/Edge) → Permissions → Location → turn ON "Use precise location". Also turn on Settings → Location → Google Location Accuracy.'
  }
  if (p === 'ios') {
    return 'Your iPhone is only sharing Approximate location. Open Settings → Privacy & Security → Location Services → Safari Websites (or Chrome) → turn ON "Precise Location".'
  }
  return 'This computer has no GPS chip, so the browser can only estimate your position from your internet provider or Wi-Fi (often kilometres off). Use "Capture with phone" instead.'
}
