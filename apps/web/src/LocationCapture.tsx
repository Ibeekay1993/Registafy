import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { CheckCircle2, ClipboardPaste, Crosshair, ExternalLink, Layers, LoaderCircle, LocateFixed, MapPin, RotateCcw, Search, Send, Square } from 'lucide-react'
import {
  LOCATION_SOURCE_LABEL,
  LocationError,
  capturePreciseLocation,
  distanceMeters,
  formatAccuracy,
  isValidCoordinatePair,
  preciseLocationHelp,
  reverseGeocodeLive,
  type LivePlaceLabel,
  type LocationFix,
  type LocationProgress,
} from './lib/precise-location'

const STREET_TILES = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'
const SATELLITE_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
const SAT_ROADS_TILES = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}'
const OSM_LABELS_TILES = 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager_only_labels/{z}/{x}/{y}{r}.png'

type CaptureSource = 'device_gps' | 'google_maps_pin' | 'google_maps_query' | 'google_maps_viewport' | 'manual_pin'
type Preview = { valid: boolean; reason?: string; organization_name?: string; expires_at?: string }
type Phase = 'loading' | 'invalid' | 'ready' | 'capturing' | 'review' | 'sending' | 'sent'

type TargetPoint = {
  lat: number
  lng: number
  source: CaptureSource
  gpsAccuracyM: number | null // non-null ONLY when source === 'device_gps'
}

function invalidText(reason?: string) {
  if (reason === 'expired') return 'This link has expired. Create a new QR code on your computer.'
  if (reason === 'org_unavailable') return 'This organisation workspace is unavailable.'
  return 'This capture link is not valid. Create a new QR code on your computer.'
}

function parseInlineCoords(input: string): { lat: number; lng: number; source: CaptureSource } | null {
  let s = input.trim()
  try { s = decodeURIComponent(s) } catch { /* keep raw */ }
  const pin3d = s.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
  if (pin3d) {
    const lat = Number(pin3d[1]), lng = Number(pin3d[2])
    if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_pin' }
  }
  const qp = s.match(/[?&](?:q|query|ll|center|destination|markers)=(?:loc:)?(-?\d{1,2}\.\d+)[,\s+|]+(-?\d{1,3}\.\d+)/)
  if (qp) {
    const lat = Number(qp[1]), lng = Number(qp[2])
    if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_query' }
  }
  const at = s.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/)
  if (at) {
    const lat = Number(at[1]), lng = Number(at[2])
    if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_viewport' }
  }
  const raw = s.match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/)
  if (raw) {
    const lat = Number(raw[1]), lng = Number(raw[2])
    if (isValidCoordinatePair(lat, lng)) return { lat, lng, source: 'google_maps_query' }
  }
  return null
}

function extractMapsUrl(input: string): string | null {
  const m = input.match(/https:\/\/(?:maps\.app\.goo\.gl\/[^\s]+|goo\.gl\/maps\/[^\s]+|(?:www\.|maps\.)?google\.com(?:\.ng)?\/maps[^\s]*)/i)
  return m ? m[0].replace(/[),.;!]+$/, '') : null
}

