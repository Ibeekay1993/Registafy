export function FullPageLoader({ label = 'Opening Registafy' }: { label?: string }) {
  return (
    <div className="boot-screen" role="status" aria-live="polite">
      <div className="boot-inner">
        <svg className="boot-logo" width="44" height="44" viewBox="0 0 512 512" aria-hidden="true">
          <rect width="512" height="512" rx="116" fill="#2563EB" />
          <path d="M256 88L124 136v112c0 84 56 149 132 176 76-27 132-92 132-176V136L256 88z" fill="#FFFFFF" />
          <path d="M190 258l46 46 88-92" fill="none" stroke="#2563EB" strokeWidth="44" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <div className="boot-bar" aria-hidden="true"><span /></div>
        <p className="boot-label">{label}</p>
      </div>
    </div>
  )
}

export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  return (
    <div className="skel-list" role="status" aria-label="Loading">
      {Array.from({ length: rows }).map((_, i) => (
        <span
          key={i}
          className="skel-row"
          style={{ width: i === rows - 1 && rows > 1 ? '62%' : i % 2 === 1 ? '88%' : '100%' }}
        />
      ))}
    </div>
  )
}
