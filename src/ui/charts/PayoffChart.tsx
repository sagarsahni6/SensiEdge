import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import type { PayoffCurvePoint } from '../../types/strategy';

export interface OverlayCurve {
  name: string;
  color: string;
  curve: PayoffCurvePoint[];
}

interface PayoffChartProps {
  curve: PayoffCurvePoint[];
  compareCurve?: PayoffCurvePoint[];
  overlayCurves?: OverlayCurve[];
  spot: number;
  breakevens: number[];
  callWall?: number | null;
  putWall?: number | null;
  maxPain?: number | null;
  expectedMove1Sd?: number | null;
  height?: number;
}

export function PayoffChart({
  curve,
  compareCurve,
  overlayCurves,
  spot,
  breakevens,
  callWall,
  putWall,
  maxPain,
  expectedMove1Sd,
  height = 250,
  }: PayoffChartProps) {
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
    if (!chart || curve.length === 0) return;

    const textColor = '#475569';
    const gridColor = '#e2e8f0';
    const spots = curve.map((p) => p.spot.toFixed(0));
    const nearestLabel = (val: number) => {
      let bestIdx = 0;
      let bestD = Infinity;
      curve.forEach((p, i) => {
        const d = Math.abs(p.spot - val);
        if (d < bestD) {
          bestD = d;
          bestIdx = i;
        }
      });
      return spots[bestIdx];
    };

    // Marker labels are lane-staggered above the plot: markers whose x
    // positions cluster (spot / max pain / walls near the peak) get
    // increasing label distances so they never overlap each other.
    const markers: Array<{ value: number; text: string; color: string; type: string; width: number }> = [];
    if (spot > 0) markers.push({ value: spot, text: `Spot ${Math.round(spot)}`, color: '#0284c7', type: 'solid', width: 1.5 });
    if (callWall) markers.push({ value: callWall, text: `CW ${callWall}`, color: '#dc2626', type: 'dotted', width: 1 });
    if (putWall) markers.push({ value: putWall, text: `PW ${putWall}`, color: '#15803d', type: 'dotted', width: 1 });
    if (maxPain) markers.push({ value: maxPain, text: `MP ${maxPain}`, color: '#b45309', type: 'dashed', width: 1 });
    const xRange = Math.max(1, curve[curve.length - 1].spot - curve[0].spot);
    const laneByValue = new Map<number, number>();
    let lane = 0;
    let prevValue: number | null = null;
    for (const m of [...markers].sort((a, b) => a.value - b.value)) {
      lane = prevValue !== null && m.value - prevValue < xRange * 0.09 ? lane + 1 : 0;
      laneByValue.set(m.value, lane);
      prevValue = m.value;
    }
    const markLines: Array<Record<string, unknown>> = [
      { yAxis: 0, lineStyle: { color: '#64748b', type: 'dashed', width: 1 }, label: { show: false } },
      ...markers.map((m) => ({
        xAxis: nearestLabel(m.value),
        lineStyle: { color: m.color, width: m.width, type: m.type },
        label: {
          formatter: m.text,
          color: m.color,
          fontSize: 9.5,
          fontWeight: 600,
          position: 'end',
          distance: 4 + (laneByValue.get(m.value) ?? 0) * 15,
          backgroundColor: 'rgba(255,255,255,0.88)',
          padding: [1, 3],
          borderRadius: 3,
        },
      })),
    ];
    breakevens.slice(0, 4).forEach((be) => {
      markLines.push({
        xAxis: nearestLabel(be),
        lineStyle: { color: '#94a3b8', type: 'dashed', width: 1 },
        label: { show: false },
      });
    });

    const markArea =
      expectedMove1Sd && expectedMove1Sd > 0 && spot > 0
        ? {
            silent: true,
            itemStyle: { color: 'rgba(56,189,248,0.08)' },
            label: { show: false },
            data: [[{ xAxis: nearestLabel(spot - expectedMove1Sd), name: '1σ' }, { xAxis: nearestLabel(spot + expectedMove1Sd) }]],
          }
        : undefined;

    let series: echarts.SeriesOption[];
    if (overlayCurves && overlayCurves.length > 0) {
      series = overlayCurves.map((ov, idx) => ({
        name: ov.name,
        type: 'line' as const,
        data: ov.curve.map((p) => Math.round(p.expiryNet)),
        showSymbol: false,
        smooth: false,
        lineStyle: { color: ov.color, width: 2 },
        itemStyle: { color: ov.color },
        ...(idx === 0 ? { markLine: { symbol: 'none', silent: true, data: markLines as never } } : {}),
      }));
    } else {
      series = [
        {
          name: 'Expiry (Net)',
          type: 'line',
          data: curve.map((p) => Math.round(p.expiryNet)),
          showSymbol: false,
          smooth: false,
          lineStyle: { color: '#10d98a', width: 2 },
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(16, 217, 138, 0.22)' },
              { offset: 1, color: 'rgba(248, 113, 113, 0.08)' },
            ]),
          },
          markLine: {
            symbol: 'none',
            silent: true,
            data: markLines as never,
          },
          ...(markArea ? { markArea: markArea as never } : {}),
        },
        {
          name: 'T+0 (Today)',
          type: 'line',
          data: curve.map((p) => Math.round(p.t0Net)),
          showSymbol: false,
          smooth: true,
          lineStyle: { color: '#38bdf8', width: 1.6, type: 'dashed' },
        },
        {
          name: 'Target / Scrub',
          type: 'line',
          data: curve.map((p) => Math.round(p.targetNet)),
          showSymbol: false,
          smooth: true,
          lineStyle: { color: '#fbbf24', width: 1.3, type: 'dotted' },
        },
      ];

      if (compareCurve && compareCurve.length > 0) {
        series.push({
          name: 'Adjusted',
          type: 'line',
          data: compareCurve.map((p) => Math.round(p.expiryNet)),
          showSymbol: false,
          smooth: false,
          lineStyle: { color: '#c084fc', width: 2, type: 'solid' },
        });
      }
    }

    chart.setOption(
      {
        animation: false,
        grid: { left: 52, right: 16, top: 84, bottom: 26 },
        tooltip: {
          trigger: 'axis',
          backgroundColor: '#ffffff',
          borderColor: '#cbd5e1',
          textStyle: { color: '#0f172a', fontSize: 11 },
          valueFormatter: (v: unknown) => `₹${Number(v).toLocaleString('en-IN')}`,
        },
        legend: {
          top: 2,
          textStyle: { color: textColor, fontSize: 10 },
          itemWidth: 12,
          itemHeight: 6,
        },
        xAxis: {
          type: 'category',
          data: spots,
          axisLabel: { color: textColor, fontSize: 10, interval: Math.floor(spots.length / 6) },
          axisLine: { lineStyle: { color: gridColor } },
        },
        yAxis: {
          type: 'value',
          axisLabel: {
            color: textColor,
            fontSize: 10,
            formatter: (v: number) => (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(0)}k` : `${v}`),
          },
          splitLine: { lineStyle: { color: gridColor } },
        },
        series,
      },
      true,
    );
  }, [curve, compareCurve, overlayCurves, spot, breakevens, callWall, putWall, maxPain, expectedMove1Sd ]);

  if (curve.length === 0) {
    return (
      <div role="img" aria-label={`Payoff chart at spot ${Math.round(spot)}, breakevens ${breakevens.length ? breakevens.map((b) => Math.round(b)).join(', ') : 'none'}` + ' — no data yet'} className="empty-state" style={{ height, fontSize: 11 }}>
        No chart data yet.
      </div>
    );
  }
  return (
    <div>
      <div ref={ref} role="img" aria-label={`Payoff chart at spot ${Math.round(spot)}, breakevens ${breakevens.length ? breakevens.map((b) => Math.round(b)).join(', ') : 'none'}`} style={{ width: '100%', height }} />
      <div className="dim" style={{ fontSize: 9.5 }}>{`Payoff chart at spot ${Math.round(spot)}, breakevens ${breakevens.length ? breakevens.map((b) => Math.round(b)).join(', ') : 'none'}`}</div>
    </div>
  );
}
