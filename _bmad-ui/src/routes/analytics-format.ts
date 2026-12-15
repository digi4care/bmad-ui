export function formatNumber(value: number, maxDecimals = 1): string {
  if (value >= 1_000_000) {
    return `${Number.parseFloat((value / 1_000_000).toFixed(maxDecimals))}M`
  }
  if (value >= 1000) {
    return `${Number.parseFloat((value / 1000).toFixed(maxDecimals))}K`
  }
  return String(Number.parseFloat(value.toFixed(maxDecimals)))
}

export function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "$0.00"
  }

  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)
}
