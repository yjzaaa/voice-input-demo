/**
 * StateMachine — 有限状态机
 *
 * 严格守卫每个状态转换，拒绝非法跳转。
 * 所有状态相关的竞态 bug 都由 FSM 在入口处拦截。
 *
 * 例：
 *   从 'recording' 不能直接跳到 'listening'（必须先到 stopped）
 *   但如果用户关闭免提，recording → stopped 是允许的（紧急停止路径）
 */

import type { PanelState } from './types'
import { VALID_TRANSITIONS } from './types'

/** 状态变更监听器：接收 from → to 两个状态 */
export type StateListener = (from: PanelState, to: PanelState) => void

export class StateMachine {
  /** 当前状态，初始为 stopped */
  private _state: PanelState = 'stopped'
  /** 状态变更监听器集合 */
  private listeners = new Set<StateListener>()

  /** 获取当前状态 */
  get state() { return this._state }

  /**
   * 尝试执行状态转换
   * @param to 目标状态
   * @returns 是否转换成功（false 表示非法转换）
   *
   * 如果当前状态与目标状态相同，视为成功（幂等）。
   * 如果转换非法，打印警告日志并返回 false。
   */
  transition(to: PanelState): boolean {
    const from = this._state
    if (from === to) return true                         // 幂等：相同状态不转换
    const allowed = VALID_TRANSITIONS[from]               // 查询允许的转换
    if (!allowed?.includes(to)) {
      console.warn(`[FSM] 非法转换: ${from} → ${to}（允许: ${allowed?.join(',') ?? '无'}）`)
      return false
    }
    this._state = to                                     // 执行转换
    for (const l of this.listeners) try { l(from, to) } catch {}   // 通知监听器
    return true
  }

  /**
   * 订阅状态变更
   * @param fn 状态变更监听器
   * @returns unsubscribe 函数
   */
  onChange(fn: StateListener): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
}
