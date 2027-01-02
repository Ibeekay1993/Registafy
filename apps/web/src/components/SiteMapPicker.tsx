import { useEffect, useMemo, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { renderSVG } from 'uqr'
import { CheckCircle2, ClipboardPaste, Copy, Crosshair, ExternalLink, Layers, LoaderCircle, LocateFixed, MapPin, Search, Smartphone, Square, X } from 'lucide-react'
import {
  LOCATION_SOURCE_LABEL,
  LocationError,
  capturePreciseLocation,
  describeLocationProvenance,
  extractMapsUrl,
  formatAccuracy,
  isLikelyDesktop,
  isValidCoordinatePair,
  looksLikeUrlOrMapsLink,
  reverseGeocodeLive,
  type LivePlaceLabel,
  type LocationSource,
} from '../lib/precise-location'

type GeoResult = {
  display_name: string
  lat: string
  lon: string
}

const VIEW_LAT = 7.45
const VIEW_LNG = 3.95
const MAX_SITE_GPS_AUTO_PIN_M = 35 // Never auto-pin a workplace site from a > 35 m device GPS reading.

const STREET_TILES = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'
const SATELLITE_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
const SAT_ROADS_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}'
const OSM_LABELS_TILES = 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager_only_labels/{z}/{x}/{y}{r}.png'

// Open Location Code (Google Plus Code) pure decoder — Apache 2.0 algorithm (~14 m × 14 m standard 10-digit cell).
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
  return isValidCoordinatePair(outLat, outLng) ? { lat: outLat, lng: outLng } : null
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

export type PickedSiteLocation = {
  lat: number
  lng: number
  source: LocationSource
  accuracyM: number | null // non-null ONLY for device_gps / phone_handoff with real GPS reading
}

