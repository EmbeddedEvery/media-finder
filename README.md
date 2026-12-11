# Media Finder（媒体文件管理器）

一款基于 Electron 的离线本地媒体文件索引、搜索、播放与重复清理工具，支持视频、图片与音频文件。

## 核心功能

- **离线目录索引**：添加本地目录后快速扫描并建立本地 JSON 索引，支持增量更新、导入与导出索引。
- **实时多关键词搜索**：支持按文件名/路径多关键词搜索、媒体类型筛选（全部 / 视频 / 图片 / 音频）及多维度排序。
- **内置播放与预览窗口**：点击搜索结果即可在右侧可拖拽调整比例的播放窗口中直接播放视频、预览图片或音频，支持系统打开、在 Finder 中定位、移动与移到废纸篓。
- **批量文件管理**：支持全选当前结果或单选文件，一键批量移动至目标文件夹（支持跨卷移动）或批量移到废纸篓。
- **智能重复检查**：
  - 支持番号/影片 ID 归并及同名文件归并；
  - 并发提取视频中间 1 帧并计算感知哈希（dHash）进行快速画面相似度比对，自动过滤画面不相似的组与文件。

## 本地开发

```bash
npm install
npm start
```

语法检查：

```bash
npm run check
```

## 自动构建与发布（macOS ARM64 DMG）

项目已配置 GitHub Actions 工作流（[release.yml](.github/workflows/release.yml)）。当你修改代码并推送以 `v` 开头的版本标签时，会自动在 `macos-latest` 上编译 `arm64` 架构的 `.dmg` 安装包并发布到 GitHub Release：

```bash
git add .
git commit -m "chore: release v1.0.0"
git tag v1.0.0
git push origin main --tags
```

## 开源许可证

本项目采用 [GPL-3.0](LICENSE) 许可证。
