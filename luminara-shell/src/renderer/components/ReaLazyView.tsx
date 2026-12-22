import React from "react";
import type { ReaViewProps } from "./ReaView";

const LazyRea = React.lazy(() => import("./ReaView").then((m) => ({ default: m.ReaView })));

interface BoundaryProps {
  children: React.ReactNode;
  onClose?: () => void;
  onRetry: () => void;
}

class ReaErrorBoundary extends React.Component<BoundaryProps, { error: Error | null }> {
  public state: { error: Error | null } = { error: null };

  public static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  public render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="stage-scroll">
        <div className="studio-card approval-card rea-alert" style={{ margin: 16 }}>
          <strong>REA Inspector failed to load</strong>
          <p className="rea-muted-note">{this.state.error.message || "Unexpected module or render error."}</p>
          <div className="rea-header-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                this.setState({ error: null });
                this.props.onRetry();
              }}
            >
              Retry
            </button>
            {this.props.onClose && (
              <button type="button" className="btn-ghost" onClick={this.props.onClose}>Close</button>
            )}
          </div>
        </div>
      </div>
    );
  }
}

export function ReaLazyView(props: ReaViewProps & { fallbackClassName?: string; onClose?: () => void }): React.JSX.Element {
  const { fallbackClassName, onClose, ...viewProps } = props;
  const [attempt, setAttempt] = React.useState(0);
  const fallback = fallbackClassName ? (
    <div className={fallbackClassName}><div className="studio-card">Loading REA Inspector...</div></div>
  ) : (
    <div className="studio-card" style={{ margin: 16 }}>Loading REA Inspector...</div>
  );
  return (
    <ReaErrorBoundary key={attempt} onClose={onClose ?? viewProps.onCloseDock} onRetry={() => setAttempt((a) => a + 1)}>
      <React.Suspense fallback={fallback}>
        <LazyRea {...viewProps} />
      </React.Suspense>
    </ReaErrorBoundary>
  );
}
