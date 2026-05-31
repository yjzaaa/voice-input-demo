/**
 * Orchestrator — 总调度器
 *
 * 持有 AudioHub / StateMachine / Session。
 * 管理免提开关、VAD 检测、状态广播。
 * 不依赖 UI 框架，纯业务逻辑。
 */

import { AudioHub } from './audio-hub'
import { StateMachine } from './state-machine'
import { Session } from './session'
import type { PcmFrame, UIStateListener, VoiceUIState } from './types'
import type { VoiceInputHost, VoiceInputSettings } from './types'

export class Orchestrator {
  readonly hub = new AudioHub()
  readonly fsm = new StateMachine()
  private session: Session | null = null
  private settings: VoiceInputSettings | null = null
  private uiListeners = new Set<UIStateListener>()
  private unsubVAD: (() => void) | null = null
  private host: VoiceInputHost | null = null

  // UI state
  private volume = 0
  private transcript = ''
  private message = ''

  // VAD
  private consecutive = 0
  private lastTrigger = 0

  private emit(): void {
    const s: VoiceUIState = {
      state: this.fsm.state, volume: this.volume,
      transcript: this.transcript, message: this.message, settings: this.settings,
    }
    for (const l of this.uiListeners) try { l(s) } catch {}
  }

  onUIState(fn: UIStateListener): () => void {
    this.uiListeners.add(fn)
    return () => { this.uiListeners.delete(fn) }
  }

  async init(host: VoiceInputHost): Promise<void> {
    this.host = host
    this.settings = await host.config.getSettings()
    host.config.onSettingsChanged((s) => {
      this.settings = s
      this.syncHandsfree()
    })
    this.syncHandsfree()
  }

  private syncHandsfree(): void {
    if (this.settings?.handsfree && this.settings?.enabled) {
      this.enableHandsfree().catch(() => {})
    } else {
      this.disableHandsfree()
    }
  }

  private async enableHandsfree(): Promise<void> {
    if (!this.fsm.transition('listening')) return
    try {
      await this.hub.start()
    } catch {
      this.fsm.transition('stopped')
      this.message = '麦克风不可用'; this.emit(); return
    }

    this.unsubVAD = this.hub.subscribe((frame: PcmFrame) => {
      this.volume = frame.peak; this.emit()
      this.detectSpeech(frame)
    })
    this.message = ''; this.emit()
  }

  private disableHandsfree(): void {
    this.cancelSession()
    this.unsubVAD?.(); this.unsubVAD = null
    this.hub.stop()
    this.volume = 0; this.consecutive = 0
    this.fsm.transition('stopped')
    this.message = ''; this.emit()
  }

  private detectSpeech(frame: PcmFrame): void {
    if (this.fsm.state !== 'listening') return
    const now = performance.now()
    if (frame.peak >= 0.02 && (now - this.lastTrigger) > 2000) {
      this.consecutive++
      if (this.consecutive >= 1) {
        this.consecutive = 0; this.lastTrigger = now
        this.startSession()
      }
    } else {
      this.consecutive = 0
    }
  }

  private startSession(): void {
    if (this.session) { this.session.cancel(); this.session = null }
    if (!this.fsm.transition('recording')) return
    if (!this.settings || !this.host) return

    this.transcript = ''; this.message = '正在监听...'; this.emit()

    const session = new Session(this.hub, this.settings, {
      onVolume: (p) => { this.volume = p; this.emit() },
      onTranscript: (t) => { this.transcript = t; this.emit() },
      onMetadata: (m) => { this.message = m; this.emit() },
      onComplete: (result) => {
        this.session = null
        this.message = result.commitMessage; this.emit()

        // auto-send
        if (result.text && this.settings?.autoSendEnabled) {
          this.host?.sendMessage?.(result.text)
        }

        this.fsm.transition('stopped'); this.emit()
        setTimeout(() => {
          if (this.settings?.handsfree) {
            this.volume = 0; this.transcript = ''; this.message = ''
            this.fsm.transition('listening'); this.emit()
          }
        }, 2000)
      },
      onError: (m) => {
        this.session = null; this.fsm.transition('error')
        this.message = m; this.emit()
        setTimeout(() => {
          this.fsm.transition('stopped')
          if (this.settings?.handsfree) this.fsm.transition('listening')
          this.emit()
        }, 2000)
      },
    }, (text) => this.host!.commitText(text))

    this.session = session
    session.start().catch(() => {})
  }

  private cancelSession(): void {
    if (this.session) { this.session.cancel(); this.session = null }
  }

  async stopRecording(): Promise<void> {
    if (this.fsm.state !== 'recording') return
    const text = await this.session?.stop().catch(() => '') ?? ''
    this.transcript = text
  }

  destroy(): void {
    this.disableHandsfree()
  }
}
