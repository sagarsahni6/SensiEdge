import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { ExpiryChainData } from '../../types/market';

interface IvSkewChartProps {
  chain: ExpiryChainData | undefined;
  spot: number;
  height?: number;
  isLight?: boolean;
}

export function IvSkewChart({ chain, spot, height = 200, isLight = false }: IvSkewChartProps) {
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
    if (!chart || !chain) return;

    const strikes = Array.from(
      new Set([...Object.keys(chain.calls).map(Number), ...Object.keys(chain.puts).map(Number)]),
    )
      .sort((a, b) => a - b)
      .filter((s) => (spot > 0 ? Math.abs(s - spot) / spot <= 0.08 : true));

    const textColor = isLight ? '#475569' : '#91a2bc';
    const gridColor = isLight ? '#e2e8f0' : '#1e2c44';

    chart.setOption(
      {
        animation: false,
        grid: { left: 42, right: 12, top: 26, bottom: 26 },
        tooltip: {
          trigger: 'axis',
          backgroundColor: isLight ? '#fff' : '#0f172a',
          borderColor: isLight ? '#cbd5e1' : '#334155',
          textStyle: { color: isLight ? '#0f172a' : '#e2e8f0', fontSize: 11 },
          valueFormatter: (v: unknown) => (v !== null && v !== undefined ? `${Number(v).toFixed(2)}%` : '—'),
        },
        legend: { top: 2, textStyle: { color: textColor, fontSize: 10 } },
        xAxis: {
          type: 'category',
          data: strikes.map(String),
          axisLabel: { color: textColor, fontSize: 9, rotate: 30 },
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
            name: 'Call IV',
            type: 'line',
            smooth: true,
            showSymbol: false,
            data: strikes.map((s) => (chain.calls[s]?.iv ? +(chain.calls[s].iv! * 100).toFixed(2) : null)),
            lineStyle: { color: '#f87171', width: 2 },
          },
          {
            name: 'Put IV',
            type: 'line',
            smooth: true,
            showSymbol: false,
            data: strikes.map((s) => (chain.puts[s]?.iv ? +(chain.puts[s].iv! * 100).toFixed(2) : null)),
            lineStyle: { color: '#38bdf8', width: 2 },
          },
        ],
      },
      true,
    );
  }, [chain, spot, isLight]);

  return <div ref={ref} style={{ width: '100%', height }} />;
}
