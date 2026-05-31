/**
 * Session — 一次录音会话
 *
 * 每轮录音一个独立 Session 实例，不跨轮泄漏状态。
 * 自包含：订阅 PCM → ASR 转写 → commit → complete。
 */

import type { SessionCallbacks, SessionResult, PcmFrame } from './types'
import type { AudioHub } from './audio-hub'
import type { VoiceInputSettings } from './types'

const ACTX = (window as any).AudioContext ?? (window as any).webkitAudioContext as typeof AudioContext | undefined

export class Session {
  private subs: Array<() => void> = []
  private silenceSince = 0
  private recordingStartedAt = 0
  private _disposed = false
  private _completed = false
  private transcript = ''

  constructor(
    private hub: AudioHub,
    private settings: VoiceInputSettings,
    private callbacks: SessionCallbacks,
    private commitText: (text: string) => Promise<{ mode: string; message: string }>,
  ) {}

  get disposed() { return this._disposed }

  async start(): Promise<void> {
    if (this._disposed) return

    // 订阅 PCM 帧 → 音量 + 静音检测
    this.subs.push(this.hub.subscribe((frame: PcmFrame) => {
      if (this._disposed) return
      this.callbacks.onVolume(frame.peak)

      const now = performance.now()
      if (frame.peak >= 0.01) {
        this.silenceSince = now
      } else if (this.silenceSince > 0) {
        const t = this.settings.vadStopTimeoutMs || 1800
        const min = this.settings.vadMinRecordMs || 500
        if (t > 0 && (now - this.silenceSince) >= t && (now - this.recordingStartedAt) >= min) {
          this.stop().catch(() => {})
        }
      }
    }))

    this.recordingStartedAt = performance.now()
    this.silenceSince = this.recordingStartedAt

    // 创建 ASR 引擎
    await this.startASR()
  }

  private async startASR(): Promise<void> {
    const engine = this.settings.engine || 'webspeech'

    if (engine === 'doubao') {
      await this.startDoubaoASR()
    } else {
      this.startWebSpeech()
    }
  }

  private async startDoubaoASR(): Promise<void> {
    const { floatTo16BitPcm, buildAudioFrame, CHUNK } = await import('./doubao-utils')
    const dc = (window as any).__voiceInputDoubaoCfg
    if (!dc?.appId || !dc?.accessToken || !dc?.resourceId) {
      this.callbacks.onError('豆包凭证未配置')
      return
    }
    const endpoint = dc.endpoint || 'wss://openspeech.bytedance.com/api/v1/asr'

    let ws: WebSocket
    try {
      ws = new (WebSocket as any)(endpoint, [], {
        headers: { 'X-Api-App-Key': dc.appId, 'X-Api-Access-Key': dc.accessToken, 'X-Api-Resource-Id': dc.resourceId },
      }) as WebSocket
    } catch {
      this.callbacks.onError('WebSocket 连接失败')
      return
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { ws.close(); reject(new Error('超时')) }, 10000)
      ws.onopen = () => { clearTimeout(timer); ws.send(buildAudioFrame(Buffer.alloc(0), false)); resolve() }
      ws.onerror = () => { clearTimeout(timer); reject(new Error('WS 错误')) }
    })

    if (this._disposed) { ws.close(); return }

    // 订阅 PCM → 转发到 WS
    let pendingAudio: ArrayBuffer[] = []
    const unsub = this.hub.subscribe((frame: PcmFrame) => {
      if (this._disposed || ws.readyState !== WebSocket.OPEN) return
      this.callbacks.onVolume(frame.peak)

      const pcm = floatTo16BitPcm(new Float32Array(frame.data.buffer))
      pendingAudio.push(pcm)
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

    ws.onmessage = (ev: any) => {
      try {
        const data = JSON.parse(ev.data as string)
        if (data.result) this.transcript = data.result.map((r: any) => r.text).join('')
        if (data.is_final) this.callbacks.onTranscript(this.transcript)
      } catch {}
    }
  }

  private startWebSpeech(): void {
    const SpeechCtor = ((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition) as (new () => any) | undefined
    if (!SpeechCtor) { this.callbacks.onError('浏览器不支持 SpeechRecognition'); return }

    const r = new SpeechCtor()
    r.continuous = true; r.interimResults = true; r.lang = 'zh-CN'; r.maxAlternatives = 1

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

    r.onerror = (ev: any) => {
      if (this._disposed) return
      if (ev.error === 'no-speech' || ev.error === 'aborted') return
      this.callbacks.onError?.(`识别错误: ${ev.error}`)
    }

    r.onend = () => {
      if (this._disposed) return
      const text = this.transcript.trim()
      if (text) this.complete(text)
    }

    try { r.start() } catch { this.callbacks.onError('ASR 启动失败') }
  }

  async stop(): Promise<string> {
    if (this._disposed) return this.transcript
    const text = this.transcript.trim()
    if (text) this.complete(text)
    return text
  }

  async cancel(): Promise<void> {
    if (this._disposed) return
    this.dispose()
  }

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

  dispose(): void {
    this._disposed = true
    for (const unsub of this.subs) unsub()
    this.subs = []
  }
}
