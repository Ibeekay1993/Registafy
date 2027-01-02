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
  formatAccuracy,
  isLikelyDesktop,
  isValidCoordinatePair,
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
          banner: { tone: 'ok', label: 'Pin moved manually (visual selection — not a GPS reading).' },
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
        banner: { tone: 'ok', label: 'Manual pin placed (visual selection — confirm on your building before saving).' },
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
    if (q.length < 3 || extractMapsUrl(q) || parseCoordinatesOrMapsLink(q) || PLUS_CODE_RE.test(q)) {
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
        setSearchError('Your clipboard is empty. Copy your building’s coordinates or Share link in Google Maps first, then click Paste location.')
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
    setSearchError(''); setResults([]); setPendingShortPlusCode(null)

    // 1. Pasted coordinates or full Google Maps URL (distinguishes !3d/!4d pin vs @lat,lng camera viewport)
    const parsed = parseCoordinatesOrMapsLink(q)
    if (parsed) {
      stopWatch()
      applyPin(parsed.lat, parsed.lng, {
        source: parsed.source,
        accuracyM: null,
        banner: parsed.source === 'google_maps_viewport'
          ? { tone: 'warn', label: 'Google Maps camera center (@lat,lng) — may differ from your building pin. Confirm or move the pin onto your building.' }
          : { tone: 'ok', label: `${LOCATION_SOURCE_LABEL[parsed.source]} applied (no GPS measurement — verify building position on the map).` },
        zoom: 19,
      })
      return
    }

    // 2. Short Google Maps share link (maps.app.goo.gl / goo.gl/maps)
    const mapsUrl = extractMapsUrl(q)
    if (mapsUrl) {
      stopWatch()
      setSearching(true)
      setPinSource({ tone: 'ok', label: 'Resolving Google Maps link…' })
      try {
        const resolved = await resolveShortMapsLink(mapsUrl)
        if (resolved && resolved.lat !== null && resolved.lng !== null && isValidCoordinatePair(resolved.lat, resolved.lng)) {
          const kind = resolved.coordKind
          const src: LocationSource = kind === 'pin' ? 'google_maps_pin' : kind === 'query' ? 'google_maps_query' : 'google_maps_viewport'
          applyPin(resolved.lat, resolved.lng, {
            source: src,
            accuracyM: null,
            banner: src === 'google_maps_viewport'
              ? { tone: 'warn', label: 'Resolved to a Google Maps camera view (@lat,lng) — confirm the pin sits on your actual building before saving.' }
              : { tone: 'ok', label: `${LOCATION_SOURCE_LABEL[src]} resolved — verify building position on the map before saving.` },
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
              banner: { tone: 'ok', label: `Full Plus Code (${resolved.plusCode}) cell center — verify building position before saving.` },
              zoom: 19,
            })
            return
          }
        }
        setPinSource(null)
        setSearchError('Could not extract a verified pin from that link. Copy the decimal coordinates (lat, lng) directly from Google Maps.')
      } catch (err) {
        setPinSource(null)
        setSearchError(err instanceof Error ? err.message : 'Could not open that Google Maps link.')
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
            banner: { tone: 'ok', label: `Full Plus Code ${plusMatch[0].toUpperCase()} cell center (~14 m × 14 m) — confirm building position.` },
            zoom: 19,
          })
          return
        }
      } else {
        const locality = q.replace(PLUS_CODE_RE, '').replace(/^[\s,]+|[\s,]+$/g, '').replace(/\bnear\b/i, '').trim()
        if (locality.length < 3) {
          setPinSource(null)
          setSearchError('Short Plus Codes require a city/locality name (e.g. XXXX+XXX, City) so you can select the exact reference area.')
          return
        }
        setSearching(true)
        try {
          const hits = await geocodeText(locality)
          if (hits.length === 0) {
            setPinSource(null)
            setSearchError(`Could not find "${locality}" to anchor short Plus Code ${plusMatch[0].toUpperCase()}. Paste decimal lat, lng coordinates instead.`)
            return
          }
          // Do NOT silently trust hits[0]! Ask the administrator to explicitly pick the locality anchor.
          setPendingShortPlusCode(plusMatch[0].toUpperCase())
          setResults(hits)
          setPinSource({
            tone: 'warn',
            label: `Select the matching locality below to anchor short Plus Code ${plusMatch[0].toUpperCase()}, then verify the building on the map.`,
          })
          return
        } finally {
          setSearching(false)
        }
      }
    }

    // 4. Textual address / landmark search (admin must explicitly pick a result and confirm on the building)
    setSearching(true)
    try {
      const data = await geocodeText(q)
      if (data.length === 0) {
        setSearchError('No matching street or place in OpenStreetMap. Use "1. Open Google Maps" above to copy your building’s coordinates, then click "2. Paste location".')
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
                ? `Received phone GPS reading (${formatAccuracy(accNum)} uncertainty, ${r.samples ?? 1} readings). Verify on your building below.`
                : `Received from phone (${LOCATION_SOURCE_LABEL[mappedSrc]} — not a GPS reading). Verify on your building below.`,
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
      label: desktop ? 'Sampling browser geolocation…' : 'Sampling device GPS… hold still for a few seconds.',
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
            label: `Sampling geolocation… ${formatAccuracy(p.accuracy)} uncertainty · ${p.samples} reading${p.samples === 1 ? '' : 's'}`,
          })
        },
      })

      if (fix.accuracy <= MAX_SITE_GPS_AUTO_PIN_M && !fix.coarseOnly) {
        applyPin(fix.lat, fix.lng, {
          source: 'device_gps',
          accuracyM: fix.accuracy,
          zoom: 19,
          banner: fix.accuracy <= 20
            ? { tone: 'ok', label: `Device GPS reading (${formatAccuracy(fix.accuracy)} reported uncertainty across ${fix.goodSamples} readings). Confirm building visually before saving.` }
            : { tone: 'warn', label: `Moderate device GPS uncertainty (${formatAccuracy(fix.accuracy)}). Verify the pin sits on your actual building before saving.` },
        })
        drawAccuracyHalo(fix.lat, fix.lng, fix.accuracy, true)
      } else {
        // NEVER auto-pin a workplace site from a > 35 m reading (such as 50–80 m or 500 m).
        drawAccuracyHalo(fix.lat, fix.lng, fix.accuracy, false)
        if (desktop) {
          setPinSource({
            tone: 'warn',
            label: `Rejected ${formatAccuracy(fix.accuracy)} browser estimate (exceeds ${MAX_SITE_GPS_AUTO_PIN_M} m site-pinning threshold; computers lack GPS hardware). No pin was set — place or paste your building pin visually.`,
          })
        } else {
          setAimMode(true)
          setPinSource({
            tone: 'warn',
            label: `Rejected ${formatAccuracy(fix.accuracy)} device reading for automatic pinning (exceeds ${MAX_SITE_GPS_AUTO_PIN_M} m threshold). Slide the map under the center crosshair to place a manual pin on your building, or paste a Google Maps place pin.`,
          })
        }
      }
    } catch (err) {
      if (err instanceof LocationError && err.code === 'aborted') {
        setPinSource(null)
      } else if (err instanceof LocationError && err.code === 'denied') {
        setPinSource(null)
        setSearchError('Location permission is blocked for this site. Enable Location in your browser address bar, or place your building pin visually.')
      } else {
        setPinSource(null)
        setSearchError(desktop
          ? 'This computer could not provide a GPS fix. Place your building pin on the map or paste coordinates from Google Maps.'
          : 'Your device returned no GPS fix. Place your building pin visually or paste coordinates from Google Maps.')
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
          <b>Find your building on Google Maps Satellite (then verify on the map below):</b>
          <small>
            {desktop
              ? '1) Open Google Maps → right-click your exact workplace building → click the top decimal coordinates to copy. 2) Click Paste location.'
              : '1) Open Google Maps → long-press your exact workplace building → Share → Copy. 2) Tap Paste location.'}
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
            placeholder="Paste lat, lng, Google Maps link, Plus Code, or search street"
            aria-label="Search address, Google Maps link, Plus Code, or coordinates"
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
          {searching ? <LoaderCircle size={15} className="spin" /> : <Search size={15} />} Search
        </button>
        {desktop && token && organizationId && (
          <button type="button" className="wk-btn wk-ghost" disabled={handoffState === 'creating'} onClick={() => void startPhoneCapture()}>
            {handoffState === 'creating' ? <LoaderCircle size={15} className="spin" /> : <Smartphone size={15} />} Phone QR
          </button>
        )}
        {locating ? (
          <button type="button" className="wk-btn wk-ghost" onClick={stopWatch}>
            <Square size={13} /> Stop
          </button>
        ) : (
          <button type="button" className="wk-btn wk-ghost" onClick={() => void useDeviceGps()}>
            <LocateFixed size={15} /> {desktop ? 'Browser GPS' : 'Device GPS'}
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
              if (c) {
                applyPin(c.lat, c.lng, {
                  source: 'manual_pin',
                  accuracyM: null,
                  banner: { tone: 'ok', label: 'Manual pin placed at crosshair center (visual selection — not a GPS reading).' },
                })
              }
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
              setPinSource({ tone: 'ok', label: 'Slide & zoom the map so your workplace building sits under the center crosshair, then click Lock pin here.' })
            }}
          >
            <Crosshair size={15} /> Aim crosshair
          </button>
        )}
      </div>

      {handoff && handoffState !== 'idle' && (
        <div className="handoff-panel" role="region" aria-label="Capture location with your phone">
          <img className="handoff-qr" src={handoff.qr} width={164} height={164} alt="QR code that opens location capture on your phone" />
          <div className="handoff-body">
            <b>Phone location handoff</b>
            <ol>
              <li>Scan this QR code with your phone camera (no phone sign-in needed).</li>
              <li>Capture via phone GPS (≤ 35 m) or visually place the center pin on your building.</li>
              <li>Tap <b>Send to computer</b>, then verify and confirm below before saving.</li>
            </ol>
            {handoffState === 'waiting' && (
              <p className={`handoff-status ${handoffReceived ? 'ok' : ''}`} role="status" aria-live="polite">
                {handoffReceived
                  ? <><CheckCircle2 size={14} /> Coordinates received from phone — review provenance and confirm below.</>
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
                href={`https://wa.me/?text=${encodeURIComponent(`Open this link on your phone to send our workplace coordinates to Registafy: ${handoff.url}`)}`}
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
        <div className="map-results" role="listbox" aria-label={pendingShortPlusCode ? 'Select locality anchor for Plus Code' : 'Select geocoded place'}>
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
                      banner: { tone: 'warn', label: `Short Plus Code ${pendingShortPlusCode} anchored to "${short}" (~14 m cell). Visually verify your building before saving.` },
                      zoom: 19,
                    })
                  }
                  return
                }
                applyPin(Number(item.lat), Number(item.lon), {
                  source: 'geocoded_search',
                  accuracyM: null,
                  explicitAddress: short.slice(0, 180),
                  banner: { tone: 'warn', label: 'Geocoded address/place centroid — drag the pin or use Aim crosshair to place it on your exact building.' },
                  zoom: 18,
                })
                setResults([])
                setQuery(short)
              }}
            >
              {pendingShortPlusCode ? `Anchor ${pendingShortPlusCode} near: ${item.display_name}` : item.display_name}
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
              <b>{geocoding ? 'Looking up street label…' : address || 'Workplace coordinates selected'}</b>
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
              Check on Google Maps <ExternalLink size={12} />
            </a>
          </>
        ) : (
          <span className="wk-hint" style={{ margin: 0 }}>
            No coordinates selected yet. Paste coordinates / Google Maps place pin, search your street, or place a pin with <b>Aim crosshair</b>.
          </span>
        )}
      </div>
    </div>
  )
}