export function SiteMapPicker({
  token,
  organizationId,
  latitude,
  longitude,
  radius,
  address,
  locationSource,
  sourceAccuracyM,
  timezone,
  onPick,
  onAddressSuggestion,
}: {
  token?: string
  organizationId?: string
  latitude: string
  longitude: string
  radius: number
  address?: string
  locationSource: LocationSource
  sourceAccuracyM: number | null
  timezone?: string
  onPick: (next: PickedSiteLocation) => void
  onAddressSuggestion?: (suggestedAddress: string) => void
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
  const onAddressRef = useRef(onAddressSuggestion)
  onAddressRef.current = onAddressSuggestion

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
  const [pendingShortPlusCode, setPendingShortPlusCode] = useState<string | null>(null)
  const [searchError, setSearchError] = useState('')
  const [pinSource, setPinSource] = useState<{ tone: 'ok' | 'warn'; label: string } | null>(null)
  const [handoff, setHandoff] = useState<HandoffSession | null>(null)
  const [handoffState, setHandoffState] = useState<'idle' | 'creating' | 'waiting' | 'expired'>('idle')
  const [handoffReceived, setHandoffReceived] = useState(false)
  const [copiedHandoff, setCopiedHandoff] = useState(false)

  const hudTimerRef = useRef<number | null>(null)
  const hudAbortRef = useRef<AbortController | null>(null)

  const parsedLat = Number(latitude)
  const parsedLng = Number(longitude)
  const hasCoords = latitude.trim() !== '' && longitude.trim() !== '' && isValidCoordinatePair(parsedLat, parsedLng)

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
        applyPin(pos.lat, pos.lng, {
          source: 'manual_pin',
          accuracyM: null,
          banner: { tone: 'ok', label: 'Manual pin · confirm building' },
        })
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

  // Strictly decoupled reverse geocoder: enriches human-readable address text ONLY; NEVER touches coordinates!
  const enrichAddressOnly = async (lat: number, lng: number, force = false) => {
    const now = Date.now()
    if (!force && now - lastGeoAtRef.current < 900) return
    lastGeoAtRef.current = now
    setGeocoding(true)
    try {
      const info = await reverseGeocodeLive(lat, lng)
      if (info) {
        setLivePlace(info)
        onAddressRef.current?.(info.cleanAddress)
      }
    } finally {
      setGeocoding(false)
    }
  }

  const applyPin = (
    lat: number,
    lng: number,
    opts: {
      source: LocationSource
      accuracyM: number | null
      explicitAddress?: string
      banner?: { tone: 'ok' | 'warn'; label: string }
      zoom?: number
    },
  ) => {
    if (!isValidCoordinatePair(lat, lng)) {
      setSearchError('Invalid coordinates: latitude must be between -90 and 90, longitude between -180 and 180 (non-zero).')
      return
    }
    if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
    const map = mapRef.current
    if (map) map.invalidateSize()
    ensurePinAndCircle(lat, lng)
    if (opts.banner) setPinSource(opts.banner)
    skipNextPanRef.current = true

    // 1. Save exact selected coordinates + provenance ONLY.
    onPickRef.current({
      lat,
      lng,
      source: opts.source,
      accuracyM: opts.source === 'device_gps' || opts.source === 'phone_handoff' ? opts.accuracyM : null,
    })

    if (map) {
      if (opts.zoom) {
        map.setView([lat, lng], Math.max(map.getZoom(), opts.zoom), { animate: true })
      } else {
        map.panTo([lat, lng], { animate: true })
      }
    }

    // 2. Separately suggest human-readable address text (never alters lat/lng).
    if (opts.explicitAddress) {
      onAddressRef.current?.(opts.explicitAddress)
    } else {
      void enrichAddressOnly(lat, lng, true)
    }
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
      applyPin(e.latlng.lat, e.latlng.lng, {
        source: 'manual_pin',
        accuracyM: null,
        banner: { tone: 'ok', label: 'Manual pin · confirm building' },
      })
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

  const parseCoordinatesOrMapsLink = (input: string): { lat: number; lng: number; source: LocationSource } | null => {
    const s = input.trim()
    let decoded = s
    try { decoded = decodeURIComponent(s) } catch { /* keep raw */ }
    // 1. Exact Google Maps place/building pin (!3dLAT!4dLNG)
    const pin3d = decoded.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
    if (pin3d) {
      const lat = Number(pin3d[1]), lng = Number(pin3d[2])
      if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_pin' }
    }
    // 2. Explicit query / markers / destination parameter
    const qp = decoded.match(/[?&](?:q|query|ll|center|destination|markers)=(?:loc:)?(-?\d{1,2}\.\d+)[,\s+|]+(-?\d{1,3}\.\d+)/)
    if (qp) {
      const lat = Number(qp[1]), lng = Number(qp[2])
      if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_query' }
    }
    const pathMatch = decoded.match(/\/maps\/(?:search|place)\/(-?\d{1,2}\.\d+)[,\s+|]+(-?\d{1,3}\.\d+)/)
    if (pathMatch) {
      const lat = Number(pathMatch[1]), lng = Number(pathMatch[2])
      if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_query' }
    }
    // 3. Map camera center (@lat,lng) — warn explicitly that this is camera position, not necessarily a pin!
    const at = decoded.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/)
    if (at) {
      const lat = Number(at[1]), lng = Number(at[2])
      if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_viewport' }
    }
    // 4. Plain decimal coordinate pair
    const raw = decoded.match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/)
    if (raw) {
      const lat = Number(raw[1]), lng = Number(raw[2])
      if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_query' }
    }
    return null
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

  const resolveShortMapsLink = async (url: string): Promise<{
    lat: number | null
    lng: number | null
    coordKind?: 'pin' | 'query' | 'viewport' | null
    plusCode?: string | null
  } | null> => {
    if (!token || !organizationId) return null
    return callWorkspace('resolveMapLink', { url })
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
            properties?: { name?: string; street?: string; district?: string; city?: string; county?: string; state?: string; countrycode?: string }
          }>
        }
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

  useEffect(() => {
    const q = query.trim()
    if (q.length < 3 || looksLikeUrlOrMapsLink(q) || extractMapsUrl(q) || parseCoordinatesOrMapsLink(q) || PLUS_CODE_RE.test(q)) {
      setResults([])
      return
    }
    const ctrl = new AbortController()
    const t = window.setTimeout(async () => {
      const hits = await geocodeText(q, ctrl.signal)
      if (!ctrl.signal.aborted && hits.length > 0) {
        setPendingShortPlusCode(null)
        setResults(hits)
      }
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
        setSearchError('Clipboard empty. Copy coordinates or a link first')
        return
      }
      setQuery(clip)
      await searchAddress(clip)
    } catch {
      setSearchError('Paste into the box below (Ctrl+V or long-press)')
    }
  }

  const searchAddress = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? query).trim()
    if (q.length < 3) return
    setSearchError(''); setResults([]); setPendingShortPlusCode(null)

    // 1. Pasted coordinates or full Google Maps URL (distinguishes !3d/!4d pin vs @lat,lng camera viewport)
    const parsed = parseCoordinatesOrMapsLink(q)
    if (parsed) {
      stopWatch()
      applyPin(parsed.lat, parsed.lng, {
        source: parsed.source,
        accuracyM: null,
        banner: parsed.source === 'google_maps_viewport'
          ? { tone: 'warn', label: 'Camera center (@lat,lng) · confirm building' }
          : { tone: 'ok', label: `${LOCATION_SOURCE_LABEL[parsed.source]} · confirm building` },
        zoom: 19,
      })
      return
    }

    // 2. Short Google Maps share link (maps.app.goo.gl / goo.gl/maps)
    const mapsUrl = extractMapsUrl(q)
    if (mapsUrl) {
      stopWatch()
      setSearching(true)
      setPinSource({ tone: 'ok', label: 'Resolving link…' })
      try {
        const resolved = await resolveShortMapsLink(mapsUrl)
        if (resolved && resolved.lat !== null && resolved.lng !== null && isValidCoordinatePair(resolved.lat, resolved.lng)) {
          const kind = resolved.coordKind
          const src: LocationSource = kind === 'pin' ? 'google_maps_pin' : kind === 'query' ? 'google_maps_query' : 'google_maps_viewport'
          applyPin(resolved.lat, resolved.lng, {
            source: src,
            accuracyM: null,
            banner: src === 'google_maps_viewport'
              ? { tone: 'warn', label: 'Camera center (@lat,lng) · confirm building' }
              : { tone: 'ok', label: `${LOCATION_SOURCE_LABEL[src]} · confirm building` },
            zoom: 19,
          })
          return
        }
        if (resolved?.plusCode && resolved.plusCode.split('+')[0].length === 8) {
          const decoded = decodePlusCode(resolved.plusCode, VIEW_LAT, VIEW_LNG)
          if (decoded) {
            applyPin(decoded.lat, decoded.lng, {
              source: 'plus_code',
              accuracyM: null,
              banner: { tone: 'ok', label: `Plus Code ${resolved.plusCode} · confirm building` },
              zoom: 19,
            })
            return
          }
        }
        setPinSource(null)
        setSearchError('No pin in that link. Copy lat, lng from Google Maps')
      } catch (err) {
        setPinSource(null)
        setSearchError(err instanceof Error ? err.message : 'Could not open Google Maps link')
      } finally {
        setSearching(false)
      }
      return
    }

    // 3. Google Plus Code: full 8-char codes decode directly; short codes REQUIRE explicit locality selection!
    const plusMatch = q.match(PLUS_CODE_RE)
    if (plusMatch) {
      stopWatch()
      const isShort = plusMatch[1].length < 8
      if (!isShort) {
        const decoded = decodePlusCode(plusMatch[0], VIEW_LAT, VIEW_LNG)
        if (decoded) {
          applyPin(decoded.lat, decoded.lng, {
            source: 'plus_code',
            accuracyM: null,
            banner: { tone: 'ok', label: `Plus Code ${plusMatch[0].toUpperCase()} · confirm building` },
            zoom: 19,
          })
          return
        }
      } else {
        const locality = q.replace(PLUS_CODE_RE, '').replace(/^[\s,]+|[\s,]+$/g, '').replace(/\bnear\b/i, '').trim()
        if (locality.length < 3) {
          setPinSource(null)
          setSearchError('Add a city after short Plus Codes (e.g. XXXX+XXX, Ibadan)')
          return
        }
        setSearching(true)
        try {
          const hits = await geocodeText(locality)
          if (hits.length === 0) {
            setPinSource(null)
            setSearchError(`Could not find "${locality}". Paste lat, lng instead`)
            return
          }
          setPendingShortPlusCode(plusMatch[0].toUpperCase())
          setResults(hits)
          setPinSource({
            tone: 'warn',
            label: `Pick the area for ${plusMatch[0].toUpperCase()}`,
          })
          return
        } finally {
          setSearching(false)
        }
      }
    }

    // Never send raw URLs / unsupported links to Nominatim or Photon text geocoding.
    if (looksLikeUrlOrMapsLink(q)) {
      setPinSource(null)
      setSearchError('Use a Google Maps link (maps.app.goo.gl or google.com/maps), or copy lat, lng')
      return
    }

    // 4. Textual address / landmark search (admin must explicitly pick a result and confirm on the building)
    setSearching(true)
    try {
      const data = await geocodeText(q)
      if (data.length === 0) {
        setSearchError('Not found. Use Open Google Maps → Paste')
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

  // ---------- Phone handoff ----------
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
        const r = await callWorkspace<{
          status: string
          latitude?: number | string
          longitude?: number | string
          accuracy_m?: number | string | null
          location_source?: string
          samples?: number
          captured_at?: string
        }>('getLocationCapture', { captureId: handoff.id })
        if (stopped) return
        if (r?.status === 'captured' && r.captured_at && r.captured_at !== lastCapturedRef.current) {
          lastCapturedRef.current = r.captured_at
          const rawSrc = r.location_source
          const mappedSrc: LocationSource = rawSrc === 'device_gps'
            ? 'phone_handoff'
            : rawSrc === 'google_maps_pin' || rawSrc === 'google_maps_query' || rawSrc === 'google_maps_viewport' || rawSrc === 'plus_code' || rawSrc === 'geocoded_search'
              ? rawSrc
              : 'manual_pin'
          const accNum = mappedSrc === 'phone_handoff' && r.accuracy_m != null && Number.isFinite(Number(r.accuracy_m))
            ? Number(r.accuracy_m)
            : null
          applyPin(Number(r.latitude), Number(r.longitude), {
            source: mappedSrc,
            accuracyM: accNum,
            zoom: 19,
            banner: {
              tone: mappedSrc === 'google_maps_viewport' ? 'warn' : 'ok',
              label: mappedSrc === 'phone_handoff' && accNum != null
                ? `Phone GPS · ${formatAccuracy(accNum)}`
                : `${LOCATION_SOURCE_LABEL[mappedSrc]} from phone`,
            },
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

  // ---------- Honest Device GPS (strictly rejects > 35 m for automatic site pinning) ----------
  const useDeviceGps = async () => {
    setSearchError('')
    setResults([])
    setPendingShortPlusCode(null)
    stopWatch()
    const ctrl = new AbortController()
    gpsAbortRef.current = ctrl
    setLocating(true)
    setPinSource({
      tone: 'ok',
      label: 'Checking GPS…',
    })
    try {
      const fix = await capturePreciseLocation({
        minMs: desktop ? 3000 : 6000,
        maxMs: desktop ? 10000 : 22000,
        targetAccuracy: 15,
        signal: ctrl.signal,
        onProgress: p => {
          drawAccuracyHalo(p.lat, p.lng, p.accuracy, p.accuracy <= MAX_SITE_GPS_AUTO_PIN_M)
          const map = mapRef.current
          if (map) {
            map.invalidateSize()
            const z = p.accuracy <= 35 ? 19 : p.accuracy <= 100 ? 18 : p.accuracy <= 500 ? 16 : 13
            map.setView([p.lat, p.lng], z, { animate: true })
          }
          setPinSource({
            tone: p.accuracy <= MAX_SITE_GPS_AUTO_PIN_M ? 'ok' : 'warn',
            label: `GPS ${formatAccuracy(p.accuracy)} · ${p.samples} samples`,
          })
        },
      })

      if (fix.accuracy <= MAX_SITE_GPS_AUTO_PIN_M && !fix.coarseOnly) {
        applyPin(fix.lat, fix.lng, {
          source: 'device_gps',
          accuracyM: fix.accuracy,
          zoom: 19,
          banner: fix.accuracy <= 20
            ? { tone: 'ok', label: `Device GPS · ${formatAccuracy(fix.accuracy)}` }
            : { tone: 'warn', label: `Device GPS · ${formatAccuracy(fix.accuracy)} · confirm building` },
        })
        drawAccuracyHalo(fix.lat, fix.lng, fix.accuracy, true)
      } else {
        drawAccuracyHalo(fix.lat, fix.lng, fix.accuracy, false)
        if (desktop) {
          setPinSource({
            tone: 'warn',
            label: `Rejected ${formatAccuracy(fix.accuracy)} estimate · use Paste or Aim`,
          })
        } else {
          setAimMode(true)
          setPinSource({
            tone: 'warn',
            label: `Rejected ${formatAccuracy(fix.accuracy)} · aim pin or paste link`,
          })
        }
      }
    } catch (err) {
      if (err instanceof LocationError && err.code === 'aborted') {
        setPinSource(null)
      } else if (err instanceof LocationError && err.code === 'denied') {
        setPinSource(null)
        setSearchError('Location blocked. Allow in browser settings')
      } else {
        setPinSource(null)
        setSearchError('No GPS fix. Aim pin or paste from Google Maps')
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
        <div className="wk-btn-row" style={{ flexWrap: 'wrap' }}>
          <a className="wk-btn wk-small" style={{ textDecoration: 'none' }} href={openGoogleMapsUrl} target="_blank" rel="noreferrer">
            Google Maps <ExternalLink size={13} />
          </a>
          <button type="button" className="wk-btn wk-ghost wk-small" onClick={() => void pasteFromClipboard()}>
            <ClipboardPaste size={14} /> Paste pin
          </button>
          {desktop && token && organizationId && (
            <button type="button" className="wk-btn wk-ghost wk-small" disabled={handoffState === 'creating'} onClick={() => void startPhoneCapture()}>
              {handoffState === 'creating' ? <LoaderCircle size={14} className="spin" /> : <Smartphone size={14} />} Phone QR
            </button>
          )}
          {locating ? (
            <button type="button" className="wk-btn wk-ghost wk-small" onClick={stopWatch}>
              <Square size={12} /> Stop
            </button>
          ) : (
            <button type="button" className="wk-btn wk-ghost wk-small" onClick={() => void useDeviceGps()}>
              <LocateFixed size={14} /> GPS
            </button>
          )}
        </div>
        <div className="wk-btn-row">
          <button type="button" className="wk-btn wk-ghost wk-small" onClick={() => setSatellite(s => !s)} title="Toggle map layer">
            <Layers size={14} /> {satellite ? 'Street' : 'Satellite'}
          </button>
          {aimMode ? (
            <button
              type="button"
              className="wk-btn wk-small"
              onClick={() => {
                const c = mapRef.current?.getCenter()
                setAimMode(false)
                if (c) {
                  applyPin(c.lat, c.lng, {
                    source: 'manual_pin',
                    accuracyM: null,
                    banner: { tone: 'ok', label: 'Manual pin set' },
                  })
                }
              }}
            >
              <Crosshair size={14} /> Lock pin
            </button>
          ) : (
            <button
              type="button"
              className="wk-btn wk-ghost wk-small"
              onClick={() => {
                stopWatch()
                setAimMode(true)
                setPinSource({ tone: 'ok', label: 'Center building, then tap Lock pin' })
              }}
            >
              <Crosshair size={14} /> Aim
            </button>
          )}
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
            placeholder="Street, Plus Code, link, or lat, lng"
            aria-label="Search street, Plus Code, link, or coordinates"
          />
          {query && (
            <button
              type="button"
              className="map-clear-btn"
              aria-label="Clear search"
              onClick={() => { setQuery(''); setResults([]); setPendingShortPlusCode(null); setSearchError('') }}
            >
              <X size={14} />
            </button>
          )}
        </div>
        <button type="button" className="wk-btn wk-ghost" disabled={searching} onClick={() => void searchAddress()}>
          {searching ? <LoaderCircle size={15} className="spin" /> : <Search size={15} />} Find
        </button>
      </div>

      {handoff && handoffState !== 'idle' && (
        <div className="handoff-panel" role="region" aria-label="Phone QR handoff">
          <img className="handoff-qr" src={handoff.qr} width={144} height={144} alt="Phone location QR code" />
          <div className="handoff-body">
            <b>Scan with phone</b>
            <ol>
              <li>Open link on phone</li>
              <li>Pin building or run GPS</li>
              <li>Tap <b>Send to computer</b></li>
            </ol>
            {handoffState === 'waiting' && (
              <p className={`handoff-status ${handoffReceived ? 'ok' : ''}`} role="status" aria-live="polite">
                {handoffReceived
                  ? <><CheckCircle2 size={14} /> Received</>
                  : <><LoaderCircle size={14} className="spin" /> Waiting · expires {new Date(handoff.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</>}
              </p>
            )}
            {handoffState === 'expired' && (
              <p className="handoff-status warn">
                Expired · <button type="button" className="link-btn" onClick={() => void startPhoneCapture()}>New QR</button>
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
                <Copy size={13} /> {copiedHandoff ? 'Copied' : 'Copy link'}
              </button>
              <a
                className="wk-btn wk-ghost wk-small"
                style={{ textDecoration: 'none' }}
                href={`https://wa.me/?text=${encodeURIComponent(`Set office location: ${handoff.url}`)}`}
                target="_blank"
                rel="noreferrer"
              >
                WhatsApp
              </a>
              <button type="button" className="wk-btn wk-ghost wk-small" onClick={closeHandoff}>
                <X size={13} /> Close
              </button>
            </div>
          </div>
        </div>
      )}

      {results.length > 0 && (
        <div className="map-results" role="listbox" aria-label={pendingShortPlusCode ? 'Select area' : 'Address matches'}>
          {results.map(item => (
            <button
              key={`${item.lat},${item.lon}`}
              type="button"
              onClick={() => {
                stopWatch()
                const short = item.display_name.split(',').slice(0, 3).join(',').trim()
                if (pendingShortPlusCode) {
                  const decoded = decodePlusCode(pendingShortPlusCode, Number(item.lat), Number(item.lon))
                  setPendingShortPlusCode(null)
                  setResults([])
                  if (decoded) {
                    applyPin(decoded.lat, decoded.lng, {
                      source: 'plus_code',
                      accuracyM: null,
                      explicitAddress: short.slice(0, 180),
                      banner: { tone: 'warn', label: `${pendingShortPlusCode} · ${short}` },
                      zoom: 19,
                    })
                  }
                  return
                }
                applyPin(Number(item.lat), Number(item.lon), {
                  source: 'geocoded_search',
                  accuracyM: null,
                  explicitAddress: short.slice(0, 180),
                  banner: { tone: 'warn', label: 'Area match · adjust pin to building' },
                  zoom: 18,
                })
                setResults([])
                setQuery(short)
              }}
            >
              {pendingShortPlusCode ? `${pendingShortPlusCode} near ${item.display_name}` : item.display_name}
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
              <b>{livePlace?.streetHud || 'Locating street…'}</b>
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
              <b>{geocoding ? 'Finding street…' : address || 'Pin selected'}</b>
              <small className="mono">
                {parsedLat.toFixed(6)}, {parsedLng.toFixed(6)} · {describeLocationProvenance(locationSource, sourceAccuracyM)}
              </small>
            </div>
            <a
              className="wk-btn wk-ghost wk-small map-verify-link"
              href={`https://www.google.com/maps/search/?api=1&query=${parsedLat.toFixed(6)},${parsedLng.toFixed(6)}`}
              target="_blank"
              rel="noreferrer"
            >
              Google Maps <ExternalLink size={12} />
            </a>
          </>
        ) : (
          <span className="wk-hint" style={{ margin: 0 }}>No pin selected</span>
        )}
      </div>
    </div>
  )
}
