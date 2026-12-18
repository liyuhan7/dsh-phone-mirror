// 本文件由 npm run build 生成，请修改 lib/client.js 后重新构建。
// dsh-phone-mirror 浏览器端：右侧栏「手机」面板。
// 这里只做面板界面：把指针/键盘换算成控制消息回传，画面和声音由引擎负责（lib/engine.js）。
/* global window, AudioContext, AudioWorkletNode, Worker, createImageBitmap, MediaStream, MediaStreamTrackGenerator */
window.__ModuleLoader__.load({
  id: 'dsh-phone-mirror',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')

    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const BASE = '/dsh-phone-mirror/api'
    const STREAM_URL = `${BASE}/stream`
    const CONTROL_URL = `${BASE}/control`
    // AudioWorklet 和引擎 Worker 都由宿主同源提供（不复用 /api 前缀）。
    const WORKLET_URL = '/dsh-phone-mirror/audio-worklet.js'
    const WORKER_URL = '/dsh-phone-mirror/engine-worker.js'
    // Desktop 窗口运行在自定义协议（如 dsh-app://app）下，Electron 不会为 Worker /
    // AudioWorklet 的自定义协议请求注入渲染进程鉴权头，这类宿主请求须由页面主线程代发。
    const CUSTOM_HOST_SCHEME = typeof window !== 'undefined' &&
      window.location?.protocol !== 'http:' &&
      window.location?.protocol !== 'https:'
    // 音频初始目标缓冲；欠载后由引擎加厚，稳定后回降。
    const AUDIO_TARGET_MS = 80
    const TAB_ID = 'phone-mirror'
    const TAB_KIND = 'phone-mirror'
    // 上一次选择的平台与各平台上次选中的设备序列号（只记住选择，默认不自动连接）。
    let preferredPlatform = 'android'
    let platformTouched = false
    const preferredSerialByPlatform = { android: '', ios: '' }

    /** 字母与数字的安卓键码，用于修饰键组合。 */
    const LETTER_OR_DIGIT = {
      a: 29, b: 30, c: 31, d: 32, e: 33, f: 34, g: 35, h: 36, i: 37, j: 38,
      k: 39, l: 40, m: 41, n: 42, o: 43, p: 44, q: 45, r: 46, s: 47, t: 48,
      u: 49, v: 50, w: 51, x: 52, y: 53, z: 54,
      0: 7, 1: 8, 2: 9, 3: 10, 4: 11, 5: 12, 6: 13, 7: 14, 8: 15, 9: 16
    }

    /** iOS 直连键盘映射（与 lib/providers/ios/keymap.js 保持一致）。 */
    const IOS_HID_MOD = { SHIFT: 0xe1, ALT: 0xe2, GUI: 0xe3 }
    const IOS_KEYCODE_TO_HID = {
      29: 0x04, 30: 0x05, 31: 0x06, 32: 0x07, 33: 0x08, 34: 0x09, 35: 0x0a,
      36: 0x0b, 37: 0x0c, 38: 0x0d, 39: 0x0e, 40: 0x0f, 41: 0x10, 42: 0x11,
      43: 0x12, 44: 0x13, 45: 0x14, 46: 0x15, 47: 0x16, 48: 0x17, 49: 0x18,
      50: 0x19, 51: 0x1a, 52: 0x1b, 53: 0x1c, 54: 0x1d,
      8: 0x1e, 9: 0x1f, 10: 0x20, 11: 0x21, 12: 0x22, 13: 0x23, 14: 0x24, 15: 0x25, 16: 0x26,
      7: 0x27,
      66: 0x28, 67: 0x2a, 61: 0x2b, 62: 0x2c, 111: 0x29, 112: 0x4c, 58: 0x39,
      19: 0x52, 20: 0x51, 21: 0x50, 22: 0x4f,
      122: 0x4a, 123: 0x4d, 92: 0x4b, 93: 0x4e, 124: 0x49
    }
    const IOS_SYMBOL_TO_HID = {
      ' ': [0x2c, false], '\n': [0x28, false], '\r': [0x28, false], '\t': [0x2b, false],
      '-': [0x2d, false], '_': [0x2d, true], '=': [0x2e, false], '+': [0x2e, true],
      '[': [0x2f, false], '{': [0x2f, true], ']': [0x30, false], '}': [0x30, true],
      '\\': [0x31, false], '|': [0x31, true], ';': [0x33, false], ':': [0x33, true],
      "'": [0x34, false], '"': [0x34, true], '`': [0x35, false], '~': [0x35, true],
      ',': [0x36, false], '<': [0x36, true], '.': [0x37, false], '>': [0x37, true],
      '/': [0x38, false], '?': [0x38, true],
      '!': [0x1e, true], '@': [0x1f, true], '#': [0x20, true], '$': [0x21, true],
      '%': [0x22, true], '^': [0x23, true], '&': [0x24, true], '*': [0x25, true],
      '(': [0x26, true], ')': [0x27, true]
    }
    const iosKeycodeToHidUsages = (keycode, metastate = 0) => {
      const usage = IOS_KEYCODE_TO_HID[keycode]
      if (usage === undefined) return null
      const usages = []
      if ((metastate & 0x1) !== 0) usages.push(IOS_HID_MOD.SHIFT)
      if ((metastate & 0x02) !== 0) usages.push(IOS_HID_MOD.ALT)
      if ((metastate & 0x1000) !== 0 || (metastate & 0x10000) !== 0) usages.push(IOS_HID_MOD.GUI)
      usages.push(usage)
      return usages
    }
    const iosCharToHidUsages = (char) => {
      if (typeof char !== 'string' || char.length !== 1) return null
      const code = char.charCodeAt(0)
      if (code >= 0x61 && code <= 0x7a) return [0x04 + (code - 0x61)]
      if (code >= 0x41 && code <= 0x5a) return [IOS_HID_MOD.SHIFT, 0x04 + (code - 0x41)]
      if (code >= 0x31 && code <= 0x39) return [0x1e + (code - 0x31)]
      if (code === 0x30) return [0x27]
      const sym = IOS_SYMBOL_TO_HID[char]
      if (!sym) return null
      return sym[1] ? [IOS_HID_MOD.SHIFT, sym[0]] : [sym[0]]
    }

    const clamp01 = (value) => Math.min(1, Math.max(0, value))

    /** 按键是不是正落在别的输入框里（DSH 聊天框等）；这类按键不转发给手机。 */
    const isForeignEditable = (target) => {
      if (!target || typeof target !== 'object') return false
      if (target.isContentEditable === true) return true
      return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
    }

    // 引擎源码在这里内联（见 scripts/build-client.mjs）。
    // 镜像引擎：拉宿主推来的二进制帧，解视频画到画布、解音频送进 worklet。
// 只依赖传入的画布和消息通道，可运行在 Worker 或主线程。
//
// 与宿主之间的消息：
//   收 init(canvas) / video-writable(writable) / open(streamUrl, controlUrl, hostProxy) / close / reset / mute(muted)
//      audio-port(port) / audio-denied / host-stream-open-ok / host-stream-chunk / host-stream-end / host-stream-error
//   发 meta(payload) / size / geometry / render-mode(mode) / stats(fps) / note / error / audio-start
//      host-stream-open / host-stream-close / host-control
/* global self, createImageBitmap, VideoDecoder, AudioDecoder, EncodedVideoChunk, EncodedAudioChunk, VideoFrame */
function createMirrorEngine({ canvas, post }) {
  const KIND = { VIDEO: 1, AUDIO: 2, META: 3, IMAGE: 4 }
  // 分别记录字节、送入、解码三种时刻。
  const emptyLive = () => ({
    byteAt: 0, feedAt: 0, decodeAt: 0, keyAt: 0, keyRetries: 0,
    restartAt: 0, failures: 0
  })
  // 音频目标缓冲（毫秒），欠载时加厚，稳定后回降；无线额外留足抖动余量。
  const TARGET_MIN = 80
  const TARGET_MAX = 240
  const DECAY_MS = 5000
  const WIFI_TARGET_MIN = 160
  const WIFI_TARGET_MAX = 360
  const WIFI_FLOOR_MAX = 240
  const WIFI_DECAY_MS = 30000
  const BACKLOG_FRAMES = 16
  const TRACK_PACE_MS = 16
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  const context = canvas.getContext('2d', { alpha: false })
  // OffscreenCanvas 刚转移过来、还没画过任何东西时，合成层可能先显示一块
  // 未初始化的绿色；先铺黑，保证首帧到达前是黑屏。
  try {
    context.fillStyle = '#000'
    context.fillRect(0, 0, canvas.width, canvas.height)
  } catch {}

  const state = {
    streamUrl: '',
    controlUrl: '',
    directVideoUrl: '',
    hostProxy: false,
    hostStream: null,
    hostStreamSeq: 0,
    generation: 0,
    controller: null,
    stopped: true,
    pageVisible: true,
    resumeUntil: 0,
    size: { width: 0, height: 0 },
    sizeReported: { width: 0, height: 0 },
    // 设备上报的顺时针旋转角（0/90/180/270）：优先取流内朝向包。
    rotation: 0,
    // 是否已从视频流收到过朝向（收到后 meta 的旧值不再覆盖）。
    streamRotation: false,
    // 朝向变化后的保持期：期间不清队列、不呈现新帧（画面停在上一帧），
    // 避免旧朝向的内容被按新角度画出来闪一帧侧躺画面。
    rotationHoldUntil: 0,
    platform: null,
    wireless: false,
    screen: null,
    geometry: null,
    // 面板显示尺寸（CSS 像素 + DPR）：画布 backing 按它封顶。
    viewport: { width: 0, height: 0, dpr: 1 },
    renderScale: 1,
    video: {
      decoder: null, codec: '', configKey: '', key: true, fed: false,
      lengthPrefixed: false, externalCodec: '', externalDescription: null,
      // 黑边裁剪：crop 为 null 表示满屏，cropDirty 置位时下一帧重新探测。
      crop: null, cropDirty: true,
      // 直连视频是否已发过故障提示：恢复后用它清掉面板上的提示。
      directNote: false,
      // 媒体管线写入端：非空时解码帧走 video 轨道，不再经过画布合成。
      writer: null, externalWriter: false, renderMode: '',
      trackQueue: [], trackWriting: false, trackTimer: null, trackWriteAt: 0,
      pending: [], present: null, presentAt: 0
    },
    audio: {
      decoder: null, description: null, port: null, target: TARGET_MIN, floor: TARGET_MIN,
      muted: false, failed: false, requested: false, lastUnderrun: 0, lastDecay: 0,
      // 会话是否提供音频：null 表示还没收到宿主 meta（设置里关掉声音时为 false）。
      available: null,
      // 直连 sidecar 的 PCM 已接通：宿主转发的同一路音频此时丢掉，避免双份。
      direct: false,
      // 已向宿主请求按需开启/关闭音频中转的当前状态。
      relay: false,
      // 已经发起过直连订阅的 generation，避免重复订阅。
      directGeneration: -1
    },
    live: emptyLive(),
    counter: { received: 0, at: 0 },
    watchdog: null,
    decay: null
  }

  /** 宿主帧格式：[u32 长度][u8 类型][载荷]，可能任意切包。 */
  class FrameParser {
    constructor() {
      this.buffer = new Uint8Array(0)
    }

    push(chunk) {
      const merged = new Uint8Array(this.buffer.length + chunk.length)
      merged.set(this.buffer, 0)
      merged.set(chunk, this.buffer.length)
      this.buffer = merged
      const frames = []
      for (;;) {
        if (this.buffer.length < 4) break
        const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, 4)
        const length = view.getUint32(0)
        if (length < 1 || length > 64 * 1024 * 1024) {
          // 长度异常时丢弃缓冲。
          this.buffer = new Uint8Array(0)
          break
        }
        if (this.buffer.length < 4 + length) break
        frames.push({ kind: this.buffer[4], payload: this.buffer.subarray(5, 4 + length) })
        this.buffer = this.buffer.subarray(4 + length)
      }
      return frames
    }
  }

  /** 按起始码切出 NAL 单元（去掉 00 00 01 / 00 00 00 01）。 */
  function splitNals(data) {
    const nals = []
    let start = -1
    for (let i = 0; i + 2 < data.length; i += 1) {
      const isThree = data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1
      const isFour = i + 3 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1
      if (!isThree && !isFour) continue
      if (start >= 0) nals.push(data.subarray(start, i))
      start = i + (isFour ? 4 : 3)
      i += isFour ? 3 : 2
    }
    if (start >= 0 && start < data.length) nals.push(data.subarray(start))
    return nals
  }

  /** Annex-B 访问单元 → AVCC（每个 NAL 前加 4 字节大端长度）。 */
  function toAvcc(data) {
    const nals = splitNals(data)
    if (nals.length === 0) return null
    let total = 0
    for (const nal of nals) total += 4 + nal.length
    const out = new Uint8Array(total)
    let offset = 0
    for (const nal of nals) {
      out[offset] = (nal.length >>> 24) & 0xff
      out[offset + 1] = (nal.length >>> 16) & 0xff
      out[offset + 2] = (nal.length >>> 8) & 0xff
      out[offset + 3] = nal.length & 0xff
      out.set(nal, offset + 4)
      offset += 4 + nal.length
    }
    return out
  }

  /** 配置包指纹：长度 + 内容摘要。 */
  function fingerprintConfig(config, data) {
    let hash = 0
    for (let i = 0; i < data.length; i += 1) hash = ((hash << 5) - hash + data[i]) | 0
    return `${config.codec}:${data.length}:${hash}`
  }

  /** 从配置包里取 SPS/PPS，拼 avcC；codec 字符串也由 SPS 前三字节决定。 */
  function parseConfig(data) {
    const nals = splitNals(data)
    const sps = nals.find((nal) => (nal[0] & 0x1f) === 7)
    const pps = nals.find((nal) => (nal[0] & 0x1f) === 8)
    if (!sps || sps.length < 4) return null
    const hex = (value) => value.toString(16).padStart(2, '0')
    const codec = `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`
    if (!pps) return { codec, description: null }
    const description = new Uint8Array(11 + sps.length + pps.length)
    description[0] = 1 // configurationVersion
    description[1] = sps[1] // AVCProfileIndication
    description[2] = sps[2] // profile_compatibility
    description[3] = sps[3] // AVCLevelIndication
    description[4] = 0xff // 6 bits reserved + lengthSizeMinusOne = 3
    description[5] = 0xe1 // 3 bits reserved + numOfSequenceParameterSets = 1
    description[6] = (sps.length >>> 8) & 0xff
    description[7] = sps.length & 0xff
    description.set(sps, 8)
    let offset = 8 + sps.length
    description[offset] = 1 // numOfPictureParameterSets
    description[offset + 1] = (pps.length >>> 8) & 0xff
    description[offset + 2] = pps.length & 0xff
    description.set(pps, offset + 3)
    return { codec, description }
  }

  const emit = (message, transfer) => {
    try { post(message, transfer) } catch {}
  }

  function resize(width, height) {
    // 画布 backing 按实际显示尺寸封顶：面板只有几百像素宽，按设备全分辨率
    // 提交合成会每帧上传十几 MB 纹理，和界面渲染抢合成器。
    const viewport = state.viewport
    const dpr = viewport.dpr || 1
    const limitW = viewport.width > 0 ? viewport.width * dpr : width
    const limitH = viewport.height > 0 ? viewport.height * dpr : height
    const scale = Math.min(1, limitW / width, limitH / height)
    // 量化到 16px 步进：拖动侧边栏时不会每一像素都重分配画布。
    const snap = (value) => Math.max(1, Math.round(value / 16) * 16)
    const backingW = snap(width * scale)
    const backingH = snap(height * scale)
    state.renderScale = scale
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW
      canvas.height = backingH
    }
    state.size = { width, height }
    if (state.sizeReported.width !== width || state.sizeReported.height !== height) {
      state.sizeReported = { width, height }
      emit({ type: 'size', width, height })
    }
  }

  function reportRenderMode(mode) {
    if (state.video.renderMode === mode) return
    state.video.renderMode = mode
    emit({ type: 'render-mode', mode })
  }

  /** 绑定主线程 MediaStreamTrackGenerator 转移来的视频写入流。 */
  function attachVideoWritable(writable) {
    if (!writable || typeof writable.getWriter !== 'function') return false
    try {
      if (state.video.writer) {
        try { state.video.writer.releaseLock?.() } catch {}
      }
      state.video.writer = writable.getWriter()
      state.video.externalWriter = true
      return true
    } catch {
      state.video.writer = null
      state.video.externalWriter = false
      return false
    }
  }

  /**
   * 解码帧优先走媒体管线，由 Chromium 的独立视频合成线程与硬件叠加层上屏，
   * 避免同页画布和聊天区抢占主线程绘制与 2D 合成器。
   */
  function ensureVideoTrack() {
    if (state.video.writer) {
      reportRenderMode('video')
      return
    }
    if (typeof VideoTrackGenerator !== 'function') {
      reportRenderMode('canvas')
      return
    }
    try {
      const generator = new VideoTrackGenerator()
      state.video.writer = generator.writable.getWriter()
      state.video.externalWriter = false
      // 轨道转移给主线程后 Worker 这边就失效了，只保留写入端。
      emit({ type: 'track', track: generator.track }, [generator.track])
      reportRenderMode('video')
    } catch {
      state.video.writer = null
      state.video.externalWriter = false
      reportRenderMode('canvas')
    }
  }

  /** 由解码帧尺寸推出画面几何：画布与媒体管线共用同一套朝向规则。 */
  function geometryFor(fw, fh) {
    const screen = state.screen
    const nativeLandscape = screen ? screen.width > screen.height : fw > fh
    const rotation = (fw > fh) === nativeLandscape ? state.rotation : 0
    const sideways = rotation % 180 !== 0
    const sourceLandscape = fw > fh
    const baseW = screen ? (sourceLandscape === nativeLandscape ? screen.width : screen.height) : fw
    const baseH = screen ? (sourceLandscape === nativeLandscape ? screen.height : screen.width) : fh
    return { width: sideways ? baseH : baseW, height: sideways ? baseW : baseH, rotation, baseW, baseH }
  }

  /** 媒体管线不画布：几何随解码帧尺寸变化上报，供主线程摆放 video。 */
  function syncVideoGeometry(fw, fh) {
    if (!state.video.writer || !(fw > 0) || !(fh > 0)) return
    const next = state.platform === 'ios'
      ? geometryFor(fw, fh)
      : { width: fw, height: fh, rotation: 0, baseW: fw, baseH: fh }
    const prev = state.geometry
    if (prev && prev.width === next.width && prev.height === next.height && prev.rotation === next.rotation) return
    state.geometry = next
    emit({ type: 'geometry', width: next.width, height: next.height, rotation: next.rotation })
  }

  function clearTrackTimer() {
    if (state.video.trackTimer !== null) {
      clearTimeout(state.video.trackTimer)
      state.video.trackTimer = null
    }
  }

  function dropTrackQueue(keepLatest = 0) {
    clearTrackTimer()
    const queue = state.video.trackQueue
    while (queue.length > keepLatest) {
      try { queue.shift().close() } catch {}
    }
  }

  /** 4 帧 FIFO + 16 ms 按需节拍写入媒体轨道：稳态零额外延迟，突发到帧时匀出而不丢弃中间帧。 */
  function pumpTrackFrame() {
    const writer = state.video.writer
    const queue = state.video.trackQueue
    if (!writer || queue.length === 0 || state.video.trackWriting) return
    const wait = state.video.trackWriteAt > 0 ? TRACK_PACE_MS - (nowMs() - state.video.trackWriteAt) : 0
    if (wait > 1) {
      if (state.video.trackTimer === null) {
        state.video.trackTimer = setTimeout(() => {
          state.video.trackTimer = null
          pumpTrackFrame()
        }, Math.ceil(wait))
      }
      return
    }
    clearTrackTimer()
    if (writer.desiredSize !== null && writer.desiredSize <= 0) {
      if (!writer.ready) return
      state.video.trackWriting = true
      Promise.resolve(writer.ready).then(() => {
        state.video.trackWriting = false
        if (state.video.writer === writer && (writer.desiredSize === null || writer.desiredSize > 0)) {
          pumpTrackFrame()
        }
      }, () => {
        state.video.trackWriting = false
      })
      return
    }
    const frame = queue.shift()
    state.video.trackWriteAt = nowMs()
    state.video.trackWriting = true
    syncVideoGeometry(frame.displayWidth, frame.displayHeight)
    writer.write(frame).then(() => {
      // 跨线程转移的 WritableStream 会克隆 VideoFrame 引用，写完后显式释放本侧句柄；
      // 同线程轨道已接管并关闭时，重复 close() 按规范是空操作。
      try { frame.close() } catch {}
      state.video.trackWriting = false
      pumpTrackFrame()
    }, () => {
      try { frame.close() } catch {}
      state.video.trackWriting = false
      if (state.video.writer === writer && writer.desiredSize === null) {
        state.video.writer = null
        state.video.externalWriter = false
        dropTrackQueue()
        reportRenderMode('canvas')
        return
      }
      pumpTrackFrame()
    })
  }

  /** 发送宿主控制请求；自定义协议下的 Worker 委托主线程代发，以携带桌面端渲染进程鉴权头。 */
  function postHostControl(url) {
    if (state.hostProxy) {
      emit({ type: 'host-control', url })
      return
    }
    fetch(url, { method: 'POST', cache: 'no-store' }).catch(() => {})
  }

  /** 请求服务端发送关键帧/重建编码会话，限频 1.5 秒；直连模式优先直发独立端口。 */
  function requestKeyframe(force = false) {
    const now = Date.now()
    if (!force && now - state.live.keyAt < 1500) return
    state.live.keyAt = now
    const fallback = () => {
      if (!state.controlUrl) return
      const separator = state.controlUrl.includes('?') ? '&' : '?'
      postHostControl(`${state.controlUrl}${separator}kind=reset`)
    }
    if (state.platform === 'ios' && state.directVideoUrl.endsWith('/stream.bin')) {
      const pliUrl = `${state.directVideoUrl.slice(0, -'/stream.bin'.length)}/pli`
      fetch(pliUrl, { method: 'POST', cache: 'no-store' }).then((res) => {
        if (!res?.ok) fallback()
      }, fallback)
      return
    }
    if (state.platform === 'android' && state.directVideoUrl.endsWith('/frames.bin')) {
      const resetUrl = `${state.directVideoUrl.slice(0, -'/frames.bin'.length)}/reset`
      fetch(resetUrl, { method: 'POST', cache: 'no-store' }).then((res) => {
        if (!res?.ok) fallback()
      }, fallback)
      return
    }
    fallback()
  }

  function dropPending() {
    const pending = state.video.pending
    while (pending.length > 0) {
      try { pending.shift().close() } catch {}
    }
  }

  function clearCanvas() {
    try {
      // 先复位变换矩阵：遗留的缩放会把黑底画成左上角一小块。
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.fillStyle = '#000'
      context.fillRect(0, 0, canvas.width, canvas.height)
    } catch {}
  }

  // 非 iOS 路径的编码器或截图可能带黑边，探测后只画有效区域。
  let probe = null

  function probeContext() {
    if (probe) return probe
    try {
      probe = new OffscreenCanvas(32, 72).getContext('2d', { willReadFrequently: true })
    } catch {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = 32
        canvas.height = 72
        probe = canvas.getContext('2d', { willReadFrequently: true })
      } catch { probe = null }
    }
    return probe
  }

  /** 采样一帧，找出非黑内容的外接矩形；没有明显黑边时返回 null。 */
  function detectCrop(frame) {
    const ctx2 = probeContext()
    if (!ctx2) return null
    const SW = 32
    const SH = 72
    try {
      ctx2.clearRect(0, 0, SW, SH)
      ctx2.drawImage(frame, 0, 0, SW, SH)
      const { data } = ctx2.getImageData(0, 0, SW, SH)
      const black = (i) => data[i] < 20 && data[i + 1] < 20 && data[i + 2] < 20
      let minX = SW
      let minY = SH
      let maxX = -1
      let maxY = -1
      for (let y = 0; y < SH; y += 1) {
        for (let x = 0; x < SW; x += 1) {
          if (black((y * SW + x) * 4)) continue
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
        }
      }
      if (maxX < 0) return null
      const fw = frame.displayWidth
      const fh = frame.displayHeight
      const x = Math.floor((minX / SW) * fw)
      const y = Math.floor((minY / SH) * fh)
      const w = Math.ceil(((maxX + 1) / SW) * fw) - x
      const h = Math.ceil(((maxY + 1) / SH) * fh) - y
      // 只裁掉真正的黑边：宽或高至少要缩掉一成，否则当作满屏。
      if (w > fw * 0.92 && h > fh * 0.92) return null
      if (w < fw * 0.2 || h < fh * 0.2) return null
      return { x, y, w, h }
    } catch {
      return null
    }
  }

  // 先合成到中间画布，避免直接把 HEVC 解码纹理交给面板。
  let iosScratch = null
  let iosScratchCtx = null
  function iosScratchFor(width, height) {
    if (!iosScratch) {
      iosScratch = new OffscreenCanvas(width, height)
      iosScratchCtx = iosScratch.getContext('2d', { alpha: false })
    } else if (iosScratch.width !== width || iosScratch.height !== height) {
      iosScratch.width = width
      iosScratch.height = height
    }
    return iosScratchCtx
  }

  // Worker 的 rAF 与页面主线程的渲染节拍绑定：聊天区流式渲染占住主线程时
  // rAF 停摆、呈现队列溢出丢帧（fps 不掉但画面顿）。Worker 里改用定时器排
  // 空，与主线程彻底解耦；主线程回退路径仍用 rAF 对齐 vsync。
  let iosPresentCancel = null
  function schedulePresent() {
    if (iosPresentCancel) return
    const present = () => {
      iosPresentCancel = null
      if (Date.now() < state.rotationHoldUntil) {
        schedulePresent()
        return
      }
      presentFrame()
      // 队列里还有帧就继续排下去，避免要等下一条解码输出才推进。
      if (state.video.pending.length > 0) schedulePresent()
    }
    if (typeof Window !== 'undefined' && typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(present)
      iosPresentCancel = () => cancelAnimationFrame(id)
    } else {
      const elapsed = state.video.presentAt > 0 ? nowMs() - state.video.presentAt : TRACK_PACE_MS
      const delay = Math.max(0, Math.ceil(TRACK_PACE_MS - elapsed))
      const id = setTimeout(present, delay)
      iosPresentCancel = () => clearTimeout(id)
    }
  }

  function startPresenter() {
    if (state.platform !== 'ios') {
      if (!state.video.present) state.video.present = setInterval(presentFrame, 16)
      return
    }
    schedulePresent()
  }

  function presentFrame() {
    const frame = state.video.pending.shift()
    if (!frame) return
    if (Date.now() < state.rotationHoldUntil) {
      try { frame.close() } catch {}
      return
    }
    state.video.presentAt = nowMs()
    try {
      if (state.platform === 'ios') {
        const next = geometryFor(frame.displayWidth, frame.displayHeight)
        const prev = state.geometry
        if (!prev || prev.width !== next.width || prev.height !== next.height || prev.rotation !== next.rotation) {
          state.geometry = next
          resize(next.width, next.height)
          emit({ type: 'geometry', width: next.width, height: next.height, rotation: next.rotation })
        }
        // 绘制坐标是设备像素，画布 backing 可能更小：按比例缩放一次。
        context.setTransform(state.renderScale, 0, 0, state.renderScale, 0, 0)
        // 尺寸跟随输出而非解码缓冲，避免编码尺寸波动时重分配画布。
        if (next.rotation === 0) {
          // 无旋转时直接合成，省掉一次全分辨率中转绘制。
          context.drawImage(frame, 0, 0, next.baseW, next.baseH)
        } else {
          iosScratchFor(next.baseW, next.baseH).drawImage(frame, 0, 0, next.baseW, next.baseH)
          context.save()
          try {
            context.translate(next.width / 2, next.height / 2)
            context.rotate(next.rotation * Math.PI / 180)
            context.drawImage(iosScratch, -next.baseW / 2, -next.baseH / 2)
          } finally { context.restore() }
        }
      } else {
        if (state.video.cropDirty) {
          state.video.crop = detectCrop(frame)
          state.video.cropDirty = false
        }
        const crop = state.video.crop
        resize(crop ? crop.w : frame.displayWidth, crop ? crop.h : frame.displayHeight)
        context.setTransform(state.renderScale, 0, 0, state.renderScale, 0, 0)
        if (crop) {
          context.drawImage(frame, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h)
        } else {
          context.drawImage(frame, 0, 0, frame.displayWidth, frame.displayHeight)
        }
      }
    } catch {}
    try { frame.close() } catch {}
  }

  function closeDecoder() {
    if (iosPresentCancel) {
      iosPresentCancel()
      iosPresentCancel = null
    }
    dropTrackQueue()
    state.video.trackWriteAt = 0
    state.video.presentAt = 0
    try { state.video.decoder?.close() } catch {}
    state.video.decoder = null
    state.video.codec = ''
    state.video.key = true
    state.video.cropDirty = true
    dropPending()
  }

  function ensureDecoder(codec, description) {
    closeDecoder()
    ensureVideoTrack()
    const decoder = new VideoDecoder({
      output: (frame) => {
        state.live.decodeAt = Date.now()
        const writer = state.video.writer
        if (writer) {
          let outputFrame = frame
          if (state.platform !== 'ios') {
            if (state.video.cropDirty) {
              state.video.crop = detectCrop(frame)
              state.video.cropDirty = false
            }
            const crop = state.video.crop
            if (crop && typeof VideoFrame === 'function') {
              try {
                outputFrame = new VideoFrame(frame, {
                  visibleRect: {
                    x: crop.x & ~1,
                    y: crop.y & ~1,
                    width: Math.max(2, crop.w & ~1),
                    height: Math.max(2, crop.h & ~1)
                  }
                })
                try { frame.close() } catch {}
              } catch {
                outputFrame = frame
              }
            }
          }
          const queue = state.video.trackQueue
          queue.push(outputFrame)
          while (queue.length > 4) {
            try { queue.shift().close() } catch {}
          }
          pumpTrackFrame()
          return
        }
        const pending = state.video.pending
        // 两端统一排队呈现：短时卡顿由队列吸收，超过 4 帧才丢最旧的，避免延迟无限增长。
        pending.push(frame)
        while (pending.length > 4) {
          try { pending.shift().close() } catch {}
        }
        startPresenter()
      },
      error: (failure) => {
        // 解码器报错后丢弃并重连。
        if (state.video.decoder === decoder) closeDecoder()
        emit({ type: 'note', message: `解码器重建中：${failure.message}` })
        const now = Date.now()
        if (now - state.live.restartAt > 1500) {
          state.live.restartAt = now
          restart()
        }
      }
    })
    // 有 avcC 时按 AVCC 解码，否则按 Annex-B。
    const base = description
      ? { codec, description, optimizeForLatency: true }
      : { codec, optimizeForLatency: true, avc: { format: 'annexb' } }
    try {
      decoder.configure(base)
    } catch {
      try {
        // 失败时使用浏览器默认配置。
        decoder.configure({ ...base, hardwareAcceleration: 'no-preference' })
      } catch (failure) {
        try { decoder.close() } catch {}
        emit({ type: 'error', message: `解码器配置失败：${failure.message}` })
        return null
      }
    }
    if (decoder.state !== 'configured') {
      try { decoder.close() } catch {}
      return null
    }
    state.video.decoder = decoder
    state.video.codec = codec
    state.video.key = true
    state.video.fed = false
    return decoder
  }

  /** 音频链路：Opus 解码 → 宿主侧的 AudioWorklet 环形缓冲 → 扬声器。 */
  function ensureAudioDecoder() {
    const audio = state.audio
    if (audio.decoder || audio.failed || !audio.description || !audio.port) return
    try {
      const decoder = new AudioDecoder({
        output: (data) => {
          const port = state.audio.port
          if (!port) {
            data.close()
            return
          }
          try {
            const frames = data.numberOfFrames
            const left = new Float32Array(frames)
            data.copyTo(left, { planeIndex: 0, format: 'f32-planar' })
            if (data.numberOfChannels > 1) {
              const right = new Float32Array(frames)
              data.copyTo(right, { planeIndex: 1, format: 'f32-planar' })
              port.postMessage({ type: 'pcm', left, right }, [left.buffer, right.buffer])
            } else {
              port.postMessage({ type: 'pcm', left }, [left.buffer])
            }
          } catch {}
          data.close()
        },
        error: (failure) => {
          // 音频解码出错：本会话内停止音频，并说明原因。
          state.audio.failed = true
          emit({ type: 'note', message: `音频解码失败：${failure?.message ?? '未知错误'}` })
        }
      })
      decoder.configure({
        codec: 'opus', sampleRate: 48000, numberOfChannels: 2, description: audio.description
      })
      audio.decoder = decoder
    } catch (failure) {
      audio.failed = true
      emit({ type: 'note', message: `音频解码不可用：${failure?.message ?? '未知错误'}` })
    }
  }

  function audioBounds() {
    return state.wireless
      ? { min: WIFI_TARGET_MIN, max: WIFI_TARGET_MAX, decayMs: WIFI_DECAY_MS }
      : { min: TARGET_MIN, max: TARGET_MAX, decayMs: DECAY_MS }
  }

  function attachAudioPort(port) {
    state.audio.port = port
    port.onmessage = (event) => {
      if (event.data?.type !== 'underrun') return
      const audio = state.audio
      audio.lastUnderrun = Date.now()
      const { max } = audioBounds()
      // 无线欠载时顺手记住本会话安全水位下限，防止冷却后退回已欠载的区间。
      if (state.wireless) {
        audio.floor = Math.min(WIFI_FLOOR_MAX, Math.max(audio.floor, audio.target + 20))
      }
      const next = Math.min(max, audio.target + 40)
      if (next === audio.target) return
      audio.target = next
      port.postMessage({ type: 'target', ms: next })
    }
    port.postMessage({ type: 'target', ms: state.audio.target })
    ensureAudioDecoder()
  }

  function resetAudio() {
    try { state.audio.decoder?.close() } catch {}
    state.audio.decoder = null
    state.audio.port?.postMessage({ type: 'reset' })
  }

  /** 直连音频不可用时按需通知宿主代收 /audio.bin，恢复直连后立刻停掉宿主中转。 */
  function setAudioRelay(on) {
    if (state.audio.relay === on || !state.controlUrl || state.platform !== 'ios') return
    state.audio.relay = on
    const separator = state.controlUrl.includes('?') ? '&' : '?'
    postHostControl(`${state.controlUrl}${separator}kind=audio-relay&on=${on ? 1 : 0}`)
  }

  /** 确认会话有音频后再直连订阅：设置里关掉声音时不能去起设备侧的音频会话。 */
  function startDirectAudio() {
    const audio = state.audio
    if (audio.available !== true || !state.controller) return
    if (!state.directVideoUrl.endsWith('/stream.bin')) return
    if (audio.directGeneration === state.generation) return
    audio.directGeneration = state.generation
    pumpDirectAudio(state.controller, state.generation).catch(() => {})
  }

  function applyMeta(payload) {
    if (payload.type === 'error') {
      emit({ type: 'error', message: payload.message ?? '会话出错' })
      return
    }
    if (payload.type !== 'meta') return
    if (typeof payload.audio === 'boolean') state.audio.available = payload.audio
    if (payload.platform) state.platform = payload.platform
    const wireless = payload.connection === 'wifi' ||
      (typeof payload.serial === 'string' && (payload.serial.startsWith('wifi:') || payload.serial.includes(':')))
    if (wireless && !state.wireless) {
      state.wireless = true
      state.audio.floor = Math.max(state.audio.floor, WIFI_TARGET_MIN)
      if (state.audio.target < state.audio.floor) {
        state.audio.target = state.audio.floor
        state.audio.port?.postMessage({ type: 'target', ms: state.audio.target })
      }
    }
    // 直连视频地址以宿主 meta 的端口为准：宿主已不再中转音视频，
    // 客户端漏传时在这里补上，其余字段照常处理完再重连。
    let healDirect = false
    if (payload.videoPort && !state.directVideoUrl) {
      if (state.platform === 'ios') {
        state.directVideoUrl = `http://127.0.0.1:${payload.videoPort}/stream.bin`
        healDirect = true
      } else if (state.platform === 'android') {
        state.directVideoUrl = `http://127.0.0.1:${payload.videoPort}/frames.bin`
        healDirect = true
      }
    }
    // 宿主 meta 里的朝向是会话启动时的快照，视频不再经宿主转发后它不会更新；
    // 一旦收到过流内的朝向包，就以流为准，避免重连时被旧值覆盖回去。
    if (Number.isFinite(payload.rotation) && !state.streamRotation) {
      const degrees = ((payload.rotation % 360) + 360) % 360
      if (degrees !== state.rotation && state.live.decodeAt > 0) {
        state.rotationHoldUntil = Date.now() + 220
      }
      state.rotation = degrees
    }
    if (payload.screen?.width > 0 && payload.screen?.height > 0) state.screen = payload.screen
    if (payload.videoCodec && payload.videoDescription) {
      try {
        const binary = self.atob(payload.videoDescription)
        const desc = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) desc[i] = binary.charCodeAt(i)
        state.video.lengthPrefixed = true
        state.video.externalCodec = payload.videoCodec
        state.video.externalDescription = desc
        const fingerprint = `${payload.videoCodec}:${payload.videoDescription}`
        const usable = state.video.decoder?.state === 'configured' && state.video.codec === payload.videoCodec
        if (fingerprint !== state.video.configKey || !usable) {
          state.video.configKey = fingerprint
          ensureDecoder(payload.videoCodec, desc)
        }
      } catch {}
    } else if (payload.platform === 'android') {
      state.video.lengthPrefixed = false
      state.video.externalCodec = ''
      state.video.externalDescription = null
    }
    if (payload.screen) {
      // 尺寸只认解码帧，避免与宿主上报值互相拉扯导致清屏。
      if (state.live.decodeAt === 0) {
        state.size = { width: payload.screen.width, height: payload.screen.height }
      }
    }
    emit({ type: 'meta', payload })
    // 补齐直连地址后重连，让视频泵按新地址重新订阅。
    if (healDirect && !state.stopped) restart()
    startDirectAudio()
  }

  function flushStats(now = Date.now()) {
    const elapsed = now - state.counter.at
    if (elapsed < 1000) return
    const fps = Math.round((state.counter.received * 1000) / elapsed)
    emit({ type: 'stats', fps })
    state.counter = { received: 0, at: now }
  }

  async function drawImage(payload) {
    try {
      reportRenderMode('canvas')
      const bitmap = await createImageBitmap(new Blob([payload], { type: 'image/png' }))
      resize(bitmap.width, bitmap.height)
      context.setTransform(state.renderScale, 0, 0, state.renderScale, 0, 0)
      context.drawImage(bitmap, 0, 0)
      bitmap.close()
    } catch {}
  }

  function handleVideo(payload) {
    const flags = payload[0]
    const pts = Number(new DataView(payload.buffer, payload.byteOffset + 1, 8).getBigUint64(0))
    const data = payload.subarray(9)
    if (data.length === 0) return
    state.counter.received += 1
    const now = Date.now()
    state.live.feedAt = now
    flushStats(now)
    if ((flags & 0x40) !== 0) {
      // 配置包用于构建 avcC；内容未变时保持解码器不变。
      state.video.lengthPrefixed = false
      const config = parseConfig(data)
      if (!config) return
      const fingerprint = fingerprintConfig(config, data)
      const changed = fingerprint !== state.video.configKey
      state.video.configKey = fingerprint
      const usable = state.video.decoder?.state === 'configured' && state.video.codec === config.codec
      if (changed || !usable) {
        closeDecoder()
        ensureDecoder(config.codec, config.description)
      }
      return
    }
    const isKey = (flags & 0x20) !== 0
    const isReset = (flags & 0x10) !== 0
    if (isKey) state.video.cropDirty = true
    const reusable = !state.video.fed && state.video.decoder?.state === 'configured' && state.video.codec === state.video.externalCodec
    if (isReset && isKey && state.video.externalCodec && state.video.externalDescription && !reusable) {
      ensureDecoder(state.video.externalCodec, state.video.externalDescription)
    } else if ((!state.video.decoder || state.video.decoder.state !== 'configured') && state.video.externalCodec && state.video.externalDescription) {
      ensureDecoder(state.video.externalCodec, state.video.externalDescription)
    }
    const decoder = state.video.decoder
    if (!decoder || decoder.state !== 'configured') {
      if (decoder?.state === 'closed') closeDecoder()
      return
    }
    // 队列过深时请求新关键帧，期间只接收关键帧。
    if (decoder.decodeQueueSize > BACKLOG_FRAMES && !state.video.key) {
      state.video.key = true
      requestKeyframe(true)
    }
    // 新建或刚重同步的解码器没有参考帧，只接受关键帧。
    if (state.video.key) {
      if (!isKey) return
      state.video.key = false
      state.live.keyRetries = 0
    }
    const chunkData = state.video.lengthPrefixed ? data : toAvcc(data)
    if (!chunkData) return
    try {
      state.video.fed = true
      decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: pts, data: chunkData }))
    } catch (failure) {
      // 解码器不可用时丢弃并重连。
      closeDecoder()
      const now = Date.now()
      if (now - state.live.restartAt > 1500) {
        state.live.restartAt = now
        emit({ type: 'note', message: `解码器异常，正在重建画面：${failure.message}` })
        restart()
      }
    }
  }

  /** iOS 48kHz 立体声 s16le 交错 PCM → 两条 f32 平面，交给 AudioWorklet。 */
  function pushPcm(data) {
    const audio = state.audio
    if (audio.available === false) return
    if (!audio.requested && !audio.failed && !audio.port) {
      audio.requested = true
      emit({ type: 'audio-start' })
    }
    if (audio.muted || !audio.port) return
    const frames = Math.floor(data.byteLength / 4)
    if (frames <= 0) return
    const view = new DataView(data.buffer, data.byteOffset, frames * 4)
    const left = new Float32Array(frames)
    const right = new Float32Array(frames)
    for (let i = 0; i < frames; i += 1) {
      left[i] = view.getInt16(i * 4, true) / 32768
      right[i] = view.getInt16(i * 4 + 2, true) / 32768
    }
    try {
      audio.port.postMessage({ type: 'pcm', left, right }, [left.buffer, right.buffer])
    } catch {}
  }

  function handleAudio(payload) {
    const flags = payload[0]
    const pts = Number(new DataView(payload.buffer, payload.byteOffset + 1, 8).getBigUint64(0))
    const data = payload.subarray(9)
    if (data.length === 0) return
    const audio = state.audio
    if ((flags & 0x01) !== 0) {
      // 宿主流里出现 PCM，说明本会话确实有音频（meta 可能还没到）。
      if (audio.available === null) audio.available = true
      // 直连音频在线时，宿主转发的同一路 PCM 会重复播放。
      if (audio.direct) return
      startDirectAudio()
      pushPcm(data)
      return
    }
    if ((flags & 0x40) !== 0) {
      // 保存 OpusHead 配置包。
      const head = new TextDecoder('latin1').decode(data.subarray(0, 8))
      audio.description = head.startsWith('OpusHead') ? data : null
      if (audio.description && !audio.requested && !audio.failed && !audio.port) {
        audio.requested = true
        emit({ type: 'audio-start' })
      }
      ensureAudioDecoder()
      return
    }
    if (audio.muted) return
    if (!audio.decoder) ensureAudioDecoder()
    if (!audio.decoder) return
    try {
      audio.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: pts, data }))
    } catch {}
  }

  // iOS sidecar 直连视频流：宿主事件循环同时承担 DSH 主对话的流式解析，
  // 视频经宿主中转会被成片推迟（fps 掉到 30-40）。Worker 直接订阅本机
  // sidecar 的 /stream.bin，音频与元数据仍走宿主流（音频有缓冲垫不受影响）。

  // 订阅前向 sidecar 的 /codec 读取当前朝向与屏幕尺寸：/codec 按请求时
  // 的设备状态生成，是重开后恢复朝向的唯一可靠来源。
  async function seedDirectState(parentSignal) {
    if (!state.directVideoUrl.endsWith('/stream.bin')) return
    const controller = new AbortController()
    const abort = () => controller.abort()
    parentSignal?.addEventListener?.('abort', abort)
    const timer = setTimeout(abort, 2000)
    try {
      const response = await fetch(`${state.directVideoUrl.slice(0, -'/stream.bin'.length)}/codec`, {
        cache: 'no-store',
        signal: controller.signal
      })
      if (!response.ok) return
      const info = await response.json()
      if (!info || typeof info !== 'object') return
      const rotation = Number(info.display?.rotation)
      if (Number.isFinite(rotation)) {
        state.rotation = ((rotation % 360) + 360) % 360
        state.streamRotation = true
      }
      if (info.display?.width > 0 && info.display?.height > 0) {
        state.screen = { width: info.display.width, height: info.display.height }
      }
    } catch {} finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener?.('abort', abort)
    }
  }

  async function pumpDirectVideo(controller, generation) {
    // PTS 跨重连保持单调递增，重连后订阅从 sidecar 缓存关键帧重新引导。
    let pts = 0
    let directFaulted = false
    while (generation === state.generation) {
      try {
        // 订阅前先补种当前朝向与屏幕尺寸（引擎重开后二者已被清零，
        // 宿主 meta 只有启动快照，流内朝向包只在变化时广播）。
        await seedDirectState(controller.signal)
        const response = await fetch(state.directVideoUrl, { signal: controller.signal, cache: 'no-store' })
        if (!response.ok || !response.body) throw new Error(`直连流失败（${response.status}）`)
        if (generation !== state.generation) return
        const reader = response.body.getReader()
        let buffer = new Uint8Array(0)
        // 首个数据块到达即视为直连已恢复：清掉之前的故障提示。
        let recovered = false
        // 新订阅先收缓存关键帧（type=0），广播循环按住增量帧等 PLI 触发的
        // 新鲜关键帧（type=2）；从它开始解码，避免吃到缺参考帧的增量。
        let bootstrapped = false
        let waitingForKey = true
        const head = new Uint8Array(9)
        const view = new DataView(head.buffer)
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (generation !== state.generation) return
          if (!value) continue
          state.live.byteAt = Date.now()
          state.live.failures = 0
          if (!recovered) {
            recovered = true
            if (state.video.directNote) {
              state.video.directNote = false
              emit({ type: 'note', message: '' })
            }
          }
          // fetch 已剥掉 HTTP chunked 编码，读到的是 [u32 大端长度][type][AU]
          // 连续流；u32 长度包含 type 字节，与宿主 LengthPrefixedParser 同语义。
          const merged = buffer.length ? concatBytes(buffer, value) : value
          let offset = 0
          while (merged.length - offset >= 4) {
            const size = (merged[offset] << 24) | (merged[offset + 1] << 16) | (merged[offset + 2] << 8) | merged[offset + 3]
            // 尺寸越界视为流损坏，丢弃缓冲等待新数据。
            if (size < 1 || size > 8 * 1024 * 1024) { offset = -1; break }
            if (merged.length - offset < 4 + size) break
            const packet = merged.subarray(offset + 4, offset + 4 + size)
            offset += 4 + size
            const type = packet[0]
            // type 3 是编码参数 JSON，type 4 是朝向变化 JSON，type 5 是设备静默/在线状态 JSON；
            // 仅 type 0/1/2 为视频帧，其余控制帧一律不送解码器。
            if (type === 3 || type === 4) {
              try {
                const info = JSON.parse(new TextDecoder().decode(packet.subarray(1)))
                const rotation = type === 4 ? info.rotation : info.display?.rotation
                if (Number.isFinite(rotation)) {
                  const degrees = ((rotation % 360) + 360) % 360
                  if (degrees !== state.rotation && state.live.decodeAt > 0) {
                    state.rotationHoldUntil = Date.now() + 220
                  }
                  state.rotation = degrees
                  state.streamRotation = true
                }
                if (type === 3 && info.display?.width > 0 && info.display?.height > 0) {
                  state.screen = { width: info.display.width, height: info.display.height }
                }
                if (type === 3 && info.codec && info.description) {
                  const binary = self.atob(info.description)
                  const desc = new Uint8Array(binary.length)
                  for (let i = 0; i < binary.length; i += 1) desc[i] = binary.charCodeAt(i)
                  state.video.lengthPrefixed = true
                  state.video.externalCodec = info.codec
                  state.video.externalDescription = desc
                  const fingerprint = `${info.codec}:${info.description}`
                  if (fingerprint !== state.video.configKey) {
                    state.video.configKey = fingerprint
                    ensureDecoder(info.codec, desc)
                  }
                }
              } catch {}
              continue
            }
            if (type !== 0 && type !== 1 && type !== 2) continue
            if (!bootstrapped) {
              if (type !== 2) continue
              bootstrapped = true
            }
            const isKey = type !== 1
            const wasWaiting = waitingForKey
            if (wasWaiting && !isKey) continue
            waitingForKey = false
            // 用真实单调到达时间作 PTS，贴合 DisplayService 的可变帧率节拍。
            const nowUs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000)
            pts = Math.max(pts + 1, nowUs)
            head[0] = (isKey ? 0x20 : 0) | (type === 2 || wasWaiting ? 0x10 : 0)
            view.setBigUint64(1, BigInt(pts))
            handleVideo(concatBytes(head, packet.subarray(1)))
          }
          buffer = offset > 0 ? merged.subarray(offset) : (offset === 0 ? merged : new Uint8Array(0))
        }
      } catch (failure) {
        if (failure?.name === 'AbortError') return
        // 断开过程里 sidecar 先被杀掉，这条连接会以 network error 失败；
        // 已经在停或换代时不算故障，不打扰用户。
        if (state.stopped || generation !== state.generation) return
        // 直连失败不再静默：面板提示一次原因（端口不通、CORS 等）。
        if (!directFaulted) {
          directFaulted = true
          state.video.directNote = true
          emit({ type: 'note', message: `视频直连失败：${failure?.message ?? '未知错误'}` })
        }
      }
      // 连接结束：sidecar 可能重启了流，稍等后重新订阅。
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  /**
   * 音频直连 sidecar：和视频同源同端口。宿主事件循环被主对话的流式解析占住时，
   * 经宿主中转的 PCM 会成串迟到，worklet 缓冲因此欠载或溢出（滋滋噗噗）。
   * 直连失败时交回宿主转发，行为和以前一致。
   */
  async function pumpDirectAudio(controller, generation) {
    if (!state.directVideoUrl.endsWith('/stream.bin')) return
    const url = `${state.directVideoUrl.slice(0, -'/stream.bin'.length)}/audio.bin`
    while (generation === state.generation) {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: 'no-store' })
        if (!response.ok || !response.body) throw new Error(`音频直连失败（${response.status}）`)
        if (generation !== state.generation) return
        // 端点接通即接管：设备静音时两边都没有数据，不会互相打架。
        state.audio.direct = true
        setAudioRelay(false)
        const reader = response.body.getReader()
        let buffer = new Uint8Array(0)
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (generation !== state.generation) return
          if (!value) continue
          // [u32 大端长度][s16le 交错 PCM]；这里的长度只算 PCM 字节。
          const merged = buffer.length ? concatBytes(buffer, value) : value
          let offset = 0
          while (merged.length - offset >= 4) {
            const size = (merged[offset] << 24) | (merged[offset + 1] << 16) | (merged[offset + 2] << 8) | merged[offset + 3]
            if (size < 1 || size > 1024 * 1024) { offset = -1; break }
            if (merged.length - offset < 4 + size) break
            pushPcm(merged.subarray(offset + 4, offset + 4 + size))
            offset += 4 + size
          }
          buffer = offset > 0 ? merged.subarray(offset) : (offset === 0 ? merged : new Uint8Array(0))
        }
      } catch (failure) {
        if (failure?.name === 'AbortError') return
        if (state.stopped || generation !== state.generation) return
      }
      // 掉线先交回宿主按需转发，稍后再试直连。
      state.audio.direct = false
      if (!state.stopped && generation === state.generation) setAudioRelay(true)
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  /** 安卓独立 Worker 直连帧流（/frames.bin）：音视频与分辨率元数据统一绕开 DSH 宿主事件循环。 */
  async function pumpDirectFrames(controller, generation) {
    let directFaulted = false
    while (generation === state.generation) {
      try {
        const response = await fetch(state.directVideoUrl, { signal: controller.signal, cache: 'no-store' })
        if (!response.ok || !response.body) throw new Error(`直连流失败（${response.status}）`)
        if (generation !== state.generation) return
        const reader = response.body.getReader()
        const parser = new FrameParser()
        let recovered = false
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (generation !== state.generation) return
          if (!value) continue
          state.live.byteAt = Date.now()
          state.live.failures = 0
          if (!recovered) {
            recovered = true
            if (state.video.directNote) {
              state.video.directNote = false
              emit({ type: 'note', message: '' })
            }
          }
          for (const item of parser.push(value)) {
            if (item.kind === KIND.META) {
              let payload = {}
              try { payload = JSON.parse(new TextDecoder().decode(item.payload)) } catch {}
              if (payload.screen?.width > 0 && payload.screen?.height > 0) state.screen = payload.screen
              continue
            }
            if (item.kind === KIND.VIDEO) handleVideo(item.payload)
            else if (item.kind === KIND.AUDIO) handleAudio(item.payload)
          }
        }
      } catch (failure) {
        if (failure?.name === 'AbortError') return
        if (state.stopped || generation !== state.generation) return
        if (!directFaulted) {
          directFaulted = true
          state.video.directNote = true
          emit({ type: 'note', message: `画面直连失败：${failure?.message ?? '未知错误'}` })
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  function concatBytes(left, right) {
    const out = new Uint8Array(left.length + right.length)
    out.set(left)
    out.set(right, left.length)
    return out
  }

  function abortError() {
    const failure = new Error('Aborted')
    failure.name = 'AbortError'
    return failure
  }

  /** 关闭当前由主线程代开的宿主流。 */
  function closeHostStream(targetId) {
    const entry = state.hostStream
    if (!entry) return
    if (targetId !== undefined && entry.id !== targetId) return
    state.hostStream = null
    if (entry.closed) return
    entry.closed = true
    entry.cleanup?.()
    if (!entry.opened) {
      entry.reject(abortError())
    } else if (entry.controller) {
      try { entry.controller.close() } catch {}
    }
    emit({ type: 'host-stream-close', id: entry.id })
  }

  /** 打开宿主流：普通协议直连 fetch，自定义协议下的 Worker 委托主线程代开并按块转发。 */
  function openHostStream(url, signal) {
    if (!state.hostProxy) return fetch(url, { signal, cache: 'no-store' })
    if (signal?.aborted) return Promise.reject(abortError())
    closeHostStream()
    const id = ++state.hostStreamSeq
    return new Promise((resolve, reject) => {
      const entry = {
        id,
        resolve,
        reject,
        controller: null,
        opened: false,
        closed: false,
        cleanup: null
      }
      const onAbort = () => closeHostStream(id)
      signal?.addEventListener?.('abort', onAbort, { once: true })
      entry.cleanup = () => signal?.removeEventListener?.('abort', onAbort)
      state.hostStream = entry
      emit({ type: 'host-stream-open', id, url })
    })
  }

  async function pump(controller, generation) {
    const parser = new FrameParser()
    state.counter = { received: 0, at: Date.now() }
    // 建流阶段设置超时。
    const handshake = setTimeout(() => controller.abort(), 10000)
    try {
      const response = await openHostStream(state.streamUrl, controller.signal)
      clearTimeout(handshake)
      if (!response.ok || !response.body) throw new Error(`流连接失败（${response.status}）`)
      if (generation !== state.generation) return
      if (state.directVideoUrl) {
        const directPump = state.directVideoUrl.endsWith('/frames.bin')
          ? pumpDirectFrames(controller, generation)
          : pumpDirectVideo(controller, generation)
        directPump.catch(() => {})
      }
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        if (generation !== state.generation) return
        state.live.byteAt = Date.now()
        state.live.failures = 0
        for (const frame of parser.push(value)) {
          if (frame.kind === KIND.META) {
            let payload = {}
            try { payload = JSON.parse(new TextDecoder().decode(frame.payload)) } catch {}
            applyMeta(payload)
            continue
          }
          if (frame.kind === KIND.IMAGE) {
            await drawImage(frame.payload)
            continue
          }
          if (frame.kind === KIND.VIDEO) handleVideo(frame.payload)
          else if (frame.kind === KIND.AUDIO) handleAudio(frame.payload)
        }
        flushStats()
      }
    } catch (failure) {
      // 主动停止不计入失败次数。
      if (!state.stopped && generation === state.generation) {
        state.live.failures += 1
        if (failure.name !== 'AbortError') emit({ type: 'error', message: failure.message })
      }
    } finally {
      clearTimeout(handshake)
      // 连接中断时自动重连，连续失败达上限后停止。
      if (!state.stopped && generation === state.generation && state.live.failures < 8) {
        setTimeout(() => {
          if (!state.stopped && generation === state.generation) restart()
        }, 800)
      } else if (state.live.failures >= 8) {
        emit({ type: 'error', message: '画面连续中断，请点「重建画面」或重新连接' })
      }
    }
  }

  /** 看门狗：独立于读流循环检查链路状态。 */
  function tick() {
    if (state.stopped || !state.pageVisible || Date.now() < state.resumeUntil) return
    const live = state.live
    const now = Date.now()

    // 1) 8 秒收不到任何字节（含心跳）。
    if (live.byteAt > 0 && now - live.byteAt > 8000) {
      restartThrottled()
      return
    }
    if (live.byteAt === 0) return
    // 直连流存活期间定期上报统计，避免宿主事件循环繁忙时主线程看门狗误判失联。
    flushStats(now)

    // 2) 有帧送入解码器却长时间无输出。
    const feeding = live.feedAt > live.decodeAt
    if (!state.video.key && feeding && now - live.feedAt < 2000 && now - live.decodeAt > 2000) {
      closeDecoder()
      requestKeyframe(true)
      return
    }

    // 3) 关键帧超时：再请求两次，仍无关键帧则重连整条流。
    if (state.video.key && now - live.keyAt > 1500) {
      live.keyRetries += 1
      if (live.keyRetries > 2) {
        live.keyRetries = 0
        restartThrottled()
      } else {
        requestKeyframe(true)
      }
    }
  }

  // 两秒内不重复重连。
  function restartThrottled() {
    const now = Date.now()
    if (now - state.live.restartAt < 2000) return
    state.live.restartAt = now
    restart()
  }

  function restart() {
    state.controller?.abort()
    closeDecoder()
    resetAudio()
    state.audio.direct = false
    state.audio.directGeneration = -1
    state.stopped = false
    state.generation += 1
    const generation = state.generation
    const controller = new AbortController()
    state.controller = controller
    // 重连不重置节流窗口。
    state.live = {
      ...emptyLive(),
      restartAt: state.live.restartAt
    }
    pump(controller, generation).catch(() => {})
  }

  function open(message) {
    clearCanvas()
    state.streamUrl = message.streamUrl
    state.controlUrl = message.controlUrl ?? ''
    state.directVideoUrl = message.directVideoUrl || ''
    state.hostProxy = Boolean(message.hostProxy)
    // 新会话重新协商音频：上一次会话的失败/请求状态不能残留，
    // 否则本次会话永远不会重建音频解码器。
    state.audio.failed = false
    state.audio.requested = false
    state.audio.description = null
    state.audio.available = null
    state.audio.relay = false
    state.audio.directGeneration = -1
    state.audio.target = TARGET_MIN
    state.audio.floor = TARGET_MIN
    state.audio.lastUnderrun = 0
    state.audio.lastDecay = 0
    state.wireless = false
    state.streamRotation = false
    state.rotationHoldUntil = 0
    state.video.directNote = false
    state.video.renderMode = ''
    state.sizeReported = { width: 0, height: 0 }
    state.geometry = null
    if (!state.watchdog) state.watchdog = setInterval(tick, 1000)
    if (!state.decay) {
      // 稳定一段时间无欠载后，把目标缓冲缓慢降回安全下限。
      state.decay = setInterval(() => {
        const audio = state.audio
        const { min, decayMs } = audioBounds()
        const floor = Math.max(min, audio.floor)
        if (audio.target <= floor) return
        const now = Date.now()
        if (now - audio.lastUnderrun < decayMs || now - audio.lastDecay < decayMs) return
        audio.lastDecay = now
        audio.target = Math.max(floor, audio.target - 20)
        audio.port?.postMessage({ type: 'target', ms: audio.target })
      }, 5000)
    }
    restart()
  }

  function close() {
    state.stopped = true
    state.generation += 1
    if (state.video.present) {
      clearInterval(state.video.present)
      state.video.present = null
    }
    state.controller?.abort()
    state.controller = null
    closeHostStream()
    clearInterval(state.watchdog)
    state.watchdog = null
    clearInterval(state.decay)
    state.decay = null
    closeDecoder()
    resetAudio()
    state.audio.failed = false
    state.audio.requested = false
    state.audio.description = null
    state.audio.direct = false
    state.audio.relay = false
    state.audio.target = TARGET_MIN
    state.audio.floor = TARGET_MIN
    state.audio.lastUnderrun = 0
    state.audio.lastDecay = 0
    state.live = emptyLive()
    state.platform = null
    state.wireless = false
    state.rotation = 0
    state.rotationHoldUntil = 0
    state.streamRotation = false
    state.video.directNote = false
    state.video.renderMode = ''
    state.sizeReported = { width: 0, height: 0 }
    state.screen = null
    state.geometry = null
  }

  return {
    handle(message) {
      switch (message?.type) {
        case 'video-writable':
          attachVideoWritable(message.writable)
          break
        case 'open':
          open(message)
          break
        case 'close':
          close()
          break
        case 'reset':
          if (message.directVideoUrl !== undefined) state.directVideoUrl = message.directVideoUrl || ''
          if (!state.stopped) restart()
          break
        case 'audio-reset':
          resetAudio()
          break
        case 'mute':
          state.audio.muted = Boolean(message.muted)
          // 无论静音还是恢复都清空积压：静音后立刻安静，恢复时不播旧样本。
          resetAudio()
          break
        case 'audio-port':
          attachAudioPort(message.port)
          break
        case 'audio-denied':
          state.audio.failed = true
          break
        case 'host-stream-open-ok': {
          const entry = state.hostStream
          if (!entry || entry.id !== message.id || entry.closed || entry.opened) break
          const body = new ReadableStream({
            start(streamController) {
              entry.controller = streamController
            },
            cancel() {
              closeHostStream(entry.id)
            }
          })
          entry.opened = true
          entry.resolve({ ok: true, status: message.status ?? 200, body })
          break
        }
        case 'host-stream-chunk': {
          const entry = state.hostStream
          if (!entry || entry.id !== message.id || entry.closed || !entry.controller) break
          const chunk = message.chunk instanceof Uint8Array
            ? message.chunk
            : new Uint8Array(message.chunk)
          try { entry.controller.enqueue(chunk) } catch {}
          break
        }
        case 'host-stream-end': {
          const entry = state.hostStream
          if (!entry || entry.id !== message.id || entry.closed) break
          state.hostStream = null
          entry.closed = true
          entry.cleanup?.()
          if (entry.controller) {
            try { entry.controller.close() } catch {}
          }
          break
        }
        case 'host-stream-error': {
          const entry = state.hostStream
          if (!entry || entry.id !== message.id || entry.closed) break
          state.hostStream = null
          entry.closed = true
          entry.cleanup?.()
          if (!entry.opened) {
            if (Number.isFinite(message.status) && message.status > 0) {
              entry.resolve({ ok: false, status: message.status, body: null })
            } else {
              entry.reject(new Error(message.message || '流连接失败'))
            }
          } else if (entry.controller) {
            try { entry.controller.error(new Error(message.message || '流连接中断')) } catch {}
          }
          break
        }
        case 'viewport': {
          const vp = state.viewport
          const width = Number(message.width) || 0
          const height = Number(message.height) || 0
          const dpr = Number(message.dpr) || 1
          if (vp.width === width && vp.height === height && vp.dpr === dpr) break
          state.viewport = { width, height, dpr }
          // 显示尺寸变化后按新上限重算 backing，下一帧生效。
          if (state.geometry) resize(state.geometry.width, state.geometry.height)
          break
        }
        case 'page': {
          const visible = message.visible !== false
          if (!visible) {
            // 遮挡期间多囤一点音频，切回来时用缓冲盖住设备/音频线程恢复的空档。
            const { max } = audioBounds()
            state.audio.target = max
            state.audio.port?.postMessage({ type: 'target', ms: max })
          }
          if (visible && !state.pageVisible) {
            // 回到前台时解码器可能刚恢复输出，别把这段空档当成链路停滞。
            state.live.byteAt = state.live.feedAt = state.live.decodeAt = Date.now()
            state.resumeUntil = Date.now() + 2000
            // 丢掉遮挡期间积压的旧帧，直接把最新一帧画上去。
            const pending = state.video.pending
            while (pending.length > 1) {
              try { pending.shift().close() } catch {}
            }
            presentFrame()
            dropTrackQueue(1)
            state.video.trackWriteAt = 0
            pumpTrackFrame()
          }
          state.pageVisible = visible
          break
        }
        default:
          break
      }
    }
  }
}

    // 控件样式表：尺寸与颜色取自 DSH 主题变量。
    const STYLE_ID = 'dsh-phone-mirror-css'
    const CSS = `
.dpm-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  height: calc(100% - 16px);
  min-height: 0;
  margin: 8px;
  padding: 10px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.2));
  border-radius: var(--dsw-radius-lg, 16px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: var(--dsw-alias-bg-layer-1, transparent);
  font-family: var(--dsw-font-family, inherit);
  font-size: var(--dsw-font-xxs-12-font-size, 12px);
  line-height: var(--dsw-font-xxs-12-line-height, 18px);
  color: var(--dsw-alias-label-primary, inherit);
}
.dpm-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dpm-header {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.18));
  border-radius: var(--dsw-radius-md, 12px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: var(--dsw-alias-markdown-code-block, rgba(127,127,127,0.04));
}
.dpm-subbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  padding-top: 6px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.14));
}
.dpm-seg {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: 2px;
  height: 30px;
  padding: 2px;
  box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.2));
  border-radius: var(--dsw-radius-sm, 8px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.08));
}
.dpm-seg__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 100%;
  padding: 0 9px;
  border: 0;
  border-radius: calc(var(--dsw-radius-sm, 8px) - 2px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: transparent;
  color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.9));
  font-family: inherit;
  font-size: var(--dsw-font-xxs-12-font-size, 12px);
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  transition: background-color .14s ease, color .14s ease, box-shadow .14s ease;
}
.dpm-seg__btn:hover:not(:disabled):not(.dpm-seg__btn--active) {
  color: var(--dsw-alias-label-primary, inherit);
}
.dpm-seg__btn--active {
  background: var(--dsw-alias-button-elevated-fill, #fff);
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: var(--dsw-shadow-lv1, 0 1px 3px rgba(0,0,0,0.1));
}
.dpm-seg__btn:disabled {
  opacity: .55;
  cursor: not-allowed;
}
.dpm-btn {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  min-width: 0;
  padding: 0 11px;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.24));
  border-radius: var(--dsw-radius-sm, 8px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: var(--dsw-font-xxs-12-font-size, 12px);
  font-weight: 500;
  line-height: var(--dsw-font-xxs-12-line-height, 18px);
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color .14s ease, border-color .14s ease, color .14s ease, transform .08s ease;
}
.dpm-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1));
  border-color: var(--dsw-alias-border-l4, rgba(127,127,127,0.34));
}
.dpm-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active, rgba(127,127,127,0.16));
}
.dpm-btn:disabled {
  opacity: .42;
  cursor: not-allowed;
}
.dpm-btn:focus-visible,
.dpm-seg__btn:focus-visible,
.dpm-field:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #4a6cf7);
  outline-offset: 1px;
}
.dpm-btn--primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, #4a6cf7);
  color: var(--dsw-alias-label-primary-foreground, #fff);
  box-shadow: var(--dsw-shadow-lv1, 0 1px 2px rgba(0, 0, 0, 0.1));
}
.dpm-btn--primary:hover:not(:disabled) {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-hover, #3d5ce0);
}
.dpm-btn--disconnect {
  border-color: rgba(224, 100, 92, 0.34);
  background: rgba(224, 100, 92, 0.08);
  color: var(--dsw-alias-state-error-primary, #e0645c);
}
.dpm-btn--disconnect:hover:not(:disabled) {
  border-color: rgba(224, 100, 92, 0.5);
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(224, 100, 92, 0.15));
}
.dpm-btn--compact {
  height: 26px;
  padding: 0 8px;
  font-size: var(--dsw-font-xxxs-11-font-size, 11px);
}
.dpm-btn--icon {
  width: 30px;
  padding: 0;
  flex: none;
}
.dpm-btn--icon.dpm-btn--compact {
  width: 26px;
}
.dpm-btn--active {
  border-color: var(--dsw-alias-button-ghost-active-border, rgba(74, 108, 247, 0.36));
  background: var(--dsw-alias-button-ghost-active-fill, rgba(74, 108, 247, 0.1));
  color: var(--dsw-alias-label-primary, inherit);
}
.dpm-btn--active:hover:not(:disabled) {
  background: var(--dsw-alias-button-ghost-active-hover, rgba(74, 108, 247, 0.16));
}
.dpm-field {
  box-sizing: border-box;
  height: 30px;
  min-width: 0;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.26));
  border-radius: var(--dsw-radius-sm, 8px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background-color: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: var(--dsw-font-xxs-12-font-size, 12px);
  line-height: var(--dsw-font-xxs-12-line-height, 18px);
  outline: none;
  transition: border-color .14s ease, background-color .14s ease;
}
.dpm-field:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l4, rgba(127,127,127,0.4));
}
.dpm-field:focus {
  border-color: var(--dsw-alias-state-business-primary, #4a6cf7);
}
.dpm-field:disabled {
  opacity: .52;
  cursor: default;
}
.dpm-field--compact {
  height: 26px;
  padding-left: 8px;
  font-size: var(--dsw-font-xxxs-11-font-size, 11px);
}
.dpm-select {
  appearance: none;
  padding-right: 24px;
  cursor: pointer;
  background-image:
    linear-gradient(45deg, transparent 50%, var(--dsw-alias-label-secondary, #8a8f98) 50%),
    linear-gradient(135deg, var(--dsw-alias-label-secondary, #8a8f98) 50%, transparent 50%);
  background-position: calc(100% - 13px) calc(50% + 0.5px), calc(100% - 9px) calc(50% + 0.5px);
  background-size: 4px 4px, 4px 4px;
  background-repeat: no-repeat;
}
.dpm-status {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
}
.dpm-status__dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--dsw-alias-label-quaternary, rgba(127,127,127,0.45));
  transition: background-color .2s ease, box-shadow .2s ease;
}
.dpm-status__dot--live {
  background: var(--dsw-alias-state-success-primary, #18a974);
  box-shadow: 0 0 0 3px rgba(24, 169, 116, 0.16);
}
.dpm-status__dot--busy {
  background: var(--dsw-alias-state-warn-primary, #e5933a);
  box-shadow: 0 0 0 3px rgba(229, 147, 58, 0.18);
  animation: dpm-pulse 1.4s ease-in-out infinite;
}
@keyframes dpm-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
.dpm-caption {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.92));
  font-size: var(--dsw-font-xxxs-11-font-size, 11px);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dpm-caption--live {
  color: var(--dsw-alias-label-primary, inherit);
  font-weight: 500;
}
.dpm-caption__meta {
  color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.88));
  font-weight: 400;
}
.dpm-stream-ctrls {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.dpm-audio-ctrl {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding-right: 7px;
  gap: 4px;
  border: 0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.24));
  border-radius: var(--dsw-radius-sm, 8px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  transition: background-color .14s ease, border-color .14s ease;
}
.dpm-audio-ctrl:hover:not(.dpm-audio-ctrl--disabled) {
  border-color: var(--dsw-alias-border-l4, rgba(127,127,127,0.34));
}
.dpm-audio-ctrl--disabled {
  opacity: .42;
}
.dpm-audio-ctrl .dpm-btn--audio {
  width: 24px;
  height: 24px;
  border: none;
  background: transparent;
}
.dpm-audio-ctrl .dpm-btn--audio:hover:not(:disabled) {
  border: none;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1));
}
.dpm-volume {
  -webkit-appearance: none;
  appearance: none;
  width: 56px;
  height: 3px;
  margin: 0;
  padding: 0;
  border-radius: 999px;
  background: linear-gradient(
    to right,
    var(--dsw-alias-label-secondary, rgba(127,127,127,0.75)) 0%,
    var(--dsw-alias-label-secondary, rgba(127,127,127,0.75)) var(--dpm-vol, 100%),
    var(--dsw-alias-border-l3, rgba(127,127,127,0.24)) var(--dpm-vol, 100%),
    var(--dsw-alias-border-l3, rgba(127,127,127,0.24)) 100%
  );
  outline: none;
  cursor: pointer;
}
.dpm-volume::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 10px;
  height: 10px;
  border: none;
  border-radius: 999px;
  background: var(--dsw-alias-label-primary, #555);
  transition: transform .1s ease;
}
.dpm-volume:hover:not(:disabled)::-webkit-slider-thumb {
  transform: scale(1.15);
}
.dpm-volume::-moz-range-thumb {
  width: 10px;
  height: 10px;
  border: none;
  border-radius: 999px;
  background: var(--dsw-alias-label-primary, #555);
}
.dpm-volume:disabled {
  cursor: not-allowed;
}
.dpm-stage {
  position: relative;
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  min-height: 180px;
  overflow: hidden;
  border: 0.5px solid rgba(255, 255, 255, 0.08);
  border-radius: var(--dsw-radius-lg, 16px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background:
    radial-gradient(circle at 50% 42%, rgba(74, 108, 247, 0.12), transparent 68%),
    radial-gradient(circle at 50% 50%, #141720 0%, #08090d 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), inset 0 0 24px rgba(0, 0, 0, 0.45);
  user-select: none;
  touch-action: none;
  outline: none;
}
.dpm-stage--running {
  background: #050608;
  box-shadow: none;
  corner-shape: round;
  border-radius: var(--dsw-radius-sm, 8px);
  contain: layout paint style;
  isolation: isolate;
}
.dpm-stage--fullscreen {
  position: fixed;
  inset: 0;
  z-index: 60;
  border: 0;
  border-radius: 0;
  corner-shape: round;
  box-shadow: none;
  background: #000;
  contain: layout paint style;
  isolation: isolate;
}
.dpm-exit {
  position: absolute;
  top: 14px;
  right: 14px;
  z-index: 3;
  height: 32px;
  padding: 0 12px;
  background: rgba(15, 17, 23, 0.68);
  backdrop-filter: blur(10px);
  border-color: rgba(255, 255, 255, 0.22);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  color: #fff;
}
.dpm-exit:hover:not(:disabled) {
  background: rgba(26, 29, 38, 0.84);
  border-color: rgba(255, 255, 255, 0.36);
}
.dpm-hint {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  text-align: center;
}
.dpm-empty-device {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  width: 100%;
  max-width: 224px;
  padding: 22px 18px 20px;
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 26px;
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.05) 0%, rgba(255, 255, 255, 0.015) 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.08),
    0 16px 36px -12px rgba(0, 0, 0, 0.55);
}
.dpm-empty-device__notch {
  width: 34px;
  height: 4px;
  margin-bottom: 2px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.16);
}
.dpm-empty-device__badge {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 12px;
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: rgba(74, 108, 247, 0.14);
  border: 0.5px solid rgba(74, 108, 247, 0.32);
  color: #7d9bff;
}
.dpm-empty-device__badge--ready {
  background: rgba(24, 169, 116, 0.15);
  border-color: rgba(24, 169, 116, 0.36);
  color: #3dd69d;
}
.dpm-empty-device__badge--warn {
  background: rgba(229, 147, 58, 0.15);
  border-color: rgba(229, 147, 58, 0.36);
  color: #f4ae5c;
}
.dpm-empty-device__text {
  color: rgba(235, 238, 245, 0.82);
  font-size: var(--dsw-font-xxs-12-font-size, 12px);
  line-height: 1.6;
}
.dpm-empty-device__bar {
  width: 46px;
  height: 3px;
  margin-top: 2px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
}
.dpm-dock {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.18));
  border-radius: var(--dsw-radius-md, 12px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: var(--dsw-alias-markdown-code-block, rgba(127,127,127,0.04));
}
.dpm-nav-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dpm-nav-bar .dpm-btn {
  flex: 1 1 0;
  height: 30px;
  padding: 0 8px;
}
.dpm-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.dpm-tools__group {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  gap: 4px;
}
.dpm-tools__group--volume {
  flex: 0 0 auto;
  gap: 0;
}
.dpm-tools__group--volume .dpm-btn {
  padding: 0 8px;
}
.dpm-tools__group--volume .dpm-btn:first-child {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
.dpm-tools__group--volume .dpm-btn:last-child {
  margin-left: -0.5px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
.dpm-tools .dpm-btn {
  flex: 1 1 0;
  height: 28px;
  padding: 0 6px;
  font-size: var(--dsw-font-xxxs-11-font-size, 11px);
  gap: 3px;
}
.dpm-tools__sep {
  flex: none;
  width: 1px;
  height: 14px;
  margin: 0 2px;
  background: var(--dsw-alias-border-l2, rgba(127,127,127,0.22));
}
.dpm-wire {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-top: 6px;
  border-top: 0.5px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.14));
}
.dpm-wire .dpm-btn {
  flex: 1 1 0;
  height: 28px;
  padding: 0 8px;
  font-size: var(--dsw-font-xxxs-11-font-size, 11px);
}
.dpm-pair {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.22));
  border-radius: var(--dsw-radius-sm, 8px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.03));
}
.dpm-banner {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  corner-shape: var(--dsw-corner-shape, superellipse(1.5));
  font-size: var(--dsw-font-xxxs-11-font-size, 11px);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.dpm-error {
  border: 0.5px solid rgba(224, 100, 92, 0.3);
  background: rgba(224, 100, 92, 0.08);
  color: var(--dsw-alias-state-error-primary, #e0645c);
}
.dpm-warn {
  border: 0.5px solid rgba(201, 128, 58, 0.3);
  background: rgba(201, 128, 58, 0.08);
  color: var(--dsw-alias-state-warn-label, #c9803a);
}
.dpm-note {
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.2));
  background: var(--dsw-alias-fill-l1, rgba(127,127,127,0.06));
  color: var(--dsw-alias-label-secondary, rgba(127,127,127,0.95));
}
`

    function mountStyles() {
      try {
        if (typeof document === 'undefined') return () => {}
        document.getElementById(STYLE_ID)?.remove()
        const style = document.createElement('style')
        style.id = STYLE_ID
        style.textContent = CSS
        document.head?.appendChild(style)
        return () => {
          style.remove()
        }
      } catch {
        return () => {}
      }
    }

    function SpeakerIcon({ muted = false }) {
      const shape = (d, key) => h('path', {
        key,
        d,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.25,
        strokeLinecap: 'round',
        strokeLinejoin: 'round'
      })
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        focusable: false,
        style: { display: 'block', flex: 'none' }
      }, [
        shape('M3 6.25h2.1L7.6 4.1v7.8L5.1 9.75H3z', 'body'),
        muted
          ? shape('M10.5 6.3l3.2 3.4M13.7 6.3l-3.2 3.4', 'mute')
          : shape('M9.6 5.9a3.1 3.1 0 0 1 0 4.2M11.3 4.2a5.6 5.6 0 0 1 0 7.6', 'wave')
      ])
    }

    const ICON_PATHS = {
      back: ['M10 3.5L5.5 8l4.5 4.5'],
      home: ['M3.5 7.2L8 3.5l4.5 3.7v4.6a.7.7 0 0 1-.7.7H4.2a.7.7 0 0 1-.7-.7z'],
      tasks: ['M3.5 5.2h6.8v6.8H3.5z', 'M6 3.5h6.5V10'],
      'vol-down': ['M4.5 8h7'],
      'vol-up': ['M4.5 8h7', 'M8 4.5v7'],
      power: ['M8 2.8v4.8', 'M5.2 4.5a4.5 4.5 0 1 0 5.6 0'],
      rotate: ['M12.5 5.5A4.8 4.8 0 0 0 4 4.8L3.2 5.6', 'M3.2 3.2v2.4h2.4', 'M3.5 10.5A4.8 4.8 0 0 0 12 11.2l.8-.8', 'M12.8 12.8v-2.4h-2.4'],
      notifications: ['M8 3.2a3.2 3.2 0 0 1 3.2 3.2v2.4l1.1 1.4H3.7l1.1-1.4V6.4A3.2 3.2 0 0 1 8 3.2z', 'M6.8 12.2a1.3 1.3 0 0 0 2.4 0'],
      control: ['M3.5 5.5h9', 'M3.5 10.5h9', 'M6.2 4v3', 'M9.8 9v3'],
      fullscreen: ['M3.2 6V3.2H6', 'M10 3.2h2.8V6', 'M12.8 10v2.8H10', 'M6 12.8H3.2V10'],
      'exit-fullscreen': ['M6 3.2V6H3.2', 'M10 3.2V6h2.8', 'M12.8 10H10v2.8', 'M3.2 10H6v2.8'],
      rebuild: ['M12.8 8a4.8 4.8 0 1 1-1.3-3.3L12.8 6', 'M12.8 3.4V6h-2.6'],
      wifi: ['M2.8 6.4a7.5 7.5 0 0 1 10.4 0', 'M4.8 8.7a4.6 4.6 0 0 1 6.4 0', 'M6.9 11a1.6 1.6 0 0 1 2.2 0'],
      pair: ['M6.5 9.5l3-3', 'M5.4 7.2L4.2 8.4a2.3 2.3 0 0 0 3.2 3.2l1.2-1.2', 'M10.6 8.8l1.2-1.2a2.3 2.3 0 0 0-3.2-3.2L7.4 5.6'],
      unlink: ['M3.2 3.2l9.6 9.6', 'M5.2 8.6a4.6 4.6 0 0 1 1.4-1', 'M9.8 6a7.5 7.5 0 0 1 3.4 1.6'],
      phone: ['M5.2 2.5h5.6a1.2 1.2 0 0 1 1.2 1.2v8.6a1.2 1.2 0 0 1-1.2 1.2H5.2A1.2 1.2 0 0 1 4 12.3V3.7a1.2 1.2 0 0 1 1.2-1.2z', 'M7 11.4h2']
    }

    function ToolIcon({ name, size = 13 }) {
      const paths = ICON_PATHS[name]
      if (!paths) return null
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        focusable: false,
        style: { display: 'block', flex: 'none' }
      }, paths.map((d, index) => h('path', {
        key: index,
        d,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round'
      })))
    }

    const iconForTool = (label, message) => {
      if (message.kind === 'back') return 'back'
      if (message.kind === 'home' || message.keycode === 3) return 'home'
      if (message.kind === 'app-switcher' || message.keycode === 187) return 'tasks'
      if (message.kind === 'volume-down' || message.keycode === 25) return 'vol-down'
      if (message.kind === 'volume-up' || message.keycode === 24) return 'vol-up'
      if (message.kind === 'power') return 'power'
      if (message.kind === 'rotate') return 'rotate'
      if (message.kind === 'notifications') return 'notifications'
      if (message.kind === 'control-center') return 'control'
      if (message.kind === 'fullscreen') return 'fullscreen'
      return null
    }

    // 工具按钮按功能分组，组间用竖线分隔。
    const TOOL_GROUPS = [
      {
        id: 'nav',
        items: [
          ['返回', { kind: 'back' }],
          ['Home', { kind: 'key', keycode: 3 }],
          ['任务', { kind: 'key', keycode: 187 }]
        ]
      },
      {
        id: 'volume',
        items: [
          ['音量-', { kind: 'key', keycode: 25 }],
          ['音量+', { kind: 'key', keycode: 24 }]
        ]
      },
      {
        id: 'system',
        items: [
          ['电源', { kind: 'power' }],
          ['旋转', { kind: 'rotate' }],
          ['通知', { kind: 'notifications' }]
        ]
      },
      { id: 'view', items: [['全屏', { kind: 'fullscreen' }]] }
    ]

    // iOS 的工具栏：动作名称与安卓完全分开，不借用安卓键码。
    // iOS 没有全局返回键。
    const IOS_TOOL_GROUPS = [
      {
        id: 'nav',
        items: [
          ['Home', { kind: 'home' }],
          ['任务', { kind: 'app-switcher' }]
        ]
      },
      {
        id: 'volume',
        items: [
          ['音量-', { kind: 'volume-down' }],
          ['音量+', { kind: 'volume-up' }]
        ]
      },
      {
        id: 'system',
        items: [
          ['电源', { kind: 'power' }],
          ['旋转', { kind: 'rotate' }],
          ['通知', { kind: 'notifications' }],
          ['控制', { kind: 'control-center' }]
        ]
      },
      { id: 'view', items: [['全屏', { kind: 'fullscreen' }]] }
    ]

    const toolGroupsFor = (platform) => (platform === 'ios' ? IOS_TOOL_GROUPS : TOOL_GROUPS)

    function PhonePanel({ useTabInfo }) {
      const { tab } = useTabInfo()
      const { id: tabId, visible } = tab
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState('')
      const [controlError, setControlError] = useState('')
      const [error, setError] = useState('')
      const [platform, setPlatform] = useState(preferredPlatform)
      const [serial, setSerial] = useState(preferredSerialByPlatform[preferredPlatform] ?? '')
      const [meta, setMeta] = useState({ state: 'idle', platform: null, deviceName: '', screen: null, mode: null })
      const [stats, setStats] = useState({ fps: 0 })
      const VOLUME_KEY = 'dsh-phone-mirror:volume'
      const [volume, setVolume] = useState(() => {
        try {
          const saved = Number(window.localStorage?.getItem(VOLUME_KEY))
          if (Number.isFinite(saved)) return Math.max(0, Math.min(100, Math.round(saved)))
        } catch {}
        return 100
      })
      const [audioOn, setAudioOn] = useState(() => volume > 0)
      const audioOnRef = useRef(audioOn)
      audioOnRef.current = audioOn
      const volumeRef = useRef(volume / 100)
      volumeRef.current = volume / 100
      const lastVolumeRef = useRef(volume > 0 ? volume : 100)
      const [audioRebuilding, setAudioRebuilding] = useState(false)
      const [quality, setQuality] = useState(1600)
      const [fullscreen, setFullscreen] = useState(false)
      // 宿主是否正在自动重开无线会话。
      const [autoConnecting, setAutoConnecting] = useState(false)
      // 配对面板：默认隐藏，点击「配对」展开。
      const [pairing, setPairing] = useState(false)
      const [pairAddress, setPairAddress] = useState('')
      const [pairCode, setPairCode] = useState('')
      const [pairNote, setPairNote] = useState('')
      const [pairConnect, setPairConnect] = useState('')
      const [notice, setNotice] = useState('')
      const [iosAddressOpen, setIosAddressOpen] = useState(false)
      const [iosAddress, setIosAddress] = useState('')

      const canvasRef = useRef(null)
      const boxRef = useRef(null)
      const typingRef = useRef(null)
      // 输入法组字中。
      const composingRef = useRef(false)
      // iOS：最后动过画面即接管键盘，点别处则还给 DSH。
      const armedRef = useRef(false)
      // 输入浮层：显示正在输入的拼音。
      const [preedit, setPreedit] = useState('')
      // 观察面板尺寸：画布按显示尺寸封顶，避免全分辨率提交合成。
      const viewportObserverRef = useRef(null)
      // 直连端口（iOS sidecar 或安卓独立 Worker）：引擎用它直连音视频流，绕开宿主事件循环。
      const videoPortRef = useRef(0)
      const directVideoUrl = (targetPlatform = platformRef.current, port = videoPortRef.current) => {
        if (!(port > 0)) return ''
        return targetPlatform === 'ios'
          ? `http://127.0.0.1:${port}/stream.bin`
          : `http://127.0.0.1:${port}/frames.bin`
      }
      // 引擎优先运行在 Worker，不可用时退回主线程。
      const engineRef = useRef(null)
      // 自定义协议下由主线程代开的宿主流（id -> AbortController）。
      const hostStreamsRef = useRef(new Map())
      // 画布代次：Worker 异常时重建 canvas 元素。
      const [epoch, setEpoch] = useState(0)
      // 首帧到达前不显示画布：默认黑底的 300×150 画布会闪一下再被首帧盖掉。
      const [canvasReady, setCanvasReady] = useState(false)
      // 媒体管线模式：解码帧走 video 轨道，画布不再参与页面合成。
      const [videoMode, setVideoMode] = useState(false)
      const [renderMode, setRenderMode] = useState('')
      const videoRef = useRef(null)
      // note 提示的自动消隐定时器。
      const noteTimerRef = useRef(0)
      const sizeRef = useRef({ width: 1080, height: 1920 })
      const geometryRef = useRef(null)
      const iosToolPending = useRef(false)
      const [iosToolBusy, setIosToolBusy] = useState(false)
      const pointerRef = useRef({ down: false, x: 0, y: 0, lastMove: 0 })
      // 音频出口状态；AudioContext 与 GainNode 在主线程创建（仅调节电脑播放音量，不改手机音量）。
      const audioRef = useRef({ context: null, node: null, gain: null, failed: false, starting: false, attached: false })
      // 引擎最后一次上报的时间。
      const aliveRef = useRef(0)
      const attachedRef = useRef(false)
      const attachSessionRef = useRef(() => {})
      const connectRef = useRef(() => {})
      const qualityRef = useRef(1600)
      const platformRef = useRef(platform)
      platformRef.current = platform
      // 指针处理函数只注册一次，用 ref 读取最新的会话状态。
      const runningRef = useRef(false)

      const running = meta.state === 'running'
      runningRef.current = running && visible

      const pickSerialForPlatform = useCallback((allDevices, targetPlatform, currentSerial) => {
        const list = (allDevices ?? []).filter(
          (device) => (device.platform ?? 'android') === targetPlatform && device.state === 'device'
        )
        if (list.length === 0) return ''
        if (currentSerial && list.some((item) => item.serial === currentSerial)) return currentSerial
        const saved = preferredSerialByPlatform[targetPlatform]
        if (saved && list.some((item) => item.serial === saved)) return saved
        return list[0].serial
      }, [])

      const post = useCallback(async (path, body) => {
        const response = await fetch(`${BASE}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {})
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(data.error ?? `请求失败（${response.status}）`)
        return data
      }, [])

      const refresh = useCallback(async () => {
        try {
          const response = await fetch(`${BASE}/status`, { method: 'GET' })
          const data = await response.json()
          if (!response.ok) throw new Error(data.error ?? '状态读取失败')
          setStatus(data)
          setAutoConnecting(Boolean(data.autoConnecting))
          // 宿主已有会话时直接接入。
          if (data.session?.state === 'running') {
            if (data.session.platform === 'android' || data.session.platform === 'ios') {
              preferredPlatform = data.session.platform
              platformRef.current = data.session.platform
              setPlatform(data.session.platform)
            }
            attachSessionRef.current(data.session)
          }
          const allDevices = data.devices ?? []
          let activePlatform = platformRef.current
          if (!platformTouched && data.session?.state !== 'running') {
            const currentReady = allDevices.some(
              (device) => (device.platform ?? 'android') === activePlatform && device.state === 'device'
            )
            if (!currentReady) {
              const other = activePlatform === 'android' ? 'ios' : 'android'
              const otherReady = allDevices.some(
                (device) => (device.platform ?? 'android') === other && device.state === 'device'
              )
              if (otherReady) {
                activePlatform = other
                preferredPlatform = other
                platformRef.current = other
                setPlatform(other)
              }
            }
          }
          setSerial((current) => pickSerialForPlatform(allDevices, activePlatform, current))
        } catch (failure) {
          setError(failure.message)
        }
      }, [pickSerialForPlatform, tabId])

      // 隐藏期间由宿主维持会话，重新可见时再同步状态。
      useEffect(() => {
        if (!visible) return undefined
        refresh()
        const timer = setInterval(() => {
          if (!running) refresh()
        }, 3000)
        return () => clearInterval(timer)
      }, [refresh, running, visible])

      // 触摸、滚轮与键盘优先直连独立端口，绕开 Node 宿主事件循环与二次转发；用 text/plain 避开 CORS 预检。
      const directControl = (message) => {
        const port = videoPortRef.current
        if (!(port > 0)) return null
        if (platformRef.current === 'android') {
          return {
            url: `http://127.0.0.1:${port}/control`,
            body: JSON.stringify(message)
          }
        }
        if (platformRef.current !== 'ios') return null
        if (message.kind === 'touch') {
          const coord = (value) => Math.round(clamp01(Number(value) || 0) * 65535)
          return {
            url: `http://127.0.0.1:${port}/touch`,
            body: JSON.stringify({
              type: message.action === 'up' ? 'release' : 'contact',
              x: coord(message.x),
              y: coord(message.y)
            })
          }
        }
        if (message.kind === 'scroll') {
          return {
            url: `http://127.0.0.1:${port}/key`,
            body: JSON.stringify({
              scroll: {
                x: message.x ?? 0.5, y: message.y ?? 0.5,
                dx: message.dx ?? 0, dy: message.dy ?? 0
              }
            })
          }
        }
        if (message.kind === 'key') {
          const usages = iosKeycodeToHidUsages(Number(message.keycode), Number(message.metastate) || 0)
          if (!usages) return null
          return {
            url: `http://127.0.0.1:${port}/key`,
            body: JSON.stringify({ tap: usages })
          }
        }
        if (message.kind === 'text') {
          const taps = []
          for (const char of String(message.text ?? '')) {
            const usages = iosCharToHidUsages(char)
            if (usages) taps.push(usages)
          }
          if (taps.length === 0) return null
          return {
            url: `http://127.0.0.1:${port}/key`,
            body: JSON.stringify(taps.length === 1 ? { tap: taps[0] } : { taps })
          }
        }
        return null
      }

      // 控制指令串行发送，参数走查询串。
      const controlQueue = useRef(Promise.resolve())
      // 排队中的控制指令数：积压时丢弃高频指令，避免整条连接越拖越慢。
      const controlPending = useRef(0)
      const sendControl = useCallback((message) => {
        const params = new URLSearchParams({ tabId })
        for (const [key, value] of Object.entries(message)) {
          if (value === undefined || value === null) continue
          params.set(key, String(value))
        }
        // 指针移动是「可丢」的高频指令：队列积压时丢中间路径，终点不丢。
        // 滚轮与按下/抬起是相对增量或用户动作，丢了就是丢了，永不丢弃。
        const droppable = message.kind === 'touch' && message.action === 'move'
        if (droppable && controlPending.current > 2) return controlQueue.current
        controlPending.current += 1
        const direct = directControl(message)
        controlQueue.current = controlQueue.current
          .then(async () => {
            if (direct) {
              try {
                const response = await fetch(direct.url, {
                  method: 'POST',
                  headers: { 'content-type': 'text/plain' },
                  body: direct.body,
                  cache: 'no-store',
                  signal: AbortSignal.timeout(1500)
                })
                await response.text().catch(() => {})
                if (response.ok) {
                  setControlError('')
                  return
                }
              } catch {}
            }
            const response = await fetch(`${BASE}/control?${params.toString()}`, {
              method: 'POST',
              cache: 'no-store',
              signal: AbortSignal.timeout(1500)
            })
            if (!response) return
            // 会话已结束时丢弃该指令。
            if (response.status === 409) {
              setControlError('')
              return
            }
            if (!response.ok) throw new Error(`控制指令被拒绝（${response.status}）`)
            const data = await response.json().catch(() => ({}))
            if (data && data.ok === false) throw new Error(data.error ?? '设备未接受指令')
            setControlError('')
          })
          .catch((failure) => setControlError(failure.message))
          .finally(() => { controlPending.current -= 1 })
        return controlQueue.current
      }, [tabId])

      /** 画布内的归一化坐标，考虑 object-fit: contain 的留黑边。 */
      const toDevice = useCallback((event, allowOutside = false) => {
        // 媒体管线模式下画布隐藏，改成量承载画面的舞台。
        const canvas = boxRef.current
        if (!canvas) return null
        const rect = canvas.getBoundingClientRect()
        const { width, height } = sizeRef.current
        const scale = Math.min(rect.width / width, rect.height / height)
        const displayWidth = width * scale
        const displayHeight = height * scale
        const offsetX = (rect.width - displayWidth) / 2
        const offsetY = (rect.height - displayHeight) / 2
        if (!(displayWidth > 0 && displayHeight > 0)) return null
        const rawX = (event.clientX - rect.left - offsetX) / displayWidth
        const rawY = (event.clientY - rect.top - offsetY) / displayHeight
        const ios = platformRef.current === 'ios'
        if (ios && !allowOutside && (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1)) return null
        const x = clamp01(rawX)
        const y = clamp01(rawY)
        switch (ios ? geometryRef.current?.rotation : 0) {
          case 90: return { x: y, y: 1 - x }
          case 180: return { x: 1 - x, y: 1 - y }
          case 270: return { x: 1 - y, y: x }
          default: return { x, y }
        }
      }, [])

      const postEngine = useCallback((message, transfer) => {
        const engine = engineRef.current
        if (!engine) return
        try { engine.post(message, transfer) } catch {}
      }, [])

      const abortHostStreams = useCallback(() => {
        for (const controller of hostStreamsRef.current.values()) {
          try { controller.abort() } catch {}
        }
        hostStreamsRef.current.clear()
      }, [])

      /**
       * 音频出口：解码在引擎侧，这里创建 AudioContext 与 worklet 环形缓冲，
       * 再把端口交给引擎，PCM 由解码线程直接进入音频线程。
       */
      const ensureAudioSink = useCallback(async () => {
        const state = audioRef.current
        // 已建好的节点复用端口：回 null 会被当成 audio-denied，之后接不上音频。
        if (state.attached && state.node) return state.node.port
        if (state.failed || state.starting) return null
        state.starting = true
        try {
          const context = state.context ??
            new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
          state.context = context
          let loaded = false
          if (!CUSTOM_HOST_SCHEME) {
            try {
              await context.audioWorklet.addModule(WORKLET_URL)
              loaded = true
            } catch {}
          }
          if (!loaded) {
            const response = await fetch(WORKLET_URL, { cache: 'no-store' })
            if (!response.ok) throw new Error(`音频模块加载失败（${response.status}）`)
            const source = await response.text()
            const blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
            try {
              await context.audioWorklet.addModule(blobUrl)
            } finally {
              URL.revokeObjectURL(blobUrl)
            }
          }
          const node = new AudioWorkletNode(context, 'dsh-pcm-sink', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            processorOptions: { targetMs: AUDIO_TARGET_MS }
          })
          const gain = context.createGain()
          gain.gain.value = volumeRef.current
          node.connect(gain)
          gain.connect(context.destination)
          if (context.state === 'suspended') context.resume().catch(() => {})
          state.node = node
          state.gain = gain
          state.attached = true
          return node.port
        } catch {
          state.failed = true
          return null
        } finally {
          state.starting = false
        }
      }, [])

      /** 媒体管线模式：按舞台尺寸和朝向摆放 video，内容和画布一样居中留边。 */
      const layoutVideo = useCallback(() => {
        const video = videoRef.current
        const stage = boxRef.current
        const geometry = geometryRef.current
        if (!video || !stage || !geometry) return
        const box = stage.getBoundingClientRect()
        if (box.width <= 0 || box.height <= 0) return
        // geometry 是旋转后的显示尺寸；video 里是未旋转的帧，先摆正再转。
        const sideways = Math.abs(geometry.rotation % 180) === 90
        const scale = Math.min(box.width / geometry.width, box.height / geometry.height)
        const displayW = geometry.width * scale
        const displayH = geometry.height * scale
        video.style.width = `${sideways ? displayH : displayW}px`
        video.style.height = `${sideways ? displayW : displayH}px`
        video.style.transform = geometry.rotation
          ? `translate(-50%, -50%) rotate(${geometry.rotation}deg)`
          : 'translate(-50%, -50%)'
      }, [])

      const handleEngineMessage = useCallback((message) => {
        if (!message) return
        aliveRef.current = Date.now()
        if (message.type === 'meta') {
          const payload = message.payload ?? {}
          // 会话结束后允许再次接入。
          if (payload.state === 'error' || payload.state === 'idle') {
            attachedRef.current = false
            pointerRef.current.down = false
            geometryRef.current = null
            videoPortRef.current = 0
            typingRef.current?.blur()
            // 断开原因只短暂提示：面板本身已显示未连接，不必常驻一条错误。
            if (payload.error) {
              setError('')
              setNotice(payload.error)
            }
          }
          if (payload.videoPort) videoPortRef.current = payload.videoPort
          setMeta((previous) => ({ ...previous, ...payload }))
          return
        }
        if (message.type === 'render-mode') {
          const mode = message.mode === 'video' ? 'video' : 'canvas'
          setRenderMode(mode)
          setVideoMode(mode === 'video')
          if (mode === 'video' && videoRef.current?.srcObject && videoRef.current.paused) {
            videoRef.current.play().catch(() => {})
          }
          return
        }
        if (message.type === 'track') {
          const video = videoRef.current
          if (!video || !message.track) return
          video.muted = true
          video.srcObject = new MediaStream([message.track])
          setRenderMode('video')
          setVideoMode(true)
          video.play().catch(() => {})
          return
        }
        if (message.type === 'geometry') {
          geometryRef.current = message
          sizeRef.current = { width: message.width, height: message.height }
          setCanvasReady(true)
          layoutVideo()
          return
        }
        if (message.type === 'size') {
          sizeRef.current = { width: message.width, height: message.height }
          setCanvasReady(true)
          return
        }
        if (message.type === 'stats') {
          setStats({ fps: message.fps })
          return
        }
        if (message.type === 'note') {
          setControlError(message.message)
          clearTimeout(noteTimerRef.current)
          // 提示短暂显示后自动消隐：流恢复后没有人来清它会一直挂在面板上。
          if (message.message) {
            noteTimerRef.current = setTimeout(() => setControlError(''), 5000)
          }
          return
        }
        if (message.type === 'error') {
          setError(message.message)
          return
        }
        if (message.type === 'audio-start') {
          ensureAudioSink().then((port) => {
            if (port) postEngine({ type: 'audio-port', port }, [port])
            else postEngine({ type: 'audio-denied' })
          })
          return
        }
        if (message.type === 'host-control') {
          if (typeof message.url === 'string' && message.url.length > 0) {
            fetch(message.url, { method: 'POST', cache: 'no-store' }).catch(() => {})
          }
          return
        }
        if (message.type === 'host-stream-close') {
          const controller = hostStreamsRef.current.get(message.id)
          if (controller) {
            hostStreamsRef.current.delete(message.id)
            try { controller.abort() } catch {}
          }
          return
        }
        if (message.type === 'host-stream-open') {
          const { id, url } = message
          const previous = hostStreamsRef.current.get(id)
          if (previous) {
            hostStreamsRef.current.delete(id)
            try { previous.abort() } catch {}
          }
          const controller = new AbortController()
          hostStreamsRef.current.set(id, controller)
          ;(async () => {
            try {
              const response = await fetch(url, { signal: controller.signal, cache: 'no-store' })
              if (controller.signal.aborted || hostStreamsRef.current.get(id) !== controller) return
              if (!response.ok || !response.body) {
                postEngine({
                  type: 'host-stream-error',
                  id,
                  status: response.status,
                  message: `流连接失败（${response.status}）`
                })
                return
              }
              postEngine({ type: 'host-stream-open-ok', id, status: response.status })
              const reader = response.body.getReader()
              for (;;) {
                const { done, value } = await reader.read()
                if (done) break
                if (controller.signal.aborted || hostStreamsRef.current.get(id) !== controller) {
                  reader.cancel().catch(() => {})
                  return
                }
                if (!value || value.byteLength === 0) continue
                const bytes = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength
                  ? value
                  : value.slice()
                postEngine({ type: 'host-stream-chunk', id, chunk: bytes }, [bytes.buffer])
              }
              if (!controller.signal.aborted && hostStreamsRef.current.get(id) === controller) {
                postEngine({ type: 'host-stream-end', id })
              }
            } catch (failure) {
              if (failure?.name === 'AbortError') return
              if (controller.signal.aborted || hostStreamsRef.current.get(id) !== controller) return
              postEngine({
                type: 'host-stream-error',
                id,
                message: failure?.message ?? '流连接失败'
              })
            } finally {
              if (hostStreamsRef.current.get(id) === controller) {
                hostStreamsRef.current.delete(id)
              }
            }
          })()
        }
      }, [ensureAudioSink, postEngine])

      // 统一用 ref 取最新的处理函数。
      const handleEngineRef = useRef(handleEngineMessage)
      handleEngineRef.current = handleEngineMessage

      /** 启动引擎 Worker，就绪返回实例，超时或出错返回 null。 */
      const spawnEngineWorker = useCallback(() => new Promise((resolve) => {
        if (typeof Worker === 'undefined') { resolve(null); return }
        // 宿主路由可能拒绝 Worker 脚本加载（403）。此时用 fetch 取源码
        // （页面请求带渲染进程凭据）再以 Blob 起 Worker，避免退回主线程。
        const start = (source) => {
          let blobUrl = null
          let worker = null
          try {
            if (source) blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
            worker = new Worker(blobUrl ?? WORKER_URL)
          } catch {
            if (blobUrl) URL.revokeObjectURL(blobUrl)
            resolve(null)
            return
          }
          const cleanup = () => { if (blobUrl) URL.revokeObjectURL(blobUrl) }
          const timer = setTimeout(() => {
            worker.onmessage = null
            worker.terminate()
            cleanup()
            resolve(null)
          }, 4000)
          worker.onmessage = (event) => {
            if (event.data?.type !== 'ready') return
            clearTimeout(timer)
            resolve(worker)
          }
          worker.onerror = () => {
            clearTimeout(timer)
            worker.terminate()
            cleanup()
            if (source) { resolve(null); return }
            fetch(WORKER_URL, { cache: 'no-store' })
              .then((response) => (response.ok ? response.text() : null))
              .then((text) => { if (text) start(text); else resolve(null) })
              .catch(() => resolve(null))
          }
        }
        if (CUSTOM_HOST_SCHEME) {
          fetch(WORKER_URL, { cache: 'no-store' })
            .then((response) => (response.ok ? response.text() : null))
            .then((text) => { if (text) start(text); else resolve(null) })
            .catch(() => resolve(null))
          return
        }
        start(null)
      }), [])

      /** 创建引擎（只建一次）。 */
      const openEngine = useCallback(async (signal) => {
        if (!engineRef.current) {
          const canvas = canvasRef.current
          if (!canvas) return
          aliveRef.current = Date.now()
          // 优先使用 Worker，不可用时退回主线程。
          const worker = typeof canvas.transferControlToOffscreen === 'function'
            ? await spawnEngineWorker()
            : null
          if (signal.aborted) {
            worker?.terminate()
            return
          }
          if (worker) {
            // 画布控制权只能交出一次：拿不到就换一个画布元素重建。
            let offscreen = null
            try {
              offscreen = canvas.transferControlToOffscreen()
            } catch {
              worker.terminate()
              setEpoch((value) => value + 1)
              return
            }
            const engine = {
              mode: 'worker',
              worker,
              post: (message, transfer) => worker.postMessage(message, transfer ?? [])
            }
            worker.onmessage = (event) => handleEngineRef.current(event.data)
            worker.onerror = (event) => {
              abortHostStreams()
              engineRef.current = null
              try { worker.terminate() } catch {}
              setError(`画面引擎异常：${event.message ?? '未知错误'}`)
              // 画布控制权已交出，重建元素。
              setEpoch((value) => value + 1)
            }
            worker.postMessage({ type: 'init', canvas: offscreen }, [offscreen])
            engineRef.current = engine
          } else {
            // 退回主线程，运行同一份引擎。
            const local = createMirrorEngine({
              canvas,
              post: (message) => handleEngineRef.current(message)
            })
            engineRef.current = { mode: 'main', local, post: (message) => local.handle(message) }
          }
          // 在主线程用稳定的 MediaStreamTrackGenerator 创建视频轨道，并把 writable
          // 转移给引擎，避免依赖浏览器中尚未启用的 Worker 侧 VideoTrackGenerator。
          const video = videoRef.current
          if (video && typeof MediaStreamTrackGenerator === 'function') {
            let generator = null
            try {
              generator = new MediaStreamTrackGenerator({ kind: 'video' })
              video.muted = true
              video.srcObject = new MediaStream([generator])
              video.play().catch(() => {})
              const writable = generator.writable
              if (engineRef.current.mode === 'worker') {
                engineRef.current.post({ type: 'video-writable', writable }, [writable])
              } else {
                engineRef.current.post({ type: 'video-writable', writable })
              }
            } catch {
              try { generator?.stop?.() } catch {}
              if (video.srcObject) {
                for (const track of video.srcObject.getTracks()) { try { track.stop() } catch {} }
                video.srcObject = null
              }
            }
          }
        }
        aliveRef.current = Date.now()
        const toAbsolute = (path) => {
          try { return new URL(path, window.location.href).href } catch { return path }
        }
        postEngine({
          type: 'open',
          streamUrl: toAbsolute(`${STREAM_URL}?tabId=${encodeURIComponent(tabId)}`),
          controlUrl: toAbsolute(`${CONTROL_URL}?tabId=${encodeURIComponent(tabId)}`),
          directVideoUrl: directVideoUrl(),
          hostProxy: CUSTOM_HOST_SCHEME && engineRef.current?.mode === 'worker'
        })
        if (!audioOnRef.current) postEngine({ type: 'mute', muted: true })
        postEngine({ type: 'page', visible: document.visibilityState !== 'hidden' })
        // 画布按面板显示尺寸封顶：全分辨率提交合成会拖垮合成器。
        const reportViewport = () => {
          const target = boxRef.current ?? canvasRef.current
          const box = target?.getBoundingClientRect()
          if (!box || box.width <= 0 || box.height <= 0) return
          postEngine({
            type: 'viewport',
            width: Math.round(box.width),
            height: Math.round(box.height),
            dpr: window.devicePixelRatio || 1
          })
        }
        reportViewport()
        viewportObserverRef.current?.disconnect()
        const observeTarget = boxRef.current ?? canvasRef.current
        if (typeof ResizeObserver === 'function' && observeTarget) {
          viewportObserverRef.current = new ResizeObserver(reportViewport)
          viewportObserverRef.current.observe(observeTarget)
        }
        // 浏览器缩放会改变 devicePixelRatio 但常常不改布局尺寸，单独兜一层。
        window.addEventListener('resize', reportViewport, { signal })
        signal.addEventListener('abort', () => {
          viewportObserverRef.current?.disconnect()
          viewportObserverRef.current = null
        }, { once: true })
      }, [abortHostStreams, postEngine, spawnEngineWorker, tabId])

      const closeEngine = useCallback(() => {
        abortHostStreams()
        // 隐藏画布：重开期间显示面板背景而不是停在上一帧/黑底上。
        setCanvasReady(false)
        setRenderMode('')
        try { engineRef.current?.post({ type: 'close' }) } catch {}
      }, [abortHostStreams])

      const stopEngine = useCallback(() => {
        abortHostStreams()
        const engine = engineRef.current
        engineRef.current = null
        setCanvasReady(false)
        // 引擎销毁后轨道随之结束，视频元素也要摘掉，否则会停在最后一帧。
        const video = videoRef.current
        if (video?.srcObject) {
          for (const track of video.srcObject.getTracks()) { try { track.stop() } catch {} }
          video.srcObject = null
        }
        setVideoMode(false)
        setRenderMode('')
        // Worker 销毁后原来的 MessagePort 已失效，下次需新建 AudioWorkletNode。
        const audio = audioRef.current
        if (audio.node) {
          try { audio.node.disconnect() } catch {}
          audio.node = null
        }
        if (audio.gain) {
          try { audio.gain.disconnect() } catch {}
          audio.gain = null
        }
        audio.attached = false
        if (!engine) return
        try { engine.post({ type: 'close' }) } catch {}
        if (engine.worker) { try { engine.worker.terminate() } catch {} }
      }, [abortHostStreams])

      // 只按 DSH 页签可见性订阅画面，系统窗口失焦或被遮挡不影响传输。
      useEffect(() => {
        if (!running || !visible) return undefined
        const controller = new AbortController()
        openEngine(controller.signal).catch(() => {})
        return () => {
          controller.abort()
          closeEngine()
        }
      }, [running, visible, epoch, openEngine, closeEngine])

      // 媒体管线模式下按舞台尺寸摆放画面：面板大小、全屏切换都要跟着重算。
      useEffect(() => {
        if (!videoMode || !running) return undefined
        layoutVideo()
        if (videoRef.current?.srcObject && videoRef.current.paused) {
          videoRef.current.play().catch(() => {})
        }
        if (typeof ResizeObserver !== 'function' || !boxRef.current) return undefined
        const observer = new ResizeObserver(() => layoutVideo())
        observer.observe(boxRef.current)
        return () => observer.disconnect()
      }, [videoMode, running, canvasReady, layoutVideo])

      // Worker 里没有 document，由主线程同步窗口可见性；窗口重获焦点时同步刷新存活状态。
      useEffect(() => {
        const wake = () => {
          // 后台节流恢复时先把存活时间戳刷新，避免看门狗误判失联重建整条 Worker。
          aliveRef.current = Date.now()
          audioRef.current.context?.resume?.().catch(() => {})
          if (videoRef.current?.srcObject && videoRef.current.paused) {
            videoRef.current.play().catch(() => {})
          }
        }
        const sync = () => {
          const visible = document.visibilityState !== 'hidden'
          if (visible) wake()
          postEngine({ type: 'page', visible })
        }
        document.addEventListener('visibilitychange', sync)
        window.addEventListener('focus', wake)
        return () => {
          document.removeEventListener('visibilitychange', sync)
          window.removeEventListener('focus', wake)
        }
      }, [postEngine])

      // 宿主仍有会话时直接接入。
      attachSessionRef.current = (info) => {
        // 端口先更新：attach 只接一次，但端口消息可能后到。
        if (info.platform) platformRef.current = info.platform
        if (info.videoPort) videoPortRef.current = info.videoPort
        if (attachedRef.current) return
        attachedRef.current = true
        // 接入时清除上一次的错误提示。
        setError('')
        setMeta({ ...info, state: 'running' })
      }
      // 一次性文本注入，按 1000 字切片发送。
      const sendText = useCallback((value) => {
        if (typeof value !== 'string' || value.length === 0) return
        for (let offset = 0; offset < value.length; offset += 1000) {
          sendControl({ kind: 'text', text: value.slice(offset, offset + 1000) })
        }
      }, [sendControl])

      // 手填地址可直接连未配对过的设备：USB 序列号同样映射成 wifi:<udid>；
      // 列表里没有 iPhone 时用哨兵序列号，配对成功后会话回传真实序列号。
      const manualIosSerial = platform !== 'ios' ? undefined
        : serial
          ? (serial.startsWith('wifi:') ? serial : `wifi:${serial}`)
          : 'wifi:manual'

      const connect = useCallback(async (overrideSize, manualAddress) => {
        const targetSerial = manualAddress ? manualIosSerial : serial
        if (!targetSerial) return
        // 趁用户点击手势同步创建并唤醒 AudioContext，避免异步建流后被自动播放策略挂起。
        try {
          const audio = audioRef.current
          // 新会话允许重新尝试音频：上一次的失败不该永久禁用声音。
          audio.failed = false
          if (!audio.context && typeof AudioContext !== 'undefined') {
            audio.context = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
          }
          if (audio.context?.state === 'suspended' && audioOn) {
            audio.context.resume().catch(() => {})
          }
        } catch {}
        setBusy('正在连接…')
        setError('')
        try {
          const result = await post('/connect', {
            platform, serial: targetSerial, maxSize: overrideSize, tabId, iosWirelessHost: manualAddress
          })
          if (tab.signal.aborted || !result.session) return
          preferredPlatform = platform
          // 手填地址首次配对后，会话序列号从哨兵换成真实 UDID。
          const finalSerial = result.session.serial || targetSerial
          preferredSerialByPlatform[platform] = finalSerial
          setSerial(finalSerial)
          if (manualAddress) setIosAddressOpen(false)
          videoPortRef.current = result.session.videoPort || 0
          setMeta({ ...result.session, state: 'running' })
          // 会话被替换后让引擎重连。
          postEngine({
            type: 'reset',
            directVideoUrl: directVideoUrl(result.session.platform || platform, videoPortRef.current)
          })
          if (manualAddress) void refresh()
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy('')
        }
      }, [audioOn, manualIosSerial, platform, post, postEngine, refresh, serial, tab.signal, tabId])

      // 经 ref 取最新的 connect 闭包。
      connectRef.current = connect
      qualityRef.current = quality

      const applyVolume = useCallback((percent) => {
        const clamped = Math.max(0, Math.min(100, Math.round(percent)))
        const gainValue = clamped / 100
        volumeRef.current = gainValue
        if (clamped > 0) lastVolumeRef.current = clamped
        setVolume(clamped)
        try { window.localStorage?.setItem(VOLUME_KEY, String(clamped)) } catch {}
        const audio = audioRef.current
        if (audio.gain) {
          try {
            if (audio.context) audio.gain.gain.setTargetAtTime(gainValue, audio.context.currentTime, 0.015)
            else audio.gain.gain.value = gainValue
          } catch {
            audio.gain.gain.value = gainValue
          }
        }
        if (clamped === 0) {
          if (audioOnRef.current) {
            postEngine({ type: 'mute', muted: true })
            setAudioOn(false)
          }
        } else if (!audioOnRef.current) {
          postEngine({ type: 'mute', muted: false })
          audio.context?.resume?.()?.catch?.(() => {})
          setAudioOn(true)
        }
      }, [postEngine])

      const rebuildAudio = useCallback(async () => {
        if (!runningRef.current || audioRebuilding) return
        setAudioRebuilding(true)
        setControlError('')
        try {
          audioRef.current.context?.resume?.()?.catch?.(() => {})
          postEngine({ type: 'audio-reset' })
          const params = new URLSearchParams({ tabId, kind: 'audio-reset' })
          const response = await fetch(`${BASE}/control?${params.toString()}`, {
            method: 'POST',
            cache: 'no-store',
            signal: AbortSignal.timeout(8000)
          })
          if (response.status === 409) return
          if (!response.ok) throw new Error(`重建音频失败（${response.status}）`)
          const data = await response.json().catch(() => ({}))
          if (data && data.ok === false) throw new Error(data.error ?? '音频流重建失败')
        } catch (failure) {
          setControlError(failure.message ?? '重建音频失败')
        } finally {
          setAudioRebuilding(false)
        }
      }, [audioRebuilding, postEngine, tabId])

      const disconnect = useCallback(async () => {
        setBusy('正在断开…')
        try {
          // 停引擎收流但保留 Worker 与画布：重连时复用，且不会在 sidecar
          // 先退出时报错。
          closeEngine()
          videoPortRef.current = 0
          await post('/disconnect')
          setMeta({ state: 'idle', platform: null, deviceName: '', screen: null, mode: null })
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy('')
          refresh()
        }
      }, [closeEngine, post, refresh, tabId])

      // 切到无线：先结束会话，再在新地址上重连。
      const toWireless = useCallback(async () => {
        if (!serial || serial.includes(':') || busy) return
        const wasRunning = running
        let usbSessionReplaced = false
        setBusy(platform === 'ios' ? '正在配对并验证无线地址，请勿拔线…' : '正在切到无线…')
        setError('')
        setNotice('')
        try {
          if (wasRunning && platform !== 'ios') {
            await post('/disconnect')
            setMeta({ state: 'idle', platform: null, deviceName: '', screen: null, mode: null })
          }
          const result = await post('/adb/tcpip', { platform, serial })
          // 配对完成后只提示，等拔线再连无线会话。
          if (platform === 'ios') {
            setNotice(result.directReady
              ? '无线地址已验证：拔掉数据线后，选中 iPhone (Wi-Fi) 再点「连接」'
              : `USB 配对完成，但无线隧道未验证：${result.wirelessError || '未取得可验证的无线地址'}。请保留 USB，或用「手填地址」试连。`)
            await refresh()
            return
          }
          preferredSerialByPlatform[platform] = result.address
          setSerial(result.address)
          if (wasRunning) {
            usbSessionReplaced = wasRunning
            if (tab.signal.aborted) return
            const info = await post('/connect', { platform, serial: result.address, maxSize: quality, tabId })
            if (tab.signal.aborted || !info.session) return
            videoPortRef.current = info.session.videoPort || 0
            setMeta({ ...info.session, state: 'running' })
            postEngine({
              type: 'reset',
              directVideoUrl: directVideoUrl(info.session.platform || platform, videoPortRef.current)
            })
            setNotice(`已切到无线：${result.address}，可以拔掉数据线`)
          } else {
            setNotice('已配置无线连接，可以拔掉数据线后点「连接」')
          }
          await refresh()
        } catch (failure) {
          setError(failure.message)
          if (wasRunning && (platform !== 'ios' || usbSessionReplaced)) {
            setMeta({ state: 'idle', platform: null, deviceName: '', screen: null, mode: null })
          }
          if (platform === 'ios') {
            preferredSerialByPlatform.ios = serial
            setSerial(serial)
          }
          await refresh()
        } finally {
          setBusy('')
        }
      }, [busy, platform, post, postEngine, quality, refresh, running, serial, tab.signal, tabId])

      // 提示显示两秒后清除。
      useEffect(() => {
        if (notice.length === 0) return undefined
        const timer = setTimeout(() => setNotice(''), 2000)
        return () => clearTimeout(timer)
      }, [notice])

      const exitFullscreen = useCallback(() => {
        setFullscreen(false)
        try {
          if (document.fullscreenElement) document.exitFullscreen?.()?.catch?.(() => {})
        } catch {}
      }, [])

      const enterFullscreen = useCallback(() => {
        setFullscreen(true)
        // 界面用固定覆盖层铺满，系统级全屏作为增强。
        try { boxRef.current?.requestFullscreen?.()?.catch?.(() => {}) } catch {}
      }, [])

      // 全屏时 Esc 退出；浏览器自身退出全屏时同步界面状态。
      useEffect(() => {
        if (!fullscreen) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          exitFullscreen()
        }
        const onChange = () => {
          if (!document.fullscreenElement) setFullscreen(false)
        }
        window.addEventListener('keydown', onKey, true)
        document.addEventListener('fullscreenchange', onChange)
        return () => {
          window.removeEventListener('keydown', onKey, true)
          document.removeEventListener('fullscreenchange', onChange)
        }
      }, [fullscreen, exitFullscreen])

      const togglePairing = useCallback(() => {
        setPairing((value) => !value)
        setPairNote('')
        setPairConnect('')
        setError('')
      }, [])

      const closePairing = useCallback(() => {
        setPairing(false)
        setPairAddress('')
        setPairCode('')
        setPairNote('')
        setPairConnect('')
      }, [])

      const pairDevice = useCallback(async () => {
        const address = pairAddress.trim()
        const code = pairCode.trim()
        if (!address || code.length !== 6) return
        setBusy('正在配对…')
        setError('')
        setPairNote('')
        try {
          const result = await post('/adb/pair', { address, code })
          if (result.address) {
            setPairing(false)
            setPairAddress('')
            setPairCode('')
            setPairNote('')
            setPairConnect('')
            preferredSerialByPlatform.android = result.address
            setSerial(result.address)
            await refresh()
            setNotice(`已配对并连上：${result.address}`)
          } else {
            // mDNS 查不到连接端口时由用户补充地址。
            setPairCode('')
            setPairConnect('')
            setPairNote(result.error ?? '配对成功。把无线调试页面上的 IP:端口 填到下面，点连接。')
          }
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy('')
        }
      }, [pairAddress, pairCode, post, refresh])

      const connectPairAddress = useCallback(async () => {
        const address = pairConnect.trim()
        if (!address) return
        setBusy('正在连接…')
        setError('')
        try {
          await post('/adb/connect', { address })
          setPairing(false)
          setPairNote('')
          setPairConnect('')
          preferredSerialByPlatform.android = address
          setSerial(address)
          await refresh()
          setNotice(`已连上：${address}`)
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy('')
        }
      }, [pairConnect, post, refresh])

      const recoveryTarget = status?.recoveryTarget
      const recoveringWireless = !running && recoveryTarget?.platform === platform ? recoveryTarget.serial : ''
      const androidWireless = platform === 'android' ? (status?.devices ?? []).filter(
        (device) => (device.platform ?? 'android') === 'android' && device.serial.includes(':')
      ) : []
      const wirelessAddress = (running && meta.platform === platform && meta.serial?.includes(':') ? meta.serial : '')
        || recoveringWireless
        || (platform === 'ios'
          ? (serial.startsWith('wifi:') ? serial : '')
          : (androidWireless.some((device) => device.serial === serial) ? serial : androidWireless[0]?.serial))

      // 断开当前无线投屏或取消它的自动重连，不移除 iOS 配对。
      const dropWireless = async () => {
        if (!wirelessAddress || busy) return
        setBusy('正在断开…')
        setError('')
        setNotice('')
        try {
          // 同上：只停收流，保留引擎实例供重连复用。
          closeEngine()
          videoPortRef.current = 0
          await post('/adb/disconnect', { platform, address: wirelessAddress })
          if (meta.serial === wirelessAddress || recoveringWireless) {
            attachedRef.current = false
            setMeta({ state: 'idle', platform: null, deviceName: '', screen: null, mode: null })
            setAutoConnecting(false)
          }
          setNotice('已断开无线连接')
          await refresh()
        } catch (failure) {
          setError(failure.message)
        } finally {
          setBusy('')
        }
      }

      // 隐藏时引擎不收流，不能把它当成失联。
      useEffect(() => {
        if (!running || !visible) return undefined
        const timer = setInterval(() => {
          if (!engineRef.current) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          if (Date.now() - aliveRef.current < 12000) return
          stopEngine()
          setEpoch((value) => value + 1)
        }, 4000)
        return () => clearInterval(timer)
      }, [running, stopEngine, visible])

      // 面板卸载时停止引擎与音频。
      useEffect(() => () => {
        stopEngine()
        // 关闭 AudioContext 与音频节点。
        const state = audioRef.current
        try { state.node?.disconnect() } catch {}
        try { state.gain?.disconnect() } catch {}
        try { state.context?.close?.()?.catch?.(() => {}) } catch {}
        attachedRef.current = false
      }, [stopEngine])

      useEffect(() => {
        // 指针事件挂在外层容器上。
        const canvas = boxRef.current
        if (!canvas) return undefined
        const onPointerDown = (event) => {
          if (!runningRef.current) return
          // 界面按钮上的按下不作为触摸事件处理。
          if (event.target?.closest?.('.dpm-btn')) return
          armedRef.current = true
          if (platformRef.current === 'ios' && event.button !== 0) return
          const point = toDevice(event)
          if (!point) return
          // 上一次按下如果在面板外松开（up 事件没送到画面），这里先补一个抬起，
          // 否则指针状态会一直是「按着」，之后整个画面都点不动。
          if (pointerRef.current.down) {
            sendControl({ kind: 'touch', action: 'up', x: pointerRef.current.x, y: pointerRef.current.y })
            pointerRef.current.down = false
          }
          // 不调用 pointerdown.preventDefault()，让外部窗口切回时能正常完成 WebContentsView 激活与焦点迁移；
          // 选中与手势滚动已由 CSS user-select: none / touch-action: none 抑制。
          if (platformRef.current === 'ios') {
            const active = document.activeElement
            if (active && isForeignEditable(active) && typeof active.blur === 'function') active.blur()
            if (document.activeElement !== canvas) {
              try { canvas.focus({ preventScroll: true }) } catch {}
            }
          } else {
            setTimeout(() => { try { typingRef.current?.focus({ preventScroll: true }) } catch {} }, 0)
          }
          try { audioRef.current.context?.resume?.()?.catch?.(() => {}) } catch {}
          try { canvas.setPointerCapture?.(event.pointerId) } catch {}
          pointerRef.current = { down: true, id: event.pointerId, x: point.x, y: point.y, lastMove: 0 }
          sendControl({ kind: 'touch', action: 'down', ...point })
        }
        const onPointerMove = (event) => {
          if (!runningRef.current || !pointerRef.current.down) return
          if (platformRef.current === 'ios' && event.pointerId !== pointerRef.current.id) return
          const point = toDevice(event, true)
          if (!point) return
          const now = performance.now()
          if (now - pointerRef.current.lastMove < 12) return
          pointerRef.current.lastMove = now
          pointerRef.current.x = point.x
          pointerRef.current.y = point.y
          sendControl({ kind: 'touch', action: 'move', ...point })
        }
        const onPointerUp = (event) => {
          if (!runningRef.current || !pointerRef.current.down) return
          if (platformRef.current === 'ios' && event.pointerId != null && event.pointerId !== pointerRef.current.id) return
          const point = (event.type === 'pointerup' ? toDevice(event, true) : null) ?? { x: pointerRef.current.x, y: pointerRef.current.y }
          const captureId = pointerRef.current.id
          pointerRef.current.down = false
          try {
            if (captureId != null && canvas.hasPointerCapture?.(captureId)) {
              canvas.releasePointerCapture?.(captureId)
            }
          } catch {}
          sendControl({ kind: 'touch', action: 'up', ...point })
        }
        // 滚轮是相对增量：在飞请求期间到达的增量累加起来，随下一条请求一起
        // 带走而不是丢掉——丢了滚轮就基本滚不动。
        let wheelAcc = { dx: 0, dy: 0, x: 0.5, y: 0.5 }
        let wheelFlushing = false
        const flushWheel = () => {
          if (wheelFlushing || (!wheelAcc.dx && !wheelAcc.dy)) return
          // 单条请求的幅度封顶，超出部分留给下一条；桥接侧按 int8 分段发送。
          const take = (value) => Math.max(-8, Math.min(8, value))
          const dx = take(wheelAcc.dx)
          const dy = take(wheelAcc.dy)
          wheelAcc.dx -= dx
          wheelAcc.dy -= dy
          wheelFlushing = true
          sendControl({ kind: 'scroll', x: wheelAcc.x, y: wheelAcc.y, dx, dy })
            .finally(() => {
              wheelFlushing = false
              if (wheelAcc.dx || wheelAcc.dy) flushWheel()
            })
        }
        const onWheel = (event) => {
          if (!runningRef.current) return
          const point = toDevice(event)
          if (!point) return
          // scrcpy 的滚动量「向上为正」，浏览器 deltaY「向下为正」，这里取反。
          // 一个滚轮刻度在 Chrome 里约 100px，除以 100 才是「一格一次」；
          // deltaMode 为 1 表示按行计数（Firefox/Linux），换算成像素。
          const perUnit = event.deltaMode === 1 ? 16 : 1
          event.preventDefault()
          const dx = (-event.deltaX * perUnit) / 100
          const dy = (-event.deltaY * perUnit) / 100
          if (!dx && !dy) return
          // 滚动位置取最后一次事件；增量按当前朝向映射后累加。
          wheelAcc.x = point.x
          wheelAcc.y = point.y
          if (platformRef.current === 'ios') {
            const [mx, my] = ({ 90: [dy, -dx], 180: [-dx, -dy], 270: [-dy, dx] })[geometryRef.current?.rotation] ?? [dx, dy]
            wheelAcc.dx += mx
            wheelAcc.dy += my
          } else {
            wheelAcc.dx += dx
            wheelAcc.dy += dy
          }
          // 长时间发不出去时不无限积压，避免恢复后一路狂滚。
          wheelAcc.dx = Math.max(-40, Math.min(40, wheelAcc.dx))
          wheelAcc.dy = Math.max(-40, Math.min(40, wheelAcc.dy))
          if (pointerRef.current.down) return
          flushWheel()
        }
        // 点画面以外的地方（聊天框、工具栏、别的面板）把键盘还给 DSH。
        const onDocumentPointerDown = (event) => {
          if (!canvas.contains?.(event.target)) armedRef.current = false
        }
        canvas.addEventListener('pointerdown', onPointerDown)
        canvas.addEventListener('pointermove', onPointerMove)
        canvas.addEventListener('pointerup', onPointerUp)
        canvas.addEventListener('pointercancel', onPointerUp)
        canvas.addEventListener('lostpointercapture', onPointerUp)
        // 松手可能落在面板外（拖出侧栏、拖到别的窗口），画面收不到 up，
        // 所以窗口级再兜一层，保证指针状态一定复位。
        window.addEventListener('pointerup', onPointerUp)
        window.addEventListener('pointercancel', onPointerUp)
        window.addEventListener('blur', onPointerUp)
        canvas.addEventListener('wheel', onWheel, { passive: false })
        document.addEventListener('pointerdown', onDocumentPointerDown, true)
        return () => {
          canvas.removeEventListener('pointerdown', onPointerDown)
          canvas.removeEventListener('pointermove', onPointerMove)
          canvas.removeEventListener('pointerup', onPointerUp)
          canvas.removeEventListener('pointercancel', onPointerUp)
          canvas.removeEventListener('lostpointercapture', onPointerUp)
          window.removeEventListener('pointerup', onPointerUp)
          window.removeEventListener('pointercancel', onPointerUp)
          window.removeEventListener('blur', onPointerUp)
          canvas.removeEventListener('wheel', onWheel)
          document.removeEventListener('pointerdown', onDocumentPointerDown, true)
        }
      }, [sendControl, toDevice])

      const onKeyDown = useCallback((event) => {
        const ios = platformRef.current === 'ios'
        if (!running || (!ios && fullscreen)) return
        // 输入法组字中的按键由输入法自己处理。
        if (event.isComposing || composingRef.current || event.keyCode === 229) return
        if (ios) {
          // iOS：电脑键盘作为外接键盘逐键转发，拼音由手机输入法组字选字。
          // 只在最后动过画面时转发，且不转发到别的输入框里。
          if (!armedRef.current || isForeignEditable(event.target)) return
        } else if (event.target !== typingRef.current) {
          return
        }

        // Ctrl+空格：按手机的语言切换键处理（iOS 用 Caps Lock 切中英）。
        if (ios && event.ctrlKey && !event.altKey && !event.metaKey && event.code === 'Space') {
          sendControl({ kind: 'key', keycode: 58, metastate: 0 })
          event.preventDefault()
          event.stopPropagation()
          return
        }

        // 修饰键组合优先于输入法组字判断。
        if (event.ctrlKey || event.altKey || event.metaKey) {
          const modifierState =
            (event.shiftKey ? 0x1 : 0) |
            (event.altKey ? 0x02 : 0) |
            (event.ctrlKey ? 0x1000 : 0) |
            (event.metaKey ? 0x10000 : 0)
          const combo = LETTER_OR_DIGIT[event.key.toLowerCase()]
          if (combo !== undefined) {
            sendControl({ kind: 'key', keycode: combo, metastate: modifierState })
            event.preventDefault()
            event.stopPropagation()
            return
          }
          // 非字母的修饰键组合落到特殊键分支：Ctrl+方向、Alt+方向等仍有作用。
        }

        // 输入法组字期间不逐字发送，等 compositionend 统一提交。
        if (event.isComposing || event.keyCode === 229) return

        // Esc：iOS 转发给手机（收起输入法/取消），安卓交还键盘焦点。
        if (event.key === 'Escape') {
          if (ios) {
            sendControl({ kind: 'key', keycode: 111, metastate: 0 })
            event.preventDefault()
            event.stopPropagation()
            return
          }
          event.target.blur()
          event.preventDefault()
          return
        }

        const special = {
          Enter: 66, NumpadEnter: 66, Backspace: 67, Delete: 112, Tab: 61,
          ' ': 62, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
          Home: 122, End: 123, PageUp: 92, PageDown: 93, Insert: 124
        }
        // 特殊键带的修饰状态（shift 选择、alt 等）。
        const metastate =
          (event.shiftKey ? 0x1 : 0) |
          (event.altKey ? 0x02 : 0) |
          (event.ctrlKey ? 0x1000 : 0) |
          (event.metaKey ? 0x10000 : 0)

        if (special[event.key] !== undefined) {
          sendControl({ kind: 'key', keycode: special[event.key], metastate })
          event.preventDefault()
          event.stopPropagation()
          return
        }

        // 非组字状态下的可打印字符直接注入，不依赖 input 事件。
        if (event.key.length === 1) {
          event.preventDefault()
          event.stopPropagation()
          sendControl({ kind: 'text', text: event.key })
        }
      }, [fullscreen, running, sendControl])

      useEffect(() => {
        if (!running) return undefined
        // 面板在跑就挂上捕获监听；按键是否归手机由 onKeyDown 里「焦点是不是隐藏输入框」决定。
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [onKeyDown, running])

      const platformDevices = (status?.devices ?? []).filter(
        (device) => (device.platform ?? 'android') === platform
      )
      const devices = platformDevices.filter((device) => device.state === 'device')
      const unauthorized = platformDevices.filter((device) => device.state === 'unauthorized')
      const adbReady = Boolean(status?.adb?.ok)
      const iosReady = Boolean(status?.ios?.ok)
      const providerReady = platform === 'ios' ? iosReady : adbReady

      const activeDeviceName = useMemo(() => {
        if (meta.deviceName) return meta.deviceName
        const matched = devices.find((item) => item.serial === serial)
        if (matched?.model) return String(matched.model).replace(/_/g, ' ')
        if (serial.startsWith('wifi:')) return platform === 'ios' ? 'iPhone (Wi-Fi)' : serial
        return serial
      }, [devices, meta.deviceName, platform, serial])

      const frameCaption = useMemo(() => {
        if (!running) return autoConnecting ? '自动连接中…' : '未连接'
        const size = sizeRef.current
        // 帧率由引擎统计。
        return `${activeDeviceName} · ${size.width}×${size.height} · ${stats.fps}fps`
      }, [activeDeviceName, autoConnecting, running, stats])

      const switchPlatform = (next) => {
        if (running || next === platform) return
        platformTouched = true
        preferredPlatform = next
        platformRef.current = next
        setPlatform(next)
        setPairing(false)
        setIosAddressOpen(false)
        setError('')
        setSerial(pickSerialForPlatform(status?.devices ?? [], next, ''))
      }

      const renderToolButton = ([label, message]) => {
        const displayLabel = platform === 'ios' && message.kind === 'rotate'
          ? (Math.abs(meta.rotation ?? 0) % 180 === 90 ? '切竖屏' : '切横屏')
          : label
        const iconName = iconForTool(label, message)
        return h('button', {
          key: label,
          className: 'dpm-btn',
          title: displayLabel,
          disabled: !running || (platform === 'ios' && iosToolBusy && ['app-switcher', 'rotate'].includes(message.kind)),
          onClick: () => {
            if (message.kind === 'fullscreen') {
              enterFullscreen()
              return
            }
            if (platform === 'ios' && ['app-switcher', 'rotate'].includes(message.kind)) {
              if (iosToolPending.current) return
              iosToolPending.current = true
              setIosToolBusy(true)
              sendControl(message).finally(() => {
                iosToolPending.current = false
                setIosToolBusy(false)
              })
              return
            }
            sendControl(message)
          }
        }, [
          iconName ? h(ToolIcon, { key: 'icon', name: iconName, size: 12 }) : null,
          h('span', { key: 'text' }, displayLabel)
        ])
      }

      const allToolGroups = toolGroupsFor(platform)
      const navGroup = allToolGroups.find((group) => group.id === 'nav')
      const utilityGroups = allToolGroups.filter((group) => group.id !== 'nav')
      const iosOffline = !running && platform === 'ios' && devices.some((device) => device.serial === serial && device.online === false)
      const emptyBadgeTone = (!providerReady || unauthorized.length > 0)
        ? 'dpm-empty-device__badge dpm-empty-device__badge--warn'
        : (devices.length > 0 ? 'dpm-empty-device__badge dpm-empty-device__badge--ready' : 'dpm-empty-device__badge')
      const statusDotClass = running
        ? 'dpm-status__dot dpm-status__dot--live'
        : (busy || autoConnecting ? 'dpm-status__dot dpm-status__dot--busy' : 'dpm-status__dot')

      return h('div', { className: 'dpm-panel' }, [
        h('div', { key: 'header', className: 'dpm-header' }, [
          h('div', { key: 'bar', className: 'dpm-row' }, [
            h('div', {
              key: 'platform',
              className: 'dpm-seg',
              role: 'tablist',
              'aria-label': '设备平台'
            }, [
              h('button', {
                key: 'android',
                type: 'button',
                role: 'tab',
                'aria-selected': platform === 'android',
                className: platform === 'android' ? 'dpm-seg__btn dpm-seg__btn--active' : 'dpm-seg__btn',
                disabled: running,
                onClick: () => switchPlatform('android')
              }, '安卓'),
              h('button', {
                key: 'ios',
                type: 'button',
                role: 'tab',
                'aria-selected': platform === 'ios',
                className: platform === 'ios' ? 'dpm-seg__btn dpm-seg__btn--active' : 'dpm-seg__btn',
                disabled: running,
                onClick: () => switchPlatform('ios')
              }, 'iOS')
            ]),
            h('select', {
              key: 'pick',
              className: 'dpm-field dpm-select',
              value: serial,
              onChange: (event) => {
                const next = event.target.value
                preferredSerialByPlatform[platform] = next
                setSerial(next)
              },
              disabled: running,
              style: { flex: '1 1 auto' }
            }, devices.length === 0
              ? [h('option', { key: 'none', value: '' }, providerReady
                  ? '未检测到设备'
                  : (platform === 'ios' ? '驱动未就绪' : 'adb 不可用'))]
              : devices.map((device, index) => {
                  // 只在同型号有多台时才加序号区分，不把 UDID 这类长串丢给用户看。
                  const sameModel = devices.filter((item) => (item.model || '') === (device.model || '')).length > 1
                  // 安卓的 model 来自 adb devices -l（Pixel_7 这类下划线是空格写法）。
                  const base = (device.model ? String(device.model).replace(/_/g, ' ') : '')
                    || (platform === 'ios' ? 'iPhone' : '安卓设备')
                  const suffix = sameModel ? ` #${index + 1}` : ''
                  const state = device.online === true ? ' · 在线' : device.online === false ? ' · 离线' : ''
                  return h('option', { key: device.serial, value: device.serial }, `${base}${suffix}${state}`)
                })),
            running
              ? h('button', { key: 'dis', className: 'dpm-btn dpm-btn--disconnect', onClick: disconnect }, '断开')
              : h('button', {
                  key: 'con',
                  className: 'dpm-btn dpm-btn--primary',
                  onClick: () => connect(),
                  // 自动重开期间禁用。
                  disabled: !serial || Boolean(busy) || autoConnecting,
                  title: autoConnecting ? '系统正在自动连接，链路恢复后会自动接上' : ''
                }, busy || (autoConnecting ? '自动连接中' : '连接'))
          ]),
          h('div', { key: 'frame', className: 'dpm-subbar' }, [
            h('div', { key: 'status', className: 'dpm-status' }, [
              h('span', { key: 'dot', className: statusDotClass }),
              running
                ? h('span', {
                    key: 'cap',
                    className: 'dpm-caption dpm-caption--live',
                    title: renderMode ? `${frameCaption} · ${renderMode}` : frameCaption
                  }, [
                    h('span', { key: 'name' }, activeDeviceName),
                    h('span', { key: 'meta', className: 'dpm-caption__meta' }, ` · ${sizeRef.current.width}×${sizeRef.current.height} · ${stats.fps}fps`)
                  ])
                : h('span', { key: 'cap', className: 'dpm-caption', title: frameCaption }, frameCaption)
            ]),
            h('div', { key: 'ctrls', className: 'dpm-stream-ctrls' }, [
              h('select', {
                key: 'quality',
                className: 'dpm-field dpm-field--compact dpm-select',
                value: String(quality),
                style: { flex: 'none' },
                onChange: (event) => {
                  const value = Number(event.target.value)
                  setQuality(value)
                  // 切画质需要重连会话。
                  if (running) connect(value)
                },
                title: '画面长边像素，卡就往下调'
              }, [
                h('option', { key: '720', value: '720' }, '流畅'),
                h('option', { key: '1080', value: '1080' }, '标准'),
                h('option', { key: '1600', value: '1600' }, '高清')
              ]),
              h('button', {
                key: 'rebuild',
                className: 'dpm-btn dpm-btn--compact',
                disabled: !running,
                title: '画面花屏或卡住时请求新关键帧',
                onClick: () => {
                  // 丢弃解码器并重连流，由宿主重发 SPS/PPS 与关键帧。
                  postEngine({ type: 'reset' })
                }
              }, [
                h(ToolIcon, { key: 'icon', name: 'rebuild', size: 12 }),
                h('span', { key: 'text' }, '重建画面')
              ]),
              h('button', {
                key: 'rebuild-audio',
                className: 'dpm-btn dpm-btn--compact',
                disabled: !running || meta.audio === false || audioRebuilding,
                title: '切换应用后无声时重新建立音频流',
                onClick: rebuildAudio
              }, [
                h(ToolIcon, { key: 'icon', name: 'rebuild', size: 12 }),
                h('span', { key: 'text' }, audioRebuilding ? '重建中…' : '重建音频')
              ]),
              h('div', {
                key: 'audio-ctrl',
                className: meta.audio === false
                  ? 'dpm-audio-ctrl dpm-audio-ctrl--disabled'
                  : 'dpm-audio-ctrl'
              }, [
                h('button', {
                  key: 'audio',
                  className: 'dpm-btn dpm-btn--icon dpm-btn--compact dpm-btn--audio',
                  onClick: () => {
                    // 只切换电脑侧静音，不挂起 AudioContext，也不改手机音量。
                    const next = !audioOn
                    if (next && volume === 0) {
                      applyVolume(lastVolumeRef.current || 100)
                      return
                    }
                    postEngine({ type: 'mute', muted: !next })
                    if (next) audioRef.current.context?.resume?.()?.catch?.(() => {})
                    setAudioOn(next)
                  },
                  title: meta.audio === false
                    ? (platform === 'ios'
                        ? '当前环境缺少 AAC-ELD 解码器，iPhone 声音无法转发'
                        : '该设备不支持音频转发')
                    : (audioOn && volume > 0 ? '静音（仅电脑播放）' : '取消静音（仅电脑播放）'),
                  disabled: meta.audio === false,
                  'aria-label': audioOn && volume > 0 ? '关闭声音' : '打开声音',
                  'aria-pressed': audioOn && volume > 0
                }, h(SpeakerIcon, { muted: !audioOn || volume === 0 })),
                h('input', {
                  key: 'volume',
                  type: 'range',
                  min: 0,
                  max: 100,
                  step: 1,
                  value: audioOn ? volume : 0,
                  className: 'dpm-volume',
                  style: { '--dpm-vol': `${audioOn ? volume : 0}%` },
                  disabled: meta.audio === false,
                  title: `电脑播放音量：${audioOn ? volume : 0}%`,
                  'aria-label': '电脑播放音量',
                  onChange: (event) => applyVolume(Number(event.target.value))
                })
              ])
            ])
          ])
        ]),
        iosOffline
          ? h('div', { key: 'offline', className: 'dpm-banner dpm-note' },
              '无线地址暂时不可达。可以手填手机当前的 IP，或插线再点「转无线」。')
          : null,
        running && busy.length > 0 ? h('div', { key: 'busy', className: 'dpm-banner dpm-note' }, busy) : null,
        notice.length > 0 ? h('div', { key: 'notice', className: 'dpm-banner dpm-note' }, notice) : null,
        controlError.length > 0
          ? h('div', { key: 'cerr', className: 'dpm-banner dpm-warn' }, `控制失败：${controlError}`)
          : null,
        error.length > 0
          ? h('div', { key: 'err', className: 'dpm-banner dpm-error' }, error)
          : null,
        h('div', {
          key: 'stage',
          ref: boxRef,
          tabIndex: -1,
          'data-render-mode': running ? (renderMode || 'pending') : 'idle',
          ...(fullscreen ? { 'data-window-drag-exclude': '' } : {}),
          className: fullscreen
            ? 'dpm-stage dpm-stage--fullscreen'
            : (running ? 'dpm-stage dpm-stage--running' : 'dpm-stage')
        }, [

          h('textarea', {
            key: 'keyboard',
            ref: typingRef,
            'aria-hidden': true,
            onKeyDown,
            onInput: (event) => {
              if (event.nativeEvent?.isComposing || composingRef.current) return
              const value = event.target.value
              if (value.length === 0) return
              event.target.value = ''
              sendText(value)
            },
            onCompositionStart: () => {
              composingRef.current = true
              setPreedit('')
            },
            onCompositionUpdate: (event) => {
              setPreedit(event.data ?? '')
            },
            onCompositionEnd: (event) => {
              composingRef.current = false
              setPreedit('')
              const value = event.data ?? event.target.value ?? ''
              event.target.value = ''
              if (value.length > 0) sendText(value)
            },
            onBlur: () => {
              composingRef.current = false
              setPreedit('')
            },
            style: {
              position: 'absolute',
              left: '12%',
              bottom: '16%',
              width: '60%',
              height: 1,
              padding: 0,
              margin: 0,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: 'transparent',
              // 输入框保持可见。
              opacity: 1,
              resize: 'none',
              caretColor: 'transparent',
              cursor: 'default',
              zIndex: 2,
              // 这个组字框只给安卓用，不占点击区域。
              display: platform === 'ios' || !running ? 'none' : 'block'
            }
          }),
          h('video', {
            key: `video-${epoch}`,
            ref: videoRef,
            muted: true,
            autoPlay: true,
            playsInline: true,
            style: {
              position: 'absolute',
              left: '50%',
              top: '50%',
              objectFit: 'contain',
              borderRadius: 0,
              display: running && videoMode && canvasReady ? 'block' : 'none',
              transform: 'translate(-50%, -50%)',
              pointerEvents: 'none'
            }
          }),
          h('canvas', {
            key: `canvas-${epoch}`,
            ref: canvasRef,
            tabIndex: -1,
            onKeyDown,
            style: {
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              display: running && canvasReady && !videoMode ? 'block' : 'none',
              touchAction: 'none',
              outline: 'none'
            }
          }),
          running && preedit.length > 0 ? h('div', {
            key: 'ime',
            style: {
              position: 'absolute',
              left: '50%',
              bottom: '17%',
              transform: 'translateX(-50%)',
              maxWidth: 'calc(100% - 24px)',
              padding: '4px 12px',
              borderRadius: 8,
              background: 'rgba(24, 27, 34, 0.88)',
              backdropFilter: 'blur(10px)',
              border: '0.5px solid rgba(255, 255, 255, 0.18)',
              color: '#f3f5f8',
              boxShadow: '0 4px 16px rgba(0, 0, 0, 0.4)',
              fontSize: 13,
              lineHeight: 1.4,
              letterSpacing: 1,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              pointerEvents: 'none',
              zIndex: 3
            }
          }, preedit) : null,
          fullscreen ? h('button', {
            key: 'exit-fullscreen',
            className: 'dpm-btn dpm-exit',
            onClick: exitFullscreen
          }, [
            h(ToolIcon, { key: 'icon', name: 'exit-fullscreen', size: 13 }),
            h('span', { key: 'text' }, '退出全屏')
          ]) : null,
          running ? null : h('div', {
            key: 'hint',
            className: 'dpm-hint'
          }, h('div', { className: 'dpm-empty-device' }, [
            h('span', { key: 'notch', className: 'dpm-empty-device__notch' }),
            h('div', { key: 'badge', className: emptyBadgeTone },
              h(ToolIcon, { name: 'phone', size: 18 })),
            h('div', { key: 'text', className: 'dpm-empty-device__text' }, autoConnecting
              ? '系统正在自动连接…'
              : platform === 'ios'
                ? (status?.ios?.preparing
                    ? (status.ios.preparingMessage || '首次连接，正在下载 iOS 运行时…')
                    : iosReady
                      ? (unauthorized.length > 0
                          ? '请在 iPhone 上点「信任此电脑」并输入锁屏密码'
                          : devices.length > 0
                            ? (serial.startsWith('wifi:') ? 'iPhone 已配对，点右上「连接」尝试无线投屏' : '已发现 iPhone，点右上「连接」开始投屏')
                            : '插上 iPhone 并解锁，首次连接点击「信任此电脑」')
                      : (status?.ios?.error || '未检测到 Apple 驱动服务，请先安装 Apple Devices 或 iTunes'))
                : adbReady
                  ? (unauthorized.length > 0
                      ? '手机上弹出过「允许 USB 调试吗？」，点允许后重试'
                      : devices.length > 0
                        ? '已发现设备，点右上「连接」开始投屏'
                        : '插上手机，打开开发者选项里的「USB 调试」，然后点连接')
                  : (status?.adb?.preparing
                      ? '首次运行，正在下载 adb（约 8 MB）…'
                      : `adb 不可用：${status?.adb?.error ?? '未找到 adb'}。可在插件目录执行 npm run fetch:tools，或在配置里填 adbPath。`)),
            h('span', { key: 'bar', className: 'dpm-empty-device__bar' })
          ]))
        ]),
        h('div', { key: 'dock', className: 'dpm-dock' }, [
          navGroup ? h('div', { key: 'nav', className: 'dpm-nav-bar' },
            navGroup.items.map(renderToolButton)) : null,
          h('div', { key: 'tools', className: 'dpm-tools' }, utilityGroups.flatMap((group, index) => [
            index === 0 ? null : h('span', { key: `${group.id}-sep`, className: 'dpm-tools__sep' }),
            h('div', {
              key: group.id,
              className: group.id === 'volume'
                ? 'dpm-tools__group dpm-tools__group--volume'
                : 'dpm-tools__group',
              style: group.id === 'volume' ? undefined : { flexGrow: group.items.length, flexBasis: 0 }
            }, group.items.map(renderToolButton))
          ])),
          h('div', { key: 'wire', className: 'dpm-wire' }, [
            h('button', {
              key: 'tcpip',
              className: 'dpm-btn',
              disabled: !serial || serial.includes(':') || Boolean(busy),
              title: platform === 'ios' ? '通过 USB 配置 iPhone 无线连接' : '把 USB 调试切到无线并自动连上',
              onClick: toWireless
            }, [
              h(ToolIcon, { key: 'icon', name: 'wifi', size: 12 }),
              h('span', { key: 'text' }, '转无线')
            ]),
            platform === 'android' ? h('button', {
              key: 'pair',
              className: pairing ? 'dpm-btn dpm-btn--active' : 'dpm-btn',
              disabled: Boolean(busy),
              'aria-expanded': pairing,
              onClick: togglePairing
            }, [
              h(ToolIcon, { key: 'icon', name: 'pair', size: 12 }),
              h('span', { key: 'text' }, '配对')
            ]) : h('button', {
              key: 'ios-address',
              className: iosAddressOpen ? 'dpm-btn dpm-btn--active' : 'dpm-btn',
              disabled: running || Boolean(busy) || autoConnecting,
              'aria-expanded': iosAddressOpen,
              onClick: () => setIosAddressOpen((open) => !open)
            }, [
              h(ToolIcon, { key: 'icon', name: 'pair', size: 12 }),
              h('span', { key: 'text' }, '手填地址')
            ]),
            h('button', {
              key: 'drop',
              className: 'dpm-btn',
              disabled: Boolean(busy) || !wirelessAddress,
              title: platform === 'ios' ? '停止无线投屏或取消重连，保留配对' : '断开电脑与设备之间的无线通道',
              onClick: dropWireless
            }, [
              h(ToolIcon, { key: 'icon', name: 'unlink', size: 12 }),
              h('span', { key: 'text' }, '断开连接')
            ])
          ]),
          iosAddressOpen && platform === 'ios' && !running ? h('form', {
            key: 'ios-address-form',
            className: 'dpm-pair',
            onSubmit: (event) => {
              event.preventDefault()
              if (manualIosSerial && iosAddress.trim() && !busy && !autoConnecting) {
                connect(quality, iosAddress.trim())
              }
            }
          }, [
            h('div', { key: 'address', className: 'dpm-row' }, [
              h('input', {
                key: 'ip',
                className: 'dpm-field',
                'aria-label': 'iPhone 无线 IP 地址',
                placeholder: 'iPhone 当前的 IP 地址',
                value: iosAddress,
                maxLength: 15,
                disabled: Boolean(busy),
                onChange: (event) => setIosAddress(event.target.value),
                style: { flex: '1 1 auto' }
              }),
              h('button', {
                key: 'connect',
                type: 'submit',
                className: 'dpm-btn dpm-btn--primary',
                disabled: !iosAddress.trim() || Boolean(busy) || autoConnecting
              }, '连接')
            ])
          ]) : null,
          pairing && platform === 'android' ? h('div', { key: 'pair', className: 'dpm-pair' }, [
            h('input', {
              key: 'addr',
              className: 'dpm-field',
              value: pairAddress,
              placeholder: '配对地址：192.168.1.5:37123',
              onChange: (event) => setPairAddress(event.target.value)
            }),
            h('div', { key: 'code', className: 'dpm-row' }, [
              h('input', {
                key: 'digits',
                className: 'dpm-field',
                value: pairCode,
                inputMode: 'numeric',
                maxLength: 6,
                placeholder: '6 位配对码',
                onChange: (event) => setPairCode(event.target.value.replace(/\D/g, '').slice(0, 6)),
                style: { flex: '1 1 auto' }
              }),
              h('button', {
                key: 'go',
                className: 'dpm-btn dpm-btn--primary',
                disabled: Boolean(busy) || !pairAddress.trim() || pairCode.length !== 6,
                onClick: pairDevice
              }, '配对'),
              h('button', {
                key: 'cancel',
                className: 'dpm-btn',
                disabled: Boolean(busy),
                onClick: closePairing
              }, '取消')
            ]),
            pairNote.length > 0 ? h('div', { key: 'note', className: 'dpm-banner dpm-note' }, pairNote) : null,
            pairNote.length > 0 ? h('div', { key: 'link', className: 'dpm-row' }, [
              h('input', {
                key: 'link-addr',
                className: 'dpm-field',
                value: pairConnect,
                placeholder: '连接地址：192.168.1.5:41234',
                onChange: (event) => setPairConnect(event.target.value),
                style: { flex: '1 1 auto' }
              }),
              h('button', {
                key: 'link-go',
                className: 'dpm-btn',
                disabled: Boolean(busy) || !pairConnect.trim(),
                onClick: connectPairAddress
              }, '连接')
            ]) : null
          ]) : null
        ])
      ])
    }

    function apply(ctx) {
      ctx.effect(() => mountStyles(), 'phone-mirror: styles')

      // 各会话共用一条宿主连接：侧栏展开时手机页签跟随到新会话；最后一个页签关闭才断开。
      ctx.inject(['sidebarRight'], (owner) => {
        const right = owner.get('sidebarRight')
        let follow = false
        owner.effect(() => {
          let mounted
          const sync = () => {
            const next = right.mounted?.getSnapshot?.()
            if (!next) return
            const changed = mounted !== undefined && mounted !== next
            mounted = next
            const mine = (right.openTabs?.getSnapshot?.() ?? []).some(
              (entry) => entry.sessionId === next && entry.kind === TAB_KIND
            )
            if (mine) {
              follow = true
              return
            }
            if (changed && follow && right.isExpanded?.()) {
              try { right.openTab?.(TAB_KIND) } catch {}
            }
          }
          const dispose = right.mounted?.subscribe?.(sync)
          sync()
          return () => dispose?.()
        }, 'phone-mirror: follow tab')
        owner.effect(() => right.registerCloseHandler(TAB_KIND, (sessionId, tab) => {
          // 只有同一侧栏里还开着手机页签，才算仍有人在用这条连接。
          const open = right.openTabs?.getSnapshot?.() ?? []
          const sameSidebar = open.filter((entry) => entry.kind === TAB_KIND && entry.sessionId === sessionId)
          if (sameSidebar.some((entry) => entry.tabId !== tab.id)) return
          follow = false
          fetch(`${BASE}/disconnect`, { method: 'POST', keepalive: true }).catch(() => {})
        }), 'phone-mirror: close handler')
      })

      ctx.inject(['sidebarRightTabs'], (owner) => {
        const tabs = owner.get('sidebarRightTabs')
        const title = () => '手机'
        owner.effect(() => tabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          keepMounted: true,
          title,
          guide: [{ id: TAB_ID, order: 120, title }]
        }), 'phone-mirror: sidebar tab type')

        const register = owner.slots.register.bind(owner.slots)
        owner.slots.inject('sidebar.right.pane.tab', () => register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          inject: () => ({})
        }, PhonePanel))
      })
    }

    exports.apply = apply
    exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight']
    return module.exports
  }
})
