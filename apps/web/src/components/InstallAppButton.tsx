import { useEffect, useState } from 'react'
import { Download, X } from 'lucide-react'

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

function isStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false
  const nav = navigator as Navigator & { standalone?: boolean }
  return window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true
}

function isIos(): boolean {
  if (typeof navigator === 'undefined') return false
  return /iphone|ipad|ipod/i.test(navigator.userAgent)
}

export function InstallAppButton({ className = '' }: { className?: string }) {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null)
  const [installed, setInstalled] = useState(() => isStandaloneMode())
  const [showGuide, setShowGuide] = useState(false)

  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault()
      setDeferred(e as BeforeInstallPromptEvent)
    }
    const onInstalled = () => {
      setInstalled(true)
      setDeferred(null)
      setShowGuide(false)
    }
    window.addEventListener('beforeinstallprompt', onPrompt)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  if (installed) return null

  const handleClick = async () => {
    if (deferred) {
      try {
        await deferred.prompt()
        const choice = await deferred.userChoice
        if (choice.outcome === 'accepted') setInstalled(true)
      } catch {
        setShowGuide(true)
      } finally {
        setDeferred(null)
      }
      return
    }
    setShowGuide(true)
  }

  return (
    <>
      <button type="button" className={`wk-install-btn ${className}`.trim()} onClick={() => void handleClick()} title="Install Registafy app">
        <Download size={13} strokeWidth={1.9} />
        <span>Install</span>
      </button>

      {showGuide && (
        <div className="bio-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="install-app-title" onClick={() => setShowGuide(false)}>
          <div className="bio-modal" onClick={e => e.stopPropagation()}>
            <div className="bio-modal-head">
              <h3 id="install-app-title">Install Registafy</h3>
              <button type="button" className="wk-icon-btn" onClick={() => setShowGuide(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            {isIos() ? (
              <ol className="install-steps">
                <li>Tap the <b>Share</b> button in Safari&apos;s toolbar.</li>
                <li>Scroll down and tap <b>Add to Home Screen</b>.</li>
                <li>Tap <b>Add</b> — Registafy opens like a native app.</li>
              </ol>
            ) : (
              <ol className="install-steps">
                <li>Open your browser&apos;s menu (⋮) or click the <b>Install</b> icon on the right side of the address bar.</li>
                <li>Choose <b>Install Registafy</b> (or <b>Add to Home screen</b> on Android).</li>
              </ol>
            )}
            <div className="bio-modal-actions">
              <button type="button" className="wk-btn" onClick={() => setShowGuide(false)}>Got it</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
