/**
 * VoiceInput — 免提语音输入模块入口
 *
 * 纯 TypeScript，零框架依赖。
 * OO 架构：AudioHub → StateMachine → Session → Orchestrator
 *
 * 使用方式：
 *   import { mountVoiceInputUI } from './src/index.ts'
 *   const { orchestrator, unmount } = mountVoiceInputUI(host)
 *
 * 对外导出：
 * - 类型：VoiceInputHost, VoiceInputSettings, VoiceInputConfig 等
 * - 类：Orchestrator, AudioHub, StateMachine
 * - 工具：mountVoiceInputUI（内置免提 UI + 全流程启动）
 */

export type { VoiceInputSettings, VoiceInputConfig, VoiceInputHost, DoubaoCredentials } from './types'
export { Orchestrator } from './orchestrator'
export { AudioHub } from './audio-hub'
export { StateMachine } from './state-machine'

// ============================================================
// 内置 UI（纯 DOM 操作，零框架依赖）
// mountVoiceInputUI 自动挂载音量柱 + 录音卡片到页面右下角
// ============================================================

import type { VoiceInputHost } from './types'

/**
 * 挂载免提语音输入 UI 到页面右下角
 *
 * @param host - 宿主 App 实现的接口
 * @returns { orchestrator, unmount }
 *   - orchestrator: Orchestrator 实例（可手动控制）
 *   - unmount: 卸载 UI + 释放资源的函数
 *
 * 内置 UI 包含：
 * - 5 根音量柱（免提开启时显示，随说话跳动）
 * - 录音卡片（录音/处理/完成时显示）
 *
 * 所有业务逻辑都在 Orchestrator 中，UI 层只负责渲染状态
 */
export function mountVoiceInputUI(host: VoiceInputHost): { orchestrator: Orchestrator; unmount: () => void } {
  const orch = new Orchestrator()

  // ---- 创建固定定位的 DOM 容器（渲染到 body 末尾）----
  const root = document.createElement('div')
  root.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:99999;font-family:system-ui,sans-serif'
  document.body.appendChild(root)

  // ---- 创建音量柱 DOM（一次性创建，后续只更新样式）----
  const barOuter = document.createElement('div')
  barOuter.style.cssText = 'display:inline-flex;align-items:center;gap:3px;padding:8px 10px;border-radius:12px;border:1px solid #e4e4e7;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,0.06)'
  const bars: HTMLSpanElement[] = []
  ;[0.4, 0.7, 0.5, 0.9, 0.6].forEach(() => {
    const s = document.createElement('span')
    s.style.cssText = 'width:3px;border-radius:2px;background:#22c55e;transition:all 75ms;height:3px;opacity:0.35'
    barOuter.appendChild(s); bars.push(s)
  })
  root.appendChild(barOuter)

  // ---- 创建录音卡片 DOM（一次性创建，后续只更新文本和样式）----
  const cardWrap = document.createElement('div')
  cardWrap.style.display = 'none'
  cardWrap.innerHTML = `
    <style>@keyframes fi{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
    .vi-spin{animation:vi-spin .6s linear infinite}@keyframes vi-spin{to{transform:rotate(360deg)}}</style>
    <div class="vi-card" style="width:340px;min-height:100px;border-radius:12px;border:2px solid #e4e4e7;background:#fff;box-shadow:0 8px 32px rgba(0,0,0,0.1);overflow:hidden;animation:fi .15s ease">
      <div style="padding:16px;display:flex;align-items:flex-start;gap:12px">
        <div class="vi-icon" style="width:28px;height:28px;border-radius:8px;display:flex;align-items:center;justify-content:center;flex-shrink:0;background:#f4f4f5;color:#71717a"></div>
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;justify-content:space-between">
            <p class="vi-title" style="margin:0;font-size:13px;font-weight:600;color:#27272a"></p>
            <span class="vi-rec" style="display:none;font-size:10px;font-weight:600;color:#71717a">REC</span>
          </div>
          <p class="vi-sub" style="margin:4px 0 0;font-size:12px;color:#71717a"></p>
        </div>
      </div>
      <div style="margin:0 16px;height:1px;background:#f4f4f5"></div>
      <div style="padding:12px 16px"><p class="vi-ts" style="margin:0;font-size:13px;line-height:1.6;color:#d4d4d8;font-style:italic">等待语音...</p></div>
    </div>`
  const card = cardWrap.firstElementChild! as HTMLElement
  const iconEl = card.querySelector('.vi-icon')! as HTMLElement
  const titleEl = card.querySelector('.vi-title')! as HTMLElement
  const recEl = card.querySelector('.vi-rec')! as HTMLElement
  const subEl = card.querySelector('.vi-sub')! as HTMLElement
  const tsEl = card.querySelector('.vi-ts')! as HTMLElement
  root.appendChild(cardWrap)

  // ---- 订阅 Orchestrator 状态更新 UI ----
  const unsub = orch.onUIState((s) => {
    const isListening = s.state === 'listening'
    const isIdle = s.state === 'stopped'

    // 切换显示：音量柱 / 卡片 / 都不显示
    barOuter.style.display = isListening ? '' : 'none'
    cardWrap.style.display = (!isListening && !isIdle) ? '' : 'none'

    // 更新卡片内容
    if (!isListening && !isIdle) {
      const isErr = s.state === 'error'
      const isDone = s.state === 'completed' || s.state === 'processing'
      card.style.borderColor = isErr ? '#f87171' : isDone ? '#22c55e' : '#e4e4e7'
      iconEl.style.background = isErr ? '#fef2f2' : isDone ? '#f0fdf4' : '#f4f4f5'
      iconEl.style.color = isErr ? '#ef4444' : isDone ? '#22c55e' : '#71717a'

      // 状态图标：旋转/勾选/音量柱
      iconEl.innerHTML = s.state === 'processing'
        ? '<svg class="vi-spin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>'
        : s.state === 'completed'
          ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>'
          : `<div style="display:flex;align-items:flex-end;gap:2px;height:12px">${[0.5,1,0.7,0.9,0.4].map(sc => `<span style="width:3px;border-radius:1px;background:currentColor;height:${Math.max(3, Math.round(s.volume * sc * 15))}px"></span>`).join('')}</div>`

      titleEl.textContent = s.state === 'recording' ? '录音中' : s.message || (s.state === 'processing' ? '处理中' : '完成')
      recEl.style.display = s.state === 'recording' ? '' : 'none'
      subEl.textContent = s.state === 'recording' ? (s.message || '聆听中...') : ''
      tsEl.textContent = s.transcript || '等待语音...'
      tsEl.style.color = s.transcript ? '#3f3f46' : '#d4d4d8'
      tsEl.style.fontStyle = s.transcript ? 'normal' : 'italic'
    }
  })

  // 单独更新音量柱高度（优化性能，不触发全量 UI 重渲染）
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
