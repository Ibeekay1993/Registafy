import { useEffect, useMemo, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { renderSVG } from 'uqr'
import { CheckCircle2, ClipboardPaste, Copy, Crosshair, ExternalLink, Layers, LoaderCircle, LocateFixed, MapPin, Search, Smartphone, Square, X } from 'lucide-react'
import {
  LocationError,
  capturePreciseLocation,
  formatAccuracy,
  isLikelyDesktop,
  preciseLocationHelp,
  reverseGeocodeLive,
  type LivePlaceLabel,
} from '../lib/precise-location'

type GeoResult = {
  display_name: string
  lat: string
  lon: string
}

// Viewport center only (pin stays hidden until user searches, pastes, clicks, or locks GPS).
const VIEW_LAT = 7.45
const VIEW_LNG = 3.95

const STREET_TILES = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'
const SATELLITE_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
const SAT_ROADS_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}'
const OSM_LABELS_TILES = 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager_only_labels/{z}/{x}/{y}{r}.png'

// Open Location Code (Google Plus Code) pure decoder — Apache 2.0 algorithm, $0/month, ~1 m accuracy.
const OLC_ALPHABET = '23456789CFGHJMPQRVWX'
const PLUS_CODE_RE = /\b([23456789CFGHJMPQRVWX]{2,8})\+([23456789CFGHJMPQRVWX]{2,5})\b/i

function decodePlusCode(rawCode: string, refLat: number, refLng: number): { lat: number; lng: number } | null {
  const m = rawCode.toUpperCase().match(PLUS_CODE_RE)
  if (!m) return null
  const before = m[1]
  const after = m[2]
  if (before.length < 2 || before.length > 8 || before.length % 2 !== 0) return null

  let full = `${before}+${after}`
  if (before.length < 8) {
    let lat = Math.min(Math.max(refLat, -90), 90) + 90
    let lng = refLng + 180
    while (lng < 0) lng += 360
    while (lng >= 360) lng -= 360
    let prefix = ''
    let res = 20
    for (let i = 0; i < 4; i++) {
      const dLat = Math.min(19, Math.floor(lat / res))
      const dLng = Math.min(19, Math.floor(lng / res))
      prefix += OLC_ALPHABET[dLat] + OLC_ALPHABET[dLng]
      lat -= dLat * res
      lng -= dLng * res
      res /= 20
    }
    full = prefix.slice(0, 8 - before.length) + full
  }

  const clean = full.replace('+', '').replace(/0/g, '')
  let lat = 0
  let lng = 0
  let res = 20
  const pairLen = Math.min(clean.length, 10)
  for (let i = 0; i < pairLen; i += 2) {
    const a = OLC_ALPHABET.indexOf(clean[i])
    const b = OLC_ALPHABET.indexOf(clean[i + 1])
    if (a < 0 || b < 0) return null
    lat += a * res
    lng += b * res
    res /= 20
  }
  let latRes = res * 20
  let lngRes = res * 20
  for (let i = 10; i < clean.length; i++) {
    const idx = OLC_ALPHABET.indexOf(clean[i])
    if (idx < 0) return null
    latRes /= 5
    lngRes /= 4
    lat += Math.floor(idx / 4) * latRes
    lng += (idx % 4) * lngRes
  }
  let outLat = lat - 90 + latRes / 2
  let outLng = lng - 180 + lngRes / 2

  if (before.length < 8) {
    const cellRes = Math.pow(20, 2 - before.length / 2)
    const half = cellRes / 2
    if (outLat - refLat > half) outLat -= cellRes
    else if (refLat - outLat > half) outLat += cellRes
    if (outLng - refLng > half) outLng -= cellRes
    else if (refLng - outLng > half) outLng += cellRes
  }
  return { lat: outLat, lng: outLng }
}

function timezoneToCountry(tz?: string): string {
  const effective = tz || (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : '') || 'Africa/Lagos'
  const map: Record<string, string> = {
    'Africa/Lagos': 'ng',
    'Africa/Accra': 'gh',
    'Africa/Nairobi': 'ke',
    'Africa/Johannesburg': 'za',
    'Europe/London': 'gb',
    'America/New_York': 'us',
  }
  return map[effective] || ''
}

const COUNTRY_BBOX: Record<string, string> = {
  ng: '2.66,4.27,14.68,13.89',
  gh: '-3.26,4.73,1.20,11.18',
  ke: '33.90,-4.72,41.91,5.03',
  za: '16.45,-34.84,32.89,-22.12',
}

type HandoffSession = { id: string; url: string; expiresAt: number; qr: string }

