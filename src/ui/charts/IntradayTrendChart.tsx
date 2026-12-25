import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { IntradaySnapshotRow } from '../../types/market';

interface IntradayTrendChartProps {
  rows: IntradaySnapshotRow[];
  metric: 'pcr' | 'maxPain' | 'atmIv' | 'atmStraddleLtp' | 'spot';
  title: string;
  color?: string;
  height?: number;
  isLight?: boolean;
}

export function IntradayTrendChart({
  rows,
  metric,
  title,
  color = '#38bdf8',
  height = 170,
  isLight = false,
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
    const textColor = isLight ? '#475569' : '#91a2bc';
    const gridColor = isLight ? '#e2e8f0' : '#1e2c44';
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
          backgroundColor: isLight ? '#fff' : '#0f172a',
          borderColor: isLight ? '#cbd5e1' : '#334155',
          textStyle: { color: isLight ? '#0f172a' : '#e2e8f0', fontSize: 11 },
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
  }, [rows, metric, title, color, isLight]);

  return <div ref={ref} style={{ width: '100%', height }} />;
}
