import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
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

  if (rows.length === 0) {
    return (
      <div role="img" aria-label={`${title} intraday trend, ${rows.length} snapshots` + ' — no data yet'} className="empty-state" style={{ height, fontSize: 11 }}>
        No chart data yet.
      </div>
    );
  }
  return (
    <div>
      <div ref={ref} role="img" aria-label={`${title} intraday trend, ${rows.length} snapshots`} style={{ width: '100%', height }} />
      <div className="dim" style={{ fontSize: 9.5 }}>{`${title} intraday trend, ${rows.length} snapshots`}</div>
    </div>
  );
}
