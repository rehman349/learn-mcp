export function formatMoney(amount: number, currency = "USD"): string {
  const safeCurrency = /^[A-Z]{3}$/.test(currency.toUpperCase())
    ? currency.toUpperCase()
    : "USD";
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: safeCurrency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number.isFinite(amount) ? amount : 0);
  } catch {
    return `${safeCurrency} ${(Number.isFinite(amount) ? amount : 0).toFixed(2)}`;
  }
}

export function extractToolErrorMessage(result: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}): string {
  const firstText = result.content?.find(
    (item) => item.type === "text" && typeof item.text === "string",
  )?.text;
  return firstText?.trim() || "The server returned an error for this action.";
}

export function extractStructuredPayload<T>(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): T | null {
  if (
    result.structuredContent !== null &&
    typeof result.structuredContent === "object"
  ) {
    return result.structuredContent as T;
  }
  const textBlock = result.content?.find(
    (item) => item.type === "text" && typeof item.text === "string",
  )?.text;
  if (!textBlock) {
    return null;
  }
  try {
    return JSON.parse(textBlock) as T;
  } catch {
    return null;
  }
}
