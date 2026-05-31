/**
 * VoiceInput — 纯 TypeScript 免提语音输入模块
 *
 * 零 Electron 依赖，可在任何现代浏览器/WebView 中运行。
 * 宿主 App 只需实现 VoiceInputHost 接口即可接入。
 */

// ============================================================
// 1. 宿主接口 — 应用层需要实现的契约
// ============================================================

/** 语音输入设置 */
export interface VoiceInputSettings {
  enabled: boolean
  engine: 'webspeech' | 'doubao'
  handsfree: boolean
  /** 静音超时 (ms)，0 禁用 */
  vadStopTimeoutMs: number
  /** 最短录音时长 (ms) */
  vadMinRecordMs: number
  /** 自动发送 */
  autoSendEnabled: boolean
}

/** App 设置存储 */
export interface VoiceInputConfig {
  getSettings(): Promise<VoiceInputSettings> | VoiceInputSettings
  onSettingsChanged(cb: (s: VoiceInputSettings) => void): () => void
  /** 仅 Doubao 引擎需要 */
  doubao?: {
    appId: string
    accessToken: string
    resourceId: string
    endpoint?: string
  }
}

/** 宿主 App 必须提供的功能 */
export interface VoiceInputHost {
  config: VoiceInputConfig

  /** 输出识别结果文本（粘贴到光标 / 写入输入框 / 存入剪贴板） */
  commitText(text: string): Promise<{ mode: string; message: string }>

  /** 发送消息到 AI 会话（可选，默认只 commit） */
  sendMessage?(text: string): Promise<void>

  /** 麦克风权限 */
  checkPermission?(): Promise<{ status: 'granted' | 'denied' | 'not-determined' }>
  requestPermission?(): Promise<{ status: 'granted' | 'denied' }>

  /** 日志 */
  log?(level: 'info' | 'warn' | 'error', msg: string, ...args: unknown[]): void
}

// ============================================================
// 2. ASR Provider 接口
// ============================================================

export interface ASRCallbacks {
  onTranscript: (text: string) => void
  onState: (state: string, msg?: string) => void
  onVolume?: (peak: number) => void
  /** ASR 自然结束（如静音超时） */
  onEnd?: (text: string) => void
  onError?: (msg: string) => void
}

export interface ASRProvider {
  start(cb: ASRCallbacks): Promise<void>
  stop(): Promise<string>
  cancel(): Promise<void>
  dispose(): void
}

// ============================================================
// 3. ASR 引擎实现 — Doubao (WebSocket)
// ============================================================

function floatTo16BitPcm(input: Float32Array): ArrayBuffer {
  const buf = new ArrayBuffer(input.length * 2)
  const view = new DataView(buf)
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]))
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }
  return buf
}

function buildAudioFrame(audio: Buffer, isLast: boolean): Buffer {
  const FLAG = isLast ? 0x04 : 0x00
  const header = Buffer.alloc(8)
  header.writeUInt32BE(0x01, 0)     // version
  header.writeUInt32BE(FLAG, 4)     // flags
  const body = Buffer.from(audio)
  const payload = Buffer.concat([header, body])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(payload.length + 4, 0)
  return Buffer.concat([len, Buffer.from([0x01, 0x00, 0x00, 0x00]) , payload])
}

const DEFAULT_DOUBAO_ENDPOINT = 'wss://openspeech.bytedance.com/api/v1/asr'

export interface DoubaoConfig {
  appId: string
  accessToken: string
  resourceId: string
  endpoint?: string
}

export class DoubaoProvider implements ASRProvider {
  private ws: WebSocket | null = null
  private sessionId = ''
  private cb: ASRCallbacks | null = null
  private _text = ''
  private stream: MediaStream | null = null
  private ctx: AudioContext | null = null
  private proc: ScriptProcessorNode | null = null
  private stopped = false

  constructor(private cfg: DoubaoConfig) {}

  async start(cb: ASRCallbacks): Promise<void> {
    this.cb = cb; this._text = ''; this.stopped = false
    this.sessionId = crypto.randomUUID()

    await this.connectWS()
    await this.startCapture()
  }

  private connectWS(): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = this.cfg.endpoint || DEFAULT_DOUBAO_ENDPOINT
      this.ws = new WebSocket(url, [], {
        headers: {
          'X-Api-App-Key': this.cfg.appId,
          'X-Api-Access-Key': this.cfg.accessToken,
          'X-Api-Resource-Id': this.cfg.resourceId,
        },
      } as any)

