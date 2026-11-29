import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private autoReloadTimer: number | null = null;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    let readable = error?.message || 'An unexpected error occurred.';
    try {
      const parsed = JSON.parse(readable);
      if (parsed && typeof parsed.error === 'string') {
        readable = parsed.error;
      }
    } catch {
      // Plain error message
    }
    return { hasError: true, message: readable };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('ProTimer ErrorBoundary caught:', error, info.componentStack);

    // For stage/projector/presenter/viewer windows, automatically reload to avoid
    // leaving a live screen frozen on an error overlay, guarded against crash loops.
    try {
      const params = new URLSearchParams(window.location.search);
      const isDisplayScreen =
        params.has('display') ||
        params.has('presenter') ||
        params.has('preview') ||
        params.has('view') ||
        params.has('live');
      if (isDisplayScreen) {
        const key = 'protimer_eb_reloads';
        const now = Date.now();
        const raw = sessionStorage.getItem(key);
        const recent: number[] = raw
          ? (JSON.parse(raw) as number[]).filter((t) => now - t < 60000)
          : [];
        if (recent.length < 4) {
          recent.push(now);
          sessionStorage.setItem(key, JSON.stringify(recent));
          this.autoReloadTimer = window.setTimeout(() => {
            window.location.reload();
          }, 2500);
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  componentWillUnmount(): void {
    if (this.autoReloadTimer !== null) {
      window.clearTimeout(this.autoReloadTimer);
      this.autoReloadTimer = null;
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen w-full bg-[#0c0e14] text-neutral-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-white/10 bg-[#141720] p-6 text-center space-y-4">
            <div className="w-11 h-11 rounded-full bg-red-500/15 border border-red-500/30 text-red-400 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <h2 className="text-lg font-semibold text-white">Something went wrong</h2>
            <p className="text-xs text-neutral-400 leading-relaxed break-words">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-medium transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reload Page</span>
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
