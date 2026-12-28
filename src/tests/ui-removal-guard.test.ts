import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Removal guard for the UI/store/exports ownership boundary:
 * decision-support only — no sizing/Kelly/ruin/exit/basket/kill-switch
 * surfaces may re-enter these paths. Engine/background/content are
 * owned by parallel tracks and intentionally not scanned here.
 */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|css)$/.test(name)) out.push(p);
  }
  return out;
}

describe('UI/store/exports removal guard', () => {
  const root = process.cwd();
  const files = [
    ...walk(join(root, 'src/ui')),
    ...walk(join(root, 'src/store')),
    ...walk(join(root, 'src/exports')),
  ];

  it('contains no banned risk/sizing/execution identifiers', () => {
    const banned = [
      /\bkelly/i,
      /killSwitch/i,
      /alertsPaused/,
      /sizingConfig/,
      /freezeQty/i,
      /\bbasket\b/i,
      /SolverView/,
      /ExitRiskView/,
      /riskOfRuin/i,
      /dailyLossLimit/,
      /drawdownStop/,
      /maxPositions/,
      /accountCapital/,
      /position-sizer/,
      /exit-manager/,
      /risk-heat/,
      /target-solver/,
      /order-slice/,
    ];
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const re of banned) {
        if (re.test(text)) hits.push(`${f.replace(root, '')}: ${re}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('Solver and Exit & Risk views are deleted', () => {
    expect(existsSync(join(root, 'src/ui/components/SolverView.tsx'))).toBe(false);
    expect(existsSync(join(root, 'src/ui/components/ExitRiskView.tsx'))).toBe(false);
  });

  it('Builder bridge never silently writes the clipboard', () => {
    const bridge = readFileSync(join(root, 'src/exports/builder-bridge.ts'), 'utf8');
    const writes = bridge.match(/clipboard\.writeText/g) ?? [];
    // Exactly one write, inside the explicit copyStrategySummary action.
    expect(writes).toHaveLength(1);
    expect(bridge).toContain('copyStrategySummary');
    const openFn = bridge.slice(bridge.indexOf('openInSensibullBuilder'));
    expect(openFn).not.toContain('clipboard');
  });

  it('dashboard never hardcodes the universe count', () => {
    const dash = readFileSync(join(root, 'src/ui/components/DashboardView.tsx'), 'utf8');
    expect(dash).not.toMatch(/\b56\b/);
    expect(dash).toContain('configuredSymbols');
  });
});
