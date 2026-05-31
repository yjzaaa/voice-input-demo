/**
 * Session — 一次语音录制会话
 *
 * 每轮录音创建一个独立的 Session 实例。
 * 会话结束后通过 dispose() 释放资源，不跨轮泄漏状态。
 *
 * 生命周期：创建 → start()（ASR 引擎启动）→ 实时转写 → 结束 → complete → dispose
 */

import type { SessionCallbacks, SessionResult, PcmFrame } from './types'
import type { AudioHub } from './audio-hub'
import type { VoiceInputSettings } from './types'

export class Session {
  /** PCM 订阅的 unsubscribe 函数数组 */
  private subs: Array<() => void> = []
  /** 上次检测到语音的时间戳（毫秒，用于 VAD 静音超时检测） */
  private silenceSince = 0
  /** 录音开始时间戳（毫秒） */
  private recordingStartedAt = 0
  /** 是否已释放 */
  private _disposed = false
  /** 是否已完成提交（防止重复 complete 调用） */
  private _completed = false
  /** 累计的最终转写文本 */
  private transcript = ''

  constructor(
    /** AudioHub 实例（用于订阅 PCM 帧做静音检测） */
    private hub: AudioHub,
    /** 语音输入设置 */
    private settings: VoiceInputSettings,
    /** 会话回调 */
    private callbacks: SessionCallbacks,
    /** 提交文本到宿主（粘贴/写入输入框） */
    private commitText: (text: string) => Promise<{ mode: string; message: string }>,
  ) {}

  /** 是否已释放 */
  get disposed() { return this._disposed }

  /**
   * 启动录制会话
   * - 订阅 PCM 帧：实时音量反馈 + 静音检测
   * - 启动 ASR 引擎（根据 settings.engine 选择）
   */
  async start(): Promise<void> {
    if (this._disposed) return

    // 订阅 AudioHub 的 PCM 帧
    this.subs.push(this.hub.subscribe((frame: PcmFrame) => {
      if (this._disposed) return
      this.callbacks.onVolume(frame.peak)

      // VAD 静音检测：如果指定时间内没检测到语音，自动停止录音
      const now = performance.now()
      if (frame.peak >= 0.01) {
        // 检测到语音 → 更新静音时间戳
        this.silenceSince = now
      } else if (this.silenceSince > 0) {
        // 无语音 → 检查是否超过静音超时时间
        const t = this.settings.vadStopTimeoutMs || 1800
        const min = this.settings.vadMinRecordMs || 500
        if (t > 0 && (now - this.silenceSince) >= t && (now - this.recordingStartedAt) >= min) {
          this.stop().catch(() => {})
        }
      }
    }))

    this.recordingStartedAt = performance.now()
    this.silenceSince = this.recordingStartedAt

    // 根据配置启动对应的 ASR 引擎
    await this.startASR()
  }

  /** 根据 settings.engine 选择 ASR 引擎 */
  private async startASR(): Promise<void> {
    const engine = this.settings.engine || 'webspeech'
    if (engine === 'doubao') {
      await this.startDoubaoASR()
    } else {
      this.startWebSpeech()
    }
  }

