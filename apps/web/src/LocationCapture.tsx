import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { CheckCircle2, ExternalLink, Layers, LoaderCircle, LocateFixed, RotateCcw, Send, Square } from 'lucide-react'
import {
  LocationError,
  capturePreciseLocation,
  formatAccuracy,
  preciseLocationHelp,
  type LocationFix,
  type LocationProgress,
} from './lib/precise-location'

const STREET_TILES = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'
const SATELLITE_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
const SAT_ROADS_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}'
const SAT_LABELS_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'

type Preview = { valid: boolean; reason?: string; organization_name?: string; expires_at?: string }
type Phase = 'loading' | 'invalid' | 'ready' | 'capturing' | 'review' | 'sending' | 'sent'

function invalidText(reason?: string) {
  if (reason === 'expired') return 'This link has expired. Create a new QR code on your computer.'
  if (reason === 'org_unavailable') return 'This organisation workspace is unavailable.'
  return 'This capture link is not valid. Create a new QR code on your computer.'
}

export function LocationCapturePage() {
  const token = new URLSearchParams(window.location.search).get('token') || ''
  const [phase, setPhase] = useState<Phase>('loading')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [progress, setProgress] = useState<LocationProgress | null>(null)
  const [fix, setFix] = useState<LocationFix | null>(null)
  const [pin, setPin] = useState<{ lat: number; lng: number; moved: boolean } | null>(null)
  const [satellite, setSatellite] = useState(true)
  const [error, setError] = useState('')
  const [hint, setHint] = useState('')

  const mapBoxRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<L.Map | null>(null)
  const tileRef = useRef<L.TileLayer | null>(null)
  const roadsRef = useRef<L.TileLayer | null>(null)
  const labelsRef = useRef<L.TileLayer | null>(null)
  const liveDotRef = useRef<L.CircleMarker | null>(null)
  const accRef = useRef<L.Circle | null>(null)
  const pinRef = useRef<L.Marker | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const mapReady = phase !== 'loading' && phase !== 'invalid'

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch(`/api/location-capture?token=${encodeURIComponent(token)}`, { cache: 'no-store' })
        const body = await res.json().catch(() => ({})) as Preview & { ok?: boolean; error?: string }
        if (cancelled) return
        if (!res.ok || !body.valid) {
          setPreview(body)
          setPhase('invalid')
          return
        }
        setPreview(body)
        setPhase('ready')
      } catch {
        if (!cancelled) { setPreview({ valid: false }); setPhase('invalid') }
      }
    })()
    return () => { cancelled = true; abortRef.current?.abort() }
  }, [token])

  const mountTiles = (map: L.Map, isSat: boolean) => {
    if (tileRef.current) { tileRef.current.remove(); tileRef.current = null }
    if (roadsRef.current) { roadsRef.current.remove(); roadsRef.current = null }
    if (labelsRef.current) { labelsRef.current.remove(); labelsRef.current = null }
    if (isSat) {
      tileRef.current = L.tileLayer(SATELLITE_TILES, { attribution: '&copy; Esri World Imagery', maxNativeZoom: 18, maxZoom: 20 }).addTo(map)
      roadsRef.current = L.tileLayer(SAT_ROADS_TILES, { maxNativeZoom: 18, maxZoom: 20, opacity: 0.78, pane: 'satLabelsPane' }).addTo(map)
      labelsRef.current = L.tileLayer(SAT_LABELS_TILES, { maxNativeZoom: 18, maxZoom: 20, opacity: 0.92, pane: 'satLabelsPane' }).addTo(map)
    } else {
      tileRef.current = L.tileLayer(STREET_TILES, { attribution: '&copy; OpenStreetMap', maxNativeZoom: 19, maxZoom: 20 }).addTo(map)
    }
  }

  useEffect(() => {
    if (!mapReady || !mapBoxRef.current || mapRef.current) return
    const el = mapBoxRef.current
    const map = L.map(el, { zoomControl: true, maxZoom: 20, attributionControl: true }).setView([7.45, 3.95], 6)
    const satLabelsPane = map.createPane('satLabelsPane')
    satLabelsPane.style.zIndex = '250'
    satLabelsPane.style.pointerEvents = 'none'
    mountTiles(map, satellite)
    mapRef.current = map

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => map.invalidateSize()) : null
    ro?.observe(el)

    map.on('click', (e: L.LeafletMouseEvent) => {
      if (!pinRef.current) return
      pinRef.current.setLatLng(e.latlng)
      setPin({ lat: e.latlng.lat, lng: e.latlng.lng, moved: true })
    })

    return () => {
      ro?.disconnect()
      map.remove()
      mapRef.current = null
      tileRef.current = null
      roadsRef.current = null
      labelsRef.current = null
      liveDotRef.current = null
      accRef.current = null
      pinRef.current = null
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady])

  useEffect(() => {
    if (mapRef.current) mountTiles(mapRef.current, satellite)
  }, [satellite])

  const drawLive = (lat: number, lng: number, acc: number) => {
    const map = mapRef.current
    if (!map) return
    map.invalidateSize()
    if (!accRef.current) {
      accRef.current = L.circle([lat, lng], { radius: acc, color: '#2563eb', weight: 1.5, fillColor: '#2563eb', fillOpacity: 0.12 }).addTo(map)
    } else {
      accRef.current.setLatLng([lat, lng]); accRef.current.setRadius(acc)
    }
    if (!liveDotRef.current) {
      liveDotRef.current = L.circleMarker([lat, lng], { radius: 7, color: '#ffffff', weight: 3, fillColor: '#2563eb', fillOpacity: 1 }).addTo(map)
    } else {
      liveDotRef.current.setLatLng([lat, lng])
    }
    const zoom = acc <= 30 ? 19 : acc <= 100 ? 18 : acc <= 500 ? 16 : 14
    map.setView([lat, lng], Math.max(zoom, Math.min(map.getZoom(), 20)), { animate: true })
  }

  const placePin = (lat: number, lng: number) => {
    const map = mapRef.current
    if (!map) return
    map.invalidateSize()
    if (liveDotRef.current) { liveDotRef.current.remove(); liveDotRef.current = null }
    const icon = L.divIcon({
      className: 'reg-pin-icon',
      html: '<span class="reg-pin-ring"></span><span class="reg-pin-dot"></span>',
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    })
    if (!pinRef.current) {
      const m = L.marker([lat, lng], { draggable: true, icon, zIndexOffset: 1000 }).addTo(map)
      m.on('dragend', () => {
        const p = m.getLatLng()
        setPin({ lat: p.lat, lng: p.lng, moved: true })
      })
      pinRef.current = m
    } else {
      pinRef.current.setLatLng([lat, lng])
    }
    map.setView([lat, lng], 19, { animate: true })
  }

  const start = async () => {
    setError(''); setHint(''); setFix(null); setPin(null); setProgress(null)
    if (pinRef.current) { pinRef.current.remove(); pinRef.current = null }
    setPhase('capturing')
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const result = await capturePreciseLocation({
        minMs: 7000,
        maxMs: 28000,
        targetAccuracy: 10,
        signal: ctrl.signal,
        onProgress: p => {
          setProgress(p)
          drawLive(p.lat, p.lng, p.accuracy)
          if (p.coarseOnly && p.elapsedMs > 5000) setHint(preciseLocationHelp())
        },
      })
      setFix(result)
      setPin({ lat: result.lat, lng: result.lng, moved: false })
      drawLive(result.lat, result.lng, result.accuracy)
      placePin(result.lat, result.lng)
      if (result.coarseOnly || result.accuracy >= 500) setHint(preciseLocationHelp())
      else if (result.accuracy > 30) setHint('Indoor roof signal is slightly wide. Step near the entrance/doorway and tap Retake for an even tighter lock — or drag the blue pin onto your exact building.')
      setPhase('review')
    } catch (err) {
      if (err instanceof LocationError && err.code === 'aborted') { setPhase('ready'); return }
      if (err instanceof LocationError && err.code === 'denied') {
        setError('Location is blocked for this browser. Tap the lock icon next to the address bar → Permissions → Location → Allow, then tap Start again.')
      } else if (err instanceof LocationError && err.code === 'unavailable') {
        setError('Your phone returned no location. Turn on Location (and Google Location Accuracy on Android), then tap Start again.')
      } else {
        setError(err instanceof Error ? err.message : 'Could not read your location.')
      }
      setPhase('ready')
    } finally {
      abortRef.current = null
    }
  }

  const send = async () => {
    if (!pin || !fix) return
    setPhase('sending'); setError('')
    try {
      const res = await fetch('/api/location-capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          latitude: Number(pin.lat.toFixed(6)),
          longitude: Number(pin.lng.toFixed(6)),
          accuracy: fix.accuracy,
          samples: Math.min(500, Math.max(1, fix.samples)),
        }),
      })
      const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (!res.ok || !body.ok) throw new Error(body.error || 'Could not send the location.')
      setPhase('sent')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send the location.')
      setPhase('review')
    }
  }

  const live = progress
  const quality = fix ? fix.accuracy : live?.accuracy ?? Infinity
  const tone = quality <= 15 ? 'ok' : quality <= 40 ? 'warn' : 'bad'

  return (
    <div className="cap-page">
      <header className="cap-head">
        <div className="cap-head-brand">
          <svg width="28" height="28" viewBox="0 0 512 512" aria-hidden="true">
            <rect width="512" height="512" rx="116" fill="#2563EB" />
            <path d="M256 88L124 136v112c0 84 56 149 132 176 76-27 132-92 132-176V136L256 88z" fill="#FFFFFF" />
            <path d="M190 258l46 46 88-92" fill="none" stroke="#2563EB" strokeWidth="44" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <div>
            <b>Set office location</b>
            {preview?.organization_name && <small>{preview.organization_name}</small>}
          </div>
        </div>
        {mapReady && (
          <button type="button" className="wk-btn wk-ghost wk-small" onClick={() => setSatellite(s => !s)}>
            <Layers size={14} /> {satellite ? 'Street' : 'Satellite'}
          </button>
        )}
      </header>

      {phase === 'loading' && <p className="cap-note"><LoaderCircle size={16} className="spin" /> Checking link…</p>}

      {phase === 'invalid' && <p className="cap-alert cap-bad">{invalidText(preview?.reason)}</p>}

      {mapReady && (
        <>
          {phase === 'sent' ? (
            <div className="cap-done">
              <CheckCircle2 size={32} />
              <b>Location sent to your computer</b>
              <p>Look at your laptop screen — the exact pin is now on the map. Click <b>Save site &amp; activate geofence</b> there.</p>
              <button type="button" className="wk-btn wk-ghost" onClick={() => void start()}><RotateCcw size={15} /> Capture again</button>
            </div>
          ) : (
            <p className="cap-note">
              Stand <b>inside the office or at the gate</b> and tap <b>Start GPS capture</b>. Your phone’s GPS will sample and average your exact spot.
            </p>
          )}

          <div ref={mapBoxRef} className="cap-map" />

          {(phase === 'capturing' || phase === 'review' || phase === 'sending') && (
            <div className={`cap-meter cap-${tone}`} role="status" aria-live="polite">
              <div>
                <span>Accuracy</span>
                <b>{Number.isFinite(quality) ? formatAccuracy(quality) : 'Waiting…'}</b>
              </div>
              <div>
                <span>Readings</span>
                <b>{fix?.samples ?? live?.samples ?? 0}</b>
              </div>
              <div>
                <span>Time</span>
                <b>{Math.round(((fix?.elapsedMs ?? live?.elapsedMs) || 0) / 1000)}s</b>
              </div>
            </div>
          )}

          {phase === 'review' && pin && (
            <div className="cap-review-bar">
              <span>
                {pin.moved ? 'Pin adjusted. ' : 'Averaged GPS lock ready. '}
                Tap or drag the blue dot if you want to nudge it onto your exact roof.
              </span>
              <a
                className="wk-btn wk-ghost wk-small"
                style={{ textDecoration: 'none' }}
                href={`https://www.google.com/maps/search/?api=1&query=${pin.lat.toFixed(6)},${pin.lng.toFixed(6)}`}
                target="_blank"
                rel="noreferrer"
              >
                Verify on Google Maps <ExternalLink size={12} />
              </a>
            </div>
          )}

          {hint && <p className="cap-alert cap-warn">{hint}</p>}
          {error && <p className="cap-alert cap-bad" role="alert">{error}</p>}

          <div className="cap-actions">
            {phase === 'ready' && (
              <button type="button" className="wk-btn cap-primary" onClick={() => void start()}>
                <LocateFixed size={17} /> Start GPS capture
              </button>
            )}
            {phase === 'capturing' && (
              <button type="button" className="wk-btn wk-ghost cap-primary" onClick={() => abortRef.current?.abort()}>
                <Square size={14} /> Stop
              </button>
            )}
            {(phase === 'review' || phase === 'sending') && (
              <>
                <button type="button" className="wk-btn cap-primary" disabled={phase === 'sending'} onClick={() => void send()}>
                  {phase === 'sending' ? <LoaderCircle size={16} className="spin" /> : <Send size={16} />} Send to computer
                </button>
                <button type="button" className="wk-btn wk-ghost" disabled={phase === 'sending'} onClick={() => void start()}>
                  <RotateCcw size={15} /> Retake
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}
