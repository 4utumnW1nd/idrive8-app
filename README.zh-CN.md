# Sound Drive 简体中文版

基于 f03d7d5，应用版本 1.2.3。此分支默认以简体中文构建 Sound Drive。M 仪表与驾驶教练保留原语言。

## 通过 MGU Store 安装

在 Settings → Add source 输入 `4utumnW1nd/sound-drive`，选择 `zh-cn` 分支，刷新后查找“模拟声浪”和 Sound Drive Audio。车机需支持 Python 源码构建与自动提供 SDK。若已安装原版，请先核对来源，避免重复安装同一声浪服务。

## 离线预览

在项目根目录运行以下命令。需要 Python 3 和 Node.js。构建会重新生成 dist/iconix_sounds 目录。

~~~powershell
python kit/tools/build.py iconix_sounds --language zh-CN --preview-only
node kit/tools/test_sound_zh.js --preview
~~~

预览图片位于 dist 目录。sound-wide.png 和 sound-split.png 对应宽屏与分屏。settings.png 展示设置首页。diagnosis、offline、details、calibration 分别展示音频诊断、服务离线、技术详情和音量校准。图片使用模拟车辆数据，不包含车机系统顶栏。

## 车机包

离线预览不能安装。具备自有 BMW oap-sdk 的 index.js 和 package.json 后，将两者置于项目根目录的 oap-sdk 文件夹，再执行以下命令。

~~~powershell
python kit/tools/build.py iconix_sounds --language zh-CN
~~~

应用仍依赖 Sound Drive Audio 1.2.3。当前未在车机上安装或验证。不要公开分发包含专有 SDK 的构建产物。

## 维护与验证

- 词表位于 kit/runtime/locales/zh-CN.json。字库位于 kit/localization/fonts/sound-zh-CN.json，使用 Noto Sans SC，许可文件在同一目录。新增字符时须同步更新字库。
- 界面汉化保留声浪 ID、选项值和默认参数。服务返回的原始日志、设备名和错误码可能保留原文。
- 本地中文渲染、音频路由、自启动与 ALSA 播放测试通过。快速测试中的 M 仪表 CarPlay 文件封面用例在本机超时，原始提交也可复现。
