# idrive8-app

idrive8-app 是一个通过 MGU Store 分发的宝马 iDrive 车机应用合集。各应用在 `apps/` 下独立维护，共用构建工具和运行库。支持的车机版本见各应用说明。

## 应用目录

| 应用 | 简介 | 文档 |
|---|---|---|
| 模拟声浪（Sound Drive） | 根据车辆转速和负载实时生成发动机声浪，支持多种声浪、收油回火和升挡放炮。 | [模拟声浪 README](apps/iconix_sounds/README.md) |

## 添加到 MGU Store

在 MGU Store 的「设置 → 添加来源」中输入 4utumnW1nd/idrive8-app，选择 **main** 分支。刷新后按对应应用的说明安装。

## 仓库结构

| 路径 | 内容 |
|---|---|
| [`apps/`](apps/) | 车机应用，每个应用包含自己的 `app.json` 和 README。 |
| [`tools/`](tools/) | 应用所需的配套工具和后台服务。 |
| [`kit/`](kit/) | 共用的构建工具与运行库。 |
| [`mgu-repo.json`](mgu-repo.json) | MGU Store 的应用发现和构建配置。 |

[MIT 许可证](LICENSE)
