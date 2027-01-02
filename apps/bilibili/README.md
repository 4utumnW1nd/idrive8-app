# 哔哩哔哩（Bilibili）车机应用

在宝马 iDrive 8（MGU）车机上浏览并播放 B 站内容：热门、全区排行、热搜搜索、视频详情、扫码登录，
以及在停车时播放视频（默认走车机原生媒体焦点，也可混入 CarPlay / Android Auto 音乐流或走叠加通道）。界面使用本仓库的 Kit 运行时绘制，
0.3 起参考第三方大屏客户端 [blbl](https://github.com/cat3399/blbl) 重做；0.4 起按 iDrive 8 的
宽屏内容区重新排版：深炭灰底、左侧竖排图标导航、三列三行圆角封面卡片、大视频、简介下方的播放控制、
右侧后续推荐、真实 B 站弹幕，以及 0.5 的内置键盘搜索；0.6 去掉 Kit 顶栏并收回全部高度，视频放大到
720×405（逻辑尺寸）；0.7 新增并默认使用车机原生媒体音频。

> **阶段状态：0.7.2。** 浏览/登录在 0.1 完成；0.2 新增播放器（App 侧、Kit 视频渲染、root 解码服务）；
> 0.2.1 新增「车速限制」设置，可在车辆未启动（无车速信号）或行驶中时关闭车速检测播放视频；
> 0.2.2 修复中文发虚：字库改为 40px，界面中文逻辑字号限制在 30 以内；
> 0.2.3 修复“视频解码中断（ffmpeg 退出码 8）”：B 站 playurl 会优先返回非 443 端口的 PCDN 主机
> （如 `*.mountaintoys.cn:4483`、`*.mcdn.bilivideo.cn:8082`），本机 CDN 代理现在按本次 playurl 的
> 主机+端口放行，并显式向 ffmpeg 传 `-http_proxy`；解码失败时界面显示 ffmpeg 的最后一行错误。
> 0.2.4 修复“Protocol not found”：随包 ffmpeg 的协议白名单（file,pipe,tcp,tls,http,https,crypto）**没有 httpproxy**，
> 而 ffmpeg 的 https 走代理时会打开 `httpproxy`。现改为 App 内的 **HTTP 反向代理**：App 用 Node https（租约 DNS，
> 支持 PCDN 非 443 端口与备用地址回退）取上游流，ffmpeg 只读本机 `http://127.0.0.1:<port>/media/<id>`，只用 http 协议。
> 0.2.5 修复“音频通道未就绪，只能播放视频”：音频叠加通道不再阻塞视频开始（实车约 6 秒、个别车机更慢），
> 改为后台等待/重试，连接就绪后声音自然可听；播放中未就绪时视频左上角显示“音频连接中…”。音频管理器接口补上与
> 模拟声浪相同的广播订阅。
> 0.2.6 新增默认「混入音乐流」音频模式（叠加通道在部分车机上无法出声，模拟声浪也只能与 CarPlay 一起放）：
> 守护进程用 `alsa_play.py rings` 探测正在播放的 CarPlay / Android Auto 音乐流，命中时音频 ffmpeg 输出 24 kHz 双声道
> S16LE，由 `alsa_play.py mix` 升到 48 kHz 并混入该 SmartX 音乐环形缓冲；不建立音频管理器连接、不压低音乐；
> 探测不到活动音乐流时回退叠加通道（0.3.1 起已取消自动回退）。**Bilibili Player 工具需升到 0.1.2**（`app.json` 的 `requires` 已同步）。
> 0.3.0 重做界面并加入真实封面：左侧图标导航 + 顶部居中标签 + 5 张圆角封面卡片（播放量/弹幕/时长角标、
> 两行标题、UP 主与日期）；封面由 App 用 Node https（租约 DNS）取 B 站 `@480w_270h_1c.jpg` 缩放图，
> 经 `jpeg.js`（纯 JS JPEG 解码）解码后通过 Kit 图像槽绘制，失败时回退到自绘渐变封面。为支持原生渲染器的
> 圆角图片，Kit 的 `mgu-render/1` 客户端补上了 `IMAGE(10)` 上传（预乘 RGBA）与 op 18 布局转换。
> 0.3.1 根据实车 0.3.0 反馈修复：本地媒体代理在播放/缓冲的回压期间会冻结停顿计时、不再误杀上游，
> 上游中途断开或停顿时按已转发字节 Range 续传到备用地址；`mix` 模式探测不到 CarPlay/Android Auto 音乐流时
> **不再自动改走叠加通道**（本车叠加通道无法出声），只播放画面并提示；跳转前先显示“正在缓冲”，守护进程的
> 进程终止与跳转重启有超时；登录 Cookie 与用户名保存到 `ctx.dataDir` 并镜像到 OAP `data/`，重启后显示“正在确认登录状态”
> 并自动确认，网络失败时保留已保存登录而不是退回扫码页；守护进程在音频输出意外结束后从当前进度自动重连
> （CarPlay 音乐流重建会重新探测通道）。**Bilibili Player 工具需升到 0.1.3**。
> `audio` 设置带 `reset: "0.3.1"`，过去版本保存下来的“叠加通道”会一次性重置回默认的混入音乐流；
> 如果确实要叠加，请在设置里重新选择。
> 已在实车（iDrive 8，0.3.0）验证安装、界面、封面与播放；0.3.1 的上述修复仍需上车复测。
> 0.4.0 重排界面：内容区改为 **1600×380**，通过 `app.json` 的 `screens[].fullSrc` 和 `bar: false`
> 让 Kit 在 iDrive 8 上按 **1.8 倍**映射到 **2880×684**（去掉底栏后的整个应用区域，左右不再留黑）；
> 顶部标签交给 Kit 顶栏绘制（`cv.chrome.tabs`），内容从顶栏下方开始，不再被状态栏/顶栏盖住；
> 界面中文逻辑字号统一 ≤22（设备 ≤39.6px，配合 40px 字库），修复发虚。
> 列表改为两列三行、每页 6 个视频（小封面在左、标题在右自动换行、页码箭头翻页）；
> 详情页为 640×360 视频 + 标题/UP 主/数据/简介 + 简介下方播放/±15 秒/弹幕开关 + 进度条/时间 + 最右 4 条后续推荐；
> 详情页不再叠加底部控制条，刷新/返回移入左侧图标栏。新增真实弹幕（B 站 `list.so`）与后续推荐接口。
> **Bilibili Player 工具需升到 0.1.4**（暂停时 Music 环存在也选 mix、片尾音频不重连、跳转日志）。
> 0.5.0：基于 0.4 实车反馈，列表在同样的三行高度内改为 **3 列 × 3 行、每页 9 条**（卡片缩窄到 482px，
> 封面仍 152×86，标题还有 316px 可换行两行）；搜索页新增仿 BLBL 的输入框 + 内置键盘（A–Z、0–9、
> 清空/后退/空格/搜索）。按 BLBL 的 SearchInteractor/SearchFragment 逻辑补齐：服务端默认提示词
> （`/wbi/search/default`，输入为空时按搜索直接使用它）、输入后 200ms 防抖联想
> （`s.search.bilibili.com/main/suggest`）、历史匹配与服务端联想合并列表、右侧热搜（取 12 条显示 10 条）、
> 中栏底部「清空搜索记录」。BLBL 在 TV/遥控模式下再次确认输入框可调起系统 IME；MGU 的 Kit 没有系统输入法接口，
> 因此本项目保留内置键盘。BLBL 的结果页还有视频/番剧/影视/直播/用户分栏与排序，本项目目前只实现视频结果栏。
> 搜索结果页底部提供「修改」入口，点顶栏的「搜索」也可回到输入页，历史记录保存到
> `ctx.dataDir/bilibili_search_history.json`（最多 8 条）。缩窄后的 9 张封面
> 共用 201..209 共 9 个图像槽。
> 0.5.1 修复实车反馈的“小字仍然发虚”：根因是自烘焙的 Noto Sans SC 可变字体没有设置字形轴，
> Pillow 取了默认的 **Thin(100)**，而模拟声浪等应用使用的 Kit 默认 cjk 图集是 **Medium(500)**。
> 同字符、同 40px 下笔画覆盖率从约 0.15（Thin）提高到约 0.40（Medium）；现在烘焙脚本固定
> `set_variation_by_axes([500])`，并把字重写进 cacheKey，升级后不会继续复用旧 Thin 图集。
> 图集仍为 40px、3043 字形，尺寸变为 1024×4796、约 1.55 MiB。缩放不是根因：模拟声浪的 1600×520
> 页面在 ID8 上同样约按 1.319 倍映射，哔哩哔哩只是 1.8 倍，两者都是缩小采样。
> 0.6.0：右侧的 Settings 已经移到左侧栏，Kit 顶栏（应用名、热门/排行/搜索/我的、Settings）整条去掉，
> 回收 80px 高度。应用屏幕声明 `"head": false`；Kit 的 `headH()` 返回 0，但保留 `chrome` 与 mgu-render/1
> 原生 GPU 协议（不是 Doom 那种 `chrome:false` 的上游协议）。内容区变为 **1600×424**，
> 在 ID8 上按 scale=1.8、ox=0、oy=0 映射到 **2880×764**，正好铺满 HMI 状态条下方的整个应用区。
> 左侧新增齿轮「设置」按钮，调用 `Display.openSettings()`（复用 `BTN_SETTINGS` 处理器），
> 设置覆盖面板按整块屏幕重新 fit 为 scale 1.469、ox 265、oy 0。详情视频从 640×360 放大到 **720×405**
> （设备 1296×729，约 +12.5% 线性尺寸），简介列 352px、推荐列 384px、简介最多 5 行、推荐封面 136×76。
> 列表封面放大到 184×104、行距 122，搜索键盘/热搜行也利用新增高度放大。
> 隐藏顶栏后 `_tabList()` 返回空，顶栏选项卡不再参与触摸/旋钮；顶部应用名和标签不再显示。
> 0.7.1：新增并默认使用「车机原生媒体」音频模式，不再依赖 CarPlay / Android Auto 正在播放音乐。
> root 播放器通过 `native_focus.js` 向 ID8 的 `DynamicMediaPlayer`（`0xB0C0`，实例 1）申请媒体焦点，
> 等待 `HAS_FOCUS + CS_CONNECTED` 后，`alsa_play.py native` 把 48 kHz 立体声 S16LE 写入 SmartX 动态媒体端口
> `MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL`（8 声道，左右声道写入第 3、4 声道）；
> 结束或停止时释放焦点。该模式不连接旧的 1048 叠加通道。`audio` 设置带 `reset: "0.7.0"`，升级后会一次性切换到 native；
> mix / overlay / off 仍可在设置中选择。**Bilibili Player 工具需升到 0.2.0**。
> 0.7.1 已在 ID8（固件 `23w50.3-1-4`）实车验证：旧的 1046/1048 源在该车为 A_UNAVAILABLE；native 模式播放 8 秒测试视频
> 得到 `audio=on, source=native, audio_restarts=0`，音频管线退出后焦点释放。native 会接管媒体焦点并暂停正在播放的
> CarPlay / Android Auto 音乐；本车实测释放后 CarPlay 不会自动恢复播放，需要在手机或车机上按一次播放，或改用 mix。
>
> 0.7.2：修复 CarPlay / Android Auto 占用焦点后的恢复和偶发声音停顿。native 焦点被占用时，只要它的
> `CarPlayMain` / `AndroidAutoMedia` 音乐环正在写入，就临时改用 mix 混入音乐；音乐停止后自动切回 native。
> 通话、导航提示等没有音乐环的占用仍等待 native 焦点。焦点等待不再累计成永久失败；拿到焦点后才按
> **当前画面位置**启动音频 ffmpeg，不会从 CarPlay 开始前的位置补播。音频上游停顿阈值从 6 秒缩短到
> 1.5 秒，早于实测约 2 秒的音频管线缓冲；mix 队列限制为 1 秒，并在 EOF 后播完已排队音频。
> **Bilibili Player 工具需升到 0.2.1**。离线测试通过；0.7.2 的焦点恢复和自动混音需在更新后的车机上回归。

## 预览（电脑离屏渲染，非车机实拍）

> 预览图是应用内容区（逻辑 1600×424）。车机上 0.6.0 不再画 Kit 顶栏，内容直接按 1.8 倍铺满
> HMI 状态条下方的 2880×764 应用区；设置按钮在左侧栏齿轮处。预览不包含车机自身的顶部状态条。

![热门](../../docs/screens/bilibili-hot.png)
![排行](../../docs/screens/bilibili-ranking.png)
![视频详情](../../docs/screens/bilibili-detail.png)
![搜索输入](../../docs/screens/bilibili-search.png)
![搜索历史](../../docs/screens/bilibili-search-history.png)
![播放中](../../docs/screens/bilibili-detail-playing.png)
![行驶中暂停](../../docs/screens/bilibili-detail-paused.png)
![扫码登录](../../docs/screens/bilibili-mine-qr.png)
![离线保留登录](../../docs/screens/bilibili-mine-offline.png)

## 功能

| 页面/功能 | 内容 |
|---|---|
| 热门 | 三列三行、每页 9 个视频；页码左右箭头（或 `BTN_NEXT`）翻页，最后一页自动取下一批接口数据 |
| 排行 | 全区排行榜 100 条，每页 9 条，循环翻页 |
| 搜索 | 顶部输入框 + 仿 BLBL 的内置键盘（A–Z、0–9、清空/后退/空格/搜索）；中栏是搜索历史/200ms 防抖的输入联想（历史匹配 + `s.search.bilibili.com/main/suggest`），输入为空时中栏显示历史并显示「清空搜索记录」；右栏是热搜（取 12 条、显示 10 条）。输入框占位符使用 `/wbi/search/default` 的默认提示词，输入为空时按「搜索」会直接搜索该提示词。点热搜/历史/联想立即搜索，键入后按底部「搜索」提交。结果页底部「搜索『关键词』 修改」可回到输入页；顶栏移除后不再有顶栏搜索标签。结果只有视频一栏。**键盘只支持字母/数字/空格，没有中文输入法**；中文关键词通过热搜词/历史/联想选择 |
| 我的 | B 站客户端扫码登录、显示用户名/大会员、二次确认退出；Cookie 与用户名存在 `ctx.dataDir` 并镜像到 OAP `data/`，重启后自动确认并保留登录资料 |
| 视频详情/播放 | 左侧 720×405（16:9）大视频区（未播放时显示封面、播放中显示弹幕），中间标题/UP 主/播放·弹幕·点赞/简介（最多 5 行）；简介下方是播放/暂停、±15 秒跳转、弹幕开关、进度条与时间；最右侧 4 条后续推荐可点按切换视频；点视频区域切换暂停 |
| 安全门 | 默认开启：视频只在**新鲜车速信号且 ≤ 0.5 km/h** 时允许开始或继续；行驶中自动暂停；信号丢失按不允许处理 |
| 设置 | 左侧栏齿轮按钮打开（复用 Kit 的 `BTN_SETTINGS` 处理器）；**车速限制**（默认开启；关闭后跳过车速检测，未启动无信号或行驶中也能播放）、视频清晰度（480P/720P/1080P）、播放帧率（15/24/30）、**弹幕（开启/关闭，默认开启）**、音频输出（默认车机原生媒体；另有混入音乐流/叠加通道/关闭）、配色、布局、渲染方式 |

`app.json` 设置 `"bar": false`、`"head": false`，不再生成底部按钮栏和 Kit 顶栏，两处高度全部归还给画面。
顶部「热门/排行/搜索/我的」标签不再显示（左侧图标栏已经有同样的栏目），Settings 也移到左侧栏的齿轮按钮。
左侧图标栏和内容区按钮仍通过 `cv.target` 提供触摸与 iDrive 旋钮焦点；刷新、返回列表固定在左侧图标栏。

## 界面与封面

- 布局：应用内容区逻辑 **1600×424**；`app.json` 的 `screens[].fullSrc={0,0,1600,424}`、`bar:false`、
  `head:false` 让 Kit 在 iDrive 8 上按 scale=1.8、ox=0、oy=0 映射到 **2880×764**，正好是 HMI 顶部状态条
  下方的整个应用区。`head:false` 只隐藏 Kit 顶栏，`chrome` 仍为默认，所以 mgu-render/1 原生 GPU 协议照常启用
  （不是 Doom 使用的 `chrome:false` 上游协议）。`_tabList()` 此时返回空，顶栏选项卡不再参与触摸/旋钮。
  Kit 的设置覆盖面板（`sheet.js`）仍是 1600×520 布局：`Display._sheetFit()` 把它等比缩放到整块应用区
  （本项目为 scale 1.469、ox 265、oy 0），触摸目标和拖动距离也按同一变换换算。
- 左侧 **80px** 图标栏：热门/排行/搜索/我的（64×56 触摸区）、**设置齿轮**（280..336）、刷新（346..376）、
  返回列表（382..412）。设置按钮调用 `Display.openSettings()`，复用 Kit 的 `BTN_SETTINGS` 处理器：
  Kit 控屏时打开设置面板，否则打开 HMI 设置页。列表页 **三列三行**：每页 9 条，列宽 482px、列间距 21px；
  三行 y=8/130/252，封面放大到 **184×104**，标题在右侧约 284px 内以 18 号字自动换行最多 2 行；底部中间是
  `‹  1 / 3  ›` 翻页箭头（y=384..410）和页码（y=402）。首屏同时解码 9 张封面。
- 搜索页（非结果）按 BLBL 的三栏结构：顶部 **1488×42** 输入框（放大镜、当前输入与光标、非空时右侧 × 清空，
  占位符为服务端默认提示词）。下面三栏：
  左栏 x=96..696：顶部一行「清空 / 后退 / 空格」（3 个 196×36 按钮），中间是 6 列 × 6 行 A–Z + 0–9
  （每格 95×39、间距 6、行距 44），底部是一整条 600×40 的粉色「搜索」键；
  中栏 x=720..1140：标题「搜索历史/搜索联想」，最多 9 行合并列表（每行 30px；历史在前并带「历史」标签，
  联想在后），输入为空且历史非空时底部显示 420×38 的「清空搜索记录」；为空/加载/失败时显示对应提示；
  右栏 x=1164..1584：10 行热搜（每行 420×30，前 3 名粉色火焰，其余灰色）。
  所有按键、历史、联想、热搜都有 `cv.target`，可通过触摸或旋钮激活。
- 详情页：左侧 **720×405** 视频区（16:9，设备 1296×729）；中间 352px 宽依次为最多两行标题、UP 主/时长、
  播放/弹幕/点赞、最多 5 行简介，再往下（进度条 y=256、按钮 y=300、状态 y=380）是进度条、时间、
  **播放/继续/重试、-15、+15、弹幕 开/关** 按钮和状态文字；最右侧 384px 是 4 条后续推荐
  （封面 136×76、行距 88、标题 14 号两行）。详情页不叠加控制条，视频区只保留封面/画面、弹幕和
  加载/暂停/错误/音频提示。
- 字号：界面中文逻辑字号统一 **≤22**（iDrive 8 上设备字号 ≤39.6px）；英文/数字可用 13–24 号。图集为
  40px、**Medium 500**（与模拟声浪使用的 Kit 默认 cjk 图集同为 Noto Sans SC Medium），所以中文始终是
  缩小采样；实车清晰度主要取决于字重，而不是哔哩哔哩的 1.8 倍缩放。
- 弹幕：打开详情后 `client.danmaku(cid)` 拉取 `https://api.bilibili.com/x/v1/dm/list.so?oid=<cid>` 的 XML。
  接口声明 `Content-Encoding: deflate` 但实际是 raw DEFLATE（`cc bd …`），`bili.js` 先 `inflateSync`，失败回退
  `inflateRawSync`。解析 `<d p="时间,模式,字号,颜色,…">文本</d>`，只保留模式 1（滚动）/2（底部）/3（顶部）、
  时间 ≥0 的条目，去掉标签、解码实体并清洗字库外字符，按时间排序。`ui.js` 按时间与轨道空闲分配
  3 条顶部、8 条滚动（从顶部固定行下方开始）、2 条底部轨道，在出现时间窗内按播放进度计算 x（滚动 110 逻辑 px/s，字号 18、黑色描边），
  每帧最多画 60 条；只有视频区域内可见（视频外的部分用背景抹掉，再补画左侧图标栏）。
- 弹幕开关：详情页简介下方「弹幕 开/关」或 设置 → 弹幕；写入 `danmaku` 设置后立即重绘，开启时若当前视频
  还没取过弹幕会自动补取。播放中且本次弹幕非空时主循环约 45ms（约 22fps）重绘，其余仍为 450ms/900ms 保活；
  `playPosition` 用守护进程位置 + `positionAt` 墙钟插值让滚动平滑。暂停/播放结束仍显示当时弹幕。
- 后续推荐：`client.related(bvid)` 调 `/x/web-interface/archive/related?bvid=…`，取前 4 条；点按推荐会
  以该视频作为新详情重新拉取 view/相关推荐/弹幕。当前视频与 4 条推荐共 5 张封面上传（最多 9 个槽位）。
- 封面：`cover.js` 把 B 站的 `pic` 变成 `…@480w_270h_1c.jpg` 缩放图（约 15–40 KB），用租约 DNS 的 https 下载，
  由 `jpeg.js` 解码为 480×270 RGBA，经 `setImage(201..209, …)` 注册到 9 个图像槽；列表页每页最多 9 张、
  详情页当前视频 + 4 条推荐共 5 张。解码结果最多缓存 12 张（约 6 MB），离开页面后多余槽位释放，回到页面时直接复用缓存。
- 圆角与裁剪：Kit 的 `Recorder.image(id, x, y, w, h, r)` 新增圆角参数；软件路径在 `canvas.js` 里按 alpha/圆角绘制，
  车机 `mgu-render/1` 使用原生 op 18（`x y w h r id`）与 `IMAGE(10)`（预乘 RGBA）实现 GPU 圆角缩放。
  上游协议（仅当渲染器不支持 `mgu-render/1` 时）没有圆角和这种上传路径，封面会退化；该环境下视频同样不可用。
- 封面下载或解码失败（断网、接口变更、图片不是 JPEG 等）不会报错弹窗，卡片继续显示按视频生成的渐变占位封面。
  标题仍会清洗掉字库没有的表情符号。

## 播放器架构

```
App (OAP Node 8, uid 应用)
 ├─ bili.js         获取 playurl（选 AVC 视频流 + 音频流）、后续推荐与弹幕 XML；请求使用 mgu-uplink 租约 DNS（uplink.js）
 ├─ cdn_proxy.js    仅监听 127.0.0.1 的本地 HTTP 媒体代理：App 用 Node https（租约 DNS）读取本次 playurl 的
 │                  视频/音频主地址与备用地址（优先 upos/443 镜像）；回压期间暂停上游并冻结停顿计时；上游
 │                  中途断开/停顿按已发送字节 Range 续传到下一个地址；最终失败时断开连接而不是以 EOF 收尾
 ├─ audio_route.js  叠加通道：通过音频管理器把 1048 OAPGenericOverlay 接到 1024 MediaSink_Front；后台等待 CS_CONNECTED 并重试
 ├─ player_client.js  /run/bilibili-player/ctl.sock，一行一个 JSON
 └─ mgu-render 视频协议：ctx.video(1, '/dev/shm/mgu-video-bili') + Recorder.video() → VIDEO op 19

bilibili-player 服务 (root, mgu-python)                     biliplay.py
 ├─ 视频 ffmpeg：URL → rawvideo I420（解码尺寸由 App 计算，如 854×480@24）
 │    → /dev/shm/mgu-video-bili（64 字节头 + 3 槽环形缓冲，mgu-render 视频协议）
 ├─ 音频 ffmpeg：URL → S16LE →
 │    native：48 kHz 双声道 → alsa_play.py native → DynamicMediaPlayer 焦点 + SmartX 8 声道动态媒体端口
 │    mix：24 kHz 双声道 → alsa_play.py mix → 混入 CarPlayMain / AndroidAutoMedia 的 48 kHz 音乐环形缓冲
 │    overlay：24 kHz 单声道 → alsa_play.py play → plug:smartx:<叠加通道>
 ├─ native 焦点不可用而 CarPlay/AA 音乐环正在写入时自动改走 mix，音乐停止后切回 native；
 │   其他音频输出意外结束从当前进度重连，最多 6 次（指数退避）；native 焦点等待不计入该上限
 └─ 暂停 = 停止读取 + SIGSTOP；继续 = SIGCONT；跳转 = 用 -ss 重启 ffmpeg
```

- 应用声明 `"internet": true`；MGU Store 构建写入 `mguInternet: true`，`mgu-uplink` 按应用 uid 放行并写租约。
- 系统 resolver 不能解析公网域名：B 站 API 的 HTTPS 请求与本地媒体代理都用 `uplink.json` / `lease.json` 里的 DNS 服务器
 （`dns.Resolver.setServers`）。`bili.js` 的 `https.request` 传入自定义 `lookup`；B 站域名返回多个 A 记录时随机选一个，
 对 EHOSTUNREACH 等瞬时网络错误重试 2 次（不重试超时/业务错误）。
- 解码服务以 root 运行，写 `/dev/shm/mgu-video-bili`（mgu-render 允许 root 拥有的帧文件）。它自己**不**直连外网：
  ffmpeg 只访问 App 在本机 127.0.0.1 启动的 HTTP 媒体代理，不自带 DNS/代理；联网由 App 的 uid 完成。
- 音频模式（设置 → 音频输出，默认 **车机原生媒体 native**）：
  - **native（默认）**：`alsa_play.py native` 启动同目录的 `native_focus.js`。它使用车机 `/usr/lib/someip.node`
    和 ID8 MainApp21 生成的 `DynamicMediaPlayer` 接口描述（找不到时用内置最小描述），以数字 `clientId=20112`
    调用 `getAudioFocus(clientId, clientName, heartbeat=0)`，等待 `currentAudioFocus.status = HAS_FOCUS` 且
    `connectionState = CS_CONNECTED`。随后写 `plug:smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL`
    （8 声道、48 kHz、S16_LE；此端口只播放第 3、4 声道，所以把立体声左右声道映射过去，其余声道为静音）。
    音频 ffmpeg 输出 48 kHz 双声道 S16LE，`alsa_play.py` 负责映射和写入；停止、播完或出错时
    `releaseAudioFocus` 释放焦点。`native_focus.js` 持续监测焦点，丢失时退出（退出码 3）；等待焦点超时
    以退出码 4 报告；两者都由播放器无限重试并保持 `audio=on`，不再累计成永久错误。`alsa_play.py` 在拿到焦点并
    打开 PCM 后向 stdout 发 `R`，播放器这时才按**当时的画面位置**启动音频 ffmpeg，避免 CarPlay 期间的等待造成
    声音落后。若 CarPlayMain / AndroidAutoMedia 音乐环正在写入，native 自动改走 mix 混入音乐，音乐停止约
    2.5 秒后切回 native；通话、导航提示等没有音乐流时仍等待 native 焦点。**无活动音乐时该模式会接管媒体焦点，
    暂停正在播放的 CarPlay / Android Auto 音乐；释放后本车不会自动恢复 CarPlay，需要手动按一次播放**。
    该模式依赖 ID8 车机的 root SOME/IP 访问和 `DynamicMediaPlayer` 服务。
  - **mix（可选；也是 native 的自动回退）**：App 播放前经播放器 `audio_probe`（`alsa_play.py rings`）检查
    `/dev/shm/smartx_CarPlayMain_CF_48_STEREO_p_ringbuffer` 与 `..._AndroidAutoMedia_CF_48_STEREO_...` 是否在推进
    （即音乐正在播放）；正在播放的流优先，都暂停时只要环形缓冲存在也会选中（0.3.1 起，`present` 回退），
    音乐恢复后继续出声。命中则 `alsa_play.py mix <通道> 24000` 把 24 kHz 立体声 PCM 升采样到 48 kHz，实时混入音乐
    环形缓冲。不需要音频管理器连接，不压低音乐，音量跟随音乐。手动选择 mix 时沿用 `present` 回退并持续重连；
    作为 native 自动回退时只跟随**活动的**音乐环，音乐停止约 2.5 秒后自动切回 native。mix 助手最多预读
    1 秒（`max_queue`），stdin EOF 后会把已排队的音频播完再退出，避免提前断音。**手动 mix 需要 CarPlay /
    Android Auto 正在播放音频**；未探测到活动音乐流时本次只播放画面并提示（0.3.1 起不再自动改走叠加通道）。
  - **overlay（旧模式，需手动选择）**：`alsa_play.py`（复制自 `tools/iconix-audiod/alsa_play.py`）写 `plug:smartx:<叠加通道>`，
    `audio_route.js` 按 `car_route.js` 的 overlay 路由把 1048 叠加音源接到 1024 前排输出；连接（实车约 6 秒）期间
    车机会压低原音乐，停止/结束时断开恢复；**24 kHz 单声道**。与 iconix_sounds 一样先订阅
    `volumeChanged / sinkMuteStateChanged / mainSinkSoundPropertyChanged`；连接在后台等待 `CS_CONNECTED` 并重试，不阻塞画面，
    未就绪时显示“音频连接中…”。部分车机（包括模拟声浪）此通道无法出声，所以默认不再自动回退到这里。
  - **off**：仅画面。
- 应用在播放期间每 450 ms 轮询一次 `status`；播放中且弹幕可见时约 45 ms 重绘一帧（约 22fps，滚动更平滑），
  其余 ≤450 ms/900 ms，均低于渲染器 3 秒静默隐藏阈值。

### 播放流程

1. 详情页点击「播放」→ 先检查渲染器 `video` 能力；「车速限制」开启时再检查车速信号新鲜且停车（关闭后跳过这两项）。
2. `playurl(bvid, cid, qn)`：清晰度设置映射到 qn（480→32、720→64、1080→80）；未登录实际只能拿到 480P/360P。
   选择 mix 时，`audio_probe` 与 `playurl` 并行执行，省掉约 0.6 秒的串行等待；native / overlay 不做音乐流探测。
3. 计算解码尺寸：`decodeHeight = min(视频流高度, 清晰度高度)`，宽高取偶数；分辨率上限 2048，且需满足 mgu-render 的
   单帧 ≤ 12 MiB 限制。
4. native（默认）向播放器发送 `audioDevice: "native"`，由 root 播放器先探测是否有活动的
   CarPlayMain / AndroidAutoMedia 音乐环：有则自动用 `mix:<通道>` 混入并在音乐停止后切回 native；没有则申请
   native 焦点并写 SmartX，不需要 App 建立音频管理器连接。手动选 mix 才看 App 的 `audio_probe` 结果：有活动
   CarPlay/AndroidAuto 音乐流则用 `mix:<通道>`，没有则本次 `audioDevice=off`，只播放画面并提示；
   overlay 才走叠加通道（后台 `route.connect(20000)` 并每 2.5 秒重试，不阻塞画面，左上角显示“音频连接中…”，
   就绪后消失）；off 时不带音频。
5. 启动本机 HTTP 媒体代理，向播放器发送 `play`：本机视频/音频地址（`/media/video`、`/media/audio`）、请求头、解码尺寸、fps、时长。
6. 播放器回 `ok` 后，App 用 `status` 推进阶段（starting→playing/paused/ended/error），并更新进度。
7. 返回列表 / 切栏目 / 换视频 / 播放结束 / 出错时停止或释放：`stop`、断开音频通道、关闭本地媒体代理。

### 安全门（重要）

- 订阅 `de.bmw.infotainment.vehicle.Vehicle2.statusCarSpeed2`，原值 × 0.015625 km/h；65535 无效；
  新鲜窗口 8 秒。**车速限制开启时，没有新鲜车速或信号不可用时不播放、不恢复。**
- 轮询循环中持续检查：行驶中（或信号过期）正在播放 → 自动 `pause`，显示“行驶中已暂停，停车后可继续”；
  在 `starting` 阶段检测到移动 → `stop` 并提示重新播放。暂停时点「继续」仍会再次检查停车状态。
- **设置 → 播放安全 → 车速限制** 可改为“关闭（不检查车速，行驶中也可播放）”：车辆未启动、读不到车速信号时也能播放，
  行驶中不再自动暂停，「继续」也不再检查车速；详情页未播放时会以琥珀色显示“车速安全限制已关闭”。
  默认保持“开启（仅停车时播放）”，关闭后的使用风险由使用者承担。
- 这只是应用层限制，不是原厂 DRM/安全认证；使用者仍需遵守当地法规，不要在行车中观看视频。

## 安装

1. 车机上已有 MGU Store 及基础组件：`mgu-render` **≥ 0.4.0**（视频协议，`X_READY` caps 含 16）、
   `mgu-uplink`（联网）、`mgu-python`（随更新器安装）。
2. Store → 设置 → 添加来源 `4utumnW1nd/idrive8-app`，分支 `main`，检查更新。
3. 安装应用「哔哩哔哩」：`app.json` 声明 `requires bilibili-player 0.2.1`，Store 会同时安装/更新工具源里的
   **Bilibili Player**（`tools/bilibili-player`）。工具也可在 Store 的 Tools 页单独看到。
4. 按提示重启车机（iDrive 8 下次启动生效）。
5. 打开应用，进设置选择清晰度/帧率/音频输出；详情页点击播放（车速限制开启时需停车）。
   车辆未启动、没有车速信号时，可把「车速限制」改为“关闭”后再播放。

> 在 ID8 上请通过 MGU Store 的更新按钮原地更新哔哩哔哩，让应用管理器保留现有 UID、登录资料和图标入口。
> 不要用其他安装器反复卸载重装同一个应用。

## 构建与验证

离线预览（不需要 BMW SDK，产物不可安装）：

```powershell
python kit/tools/build.py bilibili --language zh-CN --preview-only
node kit/tools/test_bilibili.js --preview
```

设置环境变量 `BILIPLAY_PYTHON` 为 Python 3 可执行文件后，测试还会启动
`tools/bilibili-player/biliplay.py`（测试模式：`--tcp 127.0.0.1:端口`、`--frame` 临时文件、假 ffmpeg），
经 `PlayerClient` 做真实进程集成测试。没有 Python 时该项自动跳过。

测试覆盖：

- 18 个界面状态离屏绘制（真实封面夹具渲染含播放量/弹幕/时长角标，另含关闭车速限制、“音频连接中…”、“音频输出失败”、
  “正在确认登录状态”与“网络不可用但保留登录资料”）、
  字形覆盖、可点击区域边界与注册顺序（播放按钮不被视频区域盖住）；
- 字体清晰度回归：所有中文逻辑字号必须 ≤22（iDrive 8 上内容区按 1.8 倍映射，设备字号 ≤39.6px，
  配合 40px 图集基本 1:1 或缩小采样），字库基础字号必须 ≥40；构建产物里的中文字库必须标记
  `weight=500`，并直接解码图集检查若干常用字的笔画覆盖率（Thin 约 0.15，Medium 约 0.40），
  防止以后重新烘焙时误用变量字体的默认 Thin；
- Kit 放置：用构建产物里的 `Display` 验证 ID8 上 `scale=1.8, ox=0, oy=0`、`bar=false` 底栏高度为 0、
  `head=false` 顶栏高度为 0 且 `_tabList()` 不再返回顶栏选项卡，以及 fullSrc 页面的设置覆盖面板缩放为
  `scale=1.469, ox=265, oy=0`；
- 0.4/0.5/0.6 界面：每页 9 个视频（3 列 × 3 行）、页码文字/翻页目标、详情页 5 张封面（当前+4 推荐）、
  推荐点击区、弹幕开关目标、设置齿轮目标；Kit 顶栏隐藏后应用不再发送 `cv.chrome.tabs`；入口状态机验证左侧
  设置按钮调用 `ctx.display.openSettings()`；
- 0.5 搜索：搜索输入框、字母/数字键盘、清空/退格/提交键、历史/联想合并列表、热搜；静态预览含输入联想、
  搜索历史两种状态；入口状态机验证键盘键入/退格/提交、结果页「修改」回到输入页、历史匹配再次搜索、
  空输入时使用默认提示词搜索，以及 `ctx.dataDir/bilibili_search_history.json` 的写入；
- 搜索接口：对照 BLBL 的 `SearchApi` 验证 `s.search.bilibili.com/main/suggest` 的 term 小写化、参数、
  联想词去重/去空，以及 `/x/web-interface/wbi/search/default` 的路径与 `show_name` 解析；
- `Recorder.video()` 的 op 19 编码、视频标识集合在 reset/append 中的行为；
- 入口状态机（假客户端/假播放器/假音频路由/假 CDN 代理）：栏目、搜索、详情、播放全流程、跳转、用户暂停与继续、
  行驶自动暂停、行驶中拒绝继续、关闭车速限制后行驶中不暂停且可继续、音频通道未就绪时视频照常开始并显示“音频连接中…”、
  就绪后提示消失、默认 native 直接请求 `audioDevice=native` 且不探测 CarPlay、不连接叠加通道、探测到 CarPlay 后用 `mix:CarPlayMain_CF_48_STEREO` 且不建立
  叠加通道连接、返回停止并断开音频、翻页（每页 9 条）、打开详情时请求后续推荐与弹幕、点击后续推荐切换视频、
  弹幕开关写入设置并切换文字、左侧设置按钮、扫码、登录、网络暂时不可用时保留资料并自动重试、二次确认退出；
- 播放器守护进程：帧文件头（magic/version/尺寸/nslot/matrix/range/seq/slot）、帧数据与 seq 一致性、
  按帧率推进、暂停冻结位置与帧序号、继续、跳转、自然结束、拒绝非法尺寸、ffmpeg 失败进入 error、
  `-http_proxy` 参数传给 ffmpeg、`audio_probe` 返回活动音乐流列表、mix 模式调度（测试环境无 /dev/shm 时音频报错但不影响视频）、
  native 模式调度与 8 声道映射（立体声写入第 3、4 声道；测试环境缺少车机节点时音频报错但不影响视频）、
  停止后回到 idle；
- 本地媒体代理：主地址返回 503 时自动回退到备用地址，Range 与 Referer 原样送到上游并透传 206/Content-Range，未知 token 返回 404；
  上游中途截断、带 Range 的中途截断、上游只送 1 字节后停顿都会从已发送字节续传到备用地址并拼出完整响应；
  所有地址都截断时必须断开连接；稳定镜像排序（upos-* 优先于 mcdn/edge）；音频路由的停顿切换阈值固定为 1.5 秒
  （视频仍为 9 秒），早于实测约 2 秒的音频缓冲；
- 封面：480×270 地址生成（不重复追加参数）、真实夹具 JPEG 解码为 RGBA、槽位 201 发布、失败保留占位状态、
  已就绪封面不重复上传；
- 登录持久化：Cookie 同时写入主目录与镜像，主文件缺失时从镜像加载，旧的单 `cookieFile` 参数仍兼容；
- Kit 原生像素图像：`IMAGE(10)` 类型、4 字节头部、RGBA 预乘；op 18 从上游布局改写成
  `x y w h r id`（圆角半径在第 6 个字、id 在最后），且不改动记录器原数据。

可安装车机构建：

1. 将自己从车机导出的 BMW OAP SDK 放到仓库根目录的 `oap-sdk/`（`index.js`、`package.json`）。
2. `python kit/tools/build.py bilibili --language zh-CN`；产物在 `dist/`。不要公开分发含宝马专有 SDK 的构建产物。

### 车机/模拟器上仍需验证的项目

- Store 是否能从 `mgu-repo.json` 的 `tools` 源安装 `bilibili-player`（含 7.5 MB 的 ffmpeg 文件），以及
  `recmgr` / `keepRunning` / systemd 单元在该固件上的行为；
- 车机自带 ffmpeg 二进制（FFmpeg 7.1.5）解码 B 站 DASH（带 `Referer`/`User-Agent`）是否正常、AVC 硬/软解帧率；
- 通过本地 HTTP 媒体代理取流是否正常：App 的 Node https（租约 DNS）访问 B 站 CDN 主地址/备用地址、PCDN 非 443 端口
  （4483/8082 等）是否可达（主地址失败会自动回退备用地址）；实车解码帧率与音画同步；
- 音频：使用 **CarPlay / Android Auto 放音乐时** 是否能听到混入的 B 站声音（`source` 应为 `mix:CarPlayMain_CF_48_STEREO`
  或 `mix:AndroidAutoMedia_CF_48_STEREO`，`audio` 为 `on`）；音乐暂停时画面继续但无声、恢复后应恢复；音乐流重建时
  `alsa_play.py mix` 会退出，0.3.1 守护进程应从当前进度自动重连并重新探测音乐通道（`audio_restarts` 增加、
  `source` 可能切到另一个通道）；没有活动音乐流时只播放画面，不再回退叠加通道。SOME/IP 车速信号、手动选择 overlay 时的
  24 kHz 单声道是否可听仍待验证；若仍无声音，查看应用日志里的 `bilibili: audio route …` / `bilibili: AM …` 与
  `/tmp/bilibili-player.json` 的 `source`、`audio`、`audio_restarts` 字段；
- 0.3.1 回归：修复后声音是否还会在 2–3 秒后消失或断断续续、按 ±15 秒后是否先显示“正在缓冲/跳转”并恢复画面、
  视频是否还会提前显示“播放结束”、重启车机后是否不再要求重新扫码；播放器日志用
  `journalctl -u bilibili-player -b --no-pager | tail -120`；
- 0.7.2 回归：CarPlay / Android Auto 正在播放音乐时，native 应显示 `source=mix:CarPlayMain_CF_48_STEREO`
  （或 AndroidAutoMedia）并混入，不再静音等待；音乐停止约 2.5 秒后应切回 `source=native`。焦点被占用时
  `audio` 应保持 `on`，拿到焦点后声音按当前画面位置恢复；音频上游停顿 1.5 秒应换备用地址，播放器日志里的
  `underrun` 应明显减少。没有音乐环的通话/导航焦点占用仍应等待 native，不把焦点等待记成永久错误；
- 0.6 界面：`display: renderer placement` 应出现 `scale:1.8, ox:0, oy:0`（实际区域 2880×764，顶栏消失）；
  重点确认内容是否与 HMI 最上方状态条/时间/信号图标重叠（Kit 顶栏隐藏后内容从 HMI 状态条下方的应用区 y=0 开始）；
  左侧齿轮设置能否打开 Kit 设置面板（缩放 `scale:1.469, ox:265, oy:0`）并在面板关闭后恢复；隐藏顶栏后
  触摸/旋钮仍只落在左侧栏和内容区按钮上；详情视频是否显示为 1296×729；列表放大封面和底部分页是否被裁切。
  另需确认 `"head": false` 在车机当前 mgu-render 版本上仍使用原生 GPU（不是上游协议）、原生图像与视频正常；
- 0.5/0.6 搜索：车上触摸/旋钮操作 36 个字母数字键、三栏布局（格子 95×39 逻辑像素，设备 171×70）是否顺手；
  `/wbi/search/default` 默认提示词和 `s.search.bilibili.com/main/suggest` 联想在车机网络下是否可达、200ms 防抖后
  联想是否及时；输入大小写字母/数字提交后 B 站搜索接口是否正常返回；搜索历史在重启后是否保留、清空是否生效；
  `bilibili_search_history.json` 是否成功写入 `ctx.dataDir`；
- mgu-render 是否报告 `video` 能力、视频帧是否被接受（root 拥有）、叠加控件的触摸/旋钮命中；
- mgu-render/1 原生图像：`IMAGE(10)` 预乘图片是否按 op 18 的圆角半径显示、列表 9 张与详情页 5 张封面是否正常、
  翻页/返回列表时图像槽切换是否正常、在 Atom 上解码 9 张 480×270 JPEG（约 0.8–2 秒）是否可接受；
  若封面不显示但视频正常，可查 `journalctl -u mgu-render` 里是否有 IMAGE 相关错误；
- 480P@24 在 Atom 上的 CPU、内存与音画同步（当前没有做显式的音画时钟对齐，视频按墙钟节奏、音频由 ALSA 自行推进）；
- 登录后 720P/1080P 的清晰度、DASH 流 URL 过期与重新获取。

## 已知限制与风险

- **非官方接口**：B 站网页端接口没有开放平台承诺，可能变更或触发风控（-412/-352）；第三方客户端的使用需自行遵守
  B 站用户协议，账号风险由使用者承担。未实现番剧/直播/动态/字幕、离线下载。
- 搜索页的内置键盘只提供 **A–Z、0–9 和空格**，没有中文输入法/候选词/手写/语音，也不能在搜索框里直接点选文字。
  BLBL 是 Android EditText：TV/遥控下再次按确认键可调起 Android 系统 IME 输入中文；MGU 的 Kit 没有向应用开放
  系统输入法接口，所以这里只能保留 A–Z/数字键盘。输入中文只能点右侧热搜词、中栏的历史匹配或服务端联想词；
  用拉丁字母/拼音提交时能否匹配结果取决于 B 站搜索自身，本项目不做拼音转换。结果只有视频一栏，
  BLBL 的番剧/影视/直播/用户分栏和排序尚未实现。关键词上限 60 个字符；搜索历史最多 8 条，保存在应用
  `ctx.dataDir`，没有多账号隔离，清空后不可恢复。历史文件的写入失败不会影响搜索。
- 弹幕只显示 `list.so` XML 池中模式 1（滚动）/2（底部）/3（顶部）的普通弹幕，不支持高级弹幕、代码弹幕、
  BAS 定位、自定义描边/字体缩放等样式；字库外的字符会被清洗掉。滚动 8 条、顶部 3 条、底部 2 条轨道，
  同一帧最多画 60 条；高密度弹幕会丢弃没有空闲轨道的条目，不能发送/屏蔽弹幕。弹幕位置按守护进程位置
  加墙钟插值，seek 或长时间卡顿时可能短暂错位；暂停时弹幕冻结。弹幕接口失败不影响视频，详情页不额外提示。
- 封面只有当前页 9 张（详情页当前视频 + 4 条推荐，共 5 张），最多 9 个图像槽 + 12 张解码缓存；首次进入页面时
  先显示渐变占位图，0.5–1.5 秒左右后替换为真实封面
  （网络慢时更久）。封面依赖 B 站图片缩放参数 `@480w_270h_1c.jpg`，若该服务变更会回退占位图；
  `jpeg.js` 只解码 JPEG（非 JPEG 的 `pic` 也会回退）。封面图占用 `mgu-render` 图像共享内存（每张 480×270×4 ≈ 0.5 MB），
  mgu-render 的原生图像上限是每个应用 64 张、全局共享 96 MiB。
- native 默认模式需要 ID8 的 `DynamicMediaPlayer` 服务、root 的 `/usr/lib/someip.node` 和可用的动态媒体 SmartX 端口。
  没有活动音乐时它会接管焦点并暂停 CarPlay / Android Auto 音乐；释放后该车不会自动恢复 CarPlay（需手机或车机上按播放）。
  0.7.2 起，CarPlay / Android Auto 正在写音乐环时 native 改为自动混入其音乐流，音乐停止约 2.5 秒后再切回 native；
  通话、导航提示等没有音乐环的焦点占用仍等待 native 焦点，不按失败次数封顶。拿到焦点后才按当前画面位置启动音频解码。
  没有/坏掉的 SOME/IP 节点等真正的启动错误仍最多重试 6 次后报错。0.7.1 已实车验证 8 秒片段；0.7.2 的焦点恢复与
  自动混音需在更新后的车机上复核。没有音轨选择。
- mix 模式需要 CarPlay / Android Auto 音乐流持续活跃，音量跟随音乐、没有独立音量调节；音乐流缓冲重建时
  `alsa_play.py mix` 会退出，守护进程从当前进度自动重连并重新探测通道；手动 mix 连续失败 6 次才标记音频错误，
  native 自动回退 mix 不受该上限限制，音乐停止约 2.5 秒后切回 native。mix 队列最多预读 1 秒，stdin EOF 后播完队列；
  没有活动音乐流时手动 mix 本次只播放画面（不自动回退叠加）；手动选 overlay 的叠加通道是 24 kHz 单声道，
  且部分车机上可能无声。暂停后恢复可能有欠载杂音，尚未实车调校。
- 暂停时不允许跳转；播放结束停止音频解码；`stop` 后位置归零。跳转时视频与音频分别以 `-ss` 重启，不保证毫秒级对齐。
- 守护进程每帧写入前按 `k/fps` 墙钟节拍；解码落后会直接写最新帧（渲染器丢中间帧），长时间落后时音画会偏移。
- 应用文字清洗会丢弃字库没有的字符（表情符号等），不在常用字表/预览数据中的生僻字同样会被丢弃。
  字库为 **40px、Medium 500、3043 个字形**（《现代汉语常用字表》常用字 2500 + 界面/预览额外字符 + ASCII/标点/日文假名/西里尔字母；
  预览数据中新增的推荐标题与 533 条弹幕也会被烘焙进去），
  图集 1024×4796、约 1.55 MiB，会被 `fonts.js` 按行切成约 10 块占用 mgu-render 全局共享字形图集（约多占每列 300px），
  需上车用 `journalctl -u mgu-render` 确认与其他应用的字图集共存。
  字体清晰的原理：原厂 cjk 图集是 44px；初版 32px 在 iDrive 8 全屏（当时逻辑页放大 1.319 倍）时 24 逻辑像素以上
  的中文都需要放大采样而发虚。0.4 起内容区按 1.8 倍映射（0.6 起为 1600×424 → 2880×764），中文逻辑字号统一 ≤22（设备字号 ≤39.6），
  仍全部是 40px 字形的缩小采样，同时物理字号比旧布局放大约 36%。0.5.1 之前小字发虚的真正原因是
  图集取自变量字体的默认 Thin(100)（笔画覆盖率约 0.15，而 Kit 的 Medium 约 0.37–0.40），不是 1.8 倍缩放；
  烘焙脚本现在显式设置 wght=500，并把字重加入 cacheKey，避免车机继续使用旧 Thin 图集。
  **mgu-renderd 的共享字形图集直到渲染器重启才会释放**：更新字库版本后如果只重开应用，旧图集和新图集
  会同时占用 2×4096 行容量，导致部分图集块加载失败、界面上随机缺字。升级字库后必须完整重启车机
  （或 `systemctl restart mgu-renderd`）；升级前 10 个 Thin 图集块 + 升级后 10 个 Medium 块约 9424 行，
  超过 8192 行共享容量，就是 0.5.1 更新后出现“很多字不显示”的原因。
- `MAX_FRAME_BYTES` 检查的是单帧 12 MiB；mgu-render 也按 `w×h×3` 计算占用，1080P（约 6.2 MB）单路可用，4K 解码未启用。
- 仅声明 iDrive 8（`mguHmi: ["ID8"]`）。
- 关闭「车速限制」后应用不再检查车速，也不受信号新鲜度影响；这是有意提供的选项，默认关闭（安全模式开启）。

## 文件

| 文件 | 作用 |
|---|---|
| `app.json` | 应用标识、`bar:false`、`head:false`、`fullSrc:{0,0,1600,424}`、设置（含默认 native 音频与弹幕）、`internet`、`requires`、车速与音频管理器信号声明 |
| `main.js` | 入口与状态机：列表/详情/推荐/弹幕/登录/播放流程、安全门、轮询、绘制循环（弹幕动画约 45ms 重绘） |
| `bili.js` | Node 内置模块实现的 B 站客户端：Cookie（多文件镜像保存/加载）、WBI 签名、接口、playurl、相关推荐、弹幕 XML（deflate/raw DEFLATE 兼容）、网络重试与错误归类 |
| `ui.js` | 全部画面绘制与可点击区域（1600×424 新布局、左侧设置齿轮、720×405 视频、弹幕布局/滚动/描边、简介下方控制、推荐列表） |
| `cover.js` | 封面下载（租约 DNS、备用地址/重定向）、解码、9 个图像槽与 LRU 缓存 |
| `jpeg.js` | 纯 JavaScript JPEG 解码器（摘自 jpeg-js，Apache-2.0/MIT，见「致谢」） |
| `player_client.js` | 播放器控制 Socket 客户端（一行一个 JSON；支持测试用 TCP） |
| `audio_route.js` | 音频管理器叠加通道（1048→1024）的连接/校验/断开/清理 |
| `cdn_proxy.js` | 127.0.0.1 上的本地 HTTP 媒体代理（Node https 取上游 + 稳定镜像排序 + 回压免疫 + 中途截断/停顿的 Range 续传 + 租约 DNS） |
| `uplink.js` | 读取 mgu-uplink 租约，提供 `dns.LookupFunction` |
| `bilibili-cjk.json` | 应用专用中文字库（脚本生成，40px、Medium 500、3043 字形，约 1.55 MiB） |
| `common2500.txt` | 《现代汉语常用字表》常用字（2500 字），字库烘焙输入 |
| `icon.png` | 应用图标 |
| `../../tools/bilibili-player/biliplay.py` | 播放器守护进程 0.2.1（ffmpeg、I420 帧文件、native/mix/overlay 音频、焦点恢复与 CarPlay mix 自动回退、音频自动重连、控制 Socket） |
| `../../tools/bilibili-player/native_focus.js` | ID8 原生媒体焦点 helper（DynamicMediaPlayer getAudioFocus/releaseFocus、焦点丢失监测，Node 8、车机 `someip.node`） |
| `../../tools/bilibili-player/alsa_play.py` | ALSA 播放助手（来自 iconix-audiod，MIT；新增 native 8 声道映射） |
| `../../tools/bilibili-player/ffmpeg` | FFmpeg 7.1.5 静态 x86-64 二进制（LGPL-2.1+，OpenSSL 1.1.1） |
| `../../tools/bilibili-player/test_fake_ffmpeg.py` | 测试用假 ffmpeg（不安装到车机） |
| `../../kit/runtime/record.js` / `display.js` / `renderd.js` / `mgu.js` / `canvas.js` | Kit 视频渲染（op 19、VIDEO、能力检测）、原生像素图像（IMAGE(10)、op 18 圆角、预乘）、`screens[].fullSrc` 自定义内容框、`bar:false` 无底栏焦点、`head:false` 隐藏顶栏（保留原生 GPU）与 `Display.openSettings()` |
| `../../kit/runtime/themes.js` / `fonts.js` | `bilibili` 主题；无 cyrillic 字库时回退 cjk |
| `../../kit/tools/build.py` | 写入 `mguInternet`；应用自带字库替换 |
| `../../kit/tools/bake_bilibili_fonts.py` | 字库烘焙 |
| `../../kit/tools/test_bilibili.js` | 预览、状态机与守护进程集成测试 |
| `../../kit/tools/bilibili-fixtures.json` | 真实接口抓取的预览数据 |
| `../../mgu-repo.json` | 注册 `bilibili-player` 工具 |

## 致谢与许可证

- 非官方第三方项目，与哔哩哔哩（bilibili）及宝马（BMW）均无关联。
- 播放器参考了社区项目 [IterioDev/car-apps](https://github.com/IterioDev/car-apps)（`mgu-ytplay`）与
  [NamelsMissing/mgu-apps](https://github.com/NamelsMissing/mgu-apps)（MGU Video Hub）的思路；
  `bilibili-player` 的 `ffmpeg` 二进制来自社区工具 `drake1804-ytplay` 0.1.16（AQ_MGU 目录，
  sha256 `84cfdce824a07dc575697d1462a7fe64433d4ba0f791e87837366e6de6a24655`，FFmpeg 7.1.5，LGPL-2.1-or-later，
  链接 OpenSSL 1.1.1）。许可证说明见 `tools/bilibili-player/LICENSES.txt`；分发时请自行评估 LGPL 合规（提供源码/可替换方式）。
- `alsa_play.py` 复制自本仓库 `tools/iconix-audiod`（MIT）。
- 界面结构参考 [cat3399/blbl](https://github.com/cat3399/blbl)（已在 2026 年停止维护并删除源码；界面与导航布局参考其
  README/截图与保留的 fork [jadylc/blbl](https://github.com/jadylc/blbl)）；本项目只借鉴了深色底、左侧图标导航、
  顶部标签、圆角封面卡片，以及 0.4 播放页的“大视频 + 右侧后续推荐 + 简介下方播放/弹幕控制”布局，没有复用其代码；
  弹幕轨道、滚动与描边渲染由本项目自行实现，后续推荐与弹幕数据来自 B 站网页接口。
- 0.5 搜索页参考 [skycityzy/blbl](https://github.com/skycityzy/blbl)（cat3399/blbl 的维护分支）的
  `SearchInteractor.kt` / `SearchApi.kt` / `SearchRenderer.kt` / `fragment_search.xml`（另有
  [kiakun-collab/blbl-TV](https://github.com/kiakun-collab/blbl-TV) 等派生仓库）：照其行为实现了三栏输入布局、
  `/wbi/search/default` 默认提示词、`s.search.bilibili.com/main/suggest` 的 200ms 防抖联想、历史匹配与联想合并、
  右侧热搜以及空输入时用默认词搜索；本项目是重新实现的 JS/Canvas 版本，没有复用其 Kotlin 代码。
  其 TV/遥控模式下再次确认输入框通过 Android `EditText` 调起系统 IME；MGU 的 Kit 不提供系统输入法接口，
  所以这里保留自绘 A–Z/数字键盘。其结果页的番剧/影视/直播/用户分栏与排序没有照搬，当前只支持视频结果。
- 封面解码器 `jpeg.js` 摘自 [jpeg-js](https://github.com/eugeneware/jpeg-js) 的 `lib/decoder.js`（解码器源自 notmasteryet，
  Apache-2.0；jpeg-js 项目为 BSD-3-Clause），仅改名为 `jpeg.js` 并把对象展开改为 `Object.assign` 以兼容 Node 8。
- 预览/测试用封面来自 `kit/tools/covers/`（B 站公开视频封面，仅作离线夹具，运行时从不使用这些文件）。
- 中文字形来自 Noto Sans SC（SIL OFL 1.1，许可证见 `kit/runtime/fonts/OFL-NotoSansSC.txt`）。
