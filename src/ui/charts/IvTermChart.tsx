import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { TermStructureSummary } from '../../engine/vol-surface';

interface IvTermChartProps {
  term: TermStructureSummary;
  height?: number;
  isLight?: boolean;
}

export function IvTermChart({ term, height = 180, isLight = false }: IvTermChartProps) {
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
    const textColor = isLight ? '#475569' : '#91a2bc';
    const gridColor = isLight ? '#e2e8f0' : '#1e2c44';

    chart.setOption(
      {
        animation: false,
        grid: { left: 42, right: 12, top: 24, bottom: 26 },
        tooltip: {
          trigger: 'axis',
          backgroundColor: isLight ? '#fff' : '#0f172a',
          borderColor: isLight ? '#cbd5e1' : '#334155',
          textStyle: { color: isLight ? '#0f172a' : '#e2e8f0', fontSize: 11 },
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
  }, [term, isLight]);

  return <div ref={ref} style={{ width: '100%', height }} />;
}
