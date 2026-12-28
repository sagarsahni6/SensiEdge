import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { WeightsEditor } from '../ui/components/WeightsEditor';
import { DashboardView } from '../ui/components/DashboardView';
import { FirstRunChecklist } from '../ui/components/FirstRunChecklist';
import { DraftNumberInput } from '../ui/components/DraftNumberInput';
import { AiSettingsCard, shortModelLabel } from '../ui/components/AiSettingsCard';
import { FloatingDock } from '../ui/components/FloatingDock';

/**
 * Component smoke tests via server rendering (vitest environment is
 * node; no config change needed). Effects do not run, so these assert
 * initial accessible markup: labels, controls, honest empty states.
 */
describe('UI components (SSR smoke)', () => {
  it('weights editor renders 7 labelled inputs, presets and normalized sum', () => {
    const html = renderToString(createElement(WeightsEditor));
    for (const label of ['POP', 'Reward:Risk', 'Expected Value', 'ROI', 'Regime fit', 'Liquidity', 'Historical accuracy']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('normalized to 100');
    expect(html).toContain('Reset 25/20/20/10/10/10/5');
    expect(html).toContain('for="weight-pop"');
    expect(html).toContain('id="weight-pop"');
    // Responsive structure: label row + slider/number controls, % inline.
    expect(html).toContain('weights-grid');
    expect(html).toContain('weight-row-head');
    expect(html).toContain('weight-controls');
    expect(html).toContain('weight-number');
  });

  it('dashboard renders scanner controls and honest empty state', () => {
    const html = renderToString(createElement(DashboardView));
    expect(html).toContain('Live Dashboard');
    expect(html).toContain('Start scanner');
    expect(html).toContain('Pause');
    expect(html).toContain('Resume');
    expect(html).toContain('Configured:');
    expect(html).toContain('No opportunities yet');
    expect(html).toContain('no fabricated Top 5');
    expect(html).toContain('Decision-support only');
  });

  it('first-run checklist renders real steps with dismiss', () => {
    const html = renderToString(createElement(FirstRunChecklist));
    expect(html).toContain('Getting Started');
    expect(html).toContain('Dismiss getting started checklist');
    expect(html).toContain('Live Dashboard');
  });

  it('AI settings use short select labels with helper text', () => {
    expect(shortModelLabel('Nemotron 3.5 Lightning 30B A3B (fast)')).toBe('Nemotron 3.5 Lightning 30B');
    expect(shortModelLabel('Nemotron 3 Ultra 550B A55B (deep reasoning)')).toBe('Nemotron 3 Ultra 550B');
    const html = renderToString(createElement(AiSettingsCard));
    expect(html).toContain('Session only');
    expect(html).not.toContain('Session only (safest, default)');
    expect(html).toContain('Safest (default): key clears when Chrome closes.');
    expect(html).toContain('ai-settings-grid');
    expect(html).toContain('field-help');
  });

  it('floating dock starts collapsed inside SensiEdge pages', () => {
    const html = renderToString(createElement(FloatingDock));
    expect(html).toContain('Expand dock');
    expect(html).not.toContain('Pause scan');
  });

  it('draft numeric input associates label and input', () => {
    const html = renderToString(
      createElement(DraftNumberInput, {
        id: 'pool-size-test', label: 'Pool size', value: 8, min: 8, max: 12, onCommit: () => {},
      }),
    );
    expect(html).toContain('for="pool-size-test"');
    expect(html).toContain('id="pool-size-test"');
  });
});
