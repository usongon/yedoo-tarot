/**
 * Vite 构建与本地开发代理配置。
 *
 * 开发和预览时代理 API 与牌图请求。品牌资源齐全时注入站点图标，全部缺失时移除自定义字体声明。
 */

import { defineConfig } from 'vite'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const icons = [
  { asset: 'art/yedoo-tab-v2.png', rel: 'icon', type: 'image/png', sizes: '32x32' },
  { asset: 'art/yedoo-tab-v2.svg', rel: 'icon', type: 'image/svg+xml', sizes: 'any' },
  { asset: 'art/yedoo-touch-v2.png', rel: 'apple-touch-icon', type: 'image/png', sizes: '180x180' },
]
const assets = [
  ...icons.map(icon => icon.asset),
  'art/sea-desktop.jpg',
  'art/sea-mobile.jpg',
  'art/yedoo-logo-v2.svg',
  'fonts/night-ferry-sc-800.woff2',
  'fonts/serif-sc-800.woff2',
  'fonts/OFL.txt',
]
const webRoot = new URL('./web/', import.meta.url)
const stylesheet = fileURLToPath(new URL('styles.css', webRoot))
const missingAssets = assets.filter(asset => !existsSync(new URL(asset, webRoot)))
const withBrandAssets = missingAssets.length === 0
if (!withBrandAssets && missingAssets.length !== assets.length) {
  throw new Error('Incomplete yedoo web assets. Missing: ' + missingAssets.join(', '))
}

const proxy = {
  '/api/v1': process.env.NF_API_ORIGIN || 'http://127.0.0.1:3000',
  '/published': process.env.NF_API_ORIGIN || 'http://127.0.0.1:3000',
}
export default defineConfig({
  publicDir: false,
  define: { __NF_BRAND_ASSETS__: withBrandAssets },
  server: {
    proxy,
    fs: {
      deny: [
        '**/docs/**',
        '**/.private/**',
        '**/.git/**',
        '**/.superpowers/**',
        '**/.env*',
        '**/sea.png',
        '**/web/art/back-160.png',
        '**/web/art/back-224.png',
        '**/server/**',
        '**/ops/**',
        '**/deck/**',
        '**/test/**',
        '**/e2e/**',
        '**/.local/**',
        '**/tools/**',
        '**/apps/**',
        '**/db/**',
        '**/*.pem',
        '**/*.key',
      ],
    },
  },
  preview: { proxy },
  plugins: [
    {
      name: 'local-release-inputs',
      enforce: 'pre',
      transform(source, id) {
        if (!withBrandAssets && id === stylesheet) {
          return source.replace(/^@font-face\s*\{[^}]*\}\s*/u, '')
        }
      },
      transformIndexHtml() {
        if (!withBrandAssets) return
        return icons.map(({ asset, ...attrs }) => ({
          tag: 'link', attrs: { ...attrs, href: '/web/' + asset },
        }))
      },
      generateBundle() {
        if (!withBrandAssets) return
        for (const asset of assets)
          this.emitFile({
            type: 'asset',
            fileName: 'web/' + asset,
            source: readFileSync(new URL(asset, webRoot)),
          })
      },
    },
  ],
})
