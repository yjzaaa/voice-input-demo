/**
 * VoiceInput — 免提语音输入模块
 *
 * 纯 TypeScript，零框架依赖。
 * OO 架构：AudioHub → StateMachine → Session → Orchestrator
 */

export type { VoiceInputSettings, VoiceInputConfig, VoiceInputHost, DoubaoCredentials } from './types'
export { Orchestrator } from './orchestrator'
export { AudioHub } from './audio-hub'
export { StateMachine } from './state-machine'

// ============================================================
// 内置 UI（纯 DOM 操作，零依赖）
// ============================================================

type Mode = 'idle' | 'recording' | 'stopping' | 'completed' | 'error'

/** 挂载内置免提 UI 到右下角 */
export function mountVoiceInputUI(host: VoiceInputHost): { orchestrator: Orchestrator; unmount: () => void } {
  const orch = new Orchestrator()
  const root = document.createElement('div')
  root.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:99999;font-family:system-ui,sans-serif'
  document.body.appendChild(root)

  let vadAlive = false
  let mode: Mode = 'idle'
  let volume = 0, transcript = '', msg = ''

  // bars
  const barOuter = document.createElement('div')
  barOuter.style.cssText = 'display:inline-flex;align-items:center;gap:3px;padding:8px 10px;border-radius:12px;border:1px solid #e4e4e7;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,0.06)'
  const bars: HTMLSpanElement[] = []
  ;[0.4, 0.7, 0.5, 0.9, 0.6].forEach(() => {
    const s = document.createElement('span')
    s.style.cssText = 'width:3px;border-radius:2px;background:#22c55e;transition:all 75ms;height:3px;opacity:0.35'
    barOuter.appendChild(s); bars.push(s)
  })
  root.appendChild(barOuter)

  // card
  const cardWrap = document.createElement('div')
  cardWrap.style.display = 'none'
  cardWrap.innerHTML = `
    <style>@keyframes fi{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
    .vi-spin{animation:vi-spin .6s linear infinite}@keyframes vi-spin{to{transform:rotate(360deg)}}</style>
    <div class="vi-card" style="width:340px;min-height:100px;border-radius:12px;border:2px solid #e4e4e7;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.1);overflow:hidden;animation:fi .15s ease">
      <div style="padding:16px;display:flex;align-items:flex-start;gap:12px">
        <div class="vi-icon" style="width:28px;height:28px;border-radius:8px;display:flex;align-items:center;justify-content:center;flex-shrink:0"></div>
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;justify-content:space-between">
            <p class="vi-title" style="margin:0;font-size:13px;font-weight:600;color:#27272a"></p>
            <span class="vi-rec" style="display:none;font-size:10px;font-weight:600;color:#71717a">REC</span>
          </div>
          <p class="vi-sub" style="margin:4px 0 0;font-size:12px;color:#71717a"></p>
        </div>
      </div>
      <div style="margin:0 16px;height:1px;background:#f4f4f5"></div>
      <div style="padding:12px 16px"><p class="vi-ts" style="margin:0;font-size:13px;line-height:1.6"></p></div>
    </div>`
  const card = cardWrap.firstElementChild! as HTMLElement
  const iconEl = card.querySelector('.vi-icon')! as HTMLElement
  const titleEl = card.querySelector('.vi-title')! as HTMLElement
  const recEl = card.querySelector('.vi-rec')! as HTMLElement
  const subEl = card.querySelector('.vi-sub')! as HTMLElement
  const tsEl = card.querySelector('.vi-ts')! as HTMLElement
  root.appendChild(cardWrap)

  // 订阅 Orchestrator 状态
  const unsub = orch.onUIState((s) => {
    volume = s.volume; transcript = s.transcript; msg = s.message
    const isListening = s.state === 'listening'
    const isIdle = s.state === 'stopped'
    mode = s.state === 'recording' ? 'recording' : s.state === 'processing' ? 'stopping' : s.state === 'completed' ? 'completed' : 'idle'

    barOuter.style.display = isListening ? '' : 'none'
    cardWrap.style.display = (!isListening && !isIdle) ? '' : 'none'

    if (!isListening && !isIdle) {
      const isErr = s.state === 'error'
      const isDone = s.state === 'completed' || s.state === 'processing'
      card.style.borderColor = isErr ? '#f87171' : isDone ? '#22c55e' : '#e4e4e7'
      iconEl.style.background = isErr ? '#fef2f2' : isDone ? '#f0fdf4' : '#f4f4f5'
      iconEl.style.color = isErr ? '#ef4444' : isDone ? '#22c55e' : '#71717a'
      iconEl.innerHTML = s.state === 'processing'
        ? '<svg class="vi-spin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>'
        : s.state === 'completed'
          ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>'
          : `<div style="display:flex;align-items:flex-end;gap:2px;height:12px">${[0.5,1,0.7,0.9,0.4].map(sc => `<span style="width:3px;border-radius:1px;background:currentColor;height:${Math.max(3, Math.round(s.volume * sc * 15))}px"></span>`).join('')}</div>`
      titleEl.textContent = s.state === 'recording' ? '录音中' : msg || (s.state === 'processing' ? '处理中' : '完成')
      recEl.style.display = s.state === 'recording' ? '' : 'none'
      subEl.textContent = s.state === 'recording' ? (msg || '聆听中...') : ''
      tsEl.textContent = transcript || '等待语音...'
      tsEl.style.color = transcript ? '#3f3f46' : '#d4d4d8'
      tsEl.style.fontStyle = transcript ? 'normal' : 'italic'
    }
  })

  // 音量柱更新
  orch.onUIState((s) => {
    if (s.state === 'listening') {
      const has = s.volume > 0.02
      bars.forEach((bar, i) => {
        const sc = [0.4, 0.7, 0.5, 0.9, 0.6][i]!
        bar.style.height = `${Math.max(3, Math.round(has ? s.volume * sc * 14 : sc * 14))}px`
        bar.style.opacity = has ? '0.9' : '0.35'
      })
    }
  })

  orch.init(host).catch(() => {})

  return {
    orchestrator: orch,
    unmount: () => { unsub(); orch.destroy(); root.remove() },
  }
}

