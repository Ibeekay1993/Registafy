import { Component, ErrorInfo, ReactNode } from 'react'

type State = { hasError: boolean; message: string }

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { hasError: false, message: '' }

  static getDerivedStateFromError(error: Error): State {
    const isChunkError = /loading chunk|dynamically imported module|failed to fetch/i.test(error.message || '')
    return {
      hasError: true,
      message: isChunkError
        ? 'A new version of Registafy was deployed. Reload the page to continue.'
        : 'Something unexpected went wrong on this screen.',
    }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Keep console quiet of sensitive user data; rely on clean recovery UI.
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="page" style={{ display: 'grid', placeItems: 'center', padding: 24 }}>
          <section className="auth-card">
            <div className="auth-state-box">
              <h1>Please reload</h1>
              <p>{this.state.message}</p>
              <button className="btn-primary full" type="button" onClick={() => window.location.reload()}>
                Reload page
              </button>
            </div>
          </section>
        </div>
      )
    }
    return this.props.children
  }
}
