import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

describe('AI manifest and secret guards', () => {
  it('adds only optional NVIDIA host permission', () => {
    const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8')) as {
      permissions: string[];
      host_permissions: string[];
      optional_host_permissions?: string[];
    };
    expect(manifest.optional_host_permissions).toEqual(['https://integrate.api.nvidia.com/*']);
    expect(manifest.host_permissions.some((h) => h.includes('nvidia'))).toBe(false);
    expect(manifest.permissions).not.toContain('cookies');
    expect(manifest.permissions).not.toContain('webRequest');
  });

  it('no real-looking NVIDIA key pattern in source or public assets', () => {
    // Pattern assembled dynamically so this guard does not itself embed the literal prefix.
    const pattern = new RegExp(`${['nv', 'api'].join('')}-[A-Za-z0-9_-]{16,}`);
    const files = [...walk('src'), ...walk('public')]
      .filter((f) => /\.(ts|tsx|json|html|md)$/.test(f));
    const hits = files.filter((f) => pattern.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });

  it('content scripts never reference NVIDIA endpoint or AI key commands', () => {
    const files = walk('src/content').filter((f) => /\.tsx?$/.test(f));
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toContain('integrate.api.nvidia.com');
      expect(text, file).not.toContain('AI_SAVE_KEY');
      expect(text, file).not.toContain('AI_RUN');
    }
  });
});
