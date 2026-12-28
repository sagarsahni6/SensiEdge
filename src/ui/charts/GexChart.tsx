import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { GexStrikePoint } from '../../engine/gamma-blast';

interface GexChartProps {
  points: GexStrikePoint[];
  spot: number;
  zeroGammaLevel?: number | null;
  callWall?: number | null;
  putWall?: number | null;
  height?: number;
}

export function GexChart({
  points,
  spot,
  zeroGammaLevel,
  callWall,
  putWall,
  height = 215,
  }: GexChartProps) {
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

    const textColor = '#475569';
    const gridColor = '#e2e8f0';
    const labels = points.map((p) => String(p.strike));
    const nearestLabel = (val: number) => {
      let bestIdx = 0;
      let bestD = Infinity;
      points.forEach((p, i) => {
        const d = Math.abs(p.strike - val);
        if (d < bestD) {
          bestD = d;
          bestIdx = i;
        }
      });
      return labels[bestIdx];
    };

    const markLines: Array<Record<string, unknown>> = [
      { yAxis: 0, lineStyle: { color: '#64748b', width: 1 }, label: { show: false } },
      {
        xAxis: nearestLabel(spot),
        lineStyle: { color: '#38bdf8', width: 1.5 },
        label: { formatter: `Spot ${Math.round(spot)}`, color: '#38bdf8', fontSize: 9 },
      },
    ];
    if (zeroGammaLevel) {
      markLines.push({
        xAxis: nearestLabel(zeroGammaLevel),
        lineStyle: { color: '#fbbf24', type: 'dashed', width: 1.5 },
        label: { formatter: `ZG ${zeroGammaLevel}`, color: '#fbbf24', fontSize: 9, position: 'insideMiddleTop' },
      });
    }
    if (callWall) {
      markLines.push({
        xAxis: nearestLabel(callWall),
        lineStyle: { color: '#f87171', type: 'dotted', width: 1 },
        label: { formatter: `CW ${callWall}`, color: '#f87171', fontSize: 8, position: 'insideEndTop' },
      });
    }
    if (putWall) {
      markLines.push({
        xAxis: nearestLabel(putWall),
        lineStyle: { color: '#10d98a', type: 'dotted', width: 1 },
        label: { formatter: `PW ${putWall}`, color: '#10d98a', fontSize: 8, position: 'insideEndTop' },
      });
    }

    chart.setOption(
      {
        animation: false,
        grid: { left: 48, right: 12, top: 34, bottom: 28 },
        legend: { top: 2, textStyle: { color: textColor, fontSize: 10 }, itemWidth: 10, itemHeight: 6 },
        tooltip: {
          trigger: 'axis',
          backgroundColor: '#fff',
          borderColor: '#cbd5e1',
          textStyle: { color: '#0f172a', fontSize: 11 },
          valueFormatter: (v: unknown) => `${(Number(v) / 1e7).toFixed(2)}Cr`,
        },
        xAxis: {
          type: 'category',
          data: labels,
          axisLabel: { color: textColor, fontSize: 9, rotate: 30 },
          axisLine: { lineStyle: { color: gridColor } },
        },
        yAxis: {
          type: 'value',
          axisLabel: {
            color: textColor,
            fontSize: 9,
            formatter: (v: number) => `${(v / 1e7).toFixed(0)}Cr`,
          },
          splitLine: { lineStyle: { color: gridColor } },
        },
        series: [
          {
            name: 'Call GEX',
            type: 'bar',
            stack: 'gex',
            data: points.map((p) => Math.round(p.callGex)),
            itemStyle: { color: '#10d98a' },
            markLine: { symbol: 'none', silent: true, data: markLines as never },
          },
          {
            name: 'Put GEX',
            type: 'bar',
            stack: 'gex',
            data: points.map((p) => Math.round(p.putGex)),
            itemStyle: { color: '#f87171' },
          },
        ],
      },
      true,
    );
  }, [points, spot, zeroGammaLevel, callWall, putWall ]);

  if (points.length === 0) {
    return (
      <div role="img" aria-label={`Gamma exposure by strike at spot ${Math.round(spot)}${zeroGammaLevel ? `, zero gamma ${Math.round(zeroGammaLevel)}` : ''}` + ' — no data yet'} className="empty-state" style={{ height, fontSize: 11 }}>
        No chart data yet.
      </div>
    );
  }
  return (
    <div>
      <div ref={ref} role="img" aria-label={`Gamma exposure by strike at spot ${Math.round(spot)}${zeroGammaLevel ? `, zero gamma ${Math.round(zeroGammaLevel)}` : ''}`} style={{ width: '100%', height }} />
      <div className="dim" style={{ fontSize: 9.5 }}>{`Gamma exposure by strike at spot ${Math.round(spot)}${zeroGammaLevel ? `, zero gamma ${Math.round(zeroGammaLevel)}` : ''}`}</div>
    </div>
  );
}
