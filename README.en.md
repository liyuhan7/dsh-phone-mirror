<p align="center">
  <img src="./assets/readme/hero-en.svg" width="100%" alt="dsh-phone-mirror: Mirror and control Android and iPhone devices inside the DSH right sidebar with real-time video and 48 kHz stereo audio">
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.md">中文</a> &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/liyuhan7/dsh-phone-mirror/actions/workflows/ci.yml"><img src="https://github.com/liyuhan7/dsh-phone-mirror/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

Reply to messages, check notifications, or watch videos without picking up your phone while working in DSH. Once installed, this plugin adds a "手机" tab to the DSH right sidebar that streams live video and audio from Android or iPhone devices and lets you drive them with your desktop mouse and keyboard.

<p align="center">
  <img src="./docs/example.png" width="100%" alt="DSH Desktop showing the live phone mirror docked in the right sidebar next to the chat workspace, complete with status bar and hardware controls">
</p>

## How It Works

<p align="center">
  <img src="./assets/readme/architecture-en.svg" width="100%" alt="Dual-pipeline architecture of dsh-phone-mirror: Android over scrcpy 5.0.1 and ADB tunnel, iOS 27+ over CoreDevice and local Python sidecar, converging into Worker decoding and AudioWorklet playback in the DSH sidebar">
</p>

The plugin runs two independent device pipelines — no jailbreak and no app installed on the phone:

| Aspect | Android | iPhone / iPad (iOS 27+) |
| --- | --- | --- |
| Protocol & input | `scrcpy 5.0.1` + browser WebCodecs | CoreDevice `DisplayService` + tunnel HID input |
| Video & audio | H.264 + Opus 48 kHz stereo (Android 11+ for audio) | HEVC `hvcC` + AAC-ELD 48 kHz stereo (native resolution) |
| Fallback & bridge | Falls back automatically to `adb screencap` polling if scrcpy fails | Video, audio, touch, and scroll connect directly to a local Python sidecar |
| Wireless | Switches USB to `adb tcpip 5555`; Android 11+ also supports wireless pairing | Completes RemotePairing and learns IP over USB, or dials an IPv4 directly |

Both platforms share the same sidebar lifecycle and media pipeline. Collapsing the sidebar or switching tabs pauses media streaming while keeping the device connected, resuming from a live keyframe when you return. Switching DSH chats keeps the phone tab active on the same session, and closing the last phone tab releases the device.

Stream parsing and decoding run inside a Worker so DSH chat rendering does not stall playback. On iOS, decoded video prefers the browser media pipeline (`VideoTrackGenerator` → `<video>`), inbound media UDP bypasses the userspace IP stack, and local sidecar traffic ignores system proxy variables. Audio plays through an AudioWorklet ring buffer with smooth crossfading on catch-up, raising its buffer floor on wireless links to absorb Wi-Fi jitter and falling back cleanly to silent mode when unsupported.

## Requirements

| Item | Requirement |
| --- | --- |
| DSH | `>= 0.2.0-rc.1 < 0.4.0` |
| Node.js | 20+ (only needed for initial tool fetch or local builds) |
| Host OS | Windows is the primary tested platform; macOS / Linux fetch matching `platform-tools`, and iOS requires a working `usbmuxd` |
| Android device | USB debugging enabled and authorized (per-brand setup: [docs/debugging.md](docs/debugging.md), Chinese); Android 11+ for audio |
| iPhone / iPad | **iOS 27+** with Developer Mode enabled; Windows requires Apple Devices or iTunes. The iOS runtime ships with the plugin (no manual Python install needed) |

## Install & Quick Start

### 1. Install the plugin

```bash
# Install prebuilt package from npm (recommended)
dsh plugin --profile <profile> add dsh-phone-mirror

# Or install directly from GitHub
dsh plugin --profile <profile> add "github:liyuhan7/dsh-phone-mirror"
```

Platform dependencies are prepared automatically on first use:

- **Android**: Downloads `platform-tools` (~8 MB) into the plugin directory. You can also run `npm run fetch:tools` manually or set `adbPath` to reuse an existing `adb`.
- **iOS**: The Windows x64 runtime (embedded Python + `pymobiledevice3` + `PyAV`, ~100 MB zipped) installs via an npm optional dependency. If missing or skipped, the first connection downloads it from GitHub Releases into `~/.dsh/phone-mirror-ios-runtime/`; only if both fail does it fall back to local Python 3.11+.

### 2. Connect Android

1. Enable "Developer options → USB debugging" on the phone, connect USB, and accept the prompt with "Always allow".
2. Click "+" in DSH's right sidebar to add the "手机" tab, select "安卓", pick your device, and click "连接".
3. To go wireless, click "转无线" while plugged in — the plugin reads the phone's Wi-Fi IP, switches to `adb tcpip 5555`, and reconnects so you can unplug. On Android 11+, "配对" also supports wireless debugging pairing with a 6-digit code.

### 3. Connect iPhone / iPad

1. Enable "Settings → Privacy & Security → Developer Mode" on the device and reboot when prompted.
2. Connect USB, unlock the phone, tap "Trust", and enter the passcode.
3. In the "手机" tab, switch the platform to "iOS", select `iPhone`, and click "连接". The first connection prepares the runtime and mounts the Developer Disk Image — keep the phone unlocked throughout.
4. For wireless mirroring (full guide and troubleshooting: [docs/ios.md](docs/ios.md), Chinese):
   - **Switch to Wi-Fi**: Keep USB connected and click "转无线". Wait until the wireless address is verified, unplug, then select `iPhone (Wi-Fi)` and click "连接".
   - **Manual IP**: Click "手填地址" and enter the phone's IPv4 address directly; an unpaired device prompts "Trust" on screen and finishes pairing automatically.
   - **Personal Hotspot**: Connect your PC to the iPhone's 5 GHz personal hotspot for near-USB smoothness.