export function LocationCapturePage() {
  const token = new URLSearchParams(window.location.search).get('token') || ''
  const [phase, setPhase] = useState<Phase>('loading')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [progress, setProgress] = useState<LocationProgress | null>(null)
  const [fix, setFix] = useState<LocationFix | null>(null)
  const [target, setTarget] = useState<TargetPoint | null>(null)
  const [livePlace, setLivePlace] = useState<LivePlaceLabel | null>(null)
  const [lookingUpPlace, setLookingUpPlace] = useState(false)
  const [satellite, setSatellite] = useState(true)
  const [pasteInput, setPasteInput] = useState('')
  const [resolvingLink, setResolvingLink] = useState(false)
  const [error, setError] = useState('')
  const [hint, setHint] = useState('')

  const mapBoxRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<L.Map | null>(null)
  const tileRef = useRef<L.TileLayer | null>(null)
  const roadsRef = useRef<L.TileLayer | null>(null)
  const labelsRef = useRef<L.TileLayer | null>(null)
  const liveDotRef = useRef<L.CircleMarker | null>(null)
  const accRef = useRef<L.Circle | null>(null)
  const programmaticMoveRef = useRef(false)
  const baseOriginRef = useRef<{ lat: number; lng: number } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const geoTimerRef = useRef<number | null>(null)
  const geoAbortRef = useRef<AbortController | null>(null)

  const mapReady = phase !== 'loading' && phase !== 'invalid'

  // Reverse geocoding updates human-readable street HUD ONLY — never modifies target coordinates.
  const schedulePlaceLookup = (lat: number, lng: number, immediate = false) => {
    if (geoTimerRef.current !== null) window.clearTimeout(geoTimerRef.current)
    geoAbortRef.current?.abort()
    setLookingUpPlace(true)
    geoTimerRef.current = window.setTimeout(async () => {
      const ctrl = new AbortController()
      geoAbortRef.current = ctrl
      const res = await reverseGeocodeLive(lat, lng, ctrl.signal)
      if (!ctrl.signal.aborted) {
        setLivePlace(res)
        setLookingUpPlace(false)
      }
    }, immediate ? 20 : 420)
  }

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
    return () => {
      cancelled = true
      abortRef.current?.abort()
      geoAbortRef.current?.abort()
      if (geoTimerRef.current !== null) window.clearTimeout(geoTimerRef.current)
    }
  }, [token])

  const mountTiles = (map: L.Map, isSat: boolean) => {
    if (tileRef.current) { tileRef.current.remove(); tileRef.current = null }
    if (roadsRef.current) { roadsRef.current.remove(); roadsRef.current = null }
    if (labelsRef.current) { labelsRef.current.remove(); labelsRef.current = null }
    if (isSat) {
      tileRef.current = L.tileLayer(SATELLITE_TILES, { attribution: '&copy; Esri &middot; &copy; OSM', maxNativeZoom: 18, maxZoom: 20 }).addTo(map)
      roadsRef.current = L.tileLayer(SAT_ROADS_TILES, { maxNativeZoom: 18, maxZoom: 20, opacity: 0.55, pane: 'satLabelsPane' }).addTo(map)
      labelsRef.current = L.tileLayer(OSM_LABELS_TILES, { subdomains: 'abcd', maxNativeZoom: 19, maxZoom: 20, opacity: 0.98, pane: 'satLabelsPane' }).addTo(map)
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

    // When the user pans the map by ≥ 4 m, record it honestly as a manual_pin (gpsAccuracyM: null).
    map.on('moveend', () => {
      const c = map.getCenter()
      if (programmaticMoveRef.current) {
        programmaticMoveRef.current = false
        schedulePlaceLookup(c.lat, c.lng, true)
        return
      }
      const base = baseOriginRef.current
      const movedEnough = !base || distanceMeters(base.lat, base.lng, c.lat, c.lng) >= 4
      if (movedEnough) {
        setTarget({ lat: c.lat, lng: c.lng, source: 'manual_pin', gpsAccuracyM: null })
      }
      schedulePlaceLookup(c.lat, c.lng, false)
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
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady])

  useEffect(() => {
    if (mapRef.current) mountTiles(mapRef.current, satellite)
  }, [satellite])

  const moveMapTo = (lat: number, lng: number, zoom: number) => {
    const map = mapRef.current
    if (!map) return
    map.invalidateSize()
    programmaticMoveRef.current = true
    map.setView([lat, lng], zoom, { animate: true })
  }

  const drawLive = (lat: number, lng: number, acc: number, showDot = true) => {
    const map = mapRef.current
    if (!map) return
    const good = acc <= 35
    if (!accRef.current) {
      accRef.current = L.circle([lat, lng], {
        radius: Math.min(acc, 5000),
        color: good ? '#2563eb' : '#d97706',
        weight: 1.5,
        dashArray: good ? undefined : '4 4',
        fillColor: good ? '#2563eb' : '#d97706',
        fillOpacity: 0.1,
      }).addTo(map)
    } else {
      accRef.current.setLatLng([lat, lng])
      accRef.current.setRadius(Math.min(acc, 5000))
      accRef.current.setStyle({
        color: good ? '#2563eb' : '#d97706',
        fillColor: good ? '#2563eb' : '#d97706',
        dashArray: good ? undefined : '4 4',
      })
    }
    if (!showDot) {
      if (liveDotRef.current) { liveDotRef.current.remove(); liveDotRef.current = null }
    } else if (!liveDotRef.current) {
      liveDotRef.current = L.circleMarker([lat, lng], { radius: 6, color: '#ffffff', weight: 2, fillColor: '#2563eb', fillOpacity: 0.9 }).addTo(map)
    } else {
      liveDotRef.current.setLatLng([lat, lng])
    }
    const zoom = acc <= 35 ? 19 : acc <= 100 ? 18 : acc <= 600 ? 16 : 14
    moveMapTo(lat, lng, Math.max(zoom, Math.min(map.getZoom(), 20)))
  }

  const start = async () => {
    setError(''); setHint(''); setFix(null); setTarget(null); setProgress(null)
    setPhase('capturing')
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const result = await capturePreciseLocation({
        minMs: 5000,
        maxMs: 20000,
        targetAccuracy: 15,
        signal: ctrl.signal,
        onProgress: p => {
          setProgress(p)
          drawLive(p.lat, p.lng, p.accuracy)
          schedulePlaceLookup(p.lat, p.lng, false)
          if (p.coarseOnly && p.elapsedMs >= 4000) setHint(preciseLocationHelp())
        },
      })
      setFix(result)
      baseOriginRef.current = { lat: result.lat, lng: result.lng }
      drawLive(result.lat, result.lng, result.accuracy, false)
      moveMapTo(result.lat, result.lng, result.accuracy <= 60 ? 19 : 17)
      schedulePlaceLookup(result.lat, result.lng, true)

      if (result.accuracy <= 35 && !result.coarseOnly) {
        // Honest device GPS reading within tight 35 m site-setup threshold.
        setTarget({ lat: result.lat, lng: result.lng, source: 'device_gps', gpsAccuracyM: result.accuracy })
        if (result.accuracy > 20) {
          setHint(`Device GPS reported ${formatAccuracy(result.accuracy)} uncertainty. Confirm the center pin sits on your workplace building before sending.`)
        }
      } else {
        // Do NOT auto-accept a > 35 m reading as a valid site pin! Require explicit visual placement or a verified pin.
        setTarget(null)
        if (result.accuracy >= 100) setSatellite(false)
        setHint(preciseLocationHelp())
      }
      setPhase('review')
    } catch (err) {
      if (err instanceof LocationError && err.code === 'aborted') { setPhase('ready'); return }
      if (err instanceof LocationError && err.code === 'denied') {
        setError('Location is blocked for this browser. Tap the lock icon next to the address bar → Permissions → Location → Allow, then tap Start again.')
      } else if (err instanceof LocationError && err.code === 'unavailable') {
        setError('Your phone browser returned no location fix. Slide the map to place the center pin on your building, or paste your building’s Google Maps link below.')
      } else {
        setError(err instanceof Error ? err.message : 'Could not read your location.')
      }
      setPhase('ready')
    } finally {
      abortRef.current = null
    }
  }

  const resolvePasted = async (override?: string) => {
    const q = (override ?? pasteInput).trim()
    if (q.length < 4) return
    setError(''); setHint('')
    const inline = parseInlineCoords(q)
    if (inline) {
      abortRef.current?.abort()
      if (accRef.current) { accRef.current.remove(); accRef.current = null }
      if (liveDotRef.current) { liveDotRef.current.remove(); liveDotRef.current = null }
      baseOriginRef.current = { lat: inline.lat, lng: inline.lng }
      setFix(null)
      setTarget({ lat: inline.lat, lng: inline.lng, source: inline.source, gpsAccuracyM: null })
      if (inline.source === 'google_maps_viewport') {
        setHint('This link contains a map camera center (@lat,lng), not a dropped building pin. Verify the center pin sits on your actual building before sending.')
      }
      setSatellite(true)
      setPhase('review')
      window.setTimeout(() => moveMapTo(inline.lat, inline.lng, 19), 50)
      return
    }
    const url = extractMapsUrl(q)
    if (!url) {
      setError('Paste a Google Maps Share link (https://maps.app.goo.gl/…) or exact lat, lng.')
      return
    }
    abortRef.current?.abort()
    setResolvingLink(true)
    try {
      const res = await fetch('/api/location-capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, action: 'resolveMapLink', url }),
      })
      const body = await res.json().catch(() => ({})) as {
        ok?: boolean
        error?: string
        data?: { lat: number | null; lng: number | null; coordKind?: 'pin' | 'query' | 'viewport' | null }
      }
      if (!res.ok || !body.ok || body.data?.lat == null || body.data?.lng == null || !isValidCoordinatePair(body.data.lat, body.data.lng)) {
        throw new Error(body.error || 'Could not read valid coordinates from that Google Maps link.')
      }
      const kind = body.data.coordKind
      const src: CaptureSource = kind === 'pin' ? 'google_maps_pin' : kind === 'query' ? 'google_maps_query' : 'google_maps_viewport'
      const pt = { lat: body.data.lat, lng: body.data.lng }
      if (accRef.current) { accRef.current.remove(); accRef.current = null }
      if (liveDotRef.current) { liveDotRef.current.remove(); liveDotRef.current = null }
      baseOriginRef.current = pt
      setFix(null)
      setTarget({ lat: pt.lat, lng: pt.lng, source: src, gpsAccuracyM: null })
      if (src === 'google_maps_viewport') {
        setHint('This link resolved to a map camera center (@lat,lng), which can differ from the building entrance. Confirm the center pin on your building before sending.')
      }
      setSatellite(true)
      setPhase('review')
      window.setTimeout(() => moveMapTo(pt.lat, pt.lng, 19), 50)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open that Google Maps link.')
    } finally {
      setResolvingLink(false)
    }
  }

  // Honest payload: accuracy is sent ONLY when source === 'device_gps'; otherwise null (never fabricated 5 m / 15 m).
  const send = async () => {
    if (!target) return
    setPhase('sending'); setError('')
    try {
      const res = await fetch('/api/location-capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          latitude: Number(target.lat.toFixed(6)),
          longitude: Number(target.lng.toFixed(6)),
          source: target.source,
          accuracy: target.source === 'device_gps' ? target.gpsAccuracyM : null,
          samples: target.source === 'device_gps' && fix ? Math.min(500, Math.max(1, fix.samples)) : 1,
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
  const gpsQuality = target?.source === 'device_gps' && target.gpsAccuracyM != null
    ? target.gpsAccuracyM
    : fix?.accuracy ?? live?.accuracy ?? Infinity
  const tone = target
    ? (target.source === 'device_gps' && (target.gpsAccuracyM ?? 99) <= 20 ? 'ok' : 'warn')
    : (gpsQuality <= 20 ? 'ok' : gpsQuality <= 35 ? 'warn' : 'bad')
  const showCrosshair = phase === 'review' || Boolean(target)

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
            <Layers size={14} /> {satellite ? 'Street map' : 'Satellite'}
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
              <b>Coordinates sent to your computer</b>
              <p>Review the coordinates and provenance on your computer, check the verification box, and click <b>Save site</b>.</p>
              <button type="button" className="wk-btn wk-ghost" onClick={() => void start()}><RotateCcw size={15} /> Capture again</button>
            </div>
          ) : (
            <p className="cap-note">
              <Crosshair size={15} /> Capture via <b>device GPS</b>, position the <b>center pin</b> manually on your building, or paste a <b>Google Maps link</b>.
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
            <div ref={mapBoxRef} className="cap-map" />
            {showCrosshair && (
              <div className="map-crosshair" aria-hidden="true">
                <span className="map-crosshair-pin" />
                <span className="map-crosshair-dot" />
              </div>
            )}
          </div>

          {(phase === 'capturing' || phase === 'review' || phase === 'sending' || target) && (
            <div className={`cap-meter cap-${tone}`} role="status" aria-live="polite">
              <div>
                <span>Source</span>
                <b style={{ fontSize: 13 }}>{target ? LOCATION_SOURCE_LABEL[target.source] : 'GPS sampling'}</b>
              </div>
              <div>
                <span>GPS uncertainty</span>
                <b>
                  {target
                    ? (target.source === 'device_gps' && target.gpsAccuracyM != null ? formatAccuracy(target.gpsAccuracyM) : 'Not GPS')
                    : (Number.isFinite(gpsQuality) ? formatAccuracy(gpsQuality) : 'Waiting…')}
                </b>
              </div>
              <div>
                <span>Coordinates</span>
                <b className="mono" style={{ fontSize: 12 }}>
                  {target ? `${target.lat.toFixed(5)}, ${target.lng.toFixed(5)}` : 'Unconfirmed'}
                </b>
              </div>
            </div>
          )}

          {phase === 'review' && !target && fix && (
            <p className="cap-alert cap-bad" role="alert">
              <b>Rejected {formatAccuracy(fix.accuracy)} device reading for automatic pinning:</b> uncertainty exceeds the 35 m site-setup threshold. Either slide the map so your workplace building sits under the center pin (saves as <b>Manual map pin</b>) or paste your building’s Google Maps link below.
            </p>
          )}

          {hint && <p className="cap-alert cap-warn">{hint}</p>}
          {error && <p className="cap-alert cap-bad" role="alert">{error}</p>}

          {target && phase !== 'sent' && (
            <div className="cap-review-bar">
              <span>
                {livePlace?.cleanAddress
                  ? <><b>{livePlace.cleanAddress}</b> (address hint only — coordinates stay exact)</>
                  : 'Confirm the center pin sits directly on your workplace building.'}
              </span>
              <a
                className="wk-btn wk-ghost wk-small"
                style={{ textDecoration: 'none' }}
                href={`https://www.google.com/maps/search/?api=1&query=${target.lat.toFixed(6)},${target.lng.toFixed(6)}`}
                target="_blank"
                rel="noreferrer"
              >
                Check on Google Maps <ExternalLink size={12} />
              </a>
            </div>
          )}

          <div className="cap-actions">
            {phase === 'ready' && !target && (
              <button type="button" className="wk-btn cap-primary" onClick={() => void start()}>
                <LocateFixed size={17} /> Start GPS capture
              </button>
            )}
            {phase === 'ready' && target && (
              <>
                <button type="button" className="wk-btn cap-primary" onClick={() => setPhase('review')}>
                  <CheckCircle2 size={16} /> Review selected pin
                </button>
                <button type="button" className="wk-btn wk-ghost" onClick={() => void start()}>
                  <LocateFixed size={16} /> Use GPS
                </button>
              </>
            )}
            {phase === 'capturing' && (
              <button type="button" className="wk-btn wk-ghost cap-primary" onClick={() => abortRef.current?.abort()}>
                <Square size={14} /> Stop
              </button>
            )}
            {(phase === 'review' || phase === 'sending') && (
              <>
                <button
                  type="button"
                  className="wk-btn cap-primary"
                  disabled={phase === 'sending' || !target}
                  onClick={() => void send()}
                >
                  {phase === 'sending' ? <LoaderCircle size={16} className="spin" /> : <Send size={16} />}{' '}
                  Send to computer
                </button>
                <button type="button" className="wk-btn wk-ghost" disabled={phase === 'sending'} onClick={() => void start()}>
                  <RotateCcw size={15} /> Retry GPS
                </button>
              </>
            )}
          </div>

          {phase !== 'sent' && (
            <div className="cap-indoor-gmaps">
              <div className="wk-btn-row" style={{ marginBottom: 8 }}>
                <a
                  className="wk-btn wk-ghost wk-small"
                  style={{ textDecoration: 'none' }}
                  href="https://www.google.com/maps"
                  target="_blank"
                  rel="noreferrer"
                >
                  1. Open Google Maps <ExternalLink size={12} />
                </a>
                <button
                  type="button"
                  className="wk-btn wk-ghost wk-small"
                  onClick={async () => {
                    try {
                      const clip = (await navigator.clipboard.readText()).trim()
                      if (clip) { setPasteInput(clip); await resolvePasted(clip) }
                    } catch { /* user can paste manually into input */ }
                  }}
                >
                  <ClipboardPaste size={13} /> 2. Paste from Google Maps
                </button>
              </div>
              <div className="cap-paste-row">
                <input
                  value={pasteInput}
                  onChange={e => setPasteInput(e.target.value)}
                  onPaste={e => {
                    const p = e.clipboardData.getData('text').trim()
                    if (p && (extractMapsUrl(p) || parseInlineCoords(p))) {
                      window.setTimeout(() => void resolvePasted(p), 40)
                    }
                  }}
                  onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void resolvePasted() } }}
                  placeholder="Or paste Google Maps Share link / lat, lng here"
                  aria-label="Paste Google Maps Share link"
                />
                <button type="button" className="wk-btn wk-ghost wk-small" disabled={resolvingLink || !pasteInput.trim()} onClick={() => void resolvePasted()}>
                  {resolvingLink ? <LoaderCircle size={14} className="spin" /> : <Search size={14} />} Pin
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}
