import { useEffect, useRef } from 'react';
import { echarts } from './echarts-setup';
import type { TermStructureSummary } from '../../engine/vol-surface';

interface IvTermChartProps {
  term: TermStructureSummary;
  height?: number;
}

export function IvTermChart({ term, height = 180 }: IvTermChartProps) {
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
    if (!chart || term.points.length === 0) return;
    chart.resize();
    const textColor = '#475569';
    const gridColor = '#e2e8f0';

    chart.setOption(
      {
        animation: false,
        grid: { left: 42, right: 12, top: 24, bottom: 26 },
        tooltip: {
          trigger: 'axis',
          renderMode: 'richText',
          backgroundColor: '#fff',
          borderColor: '#cbd5e1',
          textStyle: { color: '#0f172a', fontSize: 11 },
          valueFormatter: (v: unknown) => `${Number(v).toFixed(2)}%`,
        },
        xAxis: {
          type: 'category',
          data: term.points.map((p) => `${p.label}\n(${p.dteDays.toFixed(0)}d)`),
          axisLabel: { color: textColor, fontSize: 9 },
          axisLine: { lineStyle: { color: gridColor } },
        },
        yAxis: {
          type: 'value',
          scale: true,
          axisLabel: { color: textColor, fontSize: 9, formatter: '{value}%' },
          splitLine: { lineStyle: { color: gridColor } },
        },
        series: [
          {
            name: 'ATM IV',
            type: 'line',
            smooth: true,
            symbolSize: 6,
            data: term.points.map((p) => Number(p.atmIvPct.toFixed(2))),
            lineStyle: { color: '#c084fc', width: 2 },
            itemStyle: { color: '#c084fc' },
            areaStyle: { color: 'rgba(192,132,252,0.12)' },
          },
        ],
      },
      true,
    );
  }, [term ]);

  const hasData = term.points.length > 0;
  const ariaLabel = `IV term structure, ${term.points.length} expiries`;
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
