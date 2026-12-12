import type { ReactNode } from "react";
import { badgeClassForTone, type BadgeTone } from "./theme";

export interface WidgetShellProps {
  title: string;
  subtitle?: string;
  badge?: {
    label: string;
    tone?: BadgeTone;
  };
  emptyState?: string;
  error?: string | null;
  actions?: ReactNode;
  isLoading?: boolean;
  isEmpty?: boolean;
  safeAreaInsets?: { top: number; right: number; bottom: number; left: number };
  footer?: ReactNode;
  children?: ReactNode;
}

export function WidgetShell({
  title,
  subtitle,
  badge,
  emptyState = "No records found for your company.",
  error,
  actions,
  isLoading = false,
  isEmpty = false,
  safeAreaInsets,
  footer,
  children,
}: WidgetShellProps) {
  const paddingStyle = safeAreaInsets
    ? {
        paddingTop: Math.max(14, safeAreaInsets.top),
        paddingRight: Math.max(14, safeAreaInsets.right),
        paddingBottom: Math.max(14, safeAreaInsets.bottom),
        paddingLeft: Math.max(14, safeAreaInsets.left),
      }
    : undefined;

  return (
    <div className="sr-shell" style={paddingStyle}>
      <section className="sr-card">
        <header className="sr-header">
          <div className="sr-title-group">
            <div className="sr-title-row">
              <h1 className="sr-title">{title}</h1>
              {badge ? (
                <span className={badgeClassForTone(badge.tone)}>
                  {badge.label}
                </span>
              ) : null}
            </div>
            {subtitle ? <p className="sr-subtitle">{subtitle}</p> : null}
          </div>
          {actions ? <div className="sr-actions">{actions}</div> : null}
        </header>

        <div className="sr-body">
          {error ? (
            <div className="sr-banner sr-banner-error" role="alert">
              {error}
            </div>
          ) : null}

          {isLoading ? (
            <div className="sr-empty">Loading live company data...</div>
          ) : isEmpty ? (
            <div className="sr-empty">{emptyState}</div>
          ) : (
            children
          )}

          {footer ? <footer className="sr-footer">{footer}</footer> : null}
        </div>
      </section>
    </div>
  );
}
