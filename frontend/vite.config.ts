import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), ['CASE8_'])
  const proxy = {
    '/api/v1': {
      target: env.CASE8_API_TARGET || 'http://127.0.0.1:8000',
      changeOrigin: true,
    },
  }

  return {
    server: { proxy, strictPort: true },
    preview: { proxy, strictPort: true },
  }
})
