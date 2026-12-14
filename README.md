<p align="center">
  <img src="./assets/readme/hero-zh.svg" width="100%" alt="dsh-phone-mirror：在 DSH 右侧栏实时投屏并反控安卓与 iPhone 手机，支持画面与 48 kHz 立体声同步转发">
</p>

<p align="center">
  <a href="./README.en.md">English</a> · <strong>中文</strong> &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/liyuhan7/dsh-phone-mirror/actions/workflows/ci.yml"><img src="https://github.com/liyuhan7/dsh-phone-mirror/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

在 DSH 里处理任务时，回消息、看通知或刷视频都不用反复拿起手机。安装这个插件后，DSH 右侧栏会提供一个「手机」页签，把安卓设备或 iPhone 的实时画面和声音直接带到桌面，并用电脑的鼠标和键盘反控操作。

<p align="center">
  <img src="./docs/example.png" width="100%" alt="DSH Desktop 右侧栏中的手机实时投屏界面示例，左侧为 DSH 对话区，右侧为投屏画面、状态栏与硬件工具栏">
</p>

## 工作原理

<p align="center">
  <img src="./assets/readme/architecture-zh.svg" width="100%" alt="dsh-phone-mirror 双平台独立链路架构图：安卓走 scrcpy 5.0.1 与 ADB 隧道，iOS 27+ 走 CoreDevice 与本地 Python sidecar，共同汇入 DSH 侧边栏的 Worker 解码与 AudioWorklet 音频播放">
</p>

插件针对安卓和苹果设备分别维护了独立链路，不要求手机越狱或额外安装客户端：

| 维度 | 安卓 | iPhone / iPad（iOS 27+） |
| --- | --- | --- |
| 传输与控制 | `scrcpy 5.0.1` + 浏览器 WebCodecs | CoreDevice `DisplayService` + 隧道 HID 反控 |
| 画面与声音 | H.264 + Opus 48 kHz 立体声（需 Android 11+） | HEVC `hvcC` + AAC-ELD 48 kHz 立体声（原生分辨率） |
| 降级与运行时 | scrcpy 启动失败时自动切为 `adb screencap` 轮询截图 | 音视频、触控与滚轮直连本地 Python sidecar |
| 无线连接 | USB 切 `adb tcpip 5555`，Android 11+ 支持无线调试配对 | USB 下完成 RemotePairing 并学习地址，也支持手填 IPv4 直连 |

在 DSH 界面内，两条链路共用同一套侧边栏会话和媒体管线。收起侧边栏或切到其他页签时，插件会暂停媒体传输但保留设备连接，切回来时直接从实时关键帧恢复；切换 DSH 对话时手机页签会保持展示并共用当前连接，只有关闭最后一个手机页签才会释放设备会话。

为了避免被 DSH 主线程的对话渲染拖慢，音视频解析和解码都运行在 Worker 线程中。iOS 侧画面优先经由浏览器媒体管线（`VideoTrackGenerator` → `<video>`）呈现，sidecar 入站媒体 UDP 会旁路用户态协议栈，并自动隔离系统代理。声音通过 AudioWorklet 环形缓冲与平滑交叉淡化播放，无线会话会自动抬高缓冲水位吸收网络抖动；如果设备或环境不支持音频，则自动降级为无声模式。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| DSH | `>= 0.2.0-rc.1 < 0.4.0` |
| Node.js | 20+（仅首次准备工具或本地构建时需要） |
| 电脑系统 | Windows 为主要验证平台；macOS / Linux 按平台下载 `platform-tools`，iOS 需本机 `usbmuxd` 可用 |
| 安卓设备 | 已开启并授权 USB 调试（各品牌开启入口见 [docs/debugging.md](docs/debugging.md)）；音频转发需要 Android 11+ |
| iPhone / iPad | **iOS 27+** 且已开启开发者模式；Windows 需安装 Apple Devices 或 iTunes，iOS 运行时随插件提供，无需手动安装 Python |