export function SiteMapPicker({
  token,
  organizationId,
  latitude,
  longitude,
  radius,
  address,
  timezone,
  onPick,
}: {
  token?: string
  organizationId?: string
  latitude: string
  longitude: string
  radius: number
  address?: string
  timezone?: string
  onPick: (next: { lat: number; lng: number; address?: string }) => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<L.Map | null>(null)
  const tileRef = useRef<L.TileLayer | null>(null)
  const roadsLayerRef = useRef<L.TileLayer | null>(null)
  const labelsLayerRef = useRef<L.TileLayer | null>(null)
  const markerRef = useRef<L.Marker | null>(null)
  const circleRef = useRef<L.Circle | null>(null)
  const accCircleRef = useRef<L.Circle | null>(null)
  const gpsAbortRef = useRef<AbortController | null>(null)
  const lastCapturedRef = useRef('')
  const lastGeoAtRef = useRef(0)
  const skipNextPanRef = useRef(false)
  const onPickRef = useRef(onPick)
  onPickRef.current = onPick

  const desktop = useMemo(() => isLikelyDesktop(), [])
  const countryCode = timezoneToCountry(timezone)

  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [geocoding, setGeocoding] = useState(false)
  const [locating, setLocating] = useState(false)
  const [satellite, setSatellite] = useState(true)
  const [aimMode, setAimMode] = useState(false)
  const [livePlace, setLivePlace] = useState<LivePlaceLabel | null>(null)
  const [lookingUpPlace, setLookingUpPlace] = useState(false)
  const [results, setResults] = useState<GeoResult[]>([])
  const hudTimerRef = useRef<number | null>(null)
  const hudAbortRef = useRef<AbortController | null>(null)

  const scheduleHudLookup = (lat: number, lng: number, immediate = false) => {
    if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current)
    hudAbortRef.current?.abort()
    setLookingUpPlace(true)
    hudTimerRef.current = window.setTimeout(async () => {
      const ctrl = new AbortController()
      hudAbortRef.current = ctrl
      const info = await reverseGeocodeLive(lat, lng, ctrl.signal)
      if (!ctrl.signal.aborted) {
        setLivePlace(info)
        setLookingUpPlace(false)
      }
    }, immediate ? 20 : 420)
  }
  const [searchError, setSearchError] = useState('')
  const [pinSource, setPinSource] = useState<{ tone: 'ok' | 'warn'; label: string } | null>(null)
  const [handoff, setHandoff] = useState<HandoffSession | null>(null)
  const [handoffState, setHandoffState] = useState<'idle' | 'creating' | 'waiting' | 'expired'>('idle')
  const [handoffReceived, setHandoffReceived] = useState(false)
  const [copiedHandoff, setCopiedHandoff] = useState(false)

  const parsedLat = Number(latitude)
  const parsedLng = Number(longitude)
  const hasCoords = latitude.trim() !== '' && longitude.trim() !== '' && Number.isFinite(parsedLat) && Number.isFinite(parsedLng)

  const stopWatch = () => {
    if (gpsAbortRef.current) {
      gpsAbortRef.current.abort()
      gpsAbortRef.current = null
    }
    setLocating(false)
  }

  const ensurePinAndCircle = (lat: number, lng: number) => {
    const map = mapRef.current
    if (!map) return
    if (!markerRef.current) {
      const pinIcon = L.divIcon({
        className: 'reg-pin-icon',
        html: '<span class="reg-pin-ring"></span><span class="reg-pin-dot"></span>',
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      })
      const pin = L.marker([lat, lng], { draggable: true, icon: pinIcon, zIndexOffset: 1000 }).addTo(map)
      pin.on('dragend', () => {
        const pos = pin.getLatLng()
        stopWatch()
        applyPin(pos.lat, pos.lng, { source: { tone: 'ok', label: 'Pin moved · drag anytime to adjust' } })
      })
      markerRef.current = pin
    } else {
      markerRef.current.setLatLng([lat, lng])
      markerRef.current.setZIndexOffset(1000)
    }
    if (!circleRef.current) {
      circleRef.current = L.circle([lat, lng], {
        radius: Math.max(25, radius || 100),
        color: '#2563eb',
        weight: 2,
        fillColor: '#2563eb',
        fillOpacity: 0.14,
      }).addTo(map)
    } else {
      circleRef.current.setLatLng([lat, lng])
      circleRef.current.setRadius(Math.max(25, radius || 100))
    }
  }

  const reverseGeocode = async (lat: number, lng: number, force = false) => {
    const now = Date.now()
    if (!force && now - lastGeoAtRef.current < 900) return
    lastGeoAtRef.current = now
    setGeocoding(true)
    try {
      const info = await reverseGeocodeLive(lat, lng)
      if (info) {
        setLivePlace(info)
        onPickRef.current({ lat, lng, address: info.cleanAddress })
      } else {
        onPickRef.current({ lat, lng, address: '' })
      }
    } finally {
      setGeocoding(false)
    }
  }

  const applyPin = (lat: number, lng: number, opts?: { address?: string; source?: { tone: 'ok' | 'warn'; label: string }; zoom?: number; skipReverse?: boolean }) => {
    if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
    const map = mapRef.current
    if (map) map.invalidateSize()
    ensurePinAndCircle(lat, lng)
    if (opts?.source) setPinSource(opts.source)
    skipNextPanRef.current = true
    // Always clear any stale address from a previous pin immediately before reverse-geocoding the new coordinate.
    onPickRef.current({ lat, lng, address: opts?.address ?? '' })
    if (map) {
      if (opts?.zoom) {
        map.setView([lat, lng], Math.max(map.getZoom(), opts.zoom), { animate: true })
      } else {
        map.panTo([lat, lng], { animate: true })
      }
    }
    if (!opts?.address && !opts?.skipReverse) void reverseGeocode(lat, lng, true)
  }

  const mountBaseLayers = (map: L.Map, isSat: boolean) => {
    if (tileRef.current) { tileRef.current.remove(); tileRef.current = null }
    if (roadsLayerRef.current) { roadsLayerRef.current.remove(); roadsLayerRef.current = null }
    if (labelsLayerRef.current) { labelsLayerRef.current.remove(); labelsLayerRef.current = null }

    if (isSat) {
      tileRef.current = L.tileLayer(SATELLITE_TILES, {
        attribution: '&copy; Esri &middot; &copy; OSM',
        maxNativeZoom: 18,
        maxZoom: 20,
      }).addTo(map)
      roadsLayerRef.current = L.tileLayer(SAT_ROADS_TILES, {
        maxNativeZoom: 18,
        maxZoom: 20,
        opacity: 0.55,
        pane: 'satLabelsPane',
      }).addTo(map)
      labelsLayerRef.current = L.tileLayer(OSM_LABELS_TILES, {
        subdomains: 'abcd',
        maxNativeZoom: 19,
        maxZoom: 20,
        opacity: 0.98,
        pane: 'satLabelsPane',
      }).addTo(map)
    } else {
      tileRef.current = L.tileLayer(STREET_TILES, {
        attribution: '&copy; OpenStreetMap',
        maxNativeZoom: 19,
        maxZoom: 20,
      }).addTo(map)
    }

    if (markerRef.current) markerRef.current.setZIndexOffset(1000)
    if (circleRef.current) circleRef.current.bringToFront()
  }

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return
    const el = containerRef.current
    const startLat = hasCoords ? parsedLat : VIEW_LAT
    const startLng = hasCoords ? parsedLng : VIEW_LNG
    const map = L.map(el, { scrollWheelZoom: true, maxZoom: 20 }).setView([startLat, startLng], hasCoords ? 18 : 12)
    const satLabelsPane = map.createPane('satLabelsPane')
    satLabelsPane.style.zIndex = '250'
    satLabelsPane.style.pointerEvents = 'none'

    mapRef.current = map
    mountBaseLayers(map, satellite)
    if (hasCoords) ensurePinAndCircle(parsedLat, parsedLng)

    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => map.invalidateSize())
      : null
    ro?.observe(el)

    map.on('click', (e: L.LeafletMouseEvent) => {
      stopWatch()
      applyPin(e.latlng.lat, e.latlng.lng, { source: { tone: 'ok', label: 'Manual pin · drag anytime to adjust' } })
    })

    map.on('moveend', () => {
      if (map.getZoom() >= 14) {
        const c = map.getCenter()
        scheduleHudLookup(c.lat, c.lng, false)
      }
    })

    return () => {
      ro?.disconnect()
      stopWatch()
      hudAbortRef.current?.abort()
      if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current)
      map.remove()
      mapRef.current = null
      tileRef.current = null
      roadsLayerRef.current = null
      labelsLayerRef.current = null
      markerRef.current = null
      circleRef.current = null
      accCircleRef.current = null
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    mountBaseLayers(map, satellite)
  }, [satellite])

  useEffect(() => {
    if (!hasCoords) return
    ensurePinAndCircle(parsedLat, parsedLng)
    if (skipNextPanRef.current) {
      skipNextPanRef.current = false
      return
    }
    mapRef.current?.panTo([parsedLat, parsedLng], { animate: true })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsedLat, parsedLng, radius, hasCoords])

  const parseCoordinatesOrMapsLink = (input: string): { lat: number; lng: number } | null => {
    const s = input.trim()
    let decoded = s
    try { decoded = decodeURIComponent(s) } catch { /* keep raw */ }
    const pin3d = decoded.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
    if (pin3d) return { lat: Number(pin3d[1]), lng: Number(pin3d[2]) }
    const atMatch = decoded.match(/(?:@|[?&](?:q|query|ll|center|destination|markers)=(?:loc:)?)(-?\d{1,2}\.\d+)[,\s+|]+(-?\d{1,3}\.\d+)/)
    if (atMatch) return { lat: Number(atMatch[1]), lng: Number(atMatch[2]) }
    const pathMatch = decoded.match(/\/maps\/(?:search|place)\/(-?\d{1,2}\.\d+)[,\s+|]+(-?\d{1,3}\.\d+)/)
    if (pathMatch) return { lat: Number(pathMatch[1]), lng: Number(pathMatch[2]) }
    const raw = decoded.match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/)
    if (raw) {
      const lat = Number(raw[1])
      const lng = Number(raw[2])
      if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) return { lat, lng }
    }
    return null
  }

  const extractMapsUrl = (input: string): string | null => {
    const m = input.match(/https:\/\/(?:maps\.app\.goo\.gl\/[^\s]+|goo\.gl\/maps\/[^\s]+|(?:www\.|maps\.)?google\.com(?:\.ng)?\/maps[^\s]*)/i)
    return m ? m[0].replace(/[),.;!]+$/, '') : null
  }

  const callWorkspace = async <T,>(action: string, params: Record<string, unknown>): Promise<T> => {
    if (!token || !organizationId) throw new Error('Sign in again to use this feature.')
    const res = await fetch('/api/workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ organizationId, action, params }),
    })
    const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; data?: T }
    if (!res.ok || !body.ok) throw new Error(body.error || 'Request failed.')
    return body.data as T
  }

  const resolveShortMapsLink = async (url: string): Promise<{ lat: number | null; lng: number | null; plusCode?: string | null } | null> => {
    if (!token || !organizationId) return null
    return callWorkspace<{ lat: number | null; lng: number | null; plusCode?: string | null }>('resolveMapLink', { url })
  }

  const geocodeText = async (text: string, signal?: AbortSignal): Promise<GeoResult[]> => {
    const cc = countryCode ? `&countrycodes=${countryCode}` : ''
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=6${cc}&q=${encodeURIComponent(text)}`, {
        headers: { 'Accept-Language': 'en' },
        signal,
      })
      if (res.ok) {
        const data = await res.json() as GeoResult[]
        if (Array.isArray(data) && data.length > 0) return data
      }
    } catch {
      if (signal?.aborted) return []
    }

    try {
      const center = mapRef.current?.getCenter()
      const bias = center ? `&lat=${center.lat.toFixed(4)}&lon=${center.lng.toFixed(4)}` : ''
      const bbox = countryCode && COUNTRY_BBOX[countryCode] ? `&bbox=${COUNTRY_BBOX[countryCode]}` : ''
      const res = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&limit=8&lang=en${bbox}${bias}`, { signal })
      if (res.ok) {
        const json = await res.json() as {
          features?: Array<{
            geometry?: { coordinates?: [number, number] }
            properties?: { name?: string; street?: string; district?: string; city?: string; county?: string; state?: string; country?: string; countrycode?: string }
          }>
        }
        // Strictly enforce country match when countryCode is known so Nigerian searches never show Canada or Nairobi.
        const feats = (json.features || []).filter(f =>
          !countryCode || (f.properties?.countrycode && f.properties.countrycode.toLowerCase() === countryCode),
        )
        return feats
          .filter(f => Array.isArray(f.geometry?.coordinates))
          .map(f => {
            const p = f.properties || {}
            const [lon, lat] = f.geometry!.coordinates!
            const label = [p.name, p.street, p.district || p.county, p.city, p.state].filter(Boolean).join(', ')
            return { display_name: label, lat: String(lat), lon: String(lon) }
          })
      }
    } catch { /* ignore */ }
    return []
  }

  // Live as-you-type autocomplete for Nigerian streets & areas (skips links/coords/Plus Codes).
  useEffect(() => {
    const q = query.trim()
    if (q.length < 3 || extractMapsUrl(q) || parseCoordinatesOrMapsLink(q) || PLUS_CODE_RE.test(q)) {
      return
    }
    const ctrl = new AbortController()
    const t = window.setTimeout(async () => {
      const hits = await geocodeText(q, ctrl.signal)
      if (!ctrl.signal.aborted && hits.length > 0) setResults(hits)
    }, 320)
    return () => {
      ctrl.abort()
      window.clearTimeout(t)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, countryCode])

  const pasteFromClipboard = async () => {
    setSearchError('')
    try {
      if (!navigator.clipboard?.readText) throw new Error('manual')
      const clip = (await navigator.clipboard.readText()).trim()
      if (!clip) {
        setSearchError('Your clipboard is empty. In Google Maps, right-click your building roof and click the coordinates (or tap Share → Copy on phone), then click Paste location.')
        return
      }
      setQuery(clip)
      await searchAddress(clip)
    } catch {
      setSearchError('Click inside the search box below and press Ctrl+V (or long-press → Paste) to paste what you copied from Google Maps.')
    }
  }

  const searchAddress = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? query).trim()
    if (q.length < 3) return
    setSearchError(''); setResults([])

    const parsed = parseCoordinatesOrMapsLink(q)
    if (parsed) {
      stopWatch()
      applyPin(parsed.lat, parsed.lng, {
        source: { tone: 'ok', label: 'Exact location pinned from Google Maps (~1 m accuracy).' },
        zoom: 19,
      })
      return
    }

    const mapsUrl = extractMapsUrl(q)
    if (mapsUrl) {
      stopWatch()
      setSearching(true)
      setPinSource({ tone: 'ok', label: 'Reading Google Maps share link…' })
      try {
        const resolved = await resolveShortMapsLink(mapsUrl)
        if (resolved && resolved.lat !== null && resolved.lng !== null) {
          applyPin(resolved.lat, resolved.lng, {
            source: { tone: 'ok', label: 'Pinned straight from Google Maps share link! Drag if needed.' },
            zoom: 19,
          })
          return
        }
        if (resolved?.plusCode) {
          const refLat = hasCoords ? parsedLat : mapRef.current?.getCenter().lat ?? VIEW_LAT
          const refLng = hasCoords ? parsedLng : mapRef.current?.getCenter().lng ?? VIEW_LNG
          const decoded = decodePlusCode(resolved.plusCode, refLat, refLng)
          if (decoded) {
            applyPin(decoded.lat, decoded.lng, {
              source: { tone: 'ok', label: `Pinned from Google Plus Code (${resolved.plusCode})!` },
              zoom: 19,
            })
            return
          }
        }
        setPinSource(null)
        setSearchError('Could not read coordinates from that link. Try copying the lat, lng or Plus Code from Google Maps.')
      } catch (err) {
        setPinSource(null)
        setSearchError(err instanceof Error ? err.message : 'Could not open that Google Maps link.')
      } finally {
        setSearching(false)
      }
      return
    }

    const plusMatch = q.match(PLUS_CODE_RE)
    if (plusMatch) {
      stopWatch()
      setSearching(true)
      try {
        const isShort = plusMatch[1].length < 8
        let refLat = hasCoords ? parsedLat : mapRef.current?.getCenter().lat ?? VIEW_LAT
        let refLng = hasCoords ? parsedLng : mapRef.current?.getCenter().lng ?? VIEW_LNG
        const locality = q.replace(PLUS_CODE_RE, '').replace(/^[\s,]+|[\s,]+$/g, '').replace(/\bnear\b/i, '').trim()
        if (isShort) {
          if (locality.length < 3) {
            setPinSource(null)
            setSearchError('Short Plus Codes need the area and city (e.g. XXXX+XXX, Area, City) to land on the right street — or paste the Google Maps Share link instead.')
            return
          }
          const hits = await geocodeText(locality)
          if (hits.length === 0) {
            setPinSource(null)
            setSearchError(`Could not find "${locality}" to anchor that short Plus Code. Paste the full Google Maps Share link (maps.app.goo.gl/…) for an exact pin.`)
            return
          }
          refLat = Number(hits[0].lat)
          refLng = Number(hits[0].lon)
        }
        const decoded = decodePlusCode(plusMatch[0], refLat, refLng)
        if (decoded) {
          applyPin(decoded.lat, decoded.lng, {
            ...(locality ? { address: locality.slice(0, 180) } : {}),
            source: { tone: 'ok', label: `Plus Code ${plusMatch[0].toUpperCase()} pinned — tap "Verify on Google Maps" below to double-check your roof.` },
            zoom: 19,
          })
          return
        }
      } finally {
        setSearching(false)
      }
    }

      setSearching(true)
    try {
      const data = await geocodeText(q)
      if (data.length === 0) {
        setSearchError('That landmark/school is not listed in OpenStreetMap yet. Click "1. Open Google Maps" below, find it there, copy your building’s coordinates or Share link, and click "2. Paste location".')
      } else {
        setResults(data)
      }
    } finally {
      setSearching(false)
    }
  }

  const drawAccuracyHalo = (lat: number, lng: number, acc: number, isGood: boolean) => {
    const map = mapRef.current
    if (!map) return
    if (accCircleRef.current) accCircleRef.current.remove()
    accCircleRef.current = L.circle([lat, lng], {
      radius: Math.min(Math.max(acc, 5), 5000),
      color: isGood ? '#2563eb' : '#d97706',
      weight: 1.5,
      dashArray: isGood ? undefined : '4 4',
      fillColor: isGood ? '#2563eb' : '#d97706',
      fillOpacity: isGood ? 0.1 : 0.07,
    }).addTo(map)
  }

  // ---------- Phone handoff (laptops have no GPS chip) ----------
  const startPhoneCapture = async () => {
    setSearchError('')
    setCopiedHandoff(false)
    setHandoffState('creating')
    try {
      const d = await callWorkspace<{ id: string; captureUrl: string; expiresAt: string | null }>('createLocationCapture', {})
      const svg = renderSVG(d.captureUrl, { ecc: 'M', border: 2, pixelSize: 6 })
      lastCapturedRef.current = ''
      setHandoff({
        id: d.id,
        url: d.captureUrl,
        expiresAt: d.expiresAt ? Date.parse(d.expiresAt) : Date.now() + 15 * 60_000,
        qr: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
      })
      setHandoffReceived(false)
      setHandoffState('waiting')
    } catch (err) {
      setHandoffState('idle')
      setSearchError(err instanceof Error ? err.message : 'Could not start phone capture.')
    }
  }

  useEffect(() => {
    if (!handoff || handoffState !== 'waiting') return
    let stopped = false
    let timer: number | null = null
    const tick = async () => {
      if (stopped) return
      if (Date.now() > handoff.expiresAt) { setHandoffState('expired'); return }
      try {
        const r = await callWorkspace<{ status: string; latitude?: number | string; longitude?: number | string; accuracy_m?: number | string; samples?: number; captured_at?: string }>(
          'getLocationCapture',
          { captureId: handoff.id },
        )
        if (stopped) return
        if (r?.status === 'captured' && r.captured_at && r.captured_at !== lastCapturedRef.current) {
          lastCapturedRef.current = r.captured_at
          const acc = Number(r.accuracy_m)
          applyPin(Number(r.latitude), Number(r.longitude), {
            zoom: 19,
            source: { tone: 'ok', label: `Received from your phone (GPS ${formatAccuracy(acc)}, ${r.samples ?? 1} readings). Confirm the pin is on your building, then save.` },
          })
          setHandoffReceived(true)
        } else if (r?.status === 'expired' || r?.status === 'not_found') {
          setHandoffState('expired')
          return
        }
      } catch { /* transient network error: keep polling */ }
      if (!stopped) timer = window.setTimeout(() => void tick(), 2500)
    }
    void tick()
    return () => { stopped = true; if (timer !== null) window.clearTimeout(timer) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoff, handoffState])

  const closeHandoff = () => {
    setHandoff(null)
    setHandoffState('idle')
    setHandoffReceived(false)
  }

  // ---------- Device GPS (precise engine: fresh readings, averaged, outliers removed) ----------
  const useDeviceGps = async () => {
    setSearchError('')
    setResults([])
    stopWatch()
    const ctrl = new AbortController()
    gpsAbortRef.current = ctrl
    setLocating(true)
    setPinSource({
      tone: 'ok',
      label: desktop ? 'Checking this computer’s location…' : 'Locking GPS… hold your phone still for a few seconds.',
    })
    try {
      const fix = await capturePreciseLocation({
        minMs: desktop ? 3000 : 7000,
        maxMs: desktop ? 10000 : 25000,
        targetAccuracy: desktop ? 40 : 12,
        signal: ctrl.signal,
        onProgress: p => {
          drawAccuracyHalo(p.lat, p.lng, p.accuracy, p.accuracy <= 80)
          const map = mapRef.current
          if (map) {
            map.invalidateSize()
            const z = p.accuracy <= 30 ? 19 : p.accuracy <= 100 ? 18 : p.accuracy <= 500 ? 16 : 13
            map.setView([p.lat, p.lng], z, { animate: true })
          }
          setPinSource({
            tone: p.accuracy <= 35 ? 'ok' : 'warn',
            label: `Locking GPS… ${formatAccuracy(p.accuracy)} · ${p.samples} reading${p.samples === 1 ? '' : 's'} · ${Math.round(p.elapsedMs / 1000)}s`,
          })
        },
      })

      if (fix.accuracy <= 80 && !fix.coarseOnly) {
        applyPin(fix.lat, fix.lng, {
          zoom: 19,
          source: fix.accuracy <= 20
            ? { tone: 'ok', label: `GPS locked ${formatAccuracy(fix.accuracy)} (averaged ${fix.goodSamples} readings). Drag the pin onto your exact roof if needed.` }
            : { tone: 'warn', label: `GPS ${formatAccuracy(fix.accuracy)} — confirm the pin is on your building and drag it if needed.` },
        })
        if (fix.accuracy > 20) drawAccuracyHalo(fix.lat, fix.lng, fix.accuracy, true)
      } else {
        drawAccuracyHalo(fix.lat, fix.lng, fix.accuracy, false)
        if (desktop) {
          setPinSource({
            tone: 'warn',
            label: `This computer reported ${formatAccuracy(fix.accuracy)} (ISP / Wi-Fi estimate, not real GPS), so no pin was set. Stay at your desk: click "1. Open Google Maps" → right-click your roof → click the coordinates → click "2. Paste location".`,
          })
        } else {
          setAimMode(true)
          setPinSource({
            tone: 'warn',
            label: fix.coarseOnly
              ? preciseLocationHelp()
              : `Indoor signal is wide (${formatAccuracy(fix.accuracy)}) — pin not saved yet. Slide the map under the center pin to your building, or tap "1. Open Google Maps" → Share → Copy → "2. Paste location".`,
          })
        }
      }
    } catch (err) {
      if (err instanceof LocationError && err.code === 'aborted') {
        setPinSource(null)
      } else if (err instanceof LocationError && err.code === 'denied') {
        setPinSource(null)
        setSearchError('Location is blocked for this site. Tap the lock icon next to the address bar → Location → Allow, then tap My GPS again.')
      } else {
        setPinSource(null)
        setSearchError(desktop
          ? 'This computer could not provide an exact GPS fix. Click "Capture with phone" to scan a QR code on your phone.'
          : 'Your phone returned no location. Turn on Location (and Google Location Accuracy on Android), then tap My GPS again.')
      }
    } finally {
      gpsAbortRef.current = null
      setLocating(false)
    }
  }

  const gmapsCenterLat = hasCoords ? parsedLat : mapRef.current?.getCenter().lat ?? VIEW_LAT
  const gmapsCenterLng = hasCoords ? parsedLng : mapRef.current?.getCenter().lng ?? VIEW_LNG
  const openGoogleMapsUrl = `https://www.google.com/maps/@${gmapsCenterLat.toFixed(5)},${gmapsCenterLng.toFixed(5)},16z/data=!3m1!1e3`

  return (
    <div className="map-picker">
      <div className="indoor-desk-bar">
        <div className="indoor-desk-copy">
          <b>Indoors at your desk? Pin your exact roof in 2 clicks (~1 m):</b>
          <small>
            {desktop
              ? '1) Open Google Maps Satellite → right-click your exact building → click the top coordinate numbers to copy. 2) Click Paste location.'
              : '1) Open Google Maps → tap your blue dot (or long-press your building) → Share → Copy. 2) Tap Paste location.'}
          </small>
        </div>
        <div className="wk-btn-row">
          <a className="wk-btn wk-small" style={{ textDecoration: 'none' }} href={openGoogleMapsUrl} target="_blank" rel="noreferrer">
            1. Open Google Maps <ExternalLink size={13} />
          </a>
          <button type="button" className="wk-btn wk-ghost wk-small" onClick={() => void pasteFromClipboard()}>
            <ClipboardPaste size={14} /> 2. Paste location
          </button>
        </div>
      </div>

      <div className="map-search-row">
        <div className="map-search-wrap">
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            onPaste={e => {
              const pasted = e.clipboardData.getData('text').trim()
              if (pasted && (extractMapsUrl(pasted) || parseCoordinatesOrMapsLink(pasted) || PLUS_CODE_RE.test(pasted))) {
                window.setTimeout(() => void searchAddress(pasted), 40)
              }
            }}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void searchAddress() } }}
            placeholder="Paste Google Maps link, Plus Code, or address"
            aria-label="Search address, Google Maps link, Plus Code, or coordinates"
          />
          {query && (
            <button type="button" className="map-clear-btn" aria-label="Clear search" onClick={() => { setQuery(''); setResults([]); setSearchError('') }}>
              <X size={14} />
            </button>
          )}
        </div>
        <button type="button" className="wk-btn wk-ghost" disabled={searching} onClick={() => void searchAddress()}>
          {searching ? <LoaderCircle size={15} className="spin" /> : <Search size={15} />} Search
        </button>
        {desktop && token && organizationId && (
          <button type="button" className="wk-btn" disabled={handoffState === 'creating'} onClick={() => void startPhoneCapture()}>
            {handoffState === 'creating' ? <LoaderCircle size={15} className="spin" /> : <Smartphone size={15} />} Capture with phone
          </button>
        )}
        {locating ? (
          <button type="button" className="wk-btn wk-ghost" onClick={stopWatch}>
            <Square size={13} /> Stop
          </button>
        ) : (
          <button type="button" className={`wk-btn ${desktop && token && organizationId ? 'wk-ghost' : ''}`} onClick={() => void useDeviceGps()}>
            <LocateFixed size={15} /> {desktop ? 'This computer' : 'My GPS'}
          </button>
        )}
        <button type="button" className="wk-btn wk-ghost" onClick={() => setSatellite(s => !s)} title="Toggle Street roads / Satellite view">
          <Layers size={15} /> {satellite ? 'Street' : 'Satellite'}
        </button>
        {aimMode ? (
          <button
            type="button"
            className="wk-btn"
            onClick={() => {
              const c = mapRef.current?.getCenter()
              setAimMode(false)
              if (c) applyPin(c.lat, c.lng, { source: { tone: 'ok', label: 'Pinned at crosshair center!' } })
            }}
          >
            <Crosshair size={15} /> Lock pin here
          </button>
        ) : (
          <button
            type="button"
            className="wk-btn wk-ghost"
            onClick={() => {
              stopWatch()
              setAimMode(true)
              setPinSource({ tone: 'ok', label: 'Slide & zoom the map so your house in front of the road sits under the center crosshair, then click Lock pin here.' })
            }}
          >
            <Crosshair size={15} /> Aim crosshair
          </button>
        )}
      </div>

      {handoff && handoffState !== 'idle' && (
        <div className="handoff-panel" role="region" aria-label="Capture location with your phone">
          <img className="handoff-qr" src={handoff.qr} width={164} height={164} alt="QR code that opens GPS capture on your phone" />
          <div className="handoff-body">
            <b>Scan with your phone inside the office</b>
            <ol>
              <li>Point your phone camera at this QR code (no login needed on the phone).</li>
              <li>Tap <b>Start GPS capture</b> and let it average your phone’s real GPS.</li>
              <li>Tap <b>Send to computer</b> — the pin lands right on this map automatically.</li>
            </ol>
            {handoffState === 'waiting' && (
              <p className={`handoff-status ${handoffReceived ? 'ok' : ''}`} role="status" aria-live="polite">
                {handoffReceived
                  ? <><CheckCircle2 size={14} /> Location received from phone! Verify below and click <b>Save site &amp; activate geofence</b>.</>
                  : <><LoaderCircle size={14} className="spin" /> Waiting for your phone… (expires {new Date(handoff.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})</>}
              </p>
            )}
            {handoffState === 'expired' && (
              <p className="handoff-status warn">
                This QR code expired.{' '}
                <button type="button" className="link-btn" onClick={() => void startPhoneCapture()}>Create a new QR code</button>
              </p>
            )}
            <div className="wk-btn-row">
              <button
                type="button"
                className="wk-btn wk-ghost wk-small"
                onClick={() => {
                  try { void navigator.clipboard.writeText(handoff.url); setCopiedHandoff(true) } catch { /* ignore */ }
                }}
              >
                <Copy size={13} /> {copiedHandoff ? 'Copied' : 'Copy phone link'}
              </button>
              <a
                className="wk-btn wk-ghost wk-small"
                style={{ textDecoration: 'none' }}
                href={`https://wa.me/?text=${encodeURIComponent(`Open this on your phone inside the office to capture our exact GPS location for Registafy: ${handoff.url}`)}`}
                target="_blank"
                rel="noreferrer"
              >
                Send via WhatsApp
              </a>
              <button type="button" className="wk-btn wk-ghost wk-small" onClick={closeHandoff}>
                <X size={13} /> Close
              </button>
            </div>
          </div>
        </div>
      )}

      {results.length > 0 && (
        <div className="map-results" role="listbox" aria-label="Address matches">
          {results.map(item => (
            <button
              key={`${item.lat},${item.lon}`}
              type="button"
              onClick={() => {
                stopWatch()
                const short = item.display_name.split(',').slice(0, 3).join(',').trim()
                applyPin(Number(item.lat), Number(item.lon), {
                  address: short.slice(0, 180),
                  source: { tone: 'ok', label: 'Location found · drag the blue dot onto your exact roof' },
                  zoom: 18,
                })
                setResults([])
                setQuery(short)
              }}
            >
              {item.display_name}
            </button>
          ))}
        </div>
      )}

      {searchError && <p className="wk-msg wk-msg-bad" role="alert" style={{ margin: 0 }}>{searchError}</p>}
      {pinSource && (
        <p className={`wk-msg ${pinSource.tone === 'ok' ? 'wk-msg-ok' : 'wk-msg-warn'}`} role="status" style={{ margin: 0 }}>
          {pinSource.label}
        </p>
      )}

      <div className="map-canvas-wrap">
        {(livePlace || lookingUpPlace) && (
          <div className="map-live-street" role="status" aria-live="polite">
            {lookingUpPlace ? <LoaderCircle size={13} className="spin" /> : <MapPin size={13} />}
            <div className="map-live-street-text">
              <b>{livePlace?.streetHud || 'Finding street name…'}</b>
              {livePlace?.nearHint && <small>{livePlace.nearHint}</small>}
            </div>
          </div>
        )}
        <div ref={containerRef} className="map-canvas" />
        {aimMode && (
          <div className="map-crosshair" aria-hidden="true">
            <span className="map-crosshair-pin" />
            <span className="map-crosshair-dot" />
          </div>
        )}
      </div>

      <div className="map-confirm-bar">
        {hasCoords ? (
          <>
            <CheckCircle2 size={16} />
            <div className="map-confirm-text">
              <b>{geocoding ? 'Finding area name…' : address || 'Exact location pinned'}</b>
              <small className="mono">{parsedLat.toFixed(6)}, {parsedLng.toFixed(6)} · {radius} m radius</small>
            </div>
            <a
              className="wk-btn wk-ghost wk-small map-verify-link"
              href={`https://www.google.com/maps/search/?api=1&query=${parsedLat.toFixed(6)},${parsedLng.toFixed(6)}`}
              target="_blank"
              rel="noreferrer"
            >
              Verify on Google Maps <ExternalLink size={12} />
            </a>
          </>
        ) : (
          <span className="wk-hint" style={{ margin: 0 }}>
            No pin set yet. Use <b>1. Open Google Maps → 2. Paste location</b> above (works 100% indoors on any laptop or phone), search your street, or use <b>Aim crosshair</b>.
          </span>
        )}
      </div>
    </div>
  )
}
