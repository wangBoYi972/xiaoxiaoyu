import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { readFileSync } from 'fs';

// 版本号唯一真源：package.json。渲染层用 __APP_VERSION__，避免各处写死过期版本
const pkg = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8')) as { version: string };

export default defineConfig({
  plugins: [
    react(),
    // 移除 crossorigin 属性：Electron file:// 协议下 crossorigin 会导致模块加载失败。
    // 注意：index.html 里不能有内联 <style>（已迁到 public/boot-splash.css）——
    // vite 6.4.x 下 transformIndexHtml 重新解析 HTML 会丢掉内联 CSS 的 html-proxy 模块，
    // 报 "No matching HTML proxy module found" 构建失败。
    {
      name: 'remove-crossorigin',
      transformIndexHtml(html) {
        return html.replace(/ crossorigin/g, '');
      },
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  root: '.',
  base: './',
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    // 代码分割：减少首屏加载体积
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router-dom'],
          'vendor-antd': ['antd', '@ant-design/icons'],
          'vendor-markdown': ['react-markdown', 'remark-gfm', 'highlight.js'],
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@renderer': path.resolve(__dirname, 'src/renderer'),
      '@adapters': path.resolve(__dirname, 'src/adapters'),
    },
  },
  server: { port: 5173, strictPort: true },
});
