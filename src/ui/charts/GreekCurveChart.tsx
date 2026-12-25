import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { GreekCurvePoint } from '../../types/strategy';

export type GreekCurveMetric = 'delta' | 'gamma' | 'theta' | 'vega' | 'vanna' | 'charm';

interface GreekCurveChartProps {
  points: GreekCurvePoint[];
  metric: GreekCurveMetric;
  spot: number;
  height?: number;
  isLight?: boolean;
}

const META: Record<GreekCurveMetric, { label: string; color: string }> = {
  delta: { label: 'Portfolio Delta (Δ)', color: '#38bdf8' },
  gamma: { label: 'Portfolio Gamma (Γ)', color: '#c084fc' },
  theta: { label: 'Portfolio Theta (Θ / day)', color: '#10d98a' },
  vega: { label: 'Portfolio Vega (ν / 1% IV)', color: '#fbbf24' },
  vanna: { label: 'Portfolio Vanna (dΔ/dIV%)', color: '#f472b6' },
  charm: { label: 'Portfolio Charm (-dΔ/day)', color: '#fb923c' },
};

export function GreekCurveChart({ points, metric, spot, height = 225, isLight = false }: GreekCurveChartProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const instRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (!ref.current) return;
    const chart = echarts.init(ref.current);
    instRef.current = chart;
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(ref.current);
    return () => {
      ro.disconnect();
      chart.dispose();
      instRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = instRef.current;
    if (!chart || points.length === 0) return;
    const textColor = isLight ? '#475569' : '#91a2bc';
    const gridColor = isLight ? '#e2e8f0' : '#1e2c44';
    const spots = points.map((p) => p.spot.toFixed(0));
    const meta = META[metric];

    let nearestSpotLabel = spots[0];
    let bestD = Infinity;
    points.forEach((p, i) => {
      const d = Math.abs(p.spot - spot);
      if (d < bestD) {
        bestD = d;
        nearestSpotLabel = spots[i];
      }
    });

    chart.setOption(
      {
        animation: false,
        grid: { left: 54, right: 14, top: 34, bottom: 26 },
        title: { text: meta.label, left: 8, top: 2, textStyle: { color: textColor, fontSize: 10, fontWeight: 700 } },
        tooltip: {
          trigger: 'axis',
          backgroundColor: isLight ? '#ffffff' : '#0f172a',
          borderColor: isLight ? '#cbd5e1' : '#334155',
          textStyle: { color: isLight ? '#0f172a' : '#e2e8f0', fontSize: 11 },
          valueFormatter: (v: unknown) => {
            const n = Number(v);
            return Math.abs(n) < 1 ? n.toFixed(4) : n.toFixed(2);
          },
        },
        xAxis: {
          type: 'category',
          data: spots,
          axisLabel: { color: textColor, fontSize: 10, interval: Math.floor(spots.length / 6) },
          axisLine: { lineStyle: { color: gridColor } },
        },
        yAxis: {
          type: 'value',
          scale: true,
          axisLabel: { color: textColor, fontSize: 10 },
          splitLine: { lineStyle: { color: gridColor } },
        },
        series: [
          {
            name: meta.label,
            type: 'line',
            showSymbol: false,
            smooth: true,
            data: points.map((p) => Number(p[metric].toFixed(metric === 'gamma' ? 5 : 2))),
            lineStyle: { color: meta.color, width: 2 },
            areaStyle: { color: meta.color, opacity: 0.1 },
            markLine: {
              symbol: 'none',
              silent: true,
              data: [
                { yAxis: 0, lineStyle: { color: '#64748b', type: 'dashed', width: 1 }, label: { show: false } },
                { xAxis: nearestSpotLabel, lineStyle: { color: '#38bdf8', width: 1.2 }, label: { formatter: `Spot ${Math.round(spot)}`, color: '#38bdf8', fontSize: 9 } },
              ] as never,
            },
          },
        ],
      },
      true,
    );
  }, [points, metric, spot, isLight]);

  return <div ref={ref} style={{ width: '100%', height }} />;
}
