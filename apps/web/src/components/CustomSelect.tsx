import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'

export type SelectOption = {
  value: string
  label: string
  meta?: string
}

export function CustomSelect({
  value,
  onChange,
  options,
  placeholder = 'Select',
  ariaLabel,
  disabled = false,
}: {
  value: string
  onChange: (value: string) => void
  options: SelectOption[]
  placeholder?: string
  ariaLabel?: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const selected = options.find(o => o.value === value) ?? null

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const toggle = () => {
    if (disabled) return
    setOpen(prev => {
      const next = !prev
      if (next) {
        const idx = options.findIndex(o => o.value === value)
        setActiveIndex(idx >= 0 ? idx : 0)
      }
      return next
    })
  }

  const choose = (val: string) => {
    onChange(val)
    setOpen(false)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) { setOpen(true); setActiveIndex(0); return }
      setActiveIndex(i => Math.min(options.length - 1, i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) { setOpen(true); setActiveIndex(options.length - 1); return }
      setActiveIndex(i => Math.max(0, i - 1))
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (open && activeIndex >= 0 && options[activeIndex]) {
        e.preventDefault()
        choose(options[activeIndex].value)
      }
    }
  }

  return (
    <div className={`cselect ${open ? 'open' : ''}`} ref={rootRef}>
      <button
        type="button"
        className="cselect-trigger"
        onClick={toggle}
        onKeyDown={onKeyDown}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled}
      >
        <span className={selected ? 'cselect-val' : 'cselect-ph'}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown size={16} strokeWidth={1.7} className="cselect-chev" />
      </button>

      {open && (
        <div className="cselect-menu" role="listbox" aria-label={ariaLabel}>
          {options.length === 0 ? (
            <div className="cselect-empty">No options</div>
          ) : (
            options.map((opt, idx) => {
              const isSelected = opt.value === value
              return (
                <button
                  type="button"
                  key={opt.value}
                  role="option"
                  aria-selected={isSelected}
                  className={`cselect-item ${isSelected ? 'selected' : ''} ${idx === activeIndex ? 'active' : ''}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => choose(opt.value)}
                >
                  <span className="cselect-item-text">
                    <b>{opt.label}</b>
                    {opt.meta && <small>{opt.meta}</small>}
                  </span>
                  {isSelected && <Check size={15} strokeWidth={2} />}
                </button>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}
