/**
 * StateMachine — 有限状态机
 *
 * 严格守卫每个转换，拒绝非法跳转。
 * 所有竞态 bug 都由 FSM 在入口处拦截。
 */

import type { PanelState } from './types'
import { VALID_TRANSITIONS } from './types'

export type StateListener = (from: PanelState, to: PanelState) => void

export class StateMachine {
  private _state: PanelState = 'stopped'
  private listeners = new Set<StateListener>()

  get state() { return this._state }

  transition(to: PanelState): boolean {
    const from = this._state
    if (from === to) return true
    const allowed = VALID_TRANSITIONS[from]
    if (!allowed?.includes(to)) {
      console.warn(`[FSM] 非法: ${from} → ${to}（允许: ${allowed?.join(',') ?? '无'}）`)
      return false
    }
    this._state = to
    for (const l of this.listeners) try { l(from, to) } catch {}
    return true
  }

  onChange(fn: StateListener): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
}
