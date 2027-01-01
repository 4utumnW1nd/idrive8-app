# idrive8-app

idrive8-app 是一个通过 MGU Store 分发的宝马 iDrive 车机应用合集。各应用在 `apps/` 下独立维护，共用构建工具和运行库。支持的车机版本见各应用说明。

## 应用目录

| 应用 | 简介 | 文档 |
|---|---|---|
| 模拟声浪（Sound Drive） | 根据车辆转速和负载实时生成发动机声浪，支持多种声浪、收油回火和升挡放炮。 | [模拟声浪 README](apps/iconix_sounds/README.md) |
| 哔哩哔哩（开发中） | 浏览 B 站热门、排行和热搜（真实封面 + 2 列 3 行卡片界面），扫码登录（重启后保留），停车时播放视频（可在设置中关闭车速限制）；0.4 新增大视频播放页、简介下方播放控制、右侧后续推荐与弹幕；播放器需 Bilibili Player 工具。 | [哔哩哔哩 README](apps/bilibili/README.md) |

## 安装与更新

车机上的 MGU Store 需支持从源码构建，并能在车机上提供 OAP SDK。

1. 打开「设置 → 添加来源」，输入 4utumnW1nd/idrive8-app。
2. 选择 **main** 分支，在「设置」中点「立即检查」刷新。
3. 安装所需应用及其配套组件。模拟声浪 1.4.12 需要 Sound Drive Audio 1.4.7 或更新版本。
4. 如果商店提示等待重启，请停车后在 MGU Store 中重启车机。

如果已从其他来源安装过同一应用或服务，请先在「已安装」中核对版本和来源，再处理更新。

## 仓库结构

| 路径 | 内容 |
|---|---|
| [`apps/`](apps/) | 车机应用，每个应用包含自己的 `app.json` 和 README。 |
| [`tools/`](tools/) | 应用所需的配套工具和后台服务。 |
| [`kit/`](kit/) | 共用的构建工具与运行库。 |
| [`mgu-repo.json`](mgu-repo.json) | MGU Store 的应用发现和构建配置。 |

[MIT 许可证](LICENSE)