      const timer = setTimeout(() => { this.ws?.close(); reject(new Error('连接超时')) }, 10000)

      this.ws.onopen = () => {
        clearTimeout(timer)
        this.ws!.send(buildAudioFrame(Buffer.alloc(0), false)) // client request
        resolve()
      }
      this.ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data as string)
          if (data.result) this._text = data.result.map((r: any) => r.text).join('')
          if (data.is_final) this.cb?.onTranscript(this._text)
        } catch {}
      }
      this.ws.onerror = () => { clearTimeout(timer); reject(new Error('WS 连接失败')) }
    })
  }

  private async startCapture(): Promise<void> {
    const ACTX = (window as any).AudioContext ?? (window as any).webkitAudioContext
    if (!ACTX || !navigator.mediaDevices?.getUserMedia) return
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: { ideal: 1 }, echoCancellation: { ideal: true }, noiseSuppression: { ideal: true } } })
      if (this.stopped) { s.getTracks().forEach(t => t.stop()); return }
      this.stream = s
      const ac = new ACTX(); this.ctx = ac
      const src = ac.createMediaStreamSource(s)
      const proc = ac.createScriptProcessor(4096, 1, 1); this.proc = proc
      const CHUNK = 6400

      proc.onaudioprocess = (ev: any) => {
        if (this.stopped || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
        const inp = ev.inputBuffer.getChannelData(0)
        let peak = 0
        for (let i = 0; i < inp.length; i++) peak = Math.max(peak, Math.abs(inp[i] ?? 0))
        this.cb?.onVolume?.(Math.min(1, peak * 4))

        const pcm = floatTo16BitPcm(inp)
        // 分片发送
        let offset = 0
        while (offset < pcm.byteLength) {
          const end = Math.min(offset + CHUNK, pcm.byteLength)
          this.ws.send(buildAudioFrame(Buffer.from(pcm.slice(offset, end)), false))
          offset = end
        }
      }
      src.connect(proc); proc.connect(ac.destination)
      if (ac.state === 'suspended') await ac.resume()
    } catch { this.cb?.onError?.('麦克风不可用') }
  }

  async stop(): Promise<string> {
    this.stopped = true
    this.proc?.disconnect(); this.proc = null
    this.ctx?.close().catch(() => {}); this.ctx = null
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = null

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(buildAudioFrame(Buffer.alloc(0), true))
      this.ws.close()
    }
    this.ws = null
    return this._text.trim()
  }

  async cancel(): Promise<void> {
    this.stopped = true
    this.proc?.disconnect(); this.proc = null
    this.ctx?.close().catch(() => {}); this.ctx = null
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = null
    this.ws?.close(); this.ws = null
    this._text = ''
  }

  dispose(): void { this.cancel().catch(() => {}) }
}

// ============================================================
// 4. ASR 引擎实现 — Web Speech API
// ============================================================

const SpeechCtor = ((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition) as (new () => any) | undefined

export class WebSpeechProvider implements ASRProvider {
  private rec: any = null
  private cb: ASRCallbacks | null = null
  private _text = ''
  private disposed = false

  async start(cb: ASRCallbacks): Promise<void> {
    if (!SpeechCtor) { cb.onError?.('浏览器不支持 SpeechRecognition'); return }
    this.cb = cb; this._text = ''; this.disposed = false

    const r = new SpeechCtor()
    this.rec = r
    r.continuous = true; r.interimResults = true; r.lang = 'zh-CN'; r.maxAlternatives = 1

    r.onresult = (ev: any) => {
      if (this.disposed) return
      let final = '', interim = ''
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i]; if (!res) continue
        const t = res[0]?.transcript ?? ''
        if (res.isFinal) { final += t; this._text += t } else interim += t
      }
      if (final || interim) cb.onTranscript(this._text + interim)
    }

    r.onerror = (ev: any) => {
      if (this.disposed) return
      if (ev.error === 'no-speech' || ev.error === 'aborted') return
      cb.onError?.(`识别错误: ${ev.error}`)
    }

    r.onend = () => {
      if (this.disposed) return
      cb.onEnd?.(this._text.trim())
    }

    try { r.start() } catch { cb.onError?.('启动失败') }
  }

  async stop(): Promise<string> {
    try { this.rec?.stop() } catch {}
    await new Promise(r => setTimeout(r, 150))
    return this._text.trim()
  }

  async cancel(): Promise<void> {
    try { this.rec?.abort() } catch {}
    this._text = ''
  }

  dispose(): void {
    this.disposed = true
    try { this.rec?.abort() } catch {}
    this.rec = null; this.cb = null
  }
}

