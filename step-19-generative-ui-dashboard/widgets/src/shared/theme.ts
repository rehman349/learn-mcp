export type WidgetTheme = "light" | "dark";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface DesignTokens {
  accent: string;
  forecast: string;
  success: string;
  warning: string;
  danger: string;
  axis: string;
  grid: string;
  label: string;
  surface: string;
}

export function getDesignTokens(theme: WidgetTheme): DesignTokens {
  if (theme === "dark") {
    return {
      accent: "#38bdf8",
      forecast: "#2dd4bf",
      success: "#34d399",
      warning: "#fbbf24",
      danger: "#f87171",
      axis: "#475569",
      grid: "#1e293b",
      label: "#cbd5e1",
      surface: "#111827",
    };
  }
  return {
    accent: "#0f4c81",
    forecast: "#0d9488",
    success: "#047857",
    warning: "#b45309",
    danger: "#b91c1c",
    axis: "#cbd5e1",
    grid: "#e2e8f0",
    label: "#475569",
    surface: "#ffffff",
  };
}

export function badgeClassForTone(tone: BadgeTone = "neutral"): string {
  switch (tone) {
    case "accent":
      return "sr-badge sr-badge-accent";
    case "success":
      return "sr-badge sr-badge-success";
    case "warning":
      return "sr-badge sr-badge-warning";
    case "danger":
      return "sr-badge sr-badge-danger";
    default:
      return "sr-badge";
  }
}

export function statusTone(status: string): BadgeTone {
  const normalized = status.trim().toLowerCase();
  if (
    normalized === "completed" ||
    normalized === "published" ||
    normalized === "succeeded" ||
    normalized === "ok"
  ) {
    return "success";
  }
  if (
    normalized === "pending" ||
    normalized === "running" ||
    normalized === "working" ||
    normalized === "queued" ||
    normalized === "awaiting_approval" ||
    normalized === "input_required"
  ) {
    return "warning";
  }
  if (
    normalized === "cancelled" ||
    normalized === "failed" ||
    normalized === "refused" ||
    normalized === "error"
  ) {
    return "danger";
  }
  return "accent";
}
