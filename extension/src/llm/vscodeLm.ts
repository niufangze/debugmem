/**
 * `vscode.lm` 适配层（M3 归纳的模型通道）。
 *
 * 放在这一层而不是 core 的理由：core 是纯逻辑、零 vscode 依赖，可离线测试；
 * 真正跟模型打交道的东西没法在这里测（需要真实宿主 + 用户授权），所以单独隔离。
 *
 * 三条来自类型定义的硬约束（不是我的偏好，是 API 规定）：
 *  1. `selectChatModels` 首次调用会弹授权确认，**必须在用户动作后调用**——
 *     所以归纳只能由用户点命令触发，不能后台定时跑。
 *  2. `selectChatModels` 可能返回**空数组**（没装 Copilot / 没登录）。必须优雅降级。
 *  3. 模型集合会变化（`lm.onDidChangeChatModels`），不能长期缓存模型句柄。
 */
import * as vscode from 'vscode';

export interface ChatResult {
  ok: boolean;
  text?: string;
  error?: string;
}

export type ChatFn = (system: string, user: string) => Promise<ChatResult>;

/**
 * 用编辑器内置模型做一次补全。
 *
 * 注意：这里**不重试、不降级到别的 provider**——归纳是低频人工触发动作，
 * 失败就明确告诉用户为什么失败（没模型 / 没授权 / 请求被拒），比悄悄重试更可信。
 */
export function makeVscodeLmProvider(): ChatFn {
  return async (system, user) => {
    let models: readonly vscode.LanguageModelChat[];
    try {
      models = await vscode.lm.selectChatModels({});
    } catch (e) {
      return { ok: false, error: `无法访问语言模型：${errText(e)}` };
    }
    if (models.length === 0) {
      return {
        ok: false,
        error: '没有可用的语言模型。需要安装并登录 GitHub Copilot（或其它提供 chat 模型的扩展）。',
      };
    }

    const model = models[0];
    try {
      // 只发一条 User 消息：system 与 user 合并，避免不同 provider 对 system 角色支持不一
      const message = vscode.LanguageModelChatMessage.User(`${system}\n\n---\n\n${user}`);
      const response = await model.sendRequest([message], {});
      let text = '';
      for await (const chunk of response.text) text += chunk;
      if (!text.trim()) return { ok: false, error: '模型返回了空内容' };
      return { ok: true, text };
    } catch (e) {
      return { ok: false, error: `模型请求失败：${errText(e)}` };
    }
  };
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/**
 * 只查"现在有没有可用模型"，不发起请求。
 *
 * 单独暴露的原因：归纳准备度诊断要能在**不打扰用户、不花任何 token**的前提下
 * 回答"装了 Copilot 吗"。否则用户会点了「归纳策略」→ 填完确认框 → 才被告知没模型。
 */
export async function countChatModels(): Promise<number> {
  try {
    const models = await vscode.lm.selectChatModels({});
    return models.length;
  } catch {
    return -1; // -1 = 查不到（离线/API 不可用），不要据此拦住用户
  }
}
