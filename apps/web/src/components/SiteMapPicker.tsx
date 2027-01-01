import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { CheckCircle2, Layers, LoaderCircle, LocateFixed, Search, Square, X } from 'lucide-react'

type GeoResult = {
  display_name: string
  lat: string
  lon: string
}

const DEFAULT_LAT = 7.3775
const DEFAULT_LNG = 3.9470

const STREET_TILES = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'
const SATELLITE_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'

function shortAddress(data: { display_name?: string; address?: Record<string, string> }): string {
  const a = data.address || {}
  const road = [a.house_number, a.road || a.pedestrian || a.neighbourhood || a.suburb].filter(Boolean).join(' ')
  const city = a.city || a.town || a.village || a.county || a.state_district || ''
  const state = a.state || ''
  const compact = [road, city, state].filter(Boolean).join(', ')
  return (compact || data.display_name || '').slice(0, 180)
}

export function SiteMapPicker({
  latitude,
  longitude,
  radius,
  address,
  onPick,
}: {
  latitude: string
  longitude: string
  radius: number
  address?: string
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

  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [geocoding, setGeocoding] = useState(false)
  const [locating, setLocating] = useState(false)
  const [satellite, setSatellite] = useState(false)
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

  // Throttled Nominatim reverse geocoding (respects 1 req/sec policy, graceful fallback).
  const reverseGeocode = async (lat: number, lng: number) => {
    const now = Date.now()
    if (now - lastGeoAtRef.current < 1100) return
    lastGeoAtRef.current = now
    setGeocoding(true)
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&addressdetails=1&lat=${lat}&lon=${lng}`,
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
    if (opts?.source) setPinSource(opts.source)
    onPickRef.current({ lat, lng, ...(opts?.address ? { address: opts.address } : {}) })
    const map = mapRef.current
    if (map && opts?.zoom) map.setView([lat, lng], Math.max(map.getZoom(), opts.zoom), { animate: true })
    if (!opts?.address && !opts?.skipReverse) void reverseGeocode(lat, lng)
  }

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return
    const startLat = hasCoords ? parsedLat : DEFAULT_LAT
    const startLng = hasCoords ? parsedLng : DEFAULT_LNG
    const map = L.map(containerRef.current, { scrollWheelZoom: true }).setView([startLat, startLng], hasCoords ? 17 : 12)

    const tiles = L.tileLayer(STREET_TILES, {
      attribution: '&copy; OpenStreetMap',
      maxZoom: 20,
    }).addTo(map)

    const pinIcon = L.divIcon({
      className: 'reg-pin-icon',
      html: '<span class="reg-pin-dot"></span>',
      iconSize: [22, 22],
      iconAnchor: [11, 11],
    })

    const pin = L.marker([startLat, startLng], { draggable: true, icon: pinIcon }).addTo(map)
    pin.on('dragend', () => {
      const pos = pin.getLatLng()
      stopWatch()
      applyPin(pos.lat, pos.lng, { source: { tone: 'ok', label: 'Manual pin · drag anytime' } })
    })

    const fence = L.circle([startLat, startLng], {
      radius: Math.max(25, radius || 100),
      color: '#2563eb',
      weight: 2,
      fillColor: '#2563eb',
      fillOpacity: 0.14,
    }).addTo(map)

    map.on('click', (e: L.LeafletMouseEvent) => {
      stopWatch()
      applyPin(e.latlng.lat, e.latlng.lng, { source: { tone: 'ok', label: 'Manual pin · drag anytime' } })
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
      maxZoom: 20,
    }).addTo(map)
    if (markerRef.current) markerRef.current.setZIndexOffset(500)
    if (circleRef.current) circleRef.current.bringToFront()
  }, [satellite])

  useEffect(() => {
    const map = mapRef.current
    const marker = markerRef.current
    const circle = circleRef.current
    if (!map || !marker || !circle) return
    circle.setRadius(Math.max(25, radius || 100))
    if (hasCoords) {
      marker.setLatLng([parsedLat, parsedLng])
      circle.setLatLng([parsedLat, parsedLng])
      map.panTo([parsedLat, parsedLng], { animate: true })
    }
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

  const searchAddress = async () => {
    const q = query.trim()
    if (q.length < 3) return
    setSearchError(''); setResults([])
    const parsed = parseCoordinatesOrMapsLink(q)
    if (parsed) {
      stopWatch()
      applyPin(parsed.lat, parsed.lng, { source: { tone: 'ok', label: 'Coordinates placed' }, zoom: 18 })
      return
    }
    setSearching(true)
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`, {
        headers: { 'Accept-Language': 'en' },
      })
      if (!res.ok) throw new Error('Search failed')
      const data = await res.json() as GeoResult[]
      if (!Array.isArray(data) || data.length === 0) {
        setSearchError('No matching street found. Try a nearby landmark or switch to Satellite and drag the pin to your roof.')
      } else {
        setResults(data)
      }
    } catch {
      setSearchError('Address search is unavailable right now. Drag the pin on Satellite view.')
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
            label: `Only approximate network location (${fmt}) is available indoors — pin not saved. Step near a window/gate for satellite GPS, or switch to Satellite and drag the blue pin onto your roof.`,
          })
        },
        () => {
          setPinSource({
            tone: 'warn',
            label: 'No GPS signal received. Make sure device Location is turned ON, step outdoors/near a window, or switch to Satellite and drag the blue pin to your roof.',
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
          zoom: 18,
        })
      } else {
        if (accCircleRef.current) { accCircleRef.current.remove(); accCircleRef.current = null }
        if (mapRef.current) mapRef.current.setView([bestCoords.lat, bestCoords.lng], finalAcc <= 200 ? 17 : 14, { animate: true })
        setPinSource({
          tone: 'warn',
          label: `Blocked weak network location (${fmtAcc}) — pin not saved. Stand outdoors with a phone & tap My GPS, or switch to Satellite and drag the blue pin onto your roof.`,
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
              zoom: 18,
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
          setSearchError('Location permission denied. Enable Location in your browser/phone settings and retry.')
        } else if (err.code === err.TIMEOUT) {
          panNetworkFallback()
        } else {
          setPinSource(null)
          setSearchError('Location unavailable. Search your street or switch to Satellite and drag the pin to your roof.')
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
            placeholder="Search street, landmark, or paste lat, lng"
            aria-label="Search site address"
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
                  source: { tone: 'ok', label: 'Address found · switch to Satellite & drag to exact roof' },
                  zoom: 17,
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
              <b>{geocoding ? 'Finding street name…' : address || 'Pinned location'}</b>
              <small className="mono">{parsedLat.toFixed(6)}, {parsedLng.toFixed(6)} · {radius} m radius</small>
            </div>
          </>
        ) : (
          <span className="wk-hint" style={{ margin: 0 }}>
            Tap <b>My GPS</b> on a phone at the office gate, or search your street and drag the blue dot onto your roof.
          </span>
        )}
      </div>
    </div>
  )
}
