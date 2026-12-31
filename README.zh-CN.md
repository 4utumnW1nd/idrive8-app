# 模拟声浪安装与构建指南

[返回项目首页](README.md)

请将「模拟声浪」更新到 **1.4.6**。排查叠加混音打开失败时，请同时将 **Sound Drive Audio** 更新到 **1.4.4**，在故障出现后打开「音频诊断 → 技术详情」，查看 ALSA 错误码和 SmartX 播放通道列表。

此版本将转速平滑时间常数从 25 毫秒降至 12 毫秒。播放器有进度反馈且运行平稳时，每约 4 秒将预缓冲目标缩短 10 毫秒，保留启动余量、80 毫秒下限和卡顿时自动增加缓冲的机制。实车延迟还受信号刷新率和音频通道影响。

## 通过 MGU Store 安装或更新

车机上的 MGU Store 需要支持用 Python 从源码构建应用，并能自动提供宝马应用开发工具包（OAP SDK）。使用这种方式安装时，无需手动提取 SDK。

1. 打开「设置 → 添加来源」（Settings → Add source），输入 `4utumnW1nd/sound-drive`。
2. 选择 **`zh-cn`** 分支。已添加该分支的用户可直接进入下一步。
3. 在「设置」中选择「立即检查」（Check now），刷新应用列表。
4. 找到「模拟声浪」，核对来源和版本，安装或更新应用。确认配套的 Sound Drive Audio 服务已安装。如果显示等待重启，请停车后在 MGU Store 的设置中重启车机，让新版服务生效。

如果已从其他来源安装过原版，请先核对现有应用的来源，避免重复安装。若系统标题正常、应用内的中文却显示为问号，请先确认应用已更新到 1.2.4 或更高版本。从 1.2.4 开始，应用将中文字库与其他字体一起打包，避免应用安装时因名称冲突而被分配新标识后漏装字库。

## 在电脑上预览

需要 Python 3 和 Node.js。在项目根目录运行以下命令。构建会重新生成 `dist/iconix_sounds` 目录。

~~~powershell
python kit/tools/build.py iconix_sounds --language zh-CN --preview-only
node kit/tools/test_sound_zh.js --preview
~~~

预览图保存在 `dist` 目录，使用模拟车辆数据，不包含车机系统顶栏。文件名中的 `wide` 表示宽屏，`split` 表示分屏。

| 文件名 | 预览内容 |
|---|---|
| `sound-wide.png`、`sound-split.png` | 主界面与调音面板 |
| `profiles-*.png` | 声浪选择菜单 |
| `settings.png` | 设置首页 |
| `diagnosis-*.png` | 音频诊断 |
| `offline-*.png` | 音频服务离线时的提示 |
| `details-*.png` | 技术详情 |
| `calibration-*.png` | 音量校准 |

## 在电脑上构建车机安装包

离线预览仅供查看界面。要在电脑上生成可安装的车机包，请将自有 BMW OAP SDK 的 `index.js` 和 `package.json` 放在项目根目录的 `oap-sdk` 文件夹中，再运行以下命令。

~~~powershell
python kit/tools/build.py iconix_sounds --language zh-CN
~~~

生成的 `.mgu` 和 `.tgz` 文件位于 `dist` 目录。请勿公开分发包含宝马专有 SDK 的构建产物。

## 中文资源与验证

- [简体中文词表](kit/runtime/locales/zh-CN.json) 存放界面译文。汉化保留了声浪标识、选项值和默认参数。服务日志、设备名和错误码可能保留原文。
- [中文字库](kit/runtime/fonts/cjk.json) 使用 Noto Sans SC，详见[字库许可证](kit/runtime/fonts/OFL-NotoSansSC.txt)。新增译文时，请检查字库是否包含所需汉字。
- [中文界面测试](kit/tools/test_sound_zh.js) 检查字形覆盖、绘图指令和设置值。[安装标识测试](kit/tools/test_sound_alias.py) 检查商店为应用标识添加数字后缀时，构建产物是否仍包含中文字库。
- 本地已验证中文渲染、音频路由、自启动和音频播放。新版布局和中文字库仍待实车确认。
