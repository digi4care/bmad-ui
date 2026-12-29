export type { EChartsRuntime } from "./analytics-charts-core"

let runtimePromise: Promise<typeof import("echarts/core")> | null = null

// Load ECharts as separate lazy chunks so each emitted runtime asset stays below Vite's default
// 500 kB warning threshold. Only chart/component/renderer modules used by analytics-charts.tsx
// are imported, and registration remains explicit.
export function loadEchartsRuntime(): Promise<typeof import("echarts/core")> {
  if (!runtimePromise) {
    runtimePromise = Promise.all([
      import("./analytics-charts-core"),
      import("./analytics-charts-charts"),
      import("./analytics-charts-components"),
      import("./analytics-charts-renderer"),
    ])
      .then(([{ core }, charts, components, renderer]) => {
        core.use([
          charts.BarChart,
          charts.HeatmapChart,
          charts.LineChart,
          charts.PieChart,
          components.GridComponent,
          components.LegendComponent,
          components.TooltipComponent,
          components.VisualMapComponent,
          renderer.CanvasRenderer,
        ])
        return core
      })
      .catch((error: unknown) => {
        runtimePromise = null
        throw error
      })
  }

  return runtimePromise
}
