# 介绍页（GitHub Pages）

`docs/index.html` 是小小榆的公开静态介绍页，样式在 `docs/assets/site.css`，交互在 `docs/assets/site.js`。页面不需要构建，也不依赖外部 CDN。

## 从 main 的 /docs 开启 Pages

仓库维护者在 GitHub 上操作（本说明不会自动打开 Pages）：

1. 打开仓库 **Settings → Pages**。
2. **Build and deployment** 里 **Source** 选 **Deploy from a branch**。
3. **Branch** 选 `main`，文件夹选 `/docs`，保存。
4. 发布完成后的地址是 <https://wangBoYi972.github.io/xiaoxiaoyu/>。

页面里的样式、脚本、图标和 logo 都使用相对路径，以便在项目站点子路径下打开。

`_config.yml` 告诉 Jekyll 不要把本目录已有的 Markdown（`ARCHITECTURE.md`、本文件）发布成站点页面。维护者架构说明仍以仓库里的 `docs/ARCHITECTURE.md` 为准，介绍页链到 GitHub 上的该文件。
