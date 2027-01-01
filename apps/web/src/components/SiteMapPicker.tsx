import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { CheckCircle2, Layers, LoaderCircle, LocateFixed, Search, Square, X } from 'lucide-react'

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
  latitude,
  longitude,
  radius,
  address,
  timezone,
  onPick,
}: {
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
  const markerRef = useRef<L.Marker | null>(null)
  const circleRef = useRef<L.Circle | null>(null)
  const accCircleRef = useRef<L.Circle | null>(null)
  const watchIdRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)
  const lastGeoAtRef = useRef(0)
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
        html: '<span class="reg-pin-dot"></span>',
        iconSize: [22, 22],
        iconAnchor: [11, 11],
      })
      const pin = L.marker([lat, lng], { draggable: true, icon: pinIcon }).addTo(map)
      pin.on('dragend', () => {
        const pos = pin.getLatLng()
        stopWatch()
        applyPin(pos.lat, pos.lng, { source: { tone: 'ok', label: 'Pin moved · drag anytime to adjust' } })
      })
      markerRef.current = pin
    } else {
      markerRef.current.setLatLng([lat, lng])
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
    onPickRef.current({ lat, lng, ...(opts?.address ? { address: opts.address } : {}) })
    const map = mapRef.current
    if (map && opts?.zoom) map.setView([lat, lng], Math.max(map.getZoom(), opts.zoom), { animate: true })
    if (!opts?.address && !opts?.skipReverse) void reverseGeocode(lat, lng)
  }

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return
    const startLat = hasCoords ? parsedLat : VIEW_LAT
    const startLng = hasCoords ? parsedLng : VIEW_LNG
    const map = L.map(containerRef.current, { scrollWheelZoom: true }).setView([startLat, startLng], hasCoords ? 18 : 12)

    const tiles = L.tileLayer(satellite ? SATELLITE_TILES : STREET_TILES, {
      attribution: satellite ? '&copy; Esri World Imagery' : '&copy; OpenStreetMap',
      maxZoom: 20,
    }).addTo(map)

    mapRef.current = map
    tileRef.current = tiles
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
      markerRef.current = null
      circleRef.current = null
      accCircleRef.current = null
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (tileRef.current) tileRef.current.remove()
    tileRef.current = L.tileLayer(satellite ? SATELLITE_TILES : STREET_TILES, {
      attribution: satellite ? '&copy; Esri World Imagery' : '&copy; OpenStreetMap',
      maxZoom: 20,
    }).addTo(map)
    if (markerRef.current) markerRef.current.setZIndexOffset(500)
    if (circleRef.current) circleRef.current.bringToFront()
  }, [satellite])

  useEffect(() => {
    if (!hasCoords) return
    ensurePinAndCircle(parsedLat, parsedLng)
    mapRef.current?.panTo([parsedLat, parsedLng], { animate: true })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsedLat, parsedLng, radius, hasCoords])

  const parseCoordinatesOrMapsLink = (input: string): { lat: number; lng: number } | null => {
    const s = input.trim()
    const pin3d = s.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
    if (pin3d) return { lat: Number(pin3d[1]), lng: Number(pin3d[2]) }
    const atMatch = s.match(/(?:@|[?&](?:q|ll|destination)=)(-?\d{1,2}\.\d+)[,\s]+(-?\d{1,3}\.\d+)/)
    if (atMatch) return { lat: Number(atMatch[1]), lng: Number(atMatch[2]) }
    const raw = s.match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/)
    if (raw) {
      const lat = Number(raw[1])
      const lng = Number(raw[2])
      if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) return { lat, lng }
    }
    return null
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

  const searchAddress = async () => {
    const q = query.trim()
    if (q.length < 3) return
    setSearchError(''); setResults([])

    // 1. Exact pasted coordinates or Google Maps link (highest accuracy)
    const parsed = parseCoordinatesOrMapsLink(q)
    if (parsed) {
      stopWatch()
      applyPin(parsed.lat, parsed.lng, {
        source: { tone: 'ok', label: 'Exact coordinates pinned (~1 m accuracy).' },
        zoom: 19,
      })
      return
    }

    // 2. Google Plus Code (e.g. "XXXX+XXX, Area, City" or full 8-char code)
    const plusMatch = q.match(PLUS_CODE_RE)
    if (plusMatch) {
      stopWatch()
      setSearching(true)
      try {
        const isShort = plusMatch[1].length < 8
        let refLat = hasCoords ? parsedLat : mapRef.current?.getCenter().lat ?? VIEW_LAT
        let refLng = hasCoords ? parsedLng : mapRef.current?.getCenter().lng ?? VIEW_LNG
        const locality = q.replace(PLUS_CODE_RE, '').replace(/^[\s,]+|[\s,]+$/g, '').replace(/\bnear\b/i, '').trim()
        if (isShort && locality.length >= 3) {
          const hits = await geocodeText(locality)
          if (hits.length > 0) {
            refLat = Number(hits[0].lat)
            refLng = Number(hits[0].lon)
          }
        }
        const decoded = decodePlusCode(plusMatch[0], refLat, refLng)
        if (decoded) {
          applyPin(decoded.lat, decoded.lng, {
            ...(locality ? { address: locality.slice(0, 180) } : {}),
            source: { tone: 'ok', label: `Google Plus Code ${plusMatch[0].toUpperCase()} decoded accurately!` },
            zoom: 19,
          })
          return
        }
      } finally {
        setSearching(false)
      }
    }

    // 3. Street / landmark search biased to the organisation's country
    setSearching(true)
    try {
      const data = await geocodeText(q)
      if (data.length === 0) {
        setSearchError('Not found on OpenStreetMap. Paste your Google Plus Code (e.g. XXXX+XXX, Area, City) or lat, lng from Google Maps — exact to ~1 meter.')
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
    setPinSource({ tone: 'ok', label: 'Acquiring satellite GPS… (up to 20s, keep outdoors or near a window)' })

    let bestAcc = Infinity
    let bestCoords: { lat: number; lng: number } | null = null
    const map = mapRef.current

    const panNetworkFallback = () => {
      if (!navigator.geolocation) return
      navigator.geolocation.getCurrentPosition(
        pos => {
          const acc = Math.round(pos.coords.accuracy || 0)
          const fmt = acc >= 1000 ? `±${(acc / 1000).toFixed(1)} km` : `±${acc} m`
          if (mapRef.current && acc <= 50000) {
            mapRef.current.setView([pos.coords.latitude, pos.coords.longitude], acc <= 200 ? 17 : 14, { animate: true })
          }
          setPinSource({
            tone: 'warn',
            label: `Only approximate network location (${fmt}) is available indoors — pin not saved. Paste your Google Plus Code or exact lat, lng from Google Maps, OR step outside & retry.`,
          })
        },
        () => {
          setPinSource({
            tone: 'warn',
            label: 'No GPS signal received. Paste your Google Plus Code or lat, lng from Google Maps for ~1 m accuracy.',
          })
        },
        { enableHighAccuracy: false, timeout: 6000, maximumAge: 60000 },
      )
    }

    const finalize = (finalAcc: number) => {
      stopWatch()
      if (!Number.isFinite(finalAcc) || !bestCoords) {
        panNetworkFallback()
        return
      }
      const fmtAcc = finalAcc >= 1000 ? `±${(finalAcc / 1000).toFixed(1)} km` : `±${Math.round(finalAcc)} m`
      if (finalAcc <= 50) {
        applyPin(bestCoords.lat, bestCoords.lng, {
          source: { tone: 'ok', label: `Satellite GPS locked (${fmtAcc})` },
          zoom: 19,
        })
      } else {
        if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
        if (mapRef.current) mapRef.current.setView([bestCoords.lat, bestCoords.lng], finalAcc <= 200 ? 17 : 14, { animate: true })
        setPinSource({
          tone: 'warn',
          label: `Blocked weak network location (${fmtAcc}) — pin not saved. Paste your Google Plus Code or lat, lng from Google Maps, or stand outdoors on a phone & retry.`,
        })
      }
    }

    watchIdRef.current = navigator.geolocation.watchPosition(
      pos => {
        const acc = pos.coords.accuracy || 9999
        if (acc < bestAcc) {
          bestAcc = acc
          bestCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude }
          const fmtAcc = acc >= 1000 ? `±${(acc / 1000).toFixed(1)} km` : `±${Math.round(acc)} m`
          if (acc <= 50) {
            applyPin(bestCoords.lat, bestCoords.lng, {
              source: { tone: 'ok', label: `Satellite GPS (${fmtAcc}) — refining…` },
              zoom: 19,
              skipReverse: acc > 25,
            })
            if (acc <= 20) finalize(acc)
          } else {
            if (map) {
              if (accCircleRef.current) accCircleRef.current.remove()
              accCircleRef.current = L.circle([pos.coords.latitude, pos.coords.longitude], {
                radius: Math.min(acc, 5000),
                color: '#d97706',
                weight: 1,
                dashArray: '4 4',
                fillColor: '#d97706',
                fillOpacity: 0.08,
              }).addTo(map)
            }
            setPinSource({ tone: 'warn', label: `Weak signal (${fmtAcc}) — still looking for satellite GPS…` })
          }
        }
      },
      err => {
        stopWatch()
        if (err.code === err.PERMISSION_DENIED) {
          setPinSource(null)
          setSearchError('Location permission denied. Enable Location in your settings, or paste your Google Plus Code / coordinates.')
        } else if (err.code === err.TIMEOUT) {
          panNetworkFallback()
        } else {
          setPinSource(null)
          setSearchError('Location unavailable. Paste your Google Plus Code or lat, lng from Google Maps.')
        }
      },
      { enableHighAccuracy: true, timeout: 18000, maximumAge: 0 },
    )

    timerRef.current = window.setTimeout(() => finalize(bestAcc), 20000)
  }

  return (
    <div className="map-picker">
      <div className="map-search-row">
        <div className="map-search-wrap">
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void searchAddress() } }}
            placeholder="Paste Plus Code, lat, lng, Google Maps link, or street"
            aria-label="Search address, Plus Code, or coordinates"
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
          </>
        ) : (
          <span className="wk-hint" style={{ margin: 0 }}>
            No pin set yet. Paste your <b>Google Plus Code</b>, exact <b>lat, lng</b> from Google Maps, or tap <b>My GPS</b> outdoors on a phone.
          </span>
        )}
      </div>
    </div>
  )
}
