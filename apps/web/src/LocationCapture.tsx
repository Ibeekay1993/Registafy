import { useEffect, useRef, useState } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { CheckCircle2, Crosshair, ExternalLink, Layers, LoaderCircle, LocateFixed, RotateCcw, Search, Send, Square } from 'lucide-react'
import {
  LocationError,
  capturePreciseLocation,
  distanceMeters,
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

function parseInlineCoords(input: string): { lat: number; lng: number } | null {
  let s = input.trim()
  try { s = decodeURIComponent(s) } catch { /* keep raw */ }
  const pin3d = s.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
  if (pin3d) return { lat: Number(pin3d[1]), lng: Number(pin3d[2]) }
  const atMatch = s.match(/(?:@|[?&](?:q|query|ll|center|destination|markers)=(?:loc:)?)(-?\d{1,2}\.\d+)[,\s+|]+(-?\d{1,3}\.\d+)/)
  if (atMatch) return { lat: Number(atMatch[1]), lng: Number(atMatch[2]) }
  const raw = s.match(/^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/)
  if (raw) {
    const lat = Number(raw[1]), lng = Number(raw[2])
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng }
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
  const [target, setTarget] = useState<{ lat: number; lng: number; aimed: boolean; fromMapsLink?: boolean } | null>(null)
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
      roadsRef.current = L.tileLayer(SAT_ROADS_TILES, { maxNativeZoom: 18, maxZoom: 20, opacity: 0.82, pane: 'satLabelsPane' }).addTo(map)
      labelsRef.current = L.tileLayer(SAT_LABELS_TILES, { maxNativeZoom: 18, maxZoom: 20, opacity: 0.94, pane: 'satLabelsPane' }).addTo(map)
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

    // Uber / Bolt center-crosshair tracking: as user pans/zooms the map, update target to the exact center.
    map.on('moveend', () => {
      if (programmaticMoveRef.current) {
        programmaticMoveRef.current = false
        return
      }
      const c = map.getCenter()
      const base = baseOriginRef.current
      const movedEnough = !base || distanceMeters(base.lat, base.lng, c.lat, c.lng) >= 4
      setTarget(prev => prev ? { ...prev, lat: c.lat, lng: c.lng, aimed: prev.aimed || movedEnough } : null)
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
    const good = acc <= 80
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
    const zoom = acc <= 30 ? 19 : acc <= 100 ? 18 : acc <= 600 ? 16 : 14
    moveMapTo(lat, lng, Math.max(zoom, Math.min(map.getZoom(), 20)))
  }

  const start = async () => {
    setError(''); setHint(''); setFix(null); setTarget(null); setProgress(null)
    setPhase('capturing')
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      const result = await capturePreciseLocation({
        minMs: 6000,
        maxMs: 22000,
        targetAccuracy: 10,
        signal: ctrl.signal,
        onProgress: p => {
          setProgress(p)
          drawLive(p.lat, p.lng, p.accuracy)
          if (p.coarseOnly && p.elapsedMs >= 4000) setHint(preciseLocationHelp())
        },
      })
      setFix(result)
      baseOriginRef.current = { lat: result.lat, lng: result.lng }
      setTarget({ lat: result.lat, lng: result.lng, aimed: false })
      drawLive(result.lat, result.lng, result.accuracy, false)
      moveMapTo(result.lat, result.lng, result.accuracy <= 100 ? 19 : 17)

      if (result.accuracy >= 100 || result.coarseOnly) {
        // Switch to Street automatically when ±500 m happens so the user immediately sees their actual road!
        setSatellite(false)
        setHint(preciseLocationHelp())
      } else if (result.accuracy > 25) {
        setHint('Slide the map slightly if needed so the center target sits right on your building in front of your road.')
      }
      setPhase('review')
    } catch (err) {
      if (err instanceof LocationError && err.code === 'aborted') { setPhase('ready'); return }
      if (err instanceof LocationError && err.code === 'denied') {
        setError('Location is blocked for this browser. Tap the lock icon next to the address bar → Permissions → Location → Allow (and turn ON Precise location), then tap Start again.')
      } else if (err instanceof LocationError && err.code === 'unavailable') {
        setError('Your phone returned no location. Turn on Location (and Google Location Accuracy on Android), or paste a Google Maps Share link below.')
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
      baseOriginRef.current = inline
      setFix({ lat: inline.lat, lng: inline.lng, accuracy: 5, samples: 1, goodSamples: 1, elapsedMs: 0, coarseOnly: false })
      setTarget({ lat: inline.lat, lng: inline.lng, aimed: true, fromMapsLink: true })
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
      const body = await res.json().catch(() => ({})) as { ok?: boolean; error?: string; data?: { lat: number | null; lng: number | null } }
      if (!res.ok || !body.ok || body.data?.lat == null || body.data?.lng == null) {
        throw new Error(body.error || 'Could not read coordinates from that Google Maps link.')
      }
      const pt = { lat: body.data.lat, lng: body.data.lng }
      if (accRef.current) { accRef.current.remove(); accRef.current = null }
      if (liveDotRef.current) { liveDotRef.current.remove(); liveDotRef.current = null }
      baseOriginRef.current = pt
      setFix({ lat: pt.lat, lng: pt.lng, accuracy: 5, samples: 1, goodSamples: 1, elapsedMs: 0, coarseOnly: false })
      setTarget({ lat: pt.lat, lng: pt.lng, aimed: true, fromMapsLink: true })
      setSatellite(true)
      setPhase('review')
      window.setTimeout(() => moveMapTo(pt.lat, pt.lng, 19), 50)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open that Google Maps link.')
    } finally {
      setResolvingLink(false)
    }
  }

  const isCoarseUnconfirmed = Boolean(fix && fix.accuracy >= 100 && !target?.aimed && !target?.fromMapsLink)

  const send = async () => {
    if (!target || !fix || isCoarseUnconfirmed) return
    setPhase('sending'); setError('')
    try {
      const effectiveAcc = target.fromMapsLink ? 5 : target.aimed ? Math.min(fix.accuracy, 15) : fix.accuracy
      const res = await fetch('/api/location-capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          latitude: Number(target.lat.toFixed(6)),
          longitude: Number(target.lng.toFixed(6)),
          accuracy: effectiveAcc,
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
  const quality = target?.fromMapsLink ? 5 : fix ? fix.accuracy : live?.accuracy ?? Infinity
  const tone = quality <= 20 ? 'ok' : quality < 100 ? 'warn' : 'bad'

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
            <Layers size={14} /> {satellite ? 'Street roads' : 'Satellite'}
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
              <b>Exact location sent to your computer</b>
              <p>Check your laptop — the updated pin and street are now on the map. Click <b>Save site &amp; activate geofence</b> there.</p>
              <button type="button" className="wk-btn wk-ghost" onClick={() => void start()}><RotateCcw size={15} /> Capture again</button>
            </div>
          ) : (
            <p className="cap-note">
              <Crosshair size={15} /> Slide &amp; zoom the map so your building sits right under the <b>center target pin</b>, or tap <b>Start GPS capture</b>.
            </p>
          )}

          <div className="map-canvas-wrap">
            <div ref={mapBoxRef} className="cap-map" />
            {phase === 'review' && (
              <div className="map-crosshair" aria-hidden="true">
                <span className="map-crosshair-pin" />
                <span className="map-crosshair-dot" />
              </div>
            )}
          </div>

          {(phase === 'capturing' || phase === 'review' || phase === 'sending') && (
            <div className={`cap-meter cap-${tone}`} role="status" aria-live="polite">
              <div>
                <span>{target?.fromMapsLink ? 'Source' : target?.aimed ? 'Aimed pin' : 'GPS accuracy'}</span>
                <b>{target?.fromMapsLink ? 'Google Maps (~1 m)' : target?.aimed && quality >= 100 ? 'Hand-aimed' : Number.isFinite(quality) ? formatAccuracy(quality) : 'Waiting…'}</b>
              </div>
              <div>
                <span>Readings</span>
                <b>{fix?.samples ?? live?.samples ?? 0}</b>
              </div>
              <div>
                <span>Coordinates</span>
                <b className="mono" style={{ fontSize: 12 }}>{target ? `${target.lat.toFixed(5)}, ${target.lng.toFixed(5)}` : '—'}</b>
              </div>
            </div>
          )}

          {isCoarseUnconfirmed && (
            <p className="cap-alert cap-bad" role="alert">
              <b>Blocked ±{fix?.accuracy} m estimate (too far from your road):</b> this browser only received Approximate location. Either turn ON <b>Precise location</b> in your browser’s address-bar lock icon and tap <b>Retry GPS</b>, <b>slide the map</b> so your house sits under the center pin, or <b>paste your Google Maps Share link</b> below.
            </p>
          )}

          {!isCoarseUnconfirmed && hint && <p className="cap-alert cap-warn">{hint}</p>}
          {error && <p className="cap-alert cap-bad" role="alert">{error}</p>}

          {phase === 'review' && target && (
            <div className="cap-review-bar">
              <span>
                {target.fromMapsLink
                  ? 'Pinned from Google Maps. Slide the map if you want to fine-tune the center pin.'
                  : target.aimed
                    ? 'Center pin aimed by you — ready to send.'
                    : 'Move the map with 1–2 fingers to place the center pin right on your house in front of the road.'}
              </span>
              <a
                className="wk-btn wk-ghost wk-small"
                style={{ textDecoration: 'none' }}
                href={`https://www.google.com/maps/search/?api=1&query=${target.lat.toFixed(6)},${target.lng.toFixed(6)}`}
                target="_blank"
                rel="noreferrer"
              >
                Verify on Google Maps <ExternalLink size={12} />
              </a>
            </div>
          )}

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
                <button
                  type="button"
                  className="wk-btn cap-primary"
                  disabled={phase === 'sending' || isCoarseUnconfirmed}
                  onClick={() => void send()}
                >
                  {phase === 'sending' ? <LoaderCircle size={16} className="spin" /> : <Send size={16} />}{' '}
                  {target?.aimed && !target?.fromMapsLink ? 'Send aimed pin to computer' : 'Send to computer'}
                </button>
                <button type="button" className="wk-btn wk-ghost" disabled={phase === 'sending'} onClick={() => void start()}>
                  <RotateCcw size={15} /> Retry GPS
                </button>
              </>
            )}
          </div>

          {phase !== 'sent' && (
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
                placeholder="Or paste Google Maps Share link (maps.app.goo.gl/…)"
                aria-label="Paste Google Maps Share link"
              />
              <button type="button" className="wk-btn wk-ghost wk-small" disabled={resolvingLink || !pasteInput.trim()} onClick={() => void resolvePasted()}>
                {resolvingLink ? <LoaderCircle size={14} className="spin" /> : <Search size={14} />} Pin
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
