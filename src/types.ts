/**
 * VoiceInput — 核心类型 & FSM 转换表
 */

// ===== 设置 =====

export interface VoiceInputSettings {
  enabled: boolean
  engine: 'webspeech' | 'doubao'
  handsfree: boolean
  vadStopTimeoutMs: number
  vadMinRecordMs: number
  autoSendEnabled: boolean
}

export interface DoubaoCredentials {
  appId: string
  accessToken: string
  resourceId: string
  endpoint?: string
}

export interface VoiceInputConfig {
  getSettings(): Promise<VoiceInputSettings> | VoiceInputSettings
  onSettingsChanged(cb: (s: VoiceInputSettings) => void): () => void
  doubao?: DoubaoCredentials
}

export interface VoiceInputHost {
  config: VoiceInputConfig
  /** 输出文本（粘贴 / 写入输入框） */
  commitText(text: string): Promise<{ mode: string; message: string }>
  /** 发送到 AI 会话（可选） */
  sendMessage?(text: string): Promise<void>
  checkPermission?(): Promise<{ status: string }>
  requestPermission?(): Promise<{ status: string }>
  log?(level: string, msg: string, ...args: unknown[]): void
}

// ===== AudioHub 帧 =====

export interface PcmFrame {
  data: Int16Array
  peak: number
  sampleRate: number
}

export type PcmSubscriber = (frame: PcmFrame) => void

// ===== FSM =====

export type PanelState =
  | 'stopped'
  | 'listening'
  | 'recording'
  | 'processing'
  | 'completed'
  | 'error'

export const VALID_TRANSITIONS: Record<PanelState, PanelState[]> = {
  stopped:    ['listening'],
  listening:  ['recording', 'stopped'],
  recording:  ['processing', 'error', 'stopped'],
  processing: ['completed', 'error', 'stopped'],
  completed:  ['stopped'],
  error:      ['stopped'],
}

// ===== Session =====

export interface SessionResult {
  text: string
  commitMessage: string
}

export interface SessionCallbacks {
  onVolume: (peak: number) => void
  onTranscript: (text: string) => void
  onMetadata: (msg: string) => void
  onComplete: (result: SessionResult) => void
  onError: (msg: string) => void
}

// ===== UI 状态 =====

export interface VoiceUIState {
  state: PanelState
  volume: number
  transcript: string
  message: string
  settings: VoiceInputSettings | null
}

export type UIStateListener = (s: VoiceUIState) => void
