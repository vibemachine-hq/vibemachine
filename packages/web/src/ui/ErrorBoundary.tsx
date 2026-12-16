/**
 * Render errors stay where they happen (VM-2095): one bad value in one card (a version-skewed master, a cached old
 * bundle, a bad row) used to unmount the whole app, sidebar and navigation included, leaving a blank page. The shell
 * wraps the page body (reset on every navigation) and the app root in this boundary: the broken part says so, with Try
 * again and Reload, and the error goes to the console with its component stack.
 */
import { AlertTriangle } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '../pages/controls.js';

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** `page`: the page body inside the shell; `app`: everything (the shell itself failed). */
  scope: 'page' | 'app';
  /** A change (the route) clears the error: navigating away from a broken page shows the next one. */
  resetKey?: unknown;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`VibeMachine: a ${this.props.scope} failed to render`, error, info.componentStack ?? '');
  }

  override componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <Broken error={error} scope={this.props.scope} onRetry={() => this.setState({ error: null })} />;
  }
}

/** What a broken page (or app) shows instead of nothing. */
export function Broken({ error, scope, onRetry }: { error: Error; scope: 'page' | 'app'; onRetry: () => void }) {
  const box = (
    <section
      role="alert"
      data-testid="render-error"
      className="mx-auto flex w-full max-w-[560px] flex-col gap-3 rounded-lg border border-bd bg-s1 p-5"
    >
      <h2 className="flex items-center gap-2 text-[15px] font-[650]">
        <AlertTriangle size={16} className="shrink-0 text-red" aria-hidden="true" />
        Something went wrong here
      </h2>
      <p className="text-[13px] text-tx2">
        {scope === 'page'
          ? 'This page could not be shown. The rest of the app still works: pick another page, try again, or reload.'
          : 'The app could not be shown. Try again or reload the page.'}
      </p>
      <p className="font-mono text-[12px] break-words text-tx3">{error.message || error.name}</p>
      <div className="flex flex-wrap gap-2">
        <Button kind="primary" onClick={() => globalThis.location?.reload()}>
          Reload
        </Button>
        <Button onClick={onRetry}>Try again</Button>
      </div>
    </section>
  );
  return scope === 'app' ? <main className="flex min-h-full items-center bg-bg p-4">{box}</main> : box;
}
