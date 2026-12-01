import { Component, Suspense, lazy, type ComponentType, type LazyExoticComponent, type ReactNode } from "react";

const pendingResets = new Set<() => void>();

function flushLazyResets(): void {
  for (const reset of pendingResets) reset();
  pendingResets.clear();
}

/**
 * Wraps `React.lazy` so a rejected dynamic import stays rejected long enough
 * for `LazyBoundary` to catch it without looping, then swaps in a fresh lazy
 * wrapper as soon as the player retries or navigates.
 */
export function lazyWithRetry<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> {
  const make = (): LazyExoticComponent<ComponentType<P>> =>
    lazy(() =>
      loader().catch((error) => {
        pendingResets.add(() => {
          current = make();
        });
        throw error;
      }),
    );
  let current = make();
  function RetryableLazy(props: P) {
    const Target = current;
    return <Target {...props} />;
  }
  return RetryableLazy;
}

interface LazyBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode;
  resetKey?: string | number;
  variant?: "screen" | "sheet";
  onDismiss?: () => void;
}

interface LazyBoundaryState {
  failed: boolean;
}

/**
 * Isolates dynamic-chunk or render failures on lazy routes and sheets so the
 * player gets a clean retry / back recovery instead of a blank screen.
 */
export class LazyBoundary extends Component<LazyBoundaryProps, LazyBoundaryState> {
  state: LazyBoundaryState = { failed: false };

  static getDerivedStateFromError(): LazyBoundaryState {
    return { failed: true };
  }

  componentDidUpdate(prevProps: LazyBoundaryProps): void {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      flushLazyResets();
      this.setState({ failed: false });
    }
  }

  private retry = (): void => {
    flushLazyResets();
    this.setState({ failed: false });
  };

  render(): ReactNode {
    if (this.state.failed) {
      if (this.props.variant === "sheet") {
        return (
          <div className="card stack gap-2" role="alert">
            <p className="m-0">面板没有顺利打开，再试一次即可。</p>
            <div className="row gap-1">
              <button type="button" className="primary small" onClick={this.retry}>再试一次</button>
              {this.props.onDismiss && (
                <button type="button" className="ghost small" onClick={this.props.onDismiss}>关闭</button>
              )}
            </div>
          </div>
        );
      }
      return (
        <main className="page" style={{ background: "var(--paper, var(--bg))", minHeight: "100dvh" }}>
          <div className="screen-body stack" role="alert">
            <p className="m-0">这一页刚才没有顺利打开，故事和存档都在。</p>
            <div className="row gap-2">
              <button type="button" className="primary" onClick={this.retry}>再试一次</button>
              {this.props.onDismiss && (
                <button type="button" className="ghost" onClick={this.props.onDismiss}>返回上一页</button>
              )}
            </div>
          </div>
        </main>
      );
    }
    return <Suspense fallback={this.props.fallback ?? null}>{this.props.children}</Suspense>;
  }
}