## 安装与上手

### 1. 安装插件

```bash
# 从 npm 安装（推荐，含预构建产物）
dsh plugin --profile <profile> add dsh-phone-mirror

# 或从 GitHub 仓库安装
dsh plugin --profile <profile> add "github:liyuhan7/dsh-phone-mirror"
```

首次连接时，插件会按需自动准备平台依赖：

- **安卓**：自动下载 `platform-tools`（约 8 MB）到插件目录；也可以手动执行 `npm run fetch:tools`，或在配置里填写 `adbPath` 复用系统已有的 `adb`。
- **iOS**：Windows x64 运行时（嵌入式 Python + `pymobiledevice3` + `PyAV`，压缩包约 100 MB）会通过 npm 可选依赖安装；如果缺失或被跳过，首次连接时会自动从 Release 下载到 `~/.dsh/phone-mirror-ios-runtime/`，两者都不可用才回退到本机 Python 3.11+。

### 2. 连接安卓

1. 在手机上打开「开发者选项 → USB 调试」，插上数据线并在弹窗勾选「始终允许」。
2. 在 DSH 右侧栏点「+」添加「手机」页签，平台选「安卓」，选中设备后点「连接」。
3. 需要无线使用时，保持 USB 连接点底部「转无线」，插件会读取手机 WLAN 地址、切换到 `adb tcpip 5555` 并自动重连，之后即可拔线。Android 11+ 也可以点「配对」，输入无线调试地址与 6 位配对码直连。

### 3. 连接 iPhone / iPad

1. 在手机上打开「设置 → 隐私与安全性 → 开发者模式」，按提示重启确认。
2. 插上数据线并解锁手机，在「信任此电脑」弹窗点「信任」并输入锁屏密码。
3. 在「手机」页签将平台切到「iOS」，选中 `iPhone` 点「连接」。首次连接会自动准备运行时并挂载开发者镜像，全程保持手机亮屏解锁。
4. 无线连接有三种方式（完整指南与排查见 [docs/ios.md](docs/ios.md)）：
   - **转无线**：保持 USB 连接点「转无线」，等提示无线地址验证通过后再拔线，然后选中 `iPhone (Wi-Fi)` 点「连接」。
   - **手填地址**：点「手填地址」输入手机当前 IPv4 直连；未配对过的设备会在手机弹出「信任」，确认后自动完成配对并保存记录。
   - **个人热点**：让电脑连接手机的 5 GHz 个人热点即可直连，流畅度接近 USB。

连接成功后，面板会显示实时画面，顶部状态栏会呈现 `设备名 · 分辨率 · 实时帧率`（例如 `iPhone · 1290×2796 · 60fps`）。

## 面板操作

- **画面与触控**：点按、长按、拖拽和鼠标滚轮都会直接作用于手机。画面发黑、花屏或卡住时，点「重建画面」可以请求新的关键帧；点「全屏 / 退出全屏」可以切换铺满窗口。
- **安卓键盘**：点击画面接管键盘，`Esc` 释放焦点。英文和数字逐键注入，中文经由剪贴板粘贴上屏。
- **iOS 键盘**：点击画面接管键盘，把电脑输入法切到英文后直接敲拼音，由手机输入法组字并在手机屏幕上显示候选条（用数字、空格或回车选字）。`Esc` 会转发给手机，`Ctrl+空格` 切换输入法；转动手机朝向会自动交还手机软键盘。
- **工具栏按钮**：安卓提供返回、Home、任务、音量-、音量+、电源、旋转、通知、全屏；iOS 提供 Home、任务、音量-、音量+、电源、旋转、通知、控制、全屏。
- **声音与画质**：喇叭按钮控制播放静音，置灰代表当前没有音频流或缺少解码器。切进游戏等应用后如果突然无声，点「重建音频」可以单独重连音频流而不中断画面。画质档位（流畅 720 / 标准 1080 / 高清 1600）只对安卓生效，iOS 固定按原生分辨率出流。
- **无线管理**：iOS 无线掉线后会在 90 秒内自动重连；点底部「断开连接」会停止无线投屏并将无线条目从列表移出，同时保留配对记录。

