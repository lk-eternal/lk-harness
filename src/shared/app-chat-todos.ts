import type { AppChatItem, AppChatTodo } from "./app-chat-types.js";

/** 会话里最近一次更新的任务清单：从后往前找第一个带清单的回合，取它最后一份；没有就是空 */
export function latestTodos(items: readonly AppChatItem[]): AppChatTodo[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind !== "assistant") continue;
    for (let j = item.segments.length - 1; j >= 0; j--) {
      const seg = item.segments[j];
      if (seg.type === "todos") return seg.items;
    }
  }
  return [];
}

/** 还有没做完的（进行中、没开始）；全部完成或取消的清单不再显示 */
export function hasOpenTodos(todos: readonly AppChatTodo[]): boolean {
  return todos.some((t) => t.status !== "completed" && t.status !== "cancelled");
}

/** 折叠时显示的那一条：进行中的第一条，没有就取第一条没开始的 */
export function currentTodo(todos: readonly AppChatTodo[]): AppChatTodo | undefined {
  return todos.find((t) => t.status === "in_progress") ?? todos.find((t) => t.status === "pending");
}
