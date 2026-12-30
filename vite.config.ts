import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from '@unplugin-pwa/vite'
import mkcert from 'vite-plugin-mkcert'
import { substackFeedPlugin } from './server/substackFeed.ts'
import { feedRelayPlugin } from './server/feedRelay.ts'

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  envPrefix: mode === 'android' ? 'VITE_ANDROID_' : 'VITE_',
  build: {
    // Keep the previous web bundle targets for devices that use the PWA.
    target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }],
        },
      },
    },
  },
  worker: { format: 'es' },
  server: {
    https: {},
    allowedHosts: true,
    // direnv links entire Nix package sources into the project.
    watch: { ignored: ['**/.direnv/**'] },
  },
  plugins: [
    substackFeedPlugin,
    feedRelayPlugin,
    react(),
    mkcert({
      hosts: ['localhost', '127.0.0.1', '192.168.1.153', '192.168.1.153.sslip.io'],
    }),
    VitePWA({
      disable: mode === 'android',
      registerType: 'autoUpdate',
      generateSW: { navigateFallback: 'index.html' },
      // Cloudflare Access only admits requests that carry its cookie, which manifest requests omit by default.
      useCredentials: mode === 'online',
      includeAssets: ['icons.svg', 'speech/speech.mjs', 'speech/speech.wasm'],
      manifest: mode === 'android' ? false : {
        name: 'Podcast Player',
        short_name: 'PodPlayer',
        description: 'Local-first, syncable podcast listening app',
        theme_color: '#0f172a',
        icons: [
          {
            src: 'favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml'
          }
        ],
        display: 'standalone',
        background_color: '#0f172a'
      },
      devOptions: {
        enabled: true
      }
    })
  ],
  define: {
    'process.env': {},
  }
}))