## 配置

在 profile 的 `cordis.patch.yml` 中按需覆盖默认项：

```yaml
- id: dsh-phone-mirror
  config:
    maxSize: 1600
    maxFps: 60
    videoBitRate: 8000000
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `mode` | `auto` | 安卓模式：`auto` 优先 scrcpy（音频失败自动无声重试），仍失败时降级为截图 |
| `maxSize` | `1280` | 长边像素上限，可被面板画质档位覆盖（仅安卓） |
| `maxFps` | `60` | 编码帧率上限（仅安卓） |
| `videoBitRate` | `8000000` | 编码码率 bps（仅安卓） |
| `screencapIntervalMs` | `260` | 安卓截图降级模式的刷新间隔（ms） |
| `audio` | `true` | 是否转发设备声音；设备不支持时后续自动以无声启动 |
| `adbPath` | 空 | 自定义 `adb` 可执行文件路径，留空使用插件自带版本 |
| `serverJar` | 空 | 自定义 `scrcpy-server.jar` 路径 |
| `iosWirelessHost` | 空 | 手动指定 iPhone 无线 IPv4（如 `10.4.53.159`），优先级高于自动学习的地址 |

## 常见问题

<details>
<summary><strong>手机已插线，但 <code>adb devices</code> 为空</strong></summary>

Windows 可能把 USB 接口绑定到了厂商驱动（例如华为 HDB）。打开设备管理器，将该设备驱动切换为「Android ADB Interface」，或安装 Google USB Driver 后重新指定。

</details>

<details>
<summary><strong><code>dsh plugin</code> 提示无法修改 desktop profile</strong></summary>

desktop profile 由 Electron 独占管理。直接编辑该 profile 的 `package.json`，在 `dependencies` 中添加 `"dsh-phone-mirror": "link:D:/path/to/dsh-phone-mirror"`，将插件名加入 `dsh.profile.bundles`，然后运行 `pnpm install`。

</details>

<details>
<summary><strong>画面正常，但没有声音</strong></summary>

先观察喇叭按钮是否置灰：安卓可访问 `/dsh-phone-mirror/api/status` 查看 `session.audio` 与 `session.audioCodec`；iOS 置灰表示本机缺少 AAC-ELD 解码器。如果按钮可用但仍无声，请检查电脑和手机音量、确认当前 App 是否禁止音频捕获，或点击「重建音频」重连音频流。

</details>

<details>
<summary><strong>iPhone 无线连不上，或在校园网 / 企业 Wi-Fi 下画面与声音有抖动</strong></summary>

校园网和企业 Wi-Fi 往往屏蔽组播或启用 Proxy ARP / 网关绕行，会导致 mDNS 发现失效或放大无线抖动。连不上时可先插一次 USB 刷新自动学习到的地址，或直接使用「手填地址」；如果无线流畅度明显不如有线，建议改用 **5 GHz 手机个人热点 / 电脑移动热点** 或 **USB 数据线**。详细说明见 [docs/ios.md](docs/ios.md)。

</details>

<details>
<summary><strong>画面发黑，或帧率只显示个位数</strong></summary>

安卓端部分付费视频 App 开启了 DRM 加密保护，受系统安全通路限制仅输出黑屏。当手机画面静止时，编码器不会发送新帧，此时状态栏帧率显示个位数属于正常现象。

</details>

## 文档与许可

- [docs/ios.md](docs/ios.md)：iPhone / iPad 连接流程、直连传输说明、无线建议与故障排查
- [docs/debugging.md](docs/debugging.md)：各品牌安卓手机开启 USB 调试与无线调试的方法
- [THIRD-PARTY.md](THIRD-PARTY.md)：第三方组件与许可清单

本插件主体采用 MIT 许可，详见 [LICENSE](./LICENSE)。
