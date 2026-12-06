/**
 * 构建期注入的全局常量（见 vite.config.ts 的 define）。
 * 值来自 package.json 的 version，是应用版本号的唯一真源。
 */
declare const __APP_VERSION__: string;
