import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Guard: dark theme removed completely (2026-12-25 scope). Light only
 * across side panel, dashboard, overlay and charts. Stored legacy
 * theme preference is ignored on hydration (field no longer exists).
 */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|css|html|json)$/.test(name)) out.push(p);
  }
  return out;
}

describe('UI light-theme only', () => {
  const root = join(process.cwd(), 'src');
  const files = walk(root).filter((f) => !f.includes('ui-light-theme.test'));

  it('no dark-theme toggle, classes, media query or data-theme remain', () => {
    const banned = [
      /prefers-color-scheme:\s*dark/,
      /data-theme/,
      /['"]dark['"]/,
      /\bdark:/,
      /className=.*\bdark\b/,
      /isLight/,
      /Dark Terminal/,
      /toggleTheme/,
    ];
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const re of banned) {
        if (re.test(text)) hits.push(`${f.replace(root, 'src')}: ${re}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('root palette is light surfaces with dark text', () => {
    const css = readFileSync(join(root, 'ui/styles/theme.css'), 'utf8');
    expect(css).toMatch(/--bg:\s*#eef2f7/);
    expect(css).toMatch(/--surface:\s*#ffffff/);
    expect(css).toMatch(/--text:\s*#0f172a/);
    expect(css).toMatch(/prefers-reduced-motion/);
    expect(css).toMatch(/:focus-visible/);
  });

  it('overlay is light-only', () => {
    const overlay = readFileSync(join(root, 'content/overlay.ts'), 'utf8');
    expect(overlay).toContain('rgba(255,255,255,.97)');
    expect(overlay).not.toContain('matchMedia');
  });
});
