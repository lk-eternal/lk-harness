/**
 * 飞书发送者的姓名：入队时取一次，随消息落盘交给 AI。
 * 群里按群成员列表取（不要求发送者在应用的通讯录可见范围内），私聊按通讯录取。
 * 取不到返回 undefined，不阻塞消息投递；取不到的群 / 人隔一段时间才再问。
 */

/** 一个群 / 一个人取过一次之后，隔多久才允许再问（新成员入群、权限刚开通，最迟这么久后能取到） */
export const SENDER_NAME_RETRY_MS = 5 * 60_000;

/** 一次取名最多等多久：飞书接口不返回时，消息照常入队、只是没有姓名，不能让同群后面的消息一起卡住 */
export const SENDER_NAME_TIMEOUT_MS = 3_000;

export interface SenderNameSources {
  /** 群成员 open_id → 姓名；失败返回 null。实现自己处理异常，不能抛出 */
  groupMembers(chatId: string): Promise<Record<string, string> | null>;
  /** 通讯录里一个人的姓名；查不到返回 undefined。实现自己处理异常，不能抛出 */
  contact(openId: string): Promise<string | undefined>;
  now?: () => number;
}

export interface SenderNameResolver {
  /** chat.type 为 "p2p" 按通讯录取，其余按群成员列表取；没有 open_id 直接返回 undefined */
  resolve(openId: string | undefined, chat: { type?: string; id: string }): Promise<string | undefined>;
  /** 只看已经取到的姓名，不联网、不等待：入队路径是同步的地方用（点选卡片的答案） */
  peek(openId: string | undefined): string | undefined;
}

/** 等 task 做完，最多等 ms；到点就放行，task 在后台继续（做完了照样记下姓名） */
function settleWithin(task: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    task.then(
      () => { clearTimeout(timer); resolve(); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

export function createSenderNameResolver(sources: SenderNameSources): SenderNameResolver {
  const now = sources.now ?? Date.now;
  const names = new Map<string, string>();
  const askedAt = new Map<string, number>();
  const asking = new Map<string, Promise<void>>();

  function ask(key: string, fetch: () => Promise<void>): Promise<void> {
    const last = askedAt.get(key);
    if (last !== undefined && now() - last < SENDER_NAME_RETRY_MS) return Promise.resolve();
    const task = settleWithin(fetch(), SENDER_NAME_TIMEOUT_MS).finally(() => {
      askedAt.set(key, now());
      asking.delete(key);
    });
    asking.set(key, task);
    return task;
  }

  async function fetchGroup(chatId: string): Promise<void> {
    const members = await sources.groupMembers(chatId);
    for (const [id, name] of Object.entries(members ?? {})) names.set(id, name);
  }

  async function fetchContact(openId: string): Promise<void> {
    const name = await sources.contact(openId);
    if (name) names.set(openId, name);
  }

  return {
    async resolve(openId, chat) {
      if (!openId) return undefined;
      const isGroup = chat.type !== "p2p";
      const key = isGroup ? `group:${chat.id}` : `user:${openId}`;
      const pending = asking.get(key);
      // 正在问的时候后到的消息也等这一次：已经有名字的人不能抢在前面入队，打乱消息顺序
      if (pending) await pending;
      else if (!names.has(openId)) await ask(key, () => (isGroup ? fetchGroup(chat.id) : fetchContact(openId)));
      return names.get(openId);
    },
    peek(openId) {
      return openId ? names.get(openId) : undefined;
    },
  };
}