// ============================================================
// 5. VAD 检测器 — 纯 Web Audio API
// ============================================================

export interface VADCallbacks {
  onVolume: (peak: number) => void
  onSpeechStart: (ringBuffer: ArrayBuffer) => void
}

export class VADetector {
  private ctx: AudioContext | null = null
  private proc: ScriptProcessorNode | null = null
  private stream: MediaStream | null = null
  private running = false

  private ring: Int16Array
  private ringIdx = 0
  private consecutive = 0
  private lastActivate = 0

  constructor(
    private cb: VADCallbacks,
    private threshold = 0.02,
    private cooldownMs = 2000,
    private ringSec = 3,
  ) {
    this.ring = new Int16Array(16000 * this.ringSec)
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    const ACTX = (window as any).AudioContext ?? (window as any).webkitAudioContext
    if (!ACTX || !navigator.mediaDevices?.getUserMedia) return

    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: { ideal: 1 }, echoCancellation: { ideal: true }, noiseSuppression: { ideal: true } },
      })
      if (!this.running) { s.getTracks().forEach(t => t.stop()); return }
      this.stream = s
      const ac = new ACTX(); this.ctx = ac
      const src = ac.createMediaStreamSource(s)
      const RS = this.ring.length
      const proc = ac.createScriptProcessor(2048, 1, 1); this.proc = proc

      proc.onaudioprocess = (ev: any) => {
        if (!this.running) return
        const inp = ev.inputBuffer.getChannelData(0)
        let peak = 0
        for (let i = 0; i < inp.length; i++) peak = Math.max(peak, Math.abs(inp[i] ?? 0))

        // ring buffer
        for (let i = 0; i < inp.length; i++) {
          const v = Math.max(-1, Math.min(1, inp[i] ?? 0))
          this.ring[this.ringIdx] = v < 0 ? v * 0x8000 : v * 0x7fff
          this.ringIdx = (this.ringIdx + 1) % RS
        }

        // VAD
        const now = performance.now()
        if (peak >= this.threshold && now - this.lastActivate > this.cooldownMs) {
          this.consecutive++
          if (this.consecutive >= 1) {
            this.consecutive = 0; this.lastActivate = now
            const copy = new Int16Array(RS)
            const older = this.ring.subarray(this.ringIdx)
            const newer = this.ring.subarray(0, this.ringIdx)
            copy.set(older, 0); copy.set(newer, older.length)
            this.ring.fill(0); this.ringIdx = 0
            this.cb.onSpeechStart(copy.buffer as ArrayBuffer)
          }
        } else { this.consecutive = 0 }

        this.cb.onVolume(Math.min(1, peak * 4))
      }
      src.connect(proc); proc.connect(ac.destination)
      if (ac.state === 'suspended') await ac.resume()
    } catch { this.running = false }
  }

  stop(): void {
    this.running = false
    this.proc?.disconnect(); this.proc = null
    this.ctx?.close().catch(() => {}); this.ctx = null
    this.stream?.getTracks().forEach(t => t.stop()); this.stream = null
  }

  get isRunning(): boolean { return this.running }
}

// ============================================================
// 6. 主控制器 — 编排 VAD + ASR + 输出
// ============================================================

export class VoiceInputController {
  private vad: VADetector | null = null
  private provider: ASRProvider | null = null
  private host: VoiceInputHost
  private settings: VoiceInputSettings = emptySettings()
  private unsubSettings: (() => void) | null = null
  private committed = false
  private _mode: 'idle' | 'recording' | 'stopping' = 'idle'

  /** 当前状态变更回调（UI 层用） */
  onStateChange?: (mode: string, volume: number, text: string, msg: string) => void
  /** 当前音量（供 UI 层音量柱用） */
  onVolume?: (peak: number) => void

  constructor(host: VoiceInputHost) {
    this.host = host
  }

  private log(...args: unknown[]) { this.host.log?.('info', '[VoiceInput]', ...args) }

  /** 初始化：读取设置、监听变更、启动 VAD */
  async init(): Promise<void> {
    this.settings = await this.host.config.getSettings()
    this.unsubSettings = this.host.config.onSettingsChanged((s) => {
      this.settings = s
      this.syncVAD()
    })
    this.syncVAD()
  }