  /**
   * 豆包 ASR 引擎（WebSocket 流式音频识别）
   * - 建立到火山引擎的 WebSocket 连接
   * - 实时转发 PCM 音频帧到服务端
   * - 接收转写结果
   */
  private async startDoubaoASR(): Promise<void> {
    const { floatTo16BitPcm, buildAudioFrame, CHUNK } = await import('./doubao-utils')
    const dc = (window as any).__voiceInputDoubaoCfg
    if (!dc?.appId || !dc?.accessToken || !dc?.resourceId) {
      this.callbacks.onError('豆包凭证未配置')
      return
    }
    const endpoint = dc.endpoint || 'wss://openspeech.bytedance.com/api/v1/asr'

    // 建立 WebSocket 连接（带自定义 headers）
    let ws: WebSocket
    try {
      ws = new (WebSocket as any)(endpoint, [], {
        headers: {
          'X-Api-App-Key': dc.appId,
          'X-Api-Access-Key': dc.accessToken,
          'X-Api-Resource-Id': dc.resourceId,
        },
      }) as WebSocket
    } catch {
      this.callbacks.onError('WebSocket 连接失败')
      return
    }

    // 等待 WebSocket 握手完成
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { ws.close(); reject(new Error('超时')) }, 10000)
      ws.onopen = () => { clearTimeout(timer); ws.send(buildAudioFrame(Buffer.alloc(0), false)); resolve() }
      ws.onerror = () => { clearTimeout(timer); reject(new Error('WS 错误')) }
    })

    if (this._disposed) { ws.close(); return }

    // 订阅 PCM 帧 → 分片转发到 WebSocket
    let pendingAudio: ArrayBuffer[] = []
    const unsub = this.hub.subscribe((frame: PcmFrame) => {
      if (this._disposed || ws.readyState !== WebSocket.OPEN) return
      this.callbacks.onVolume(frame.peak)

      const pcm = floatTo16BitPcm(new Float32Array(frame.data.buffer))
      pendingAudio.push(pcm)
      // 合并缓冲区分片发送
      let merged = new Uint8Array([])
      for (const b of pendingAudio) {
        const tmp = new Uint8Array(merged.length + b.byteLength)
        tmp.set(merged, 0); tmp.set(new Uint8Array(b), merged.length)
        merged = tmp
      }
      pendingAudio = []
      let offset = 0
      while (offset < merged.length) {
        const end = Math.min(offset + CHUNK, merged.length)
        ws.send(buildAudioFrame(Buffer.from(merged.slice(offset, end)), false))
        offset = end
      }
    })
    this.subs.push(unsub)

    // 接收 ASR 转写结果
    ws.onmessage = (ev: any) => {
      try {
        const data = JSON.parse(ev.data as string)
        if (data.result) this.transcript = data.result.map((r: any) => r.text).join('')
        if (data.is_final) this.callbacks.onTranscript(this.transcript)
      } catch {}
    }
  }

  /**
   * Web Speech API 引擎（浏览器内置，零成本）
   * - 使用浏览器原生 SpeechRecognition API
   * - 自带 VAD 和实时转写
   * - 不需要 getUserMedia 手动采集
   */
  private startWebSpeech(): void {
    const SpeechCtor = ((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition) as (new () => any) | undefined
    if (!SpeechCtor) { this.callbacks.onError('浏览器不支持 SpeechRecognition'); return }

    const r = new SpeechCtor()
    r.continuous = true      // 连续识别（不自动停止）
    r.interimResults = true  // 返回中间结果
    r.lang = 'zh-CN'         // 中文识别
    r.maxAlternatives = 1    // 只取最佳结果

    // 实时转写结果
    r.onresult = (ev: any) => {
      if (this._disposed) return
      let final = '', interim = ''
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i]
        if (!res) continue
        const t = res[0]?.transcript ?? ''
        if (res.isFinal) { this.transcript += t; final += t } else interim += t
      }
      if (final || interim) this.callbacks.onTranscript(this.transcript + interim)
    }

    // 错误处理（no-speech 和 aborted 忽略，视为正常结束）
    r.onerror = (ev: any) => {
      if (this._disposed) return
      if (ev.error === 'no-speech' || ev.error === 'aborted') return
      this.callbacks.onError?.(`识别错误: ${ev.error}`)
    }

    // 识别自然结束 → 自动完成
    r.onend = () => {
      if (this._disposed) return
      const text = this.transcript.trim()
      if (text) this.complete(text)
    }

    try { r.start() } catch { this.callbacks.onError('ASR 启动失败') }
  }

  /**
   * 手动停止录音
   * @returns 最终识别文本
   */
  async stop(): Promise<string> {
    if (this._disposed) return this.transcript
    const text = this.transcript.trim()
    if (text) this.complete(text)
    return text
  }

  /**
   * 取消录音（丢弃结果）
   */
  async cancel(): Promise<void> {
    if (this._disposed) return
    this.dispose()
  }

  /**
   * 录音完成处理
   * - 调用 host.commitText 提交文本
   * - 通过 onComplete 回调通知 Orchestrator
   */
  private complete(text: string): void {
    if (this._completed) return
    this._completed = true

    if (!text) {
      this.callbacks.onComplete({ text: '', commitMessage: '' })
      return
    }

    this.commitText(text).then(r => {
      this.callbacks.onComplete({ text, commitMessage: r.message })
    }).catch(err => {
      console.error('[Session] commit 失败:', err)
      this.callbacks.onError('输出失败')
    })
  }

  /** 释放会话资源 */
  dispose(): void {
    this._disposed = true
    for (const unsub of this.subs) unsub()
    this.subs = []
  }
}
