/** UI-independent command entry; DSH renders the result in its command card. */
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CodexSession, StepRequest } from './codex-session.ts'
import type { NativeState } from './native-state.ts'
import { isFastTier } from './native-controls.ts'
import { PROVIDER } from './constants.ts'

export interface CommandDeps {
  fastMode?: boolean
  state(agent: Agent): NativeState
  peek?(agent: Agent): CodexSession | undefined
  resolve(agent: Agent): CodexSession
  rename(agent: Agent, title: string): string
}
export const COMMAND_USAGE = '/codex [usage|fast [on|off|status]|diagnostics|compact|plan|default|execute|keep|name <title>|goal [get|set <objective>|resume|pause|clear|budget <tokens|none>]|agents|agent <id>|agent-interrupt <id>|agent-message <id> <text>|progress [callId|itemId|threadId:itemId]|patch <callId> [page]|steer <text>|operations [id|cancel <id>|retry <id>]]'
function speedStatus(state: NativeState, defaultFastMode?: boolean): string {
  const speed = state.speed
  const selected = speed.selected === 'inherit' ? (defaultFastMode === undefined ? '跟随原生配置' : defaultFastMode ? '插件默认开启' : '插件默认关闭') : speed.selected === 'fast' ? '会话开启' : '会话关闭'
  const effective = speed.effectiveTier === undefined ? '尚未读取原生设置' : isFastTier(speed.effectiveTier) ? '已开启' : speed.effectiveTier === null || speed.effectiveTier === 'default' ? '已关闭（标准速度）' : `原生档位 ${speed.effectiveTier}`
  return `Fast：${effective}；设置：${selected}。${speed.error ? `\n最近设置失败：${speed.error}` : ''}`
}
export function codexCommand(deps: CommandDeps): CommandDefinition {
  return {
    definitionId: CommandDefinitionId('tavlo-plugins-codex/codex'), name: 'codex',
    description: 'Codex native usage, Fast speed, context, Plan mode and name',
    input: { hint: COMMAND_USAGE },
    handler: async ({ agent, rawInput, signal, commandId }) => {
      const input = rawInput.trim(), action = input.split(/\s+/, 1)[0] || 'usage'
      const argument = input.slice(action.length).trim()
      const state = deps.state(agent)
      if (action === 'usage') {
        if (argument) return { kind: 'error', text: COMMAND_USAGE }
        const u = state.usage, last = u.last
        return { kind: 'success', text: [
          `Codex consumed ${u.consumed.totalTokens} tokens (${u.turnConsumed.totalTokens} this native turn).`,
          last ? `Latest input: ${last.inputTokens + last.cacheReadTokens + last.cacheWriteTokens}; output: ${last.outputTokens}; cache read/write: ${last.cacheReadTokens}/${last.cacheWriteTokens}.` : 'Native context sample: awaiting refresh.',
          `Context capacity: ${u.contextWindow ?? 'unknown'}; baseline: ${u.baseline ?? 'unknown'}; compaction: ${state.compaction.status}.`,
          `原生用量通知累计：${u.nativeTotal?.totalTokens ?? '未知'}；压缩请求消耗未单独提供，不能据此推算订阅余额或收费。`,
          `Mode: ${state.mode.selected}; capability: ${state.mode.capability}.`,
          speedStatus(state, deps.fastMode),
          ...state.plan.text ? [`Plan (${state.plan.final ? 'final' : 'draft'}):\n${state.plan.text}`] : [],
          ...state.plan.steps.map(step => `[${step.status}] ${step.step}`),
        ].join('\n') }
      }
      if (action === 'diagnostics' && !argument) return { kind: 'success', text: state.diagnostics.map(d => `${d.severity}: ${d.message}${d.details ? `\n${d.details}` : ''}`).join('\n\n') || 'No current Codex diagnostics.' }
      if (action === 'fast') {
        if (!argument || argument === 'status') return { kind: 'success', text: speedStatus(state, deps.fastMode) }
        if (argument !== 'on' && argument !== 'off') return { kind: 'error', text: '用法：/codex fast [on|off|status]' }
      }
      if (action === 'keep') return { kind: 'success', text: '保留当前模式与计划，未提交执行请求。' }
      if (action === 'patch') {
        const query = /^(tavlo_[a-f0-9]{64})(?:\s+([1-9]\d{0,4}))?$/.exec(argument)
        if (!query || agent.model.current()?.provider !== PROVIDER) return { kind: 'error', text: '无法核验原调用。用法：/codex patch <callId> [页码]' }
        const source = deps.peek ? deps.peek(agent) : deps.resolve(agent)
        const result = source?.patch(query[1]!, Number(query[2] ?? 1))
        return result ? { kind: 'success', text: result } : { kind: 'error', text: '无法查阅原始补丁：结果未确认、受限、记录已回收或页码不存在。请核查原生记录。' }
      }
      if (action === 'progress') {
        // Only the reserved mirror-key namespace contains actual host call IDs. Legacy rows keep their original identity fields.
        const entries = Object.entries(state.tools).map(([key, tool]) => ({ tool, callId: /^tavlo_[^:\s]+$/.test(key) ? key : undefined }))
        const exact = argument ? entries.find(entry => entry.callId === argument) : undefined
        const conflicts = state.diagnostics.filter(entry => ['toolProgressConflict', 'toolProgressCorrectionMissing'].includes(entry.kind) && (!argument || entry.id === `${entry.kind}:${argument}`))
        const matches = exact ? [exact] : argument && conflicts.length ? []
          : entries.filter(({ tool }) => !argument || tool.itemId === argument || `${tool.threadId}:${tool.itemId}` === argument)
        const statusLabels: Record<string, string> = {
          inProgress: '进行中', waiting: '等待结果', unknown: '结果未知，先核查', conflict: '结果冲突，先核查',
          interruptRequested: '已请求中止，等待结果',
          completed: '已完成', failed: '失败', interrupted: '已中断', declined: '已拒绝', connectionLost: '连接中断',
        }
        const rows = matches.map(({ tool: t, callId }) => [
          `${t.threadId}:${t.itemId} · 轮次：${t.turnId || '未记录'} · callId：${callId ?? '未记录'} · ${Object.hasOwn(statusLabels, t.status) ? statusLabels[t.status] : t.status}${t.truncated ? '（较早输出已截断）' : ''}`,
          t.output, ...t.messages, t.patch,
          callId && t.type === 'fileChange' && t.status === 'completed' && t.patch ? `查看原始补丁（仅原连接留存期间）：/codex patch ${callId} 1` : undefined,
          callId && t.type === 'mcpToolCall' && !t.output && ['completed', 'failed', 'declined'].includes(t.status)
            ? `MCP 工具正文未收录；请在原轮次查看工具结果卡（callId：${callId}）。` : undefined,
        ].filter(Boolean).join('\n'))
        const warning = state.diagnostics.find(entry => entry.id === 'toolProgressCapacity')
        if (!argument && state.diff) rows.unshift(`回合级差异 · ${state.diff.turnId}${state.diff.truncated ? '（已截断）' : ''}\n${state.diff.text}`)
        const output = rows.length ? rows.join('\n\n') : conflicts.length ? '' : '尚未观测到工具进度。'
        return { kind: 'success', text: [output, ...conflicts.map(entry => entry.message), warning?.message].filter(Boolean).join('\n') }
      }
      if (action === 'agents' && !argument) return { kind: 'success', text: Object.values(state.agents).map(a => `${a.threadId} ← ${a.parentThreadId}: ${a.status}${a.interruptRequested ? ' (interrupt requested)' : ''}\n${a.model ?? 'unknown model'} / ${a.reasoningEffort ?? 'default effort'}\n${a.task ?? ''}\n${a.message ?? ''}`).join('\n\n') || '尚未观测到原生子代理。' }
      const selection = agent.model.current()
      if (selection?.provider !== PROVIDER) return { kind: 'error', text: '请先选择 Codex 模型。' }
      const request: StepRequest = { messages: [], model: selection.model, reasoningEffort: selection.reasoningEffort, signal, currentTurnMessageIds: new Set() }
      const activeGoalControl = action === 'goal' && ['', 'get', 'pause', 'clear'].includes(argument)
      if (!['name', 'agent', 'agent-interrupt', 'agent-message', 'steer', 'operations'].includes(action) && !activeGoalControl && agent.status !== 'idle') return { kind: 'error', text: '请先等待当前 DSH 任务结束。' }
      try {
        if (action === 'operations') return { kind: 'success', text: await deps.resolve(agent).operations(argument) }
        if (action === 'fast') {
          await deps.resolve(agent).setFast(argument === 'on', request)
          return { kind: 'success', text: `Codex Fast 已${argument === 'on' ? '开启' : '关闭'}，后续回合生效。${argument === 'on' ? 'Fast 通常消耗更多额度，具体以模型服务商为准。' : ''}` }
        }
        if (action === 'steer' && argument) {
          if (agent.status === 'idle') return { kind: 'error', text: '当前没有活跃回合，请使用普通输入开始下一轮。' }
          const duplicate = await deps.resolve(agent).steerCommand(argument, signal, commandId, reuseId => {
            const message = createUserMessage({ content: [{ type: 'text', text: argument }], source: { kind: 'user' } })
            const id = (reuseId ?? message.id) as typeof message.id
            return { id, append: () => agent.session.append('user/message', { ...message, id }, { surfaceOp: 'append' }) }
          })
          if (duplicate) return { kind: 'success', text: '已核实原插话和宿主记录，未重复发往原生服务。' }
          return { kind: 'success', text: '已通过 turn/steer 追加到当前原生回合；未排队新回合。' }
        }
        if (['agent', 'agent-interrupt', 'agent-message'].includes(action)) {
          const [id = ''] = argument.split(/\s+/, 1), message = argument.slice(id.length).trim()
          if (!id || (action === 'agent-message' ? !message : !!message)) return { kind: 'error', text: COMMAND_USAGE }
          const session = deps.resolve(agent)
          if (action === 'agent') return { kind: 'success', text: await session.agentDetail(id, request) || '没有可读取的子代理回合。' }
          await session.agentInput(id, action === 'agent-message' ? message : undefined, request)
          return { kind: 'success', text: action === 'agent-message' ? '消息已通过 turn/steer 提交到子代理当前回合。' : '已请求中断此子代理的活跃回合。' }
        }
        if (action === 'goal') {
          const [operation = 'get'] = argument.split(/\s+/, 1), value = argument.slice(operation.length).trim()
          const op = operation || 'get'
          if (!['get', 'set', 'resume', 'pause', 'clear', 'budget'].includes(op) || (op === 'set' && !value) || (!['set', 'budget'].includes(op) && value)) return { kind: 'error', text: COMMAND_USAGE }
          const session = deps.resolve(agent)
          let notice: string | undefined
          if (op === 'set') await session.goal('set', request, value)
          else if (op === 'budget') await session.goal('budget', request, value === 'none' ? null : Number(value))
          else notice = await session.goal(op as 'get' | 'resume' | 'pause' | 'clear', request)
          const goal = session.state.goal
          return { kind: notice ? 'error' : 'success', text: (notice ? `${notice}\n` : '') + (goal ? `Goal: ${goal.status}; ${goal.tokensUsed}/${goal.tokenBudget ?? 'unlimited'} tokens; ${goal.timeUsedSeconds}s.\n${goal.objective}\n原生目标用量不是整轮硬上限。独立目标仅由 Codex 续行，确认的原生轮次结束后自动暂停；用 /codex goal get 核对。` : '原生目标已清除。') }
        }
        if (action === 'compact' && !argument) {
          await deps.resolve(agent).compact(request)
          return { kind: 'success', text: 'Codex 已接受压缩请求；使用 /codex usage 查询完成状态。' }
        }
        if ((action === 'plan' || action === 'default') && !argument) {
          await deps.resolve(agent).setMode(action, request)
          return { kind: 'success', text: `Codex 模式已切换到 ${action}；下一条消息使用该模式。` }
        }
        if (action === 'execute' && !argument) {
          if (state.mode.selected !== 'plan' || !state.plan.final) return { kind: 'error', text: '没有等待确认执行的最终 Plan。' }
          const session = deps.resolve(agent)
          await session.executePlan(request, () => agent.status === 'idle' && agent.model.current()?.provider === PROVIDER && deps.resolve(agent) === session,
            () => agent.followup(createUserMessage({ content: [{ type: 'text', text: '我确认此计划，请开始实现已确认的计划，并逐项验证。' }], source: { kind: 'user' } })))
          return { kind: 'success', text: '已切回 Default 并提交执行确认。' }
        }
        if (action === 'name' && argument) {
          const title = deps.rename(agent, argument)
          await deps.resolve(agent).setName(title, true, request)
          return { kind: 'success', text: `会话名称已同步：${title}` }
        }
        return { kind: 'error', text: COMMAND_USAGE }
      } catch (error) { return { kind: 'error', text: String(error) } }
    },
  }
}