  /** 设置变更后同步 VAD 生命周期 */
  private syncVAD(): void {
    if (this.settings.handsfree && this.settings.enabled && this._mode === 'idle') {
      this.startVAD()
    } else if (!this.settings.handsfree || !this.settings.enabled) {
      this.stopVAD()
    }
  }

  /** 启动语音检测器 */
  private startVAD(): void {
    this.vad?.stop()
    this.vad = new VADetector({
      onVolume: (p) => { this.onVolume?.(p); this.onStateChange?.(this._mode, p, '', '') },
      onSpeechStart: (buf) => {
        this._mode = 'recording'
        this.handleSpeechStart().catch(() => {})
      },
    })
    this.vad.start().catch(() => {})
  }

  private stopVAD(): void {
    this.vad?.stop(); this.vad = null
    this.onVolume?.(0)
  }

  /** 检测到语音 → 启动 ASR */
  private async handleSpeechStart(): Promise<void> {
    this.committed = false; this._mode = 'recording'
    this.onStateChange?.(this._mode, 0, '', '正在监听...')

    const engine = this.settings.engine
    this.log(`启动 ASR: ${engine}`)

    if (engine === 'doubao') {
      const dc = this.host.config.doubao
      if (!dc?.appId || !dc?.accessToken || !dc?.resourceId) {
        this.onStateChange?.('error', 0, '', '豆包凭证未配置'); return
      }
      this.provider = new DoubaoProvider(dc)
    } else {
      this.provider = new WebSpeechProvider()
    }

    try {
      await this.provider.start({
        onTranscript: (t) => this.onStateChange?.(this._mode, 0, t, ''),
        onState: (_, msg) => { if (msg) this.onStateChange?.(this._mode, 0, '', msg) },
        onVolume: (p) => this.onVolume?.(p),
        onEnd: (t) => { if (t) this.finish(t) },
        onError: (msg) => this.onStateChange?.('error', 0, '', msg),
      })
    } catch { this.onStateChange?.('error', 0, '', 'ASR 启动失败') }
  }

  /** 停止录音（VAD 静音超时 / 手动） */
  async stop(): Promise<void> {
    if (this._mode !== 'recording') return
    this._mode = 'stopping'
    const p = this.provider
    if (!p) return
    const text = await p.stop().catch(() => '')
    this.finish(text)
  }

  /** 取消 */
  cancel(): void {
    this.provider?.cancel().catch(() => {})
    this.provider?.dispose(); this.provider = null
    this._mode = 'idle'
    this.onStateChange?.(this._mode, 0, '', '')
  }

  /** 处理最终文本 */
  private async finish(text: string): Promise<void> {
    if (this.committed) return; this.committed = true
    if (!text) { this._mode = 'idle'; this.syncVAD(); return }

    this._mode = 'stopping'
    this.onStateChange?.(this._mode, 0, text, '正在输出...')

    // 1) commit (粘贴/写入)
    const result = await this.host.commitText(text).catch(() => ({ message: '输出失败' }))
    this.onStateChange?.('completed', 0, text, result.message)

    // 2) auto-send (可选)
    if (this.settings.autoSendEnabled && this.host.sendMessage) {
      this.host.sendMessage(text).catch(() => {})
    }

    this.provider?.dispose(); this.provider = null
    this._mode = 'idle'

    // 延迟后 VAD 重启
    setTimeout(() => { this.onStateChange?.(this._mode, 0, '', ''); this.syncVAD() }, 2000)
  }

  /** 销毁 */
  destroy(): void {
    this.unsubSettings?.()
    this.provider?.dispose()
    this.stopVAD()
  }
}

// ============================================================
// 7. React 组件
// ============================================================

const h = (tag: string, attrs: Record<string, string>, ...children: any[]) => {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  for (const c of children) el.append(typeof c === 'string' ? document.createTextNode(c) : c)
  return el
}

