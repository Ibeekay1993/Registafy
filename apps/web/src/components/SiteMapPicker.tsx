import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Layers, LoaderCircle, MapPin, Search } from 'lucide-react'

type GeoResult = {
  display_name: string
  lat: string
  lon: string
}

const DEFAULT_LAT = 7.3775
const DEFAULT_LNG = 3.9470

const STREET_TILES = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'
const SATELLITE_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'

export function SiteMapPicker({
  latitude,
  longitude,
  radius,
  onPick,
}: {
  latitude: string
  longitude: string
  radius: number
  onPick: (next: { lat: number; lng: number; address?: string }) => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<L.Map | null>(null)
  const tileRef = useRef<L.TileLayer | null>(null)
  const markerRef = useRef<L.CircleMarker | null>(null)
  const circleRef = useRef<L.Circle | null>(null)
  const accCircleRef = useRef<L.Circle | null>(null)
  const watchIdRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)

  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [locating, setLocating] = useState(false)
  const [satellite, setSatellite] = useState(false)
  const [results, setResults] = useState<GeoResult[]>([])
  const [searchError, setSearchError] = useState('')
  const [gpsNote, setGpsNote] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null)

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

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return
    const startLat = hasCoords ? parsedLat : DEFAULT_LAT
    const startLng = hasCoords ? parsedLng : DEFAULT_LNG
    const map = L.map(containerRef.current, { scrollWheelZoom: true }).setView([startLat, startLng], hasCoords ? 17 : 12)

    const tiles = L.tileLayer(STREET_TILES, {
      attribution: '&copy; OpenStreetMap',
      maxZoom: 19,
    }).addTo(map)

    const pin = L.circleMarker([startLat, startLng], {
      radius: 8,
      color: '#ffffff',
      weight: 2,
      fillColor: '#1d4ed8',
      fillOpacity: 1,
    }).addTo(map)

    const fence = L.circle([startLat, startLng], {
      radius: Math.max(25, radius || 100),
      color: '#2563eb',
      weight: 2,
      fillColor: '#2563eb',
      fillOpacity: 0.16,
    }).addTo(map)

    map.on('click', (e: L.LeafletMouseEvent) => {
      stopWatch()
      setGpsNote(null)
      if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
      onPick({ lat: e.latlng.lat, lng: e.latlng.lng })
    })

    mapRef.current = map
    tileRef.current = tiles
    markerRef.current = pin
    circleRef.current = fence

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
      maxZoom: 19,
    }).addTo(map)
    tileRef.current.bringToBack()
  }, [satellite])

  useEffect(() => {
    const map = mapRef.current
    const pin = markerRef.current
    const fence = circleRef.current
    if (!map || !pin || !fence) return
    const safeRadius = Math.min(5000, Math.max(25, Number(radius) || 100))
    fence.setRadius(safeRadius)
    if (hasCoords) {
      const pos: L.LatLngExpression = [parsedLat, parsedLng]
      pin.setLatLng(pos)
      fence.setLatLng(pos)
      map.setView(pos, Math.max(map.getZoom(), 17), { animate: true })
    }
  }, [hasCoords, parsedLat, parsedLng, radius])

  const parseCoordinatesOrMapsLink = (input: string): { lat: number; lng: number } | null => {
    const s = input.trim()
    // Match Google Maps !3dLAT!4dLNG (exact dropped pin)
    const pin3d = s.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
    if (pin3d) return { lat: Number(pin3d[1]), lng: Number(pin3d[2]) }
    // Match @LAT,LNG or ?q=LAT,LNG or ?ll=LAT,LNG
    const atMatch = s.match(/(?:@|[?&](?:q|ll|destination)=)(-?\d{1,2}\.\d+)[,\s]+(-?\d{1,3}\.\d+)/)
    if (atMatch) return { lat: Number(atMatch[1]), lng: Number(atMatch[2]) }
    // Match raw pasted coordinates: "7.147502, 3.361932"
    const raw = s.match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/)
    if (raw) {
      const lat = Number(raw[1])
      const lng = Number(raw[2])
      if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) return { lat, lng }
    }
    return null
  }

  const searchAddress = async () => {
    const q = query.trim()
    if (q.length < 3) return
    setSearchError(''); setResults([])
    const parsed = parseCoordinatesOrMapsLink(q)
    if (parsed) {
      stopWatch()
      setGpsNote({ tone: 'ok', text: `Pin placed at ${parsed.lat.toFixed(6)}, ${parsed.lng.toFixed(6)}. Switch to Satellite to double-check the roof.` })
      if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
      onPick({ lat: parsed.lat, lng: parsed.lng })
      return
    }
    setSearching(true)
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`
      const res = await fetch(url, { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error('Search failed')
      const data = await res.json() as GeoResult[]
      if (!Array.isArray(data) || data.length === 0) {
        setSearchError('No matching address found. Paste a Google Maps link or coordinates, or switch to Satellite and click your building.')
      } else {
        setResults(data)
      }
    } catch {
      setSearchError('Address search is unavailable right now. Paste coordinates/Google Maps link or click on the map.')
    } finally {
      setSearching(false)
    }
  }

  // Multi-sample watchPosition: keeps the tightest GPS/Wi-Fi fix over up to 8 seconds
  // instead of settling on the first rough network estimate.
  const useDeviceGps = () => {
    setSearchError('')
    if (!navigator.geolocation) {
      setSearchError('Location is not available in this browser.')
      return
    }
    stopWatch()
    setLocating(true)
    setGpsNote({ tone: 'ok', text: 'Refining live location…' })

    let bestAcc = Infinity
    let bestCoords: { lat: number; lng: number } | null = null
    const map = mapRef.current

    const finalize = (finalAcc: number) => {
      stopWatch()
      if (!Number.isFinite(finalAcc)) return
      const fmtAcc = finalAcc >= 1000 ? `±${(finalAcc / 1000).toFixed(1)} km` : `±${Math.round(finalAcc)} m`
      if (finalAcc <= 50 && bestCoords) {
        onPick(bestCoords)
        if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
        setGpsNote({ tone: 'ok', text: `Verified satellite GPS locked (${fmtAcc}). Click the map if you want to nudge the pin.` })
      } else {
        if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
        setGpsNote({
          tone: 'warn',
          text: `Ignored approximate network location (${fmtAcc}). Laptops use ISP/fibre routing that can show the wrong city or state. Open Sites on your phone at the office gate and tap My GPS, OR search your real street address, switch to Satellite, and click your exact roof.`,
        })
      }
    }

    watchIdRef.current = navigator.geolocation.watchPosition(
      pos => {
        const acc = pos.coords.accuracy || 9999
        if (acc < bestAcc) {
          bestAcc = acc
          bestCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude }
          // Only drop/move the pin automatically when accuracy is real hardware GPS (<= 50 m).
          if (acc <= 50) {
            onPick(bestCoords)
            if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
          } else if (map) {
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
          const fmtAcc = acc >= 1000 ? `±${(acc / 1000).toFixed(1)} km` : `±${Math.round(acc)} m`
          setGpsNote({
            tone: acc <= 50 ? 'ok' : 'warn',
            text: acc <= 50
              ? `Refining satellite GPS… best so far ${fmtAcc}`
              : `Approximate network signal (${fmtAcc}) — waiting for satellite GPS (not saving this pin yet)…`,
          })
          if (acc <= 25) finalize(acc)
        }
      },
      () => {
        stopWatch()
        setGpsNote(null)
        setSearchError('Location permission denied. Search your address or switch to Satellite and click your roof.')
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    )

    timerRef.current = window.setTimeout(() => finalize(bestAcc), 8000)
  }

  return (
    <div className="map-picker">
      <div className="map-search-row">
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void searchAddress() } }}
          placeholder="Search address, paste Google Maps link, or lat, lng"
          aria-label="Search site address"
        />
        <button type="button" className="wk-btn wk-ghost" disabled={searching} onClick={() => void searchAddress()}>
          {searching ? <LoaderCircle size={15} className="spin" /> : <Search size={15} />} Search
        </button>
        <button type="button" className="wk-btn wk-ghost" disabled={locating} onClick={useDeviceGps}>
          {locating ? <LoaderCircle size={15} className="spin" /> : <MapPin size={15} />} {locating ? 'Locating…' : 'My GPS'}
        </button>
        <button type="button" className="wk-btn wk-ghost" onClick={() => setSatellite(s => !s)} title="Toggle Satellite view">
          <Layers size={15} /> {satellite ? 'Street' : 'Satellite'}
        </button>
      </div>

      {results.length > 0 && (
        <div className="map-results" role="listbox" aria-label="Address matches">
          {results.map((item, i) => (
            <button
              type="button"
              key={`${item.lat}-${item.lon}-${i}`}
              onClick={() => {
                stopWatch()
                setResults([])
                setGpsNote(null)
                if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
                onPick({ lat: Number(item.lat), lng: Number(item.lon), address: item.display_name })
              }}
            >
              {item.display_name}
            </button>
          ))}
        </div>
      )}

      {searchError && <p className="wk-msg wk-msg-bad" style={{ margin: 0 }}>{searchError}</p>}
      {gpsNote && (
        <div className={gpsNote.tone === 'ok' ? 'map-ok-note' : 'map-accuracy-note'}>
          {gpsNote.text}
        </div>
      )}

      <div ref={containerRef} className="map-canvas" aria-label="Site geofence map" />
      <p className="wk-hint">Click anywhere on the map to drop your site pin. Switch to <b>Satellite</b> to see your exact roof. Green circle = geofence ({Math.min(5000, Math.max(25, Number(radius) || 100))} m).</p>
    </div>
  )
}
