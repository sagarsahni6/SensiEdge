import { useEffect, useRef } from 'react';
import { echarts } from './echarts-setup';
import type { IntradaySnapshotRow } from '../../types/market';

interface IntradayTrendChartProps {
  rows: IntradaySnapshotRow[];
  metric: 'pcr' | 'maxPain' | 'atmIv' | 'atmStraddleLtp' | 'spot';
  title: string;
  color?: string;
  height?: number;
}

export function IntradayTrendChart({
  rows,
  metric,
  title,
  color = '#38bdf8',
  height = 170,
  }: IntradayTrendChartProps) {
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
    if (!chart || rows.length === 0) return;
    chart.resize();
    const textColor = '#475569';
    const gridColor = '#e2e8f0';
    const labels = rows.map((r) =>
      new Date(r.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false }),
    );
    const values = rows.map((r) => r[metric] ?? null);

    chart.setOption(
      {
        animation: false,
        grid: { left: 48, right: 12, top: 24, bottom: 24 },
        title: { text: title, left: 6, top: 0, textStyle: { color: textColor, fontSize: 10, fontWeight: 600 } },
        tooltip: {
          trigger: 'axis',
          renderMode: 'richText',
          backgroundColor: '#fff',
          borderColor: '#cbd5e1',
          textStyle: { color: '#0f172a', fontSize: 11 },
        },
        xAxis: {
          type: 'category',
          data: labels,
          axisLabel: { color: textColor, fontSize: 9 },
          axisLine: { lineStyle: { color: gridColor } },
        },
        yAxis: {
          type: 'value',
          scale: true,
          axisLabel: { color: textColor, fontSize: 9 },
          splitLine: { lineStyle: { color: gridColor } },
        },
        series: [
          {
            type: 'line',
            data: values,
            smooth: true,
            showSymbol: rows.length <= 25,
            lineStyle: { color, width: 2 },
            itemStyle: { color },
          },
        ],
      },
      true,
    );
  }, [rows, metric, title, color ]);

  const hasData = rows.length > 0;
  const ariaLabel = `${title} intraday trend, ${rows.length} snapshots`;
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
