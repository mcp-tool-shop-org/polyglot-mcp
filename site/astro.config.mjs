// @ts-check
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';

/** Wrap the Japanese Hero preview string in a lang="ja" span (WCAG 3.1.2). */
function markJapanesePreviewLang() {
  return {
    name: 'mark-japanese-preview-lang',
    hooks: {
      'astro:build:done': ({ dir }) => {
        const indexPath = join(fileURLToPath(dir), 'index.html');
        const html = readFileSync(indexPath, 'utf-8');
        if (html.includes('<span lang="ja">こんにちは世界</span>')) return;
        const updated = html.replace('こんにちは世界', '<span lang="ja">こんにちは世界</span>');
        if (updated !== html) {
          writeFileSync(indexPath, updated, 'utf-8');
        }
      },
    },
  };
}

// https://astro.build/config
export default defineConfig({
  site: 'https://mcp-tool-shop-org.github.io',
  base: '/polyglot-mcp',
  integrations: [
    starlight({
      title: 'Polyglot MCP',
      description: 'Polyglot MCP handbook',
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/mcp-tool-shop-org/polyglot-mcp' },
      ],
      sidebar: [
        {
          label: 'Handbook',
          items: [{ autogenerate: { directory: 'handbook' } }],
        },
      ],
      components: { Head: './src/HandbookHead.astro' },
      customCss: ['./src/styles/starlight-custom.css'],
      disable404Route: true,
    }),
    markJapanesePreviewLang(),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
