import { useEffect, useRef } from 'react';
import { echarts } from './echarts-setup';
import type { OiProfilePoint } from '../../types/market';

interface OiProfileChartProps {
  data: OiProfilePoint[];
  spot: number;
  mode?: 'oi' | 'change';
  height?: number;
}

export function OiProfileChart({ data, spot, mode = 'oi', height = 220 }: OiProfileChartProps) {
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
    if (!chart || data.length === 0) return;
    chart.resize();

    // Focus around ATM ± 15 strikes if huge list
    let slice = [...data].sort((a, b) => a.strike - b.strike);
    if (slice.length > 30 && spot > 0) {
      let best = 0;
      let d = Infinity;
      slice.forEach((p, i) => {
        if (Math.abs(p.strike - spot) < d) {
          d = Math.abs(p.strike - spot);
          best = i;
        }
      });
      slice = slice.slice(Math.max(0, best - 14), Math.min(slice.length, best + 15));
    }

    const textColor = '#475569';
    const gridColor = '#e2e8f0';
    const labels = slice.map((p) => String(p.strike));
    const callSeries = slice.map((p) => (mode === 'oi' ? p.callOi : p.callOiChange));
    const putSeries = slice.map((p) => (mode === 'oi' ? p.putOi : p.putOiChange));

    chart.setOption(
      {
        animation: false,
        grid: { left: 48, right: 12, top: 26, bottom: 28 },
        tooltip: {
          trigger: 'axis',
          renderMode: 'richText',
          backgroundColor: '#fff',
          borderColor: '#cbd5e1',
          textStyle: { color: '#0f172a', fontSize: 11 },
          valueFormatter: (v: unknown) => `${(Number(v) / 1e5).toFixed(2)}L`,
        },
        legend: { top: 2, textStyle: { color: textColor, fontSize: 10 } },
        xAxis: {
          type: 'category',
          data: labels,
          axisLabel: { color: textColor, fontSize: 9, rotate: 35 },
          axisLine: { lineStyle: { color: gridColor } },
        },
        yAxis: {
          type: 'value',
          axisLabel: {
            color: textColor,
            fontSize: 9,
            formatter: (v: number) => `${(v / 1e5).toFixed(0)}L`,
          },
          splitLine: { lineStyle: { color: gridColor } },
        },
        series: [
          { name: mode === 'oi' ? 'Call OI' : 'Call OI Chg', type: 'bar', data: callSeries, itemStyle: { color: '#f87171' } },
          { name: mode === 'oi' ? 'Put OI' : 'Put OI Chg', type: 'bar', data: putSeries, itemStyle: { color: '#10d98a' } },
        ],
      },
      true,
    );
  }, [data, spot, mode ]);

  const hasData = data.length > 0;
  const ariaLabel = `Open interest ${mode === 'oi' ? 'profile' : 'change'} by strike at spot ${Math.round(spot)}`;
  return (
    <div>
      {!hasData && (
        <div role="img" aria-label={`${ariaLabel} — no data yet`} className="empty-state" style={{ height, fontSize: 11 }}>
          No chart data yet.
        </div>
      )}
      <div
        ref={ref}
        role="img"
        aria-label={ariaLabel}
        style={{ width: '100%', height, display: hasData ? 'block' : 'none' }}
      />
      {hasData && <div className="dim" style={{ fontSize: 9.5 }}>{ariaLabel}</div>}
    </div>
  );
}