/** 零依赖 React Portal 组件 — 直接操作 DOM */
export function mountVoiceInputUI(host: VoiceInputHost): { controller: VoiceInputController; unmount: () => void } {
  const controller = new VoiceInputController(host)
  const root = h('div', { style: 'position:fixed;bottom:16px;right:16px;z-index:99999;font-family:system-ui,sans-serif' })
  document.body.appendChild(root)

  let mode = 'idle', volume = 0, text = '', msg = ''
  let barsEl: HTMLElement | null = null
  let cardEl: HTMLElement | null = null

  function render() {
    root.innerHTML = ''
    const isIdle = mode === 'idle'
    const barContainer = h('div', { style: isIdle ? '' : 'display:none' })
    barsEl = barContainer

    const barInner = h('div', {
      style: `display:inline-flex;align-items:center;gap:3px;padding:8px 10px;border-radius:12px;border:1px solid #e4e4e7;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,0.06)`,
    })
    const hasAudio = volume > 0.02
    ;[0.4, 0.7, 0.5, 0.9, 0.6].forEach((s) => {
      const bar = h('span', {
        style: `width:3px;border-radius:2px;background:#22c55e;transition:all 75ms;height:${Math.max(3, Math.round(hasAudio ? volume * s * 14 : s * 14))}px;opacity:${hasAudio ? 0.9 : 0.35}`,
      })
      barInner.appendChild(bar)
    })
    barContainer.appendChild(barInner)
    root.appendChild(barContainer)

    if (!isIdle) {
      const borderColor = mode === 'error' ? '#f87171' : mode === 'completed' ? '#22c55e' : '#e4e4e7'
      cardEl = h('div', { style: `display:inline-block;width:340px;min-height:100px;border-radius:12px;border:2px solid ${borderColor};background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.1);overflow:hidden;animation:fadeIn 0.15s ease` })

      cardEl.innerHTML = `
        <style>@keyframes fadeIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}</style>
        <div style="padding:16px;display:flex;align-items:flex-start;gap:12px">
          <div style="width:28px;height:28px;border-radius:8px;display:flex;align-items:center;justify-content:center;flex-shrink:0;background:${mode === 'error' ? '#fef2f2' : mode === 'completed' ? '#f0fdf4' : '#f4f4f5'};color:${mode === 'error' ? '#ef4444' : mode === 'completed' : '#22c55e' : '#71717a'}">
            ${mode === 'stopping' ? '<svg style="animation:spin .6s linear infinite" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>' :
              mode === 'completed' ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>' :
              '<div style="display:flex;align-items:flex-end;gap:2px;height:12px">' +
              [0.5,1,0.7,0.9,0.4].map(s => `<span style="width:3px;border-radius:1px;background:#71717a;height:${Math.max(3, Math.round(volume * s * 15))}px"></span>`).join('') +
              '</div>'}
          </div>
          <div style="flex:1;min-width:0">
            <div style="display:flex;align-items:center;justify-content:space-between">
              <p style="margin:0;font-size:13px;font-weight:600;color:#27272a">${mode === 'stopping' ? '处理中' : msg || '完成'}</p>
              ${mode === 'recording' ? '<span style="font-size:10px;font-weight:600;color:#71717a;letter-spacing:0.05em">REC</span>' : ''}
            </div>
            <p style="margin:4px 0 0;font-size:12px;color:#71717a">${mode === 'recording' ? (msg || '聆听中...') : ''}</p>
          </div>
        </div>
        <div style="margin:0 16px;height:1px;background:#f4f4f5"></div>
        <div style="padding:12px 16px">
          <p style="margin:0;font-size:13px;line-height:1.6;color:${text ? '#3f3f46' : '#d4d4d8'};font-style:${text ? 'normal' : 'italic'}">${text || '等待语音...'}</p>
        </div>`
      root.appendChild(cardEl)
    }
  }

  controller.onStateChange = (m, v, t, ms) => {
    mode = m; volume = v; text = t; msg = ms
    render()
  }
  controller.onVolume = (p) => {
    volume = p; text = text; msg = msg
    if (mode === 'idle' && barsEl) {
      const bars = barsEl.querySelectorAll('span')
      const hasAudio = p > 0.02
      bars.forEach((bar, i) => {
        const s = [0.4, 0.7, 0.5, 0.9, 0.6][i]!
        ;(bar as HTMLElement).style.height = `${Math.max(3, Math.round(hasAudio ? p * s * 14 : s * 14))}px`
        ;(bar as HTMLElement).style.opacity = hasAudio ? '0.9' : '0.35'
      })
    }
  }

  controller.init().catch(() => {})

  return {
    controller,
    unmount: () => { controller.destroy(); root.remove() },
  }
}

function emptySettings(): VoiceInputSettings {
  return { enabled: false, engine: 'webspeech', handsfree: false, vadStopTimeoutMs: 1800, vadMinRecordMs: 500, autoSendEnabled: true }
}
