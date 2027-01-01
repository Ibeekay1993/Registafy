import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { LoaderCircle, MapPin, Search } from 'lucide-react'

type GeoResult = {
  display_name: string
  lat: string
  lon: string
}

const DEFAULT_LAT = 7.3775
const DEFAULT_LNG = 3.9470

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
  const markerRef = useRef<L.CircleMarker | null>(null)
  const circleRef = useRef<L.Circle | null>(null)

  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [results, setResults] = useState<GeoResult[]>([])
  const [searchError, setSearchError] = useState('')
  const [gpsWarning, setGpsWarning] = useState('')

  const parsedLat = Number(latitude)
  const parsedLng = Number(longitude)
  const hasCoords = latitude.trim() !== '' && longitude.trim() !== '' && Number.isFinite(parsedLat) && Number.isFinite(parsedLng)

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return
    const startLat = hasCoords ? parsedLat : DEFAULT_LAT
    const startLng = hasCoords ? parsedLng : DEFAULT_LNG
    const map = L.map(containerRef.current, { scrollWheelZoom: true }).setView([startLat, startLng], hasCoords ? 16 : 12)

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap',
      maxZoom: 19,
    }).addTo(map)

    const pin = L.circleMarker([startLat, startLng], {
      radius: 8,
      color: '#ffffff',
      weight: 2,
      fillColor: '#b86b3f',
      fillOpacity: 1,
    }).addTo(map)

    const fence = L.circle([startLat, startLng], {
      radius: Math.max(25, radius || 100),
      color: '#143b32',
      weight: 2,
      fillColor: '#143b32',
      fillOpacity: 0.14,
    }).addTo(map)

    map.on('click', (e: L.LeafletMouseEvent) => {
      setGpsWarning('')
      onPick({ lat: e.latlng.lat, lng: e.latlng.lng })
    })

    mapRef.current = map
    markerRef.current = pin
    circleRef.current = fence

    return () => {
      map.remove()
      mapRef.current = null
      markerRef.current = null
      circleRef.current = null
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
      map.setView(pos, Math.max(map.getZoom(), 16), { animate: true })
    }
  }, [hasCoords, parsedLat, parsedLng, radius])

  const searchAddress = async () => {
    const q = query.trim()
    if (q.length < 3) return
    setSearching(true); setSearchError(''); setResults([])
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`
      const res = await fetch(url, { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error('Search failed')
      const data = await res.json() as GeoResult[]
      if (!Array.isArray(data) || data.length === 0) {
        setSearchError('No matching address found. Try adding your city, or click directly on the map.')
      } else {
        setResults(data)
      }
    } catch {
      setSearchError('Address search is unavailable right now. Click directly on the map instead.')
    } finally {
      setSearching(false)
    }
  }

  const useDeviceGps = () => {
    setGpsWarning(''); setSearchError('')
    if (!navigator.geolocation) {
      setSearchError('Location is not available in this browser.')
      return
    }
    navigator.geolocation.getCurrentPosition(
      pos => {
        const acc = Math.round(pos.coords.accuracy || 0)
        onPick({ lat: pos.coords.latitude, lng: pos.coords.longitude })
        if (acc > 150) {
          const accText = acc >= 1000 ? `±${(acc / 1000).toFixed(1)} km` : `±${acc} m`
          setGpsWarning(`Browser returned an approximate network location (${accText}). Laptops use ISP IP routing (often showing Lagos instead of your city). Search your street address or click your exact building on the map.`)
        }
      },
      () => setSearchError('Location permission denied. Search your address or click on the map.'),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    )
  }

  return (
    <div className="map-picker">
      <div className="map-search-row">
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void searchAddress() } }}
          placeholder="Search street, landmark, or city (e.g. Ring Road, Ibadan)"
          aria-label="Search site address"
        />
        <button type="button" className="wk-btn wk-ghost" disabled={searching} onClick={() => void searchAddress()}>
          {searching ? <LoaderCircle size={15} className="spin" /> : <Search size={15} />} Search
        </button>
        <button type="button" className="wk-btn wk-ghost" onClick={useDeviceGps}>
          <MapPin size={15} /> My GPS
        </button>
      </div>

      {results.length > 0 && (
        <div className="map-results" role="listbox" aria-label="Address matches">
          {results.map((item, i) => (
            <button
              type="button"
              key={`${item.lat}-${item.lon}-${i}`}
              onClick={() => {
                setResults([])
                setGpsWarning('')
                onPick({ lat: Number(item.lat), lng: Number(item.lon), address: item.display_name })
              }}
            >
              {item.display_name}
            </button>
          ))}
        </div>
      )}

      {searchError && <p className="wk-msg wk-msg-bad" style={{ margin: 0 }}>{searchError}</p>}
      {gpsWarning && <div className="map-accuracy-note">{gpsWarning}</div>}

      <div ref={containerRef} className="map-canvas" aria-label="Site geofence map" />
      <p className="wk-hint">Click anywhere on the map to drop your site pin. The green circle shows your geofence radius ({Math.min(5000, Math.max(25, Number(radius) || 100))} m).</p>
    </div>
  )
}
