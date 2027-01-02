import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { CheckCircle2, ExternalLink, Layers, LoaderCircle, LocateFixed, Search, Square, X } from 'lucide-react'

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
const SAT_LABELS_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'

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
    // Recover missing prefix from reference location (official OLC nearest-area recovery).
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

  // Snap to nearest cell around reference coordinate for short codes (boundary safety).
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

// Keep residential address clean — skip random nearby mosque/shop/POI names.
function shortAddress(data: { display_name?: string; address?: Record<string, string> }): string {
  const a = data.address || {}
  const area = [a.road || a.pedestrian, a.neighbourhood || a.suburb || a.quarter || a.residential]
    .filter(Boolean)
    .join(', ')
  const city = a.city || a.town || a.village || a.county || a.state_district || ''
  const state = a.state || ''
  const compact = [area, city, state].filter(Boolean).join(', ')
  return (compact || data.display_name || '').slice(0, 180)
}

function timezoneToCountry(tz?: string): string {
  if (!tz) return ''
  const map: Record<string, string> = {
    'Africa/Lagos': 'ng',
    'Africa/Accra': 'gh',
    'Africa/Nairobi': 'ke',
    'Africa/Johannesburg': 'za',
    'Europe/London': 'gb',
    'America/New_York': 'us',
  }
  return map[tz] || ''
}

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
  const watchIdRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)
  const lastGeoAtRef = useRef(0)
  const skipNextPanRef = useRef(false)
  const onPickRef = useRef(onPick)
  onPickRef.current = onPick

  const countryCode = timezoneToCountry(timezone)

  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [geocoding, setGeocoding] = useState(false)
  const [locating, setLocating] = useState(false)
  const [satellite, setSatellite] = useState(true) // Satellite makes exact rooftop pinning obvious in areas without street numbers.
  const [results, setResults] = useState<GeoResult[]>([])
  const [searchError, setSearchError] = useState('')
  const [pinSource, setPinSource] = useState<{ tone: 'ok' | 'warn'; label: string } | null>(null)

  const parsedLat = Number(latitude)
  const parsedLng = Number(longitude)
  const hasCoords = latitude.trim() !== '' && longitude.trim() !== '' && Number.isFinite(parsedLat) && Number.isFinite(parsedLng)

  const stopWatch = () => {
    if (watchIdRef.current !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current)
      watchIdRef.current = null
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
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

  // Throttled Nominatim reverse geocoding (respects 1 req/sec policy, strips unrelated POI names).
  const reverseGeocode = async (lat: number, lng: number) => {
    const now = Date.now()
    if (now - lastGeoAtRef.current < 1100) return
    lastGeoAtRef.current = now
    setGeocoding(true)
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=16&addressdetails=1&lat=${lat}&lon=${lng}`,
        { headers: { 'Accept-Language': 'en' } },
      )
      if (!res.ok) return
      const data = await res.json() as { display_name?: string; address?: Record<string, string> }
      const label = shortAddress(data)
      if (label) onPickRef.current({ lat, lng, address: label })
    } catch {
      // Offline / rate-limited: keep coordinates cleanly.
    } finally {
      setGeocoding(false)
    }
  }

  const applyPin = (lat: number, lng: number, opts?: { address?: string; source?: { tone: 'ok' | 'warn'; label: string }; zoom?: number; skipReverse?: boolean }) => {
    if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
    ensurePinAndCircle(lat, lng)
    if (opts?.source) setPinSource(opts.source)
    // Prevent the reactive panTo effect from cancelling setView(..., zoom) right after applyPin.
    skipNextPanRef.current = true
    onPickRef.current({ lat, lng, ...(opts?.address ? { address: opts.address } : {}) })
    const map = mapRef.current
    if (map) {
      if (opts?.zoom) {
        map.setView([lat, lng], Math.max(map.getZoom(), opts.zoom), { animate: true })
      } else {
        map.panTo([lat, lng], { animate: true })
      }
    }
    if (!opts?.address && !opts?.skipReverse) void reverseGeocode(lat, lng)
  }

  const mountBaseLayers = (map: L.Map, isSat: boolean) => {
    if (tileRef.current) { tileRef.current.remove(); tileRef.current = null }
    if (roadsLayerRef.current) { roadsLayerRef.current.remove(); roadsLayerRef.current = null }
    if (labelsLayerRef.current) { labelsLayerRef.current.remove(); labelsLayerRef.current = null }

    if (isSat) {
      tileRef.current = L.tileLayer(SATELLITE_TILES, {
        attribution: '&copy; Esri World Imagery',
        maxNativeZoom: 18,
        maxZoom: 20,
      }).addTo(map)
      roadsLayerRef.current = L.tileLayer(SAT_ROADS_TILES, {
        maxNativeZoom: 18,
        maxZoom: 20,
        opacity: 0.78,
        pane: 'satLabelsPane',
      }).addTo(map)
      labelsLayerRef.current = L.tileLayer(SAT_LABELS_TILES, {
        maxNativeZoom: 18,
        maxZoom: 20,
        opacity: 0.92,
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
    const startLat = hasCoords ? parsedLat : VIEW_LAT
    const startLng = hasCoords ? parsedLng : VIEW_LNG
    const map = L.map(containerRef.current, { scrollWheelZoom: true, maxZoom: 20 }).setView([startLat, startLng], hasCoords ? 18 : 12)
    // Dedicated pane above imagery (200) but below geofence circle (400) and blue pin (600).
    const satLabelsPane = map.createPane('satLabelsPane')
    satLabelsPane.style.zIndex = '250'
    satLabelsPane.style.pointerEvents = 'none'

    mapRef.current = map
    mountBaseLayers(map, satellite)
    if (hasCoords) ensurePinAndCircle(parsedLat, parsedLng)

    map.on('click', (e: L.LeafletMouseEvent) => {
      stopWatch()
      applyPin(e.latlng.lat, e.latlng.lng, { source: { tone: 'ok', label: 'Manual pin · drag anytime to adjust' } })
    })

    return () => {
      stopWatch()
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

  const resolveShortMapsLink = async (url: string): Promise<{ lat: number | null; lng: number | null; plusCode?: string | null } | null> => {
    if (!token || !organizationId) return null
    const res = await fetch('/api/workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ organizationId, action: 'resolveMapLink', params: { url } }),
    })
    const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; data?: { lat: number | null; lng: number | null; plusCode?: string | null } }
    if (!res.ok || !body.ok || !body.data) {
      throw new Error(body.error || 'Could not open that Google Maps link.')
    }
    return body.data
  }

  const geocodeText = async (text: string): Promise<GeoResult[]> => {
    const cc = countryCode ? `&countrycodes=${countryCode}` : ''
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5${cc}&q=${encodeURIComponent(text)}`, {
        headers: { 'Accept-Language': 'en' },
      })
      if (res.ok) {
        const data = await res.json() as GeoResult[]
        if (Array.isArray(data) && data.length > 0) return data
      }
    } catch { /* try Photon fallback */ }

    // Photon fallback (much better partial/landmark matching for Nigerian schools & streets).
    try {
      const center = mapRef.current?.getCenter()
      const bias = center ? `&lat=${center.lat.toFixed(4)}&lon=${center.lng.toFixed(4)}` : ''
      const res = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&limit=6&lang=en${bias}`)
      if (res.ok) {
        const json = await res.json() as {
          features?: Array<{
            geometry?: { coordinates?: [number, number] }
            properties?: { name?: string; street?: string; district?: string; city?: string; state?: string; country?: string; countrycode?: string }
          }>
        }
        const feats = (json.features || []).filter(f =>
          !countryCode || !f.properties?.countrycode || f.properties.countrycode.toLowerCase() === countryCode,
        )
        return feats
          .filter(f => Array.isArray(f.geometry?.coordinates))
          .map(f => {
            const p = f.properties || {}
            const [lon, lat] = f.geometry!.coordinates!
            const label = [p.name, p.street, p.district, p.city, p.state, p.country].filter(Boolean).join(', ')
            return { display_name: label, lat: String(lat), lon: String(lon) }
          })
      }
    } catch { /* ignore */ }
    return []
  }

  const searchAddress = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? query).trim()
    if (q.length < 3) return
    setSearchError(''); setResults([])

    // 1. Exact pasted coordinates or full Google Maps link (highest accuracy, instant)
    const parsed = parseCoordinatesOrMapsLink(q)
    if (parsed) {
      stopWatch()
      applyPin(parsed.lat, parsed.lng, {
        source: { tone: 'ok', label: 'Exact location pinned from Google Maps (~1 m accuracy).' },
        zoom: 19,
      })
      return
    }

    // 2. Short Google Maps share link (https://maps.app.goo.gl/... or goo.gl/maps/...)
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

    // 3. Google Plus Code (e.g. "XXXX+XXX, Area, City" or full 8-char code)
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
            source: { tone: 'ok', label: `Plus Code ${plusMatch[0].toUpperCase()} pinned — tap "Verify in Google Maps" below to double-check your roof.` },
            zoom: 19,
          })
          return
        }
      } finally {
        setSearching(false)
      }
    }

    // 4. Street / landmark search biased to the organisation's country
    setSearching(true)
    try {
      const data = await geocodeText(q)
      if (data.length === 0) {
        setSearchError('Not found on OpenStreetMap. Paste your Google Maps share link (maps.app.goo.gl/…), Plus Code, or lat, lng.')
      } else {
        setResults(data)
      }
    } finally {
      setSearching(false)
    }
  }

  const useDeviceGps = () => {
    setSearchError('')
    if (!navigator.geolocation) {
      setSearchError('Location is not available in this browser.')
      return
    }
    stopWatch()
    setLocating(true)
    setPinSource({ tone: 'ok', label: 'Finding your device location…' })

    let bestAcc = Infinity
    let bestCoords: { lat: number; lng: number } | null = null
    let finished = false
    let stage1Done = false
    let stage2Done = false
    let lastErrCode = 0

    const showFinalError = () => {
      finished = true
      stopWatch()
      setPinSource(null)
      if (lastErrCode === 1) {
        setSearchError('Location permission is blocked in this browser. Tap the lock icon in your address bar → Location → Allow, then tap My GPS again.')
      } else if (lastErrCode === 2) {
        setSearchError('Your device returned no location fix (check Location + Google Location Accuracy on phone, or Windows Location Services on PC). Fastest option: in Google Maps tap Share → Copy and paste the link above.')
      } else {
        setSearchError('Location took too long to respond. In Google Maps, tap Share → Copy and paste the link above (~3 seconds, exact to ~1 m).')
      }
    }

    const maybeFailBoth = () => {
      if (finished) return
      if (stage1Done && stage2Done) {
        if (bestCoords) finalize(bestAcc)
        else showFinalError()
      }
    }

    const drawAccuracyHalo = (lat: number, lng: number, acc: number, isGood: boolean) => {
      const map = mapRef.current
      if (!map) return
      if (accCircleRef.current) accCircleRef.current.remove()
      accCircleRef.current = L.circle([lat, lng], {
        radius: Math.min(Math.max(acc, 10), 5000),
        color: isGood ? '#2563eb' : '#d97706',
        weight: 1.5,
        dashArray: isGood ? undefined : '4 4',
        fillColor: isGood ? '#2563eb' : '#d97706',
        fillOpacity: isGood ? 0.08 : 0.07,
      }).addTo(map)
    }

    const handleReading = (pos: GeolocationPosition, source: 'fused' | 'gps') => {
      if (finished) return
      const acc = pos.coords.accuracy || 9999
      const fmt = acc >= 1000 ? `±${(acc / 1000).toFixed(1)} km` : `±${Math.round(acc)} m`
      const isBetter = acc < bestAcc
      if (!isBetter) return
      bestAcc = acc
      bestCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude }

      if (acc <= 120) {
        // Show the real fused/GPS pin immediately (like Google Maps!) and keep refining quietly.
        applyPin(bestCoords.lat, bestCoords.lng, {
          source: {
            tone: 'ok',
            label: acc <= 25
              ? `Location locked (${fmt}) — drag the blue dot onto your roof if needed.`
              : `Located (${fmt}) — refining… Drag the blue dot onto your roof if needed.`,
          },
          zoom: acc <= 60 ? 19 : 18,
          skipReverse: source === 'fused' && acc > 50,
        })
        if (acc > 25) drawAccuracyHalo(bestCoords.lat, bestCoords.lng, acc, true)
        if (acc <= 25) finalize(acc)
      } else {
        // Coarse ISP/tower reading (> 120 m): pan near it for orientation, DO NOT save a wrong pin.
        if (mapRef.current && acc <= 50000) {
          mapRef.current.setView([bestCoords.lat, bestCoords.lng], acc <= 400 ? 17 : 14, { animate: true })
        }
        drawAccuracyHalo(bestCoords.lat, bestCoords.lng, acc, false)
        setPinSource({
          tone: 'warn',
          label: `Approximate network location (${fmt}) — refining…`,
        })
      }
    }

    const finalize = (finalAcc: number) => {
      if (finished) return
      finished = true
      stopWatch()
      if (!Number.isFinite(finalAcc) || !bestCoords) {
        setPinSource({
          tone: 'warn',
          label: 'Could not read your location. In Google Maps, tap Share → Copy and paste the link right into the box above.',
        })
        return
      }
      const fmt = finalAcc >= 1000 ? `±${(finalAcc / 1000).toFixed(1)} km` : `±${Math.round(finalAcc)} m`
      if (finalAcc <= 120) {
        if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
        applyPin(bestCoords.lat, bestCoords.lng, {
          source: { tone: 'ok', label: `Device location locked (${fmt}) — drag the blue dot onto your exact roof if needed.` },
          zoom: 19,
        })
      } else {
        setPinSource({
          tone: 'warn',
          label: `Only approximate network location (${fmt}) was returned — pin not saved. In Google Maps, tap Share → Copy and paste the link above.`,
        })
      }
    }

    // Stage 1: Instant cached/fused OS location (same fast path Google Maps uses on phones).
    navigator.geolocation.getCurrentPosition(
      pos => {
        stage1Done = true
        handleReading(pos, 'fused')
      },
      err => {
        stage1Done = true
        lastErrCode = err.code || lastErrCode
        if (err.code === err.PERMISSION_DENIED) {
          showFinalError()
          return
        }
        maybeFailBoth()
      },
      { enableHighAccuracy: false, timeout: 6000, maximumAge: 60000 },
    )

    // Stage 2: High-accuracy refinement stream (transient errors do NOT kill Stage 1).
    watchIdRef.current = navigator.geolocation.watchPosition(
      pos => handleReading(pos, 'gps'),
      err => {
        if (finished) return
        lastErrCode = err.code || lastErrCode
        if (err.code === err.PERMISSION_DENIED) {
          showFinalError()
          return
        }
        stage2Done = true
        if (err.code === err.TIMEOUT && bestCoords) {
          finalize(bestAcc)
          return
        }
        maybeFailBoth()
      },
      { enableHighAccuracy: true, timeout: 14000, maximumAge: 15000 },
    )

    timerRef.current = window.setTimeout(() => {
      if (bestCoords) finalize(bestAcc)
      else showFinalError()
    }, 15000)
  }

  return (
    <div className="map-picker">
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
        {locating ? (
          <button type="button" className="wk-btn wk-ghost" onClick={stopWatch}>
            <Square size={13} /> Stop
          </button>
        ) : (
          <button type="button" className="wk-btn" onClick={useDeviceGps}>
            <LocateFixed size={15} /> My GPS
          </button>
        )}
        <button type="button" className="wk-btn wk-ghost" onClick={() => setSatellite(s => !s)} title="Toggle Satellite view">
          <Layers size={15} /> {satellite ? 'Street' : 'Satellite'}
        </button>
      </div>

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

      <div ref={containerRef} className="map-canvas" />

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
            No pin set yet. Paste a <b>Google Maps share link</b> (<code>maps.app.goo.gl/…</code>), <b>Plus Code + city</b>, <b>lat, lng</b>, or tap <b>My GPS</b>.
          </span>
        )}
      </div>
    </div>
  )
}