Once connected, live video appears in the sidebar and the header displays `device · resolution · live fps` (for example, `iPhone · 1290×2796 · 60fps`).

## Using the Panel

- **Video & touch**: Click, long-press, drag, and mouse-wheel scroll map to native device gestures. Click "重建画面" to request a fresh keyframe if video turns black or stalls, and use "全屏 / 退出全屏" to toggle fullscreen.
- **Android keyboard**: Click the screen to capture keys (`Esc` releases focus). ASCII characters inject per key; composed CJK text pastes through the clipboard.
- **iOS keyboard**: Click the screen to capture keys. Switch your desktop IME to English and type pinyin so the phone's IME composes with its on-screen candidate bar (select with digits, space, or enter). `Esc` forwards to the phone, `Ctrl+Space` switches keyboard language, and rotating the phone returns the on-screen keyboard.
- **Toolbar buttons**: Android provides Back, Home, Recents, Vol-, Vol+, Power, Rotate, Notifications, and Fullscreen; iOS provides Home, Recents, Vol-, Vol+, Power, Rotate, Notifications, Control Center, and Fullscreen.
- **Audio & quality**: The speaker button toggles mute (disabled when audio or a decoder is unavailable). If sound drops after switching into games or other apps, click "重建音频" to restart the audio stream without interrupting video. Quality presets (720 / 1080 / 1600) apply to Android only; iOS always streams at native resolution.
- **Wireless controls**: Dropped iOS wireless sessions auto-reconnect within 90 seconds. Clicking "断开连接" at the bottom stops wireless mirroring and removes the wireless entry from the list while keeping pairing records.

## Configuration

Override defaults in your profile's `cordis.patch.yml`:

```yaml
- id: dsh-phone-mirror
  config:
    maxSize: 1600
    maxFps: 60
    videoBitRate: 8000000
```

| Field | Default | Description |
| --- | --- | --- |
| `mode` | `auto` | Android mode: `auto` tries scrcpy (retrying without audio), then falls back to screencap |
| `maxSize` | `1280` | Max long-edge pixels, overridden by panel quality presets (Android only) |
| `maxFps` | `60` | Encoder FPS cap (Android only) |
| `videoBitRate` | `8000000` | Encoder bitrate in bps (Android only) |
| `screencapIntervalMs` | `260` | Polling interval (ms) for Android screencap fallback |
| `audio` | `true` | Forward device audio; falls back to silent on unsupported devices |
| `adbPath` | empty | Custom `adb` binary path; uses the bundled copy when empty |
| `serverJar` | empty | Custom `scrcpy-server.jar` path |
| `iosWirelessHost` | empty | Manual iPhone wireless IPv4 (e.g., `10.4.53.159`), overriding the learned address |

## FAQ

<details>
<summary><strong><code>adb devices</code> is empty while the phone is plugged in</strong></summary>

Windows may have bound the USB interface to a vendor driver (such as Huawei HDB). Open Device Manager and switch it to "Android ADB Interface", or install the Google USB Driver and reassign it.

</details>

<details>
<summary><strong><code>dsh plugin</code> refuses to modify the desktop profile</strong></summary>

The desktop profile is managed exclusively by Electron. Edit the profile's `package.json` directly: add `"dsh-phone-mirror": "link:D:/path/to/dsh-phone-mirror"` to `dependencies`, add `"dsh-phone-mirror"` to `dsh.profile.bundles`, and run `pnpm install`.

</details>

<details>
<summary><strong>Video works, but there is no sound</strong></summary>

Check whether the speaker button is disabled: on Android, inspect `session.audio` and `session.audioCodec` at `/dsh-phone-mirror/api/status`; on iOS, a disabled button means the host lacks an AAC-ELD decoder. If the button is enabled with no audio, check host and device volume, verify whether the app blocks audio capture, or click "重建音频" to reconnect the audio stream.

</details>

<details>
<summary><strong>iPhone wireless fails to connect or stutters on campus / enterprise Wi-Fi</strong></summary>

Campus and corporate APs often block mDNS multicast or enforce Proxy ARP / controller hair-pinning, breaking discovery or increasing wireless jitter. Reconnect over USB once to refresh the learned IP or use "手填地址". For wireless smoothness close to USB, use a **5 GHz personal/mobile hotspot** or a **USB cable**. See [docs/ios.md](docs/ios.md) (Chinese).

</details>

<details>
<summary><strong>Black screen or single-digit FPS</strong></summary>

DRM-protected video apps on Android render black over secure `MediaCodec` surfaces. When the device screen is static, the encoder emits no new frames, so a single-digit FPS readout is normal.

</details>

## Documentation & License

- [docs/ios.md](docs/ios.md): iPhone / iPad setup, direct pipeline notes, wireless tips, and troubleshooting (Chinese)
- [docs/debugging.md](docs/debugging.md): Per-brand Android USB and wireless debugging setup (Chinese)
- [THIRD-PARTY.md](THIRD-PARTY.md): Third-party components and licenses (Chinese)

Released under the MIT License — see [LICENSE](./LICENSE).
