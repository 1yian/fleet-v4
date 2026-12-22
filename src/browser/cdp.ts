export interface TargetInfo { targetId: string; title: string; url: string; type: string; subtype?: string; openerId?: string; parentFrameId?: string }
export type CdpEvent =
  | { method: "Target.targetCreated" | "Target.targetInfoChanged"; params: { targetInfo: TargetInfo } }
  | { method: "Target.targetDestroyed"; params: { targetId: string } }
  | { method: "Page.screencastFrame"; sessionId: string; params: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } } };

type Reply = { id: number; result: unknown; error?: { message: string } };

export class ChromeReplyError extends Error {}

export class ChromeConnection {
  private nextId = 0;
  private readonly pending = new Map<number, (reply?: Reply) => void>();
  private readonly ws: WebSocket;
  get instance() { return new URL(this.ws.url).pathname; }
  constructor(readonly base: string, url: string, onEvent: (evt: CdpEvent) => void, onClose: () => void) {
    const ws = this.ws = new WebSocket(url);
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(String(data)) as Reply | CdpEvent;
      if ("id" in msg) this.pending.get(msg.id)?.(msg);
      else onEvent(msg);
    };
    ws.onclose = () => {
      for (const settle of this.pending.values()) settle();
      onClose();
    };
  }

  async open() {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("Timed out connecting to Chrome")), 8_000);
      this.ws.onopen = () => { clearTimeout(timeout); resolve(); };
      this.ws.onerror = () => { clearTimeout(timeout); reject(Error("Could not connect to Chrome")); };
    });
  }

  send<T = void>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) return reject(Error("Chrome disconnected"));
      const id = ++this.nextId;
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(`Chrome timed out: ${method}`));
      }, 10_000);
      this.pending.set(id, reply => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (!reply) reject(Error("Chrome disconnected"));
        else if (reply.error) reject(new ChromeReplyError(reply.error.message));
        else resolve(reply.result as T);
      });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  async tabVisibility(targetId: string) {
    const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    try {
      const { frameTree } = await this.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", {}, sessionId);
      const { executionContextId } = await this.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frameTree.frame.id }, sessionId);
      const { result } = await this.send<{ result: { value?: string } }>("Runtime.evaluate", { expression: "document.hidden ? 'hidden' : document.hasFocus() ? 'focused' : 'visible'", contextId: executionContextId }, sessionId);
      if (result.value === "hidden" || result.value === "visible" || result.value === "focused") return result.value;
    } finally {
      void this.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }

  async visibleTab(canReturn: (id: string) => boolean) {
    const { targetInfos } = await this.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
    const candidates: string[] = [], others: string[] = [], visible: string[] = [];
    for (const { targetId, type, subtype } of targetInfos) {
      if (type === "page" && !subtype) (canReturn(targetId) ? candidates : others).push(targetId);
    }
    for (const group of [candidates, others]) {
      const tabs = await Promise.all(group.map(async id => ({ id, visibility: await this.tabVisibility(id) })));
      if (tabs.some(t => !t.visibility)) return;
      const focused = tabs.filter(t => t.visibility === "focused");
      if (focused.length) return focused.length === 1 ? focused[0]?.id : undefined;
      for (const tab of tabs) if (tab.visibility === "visible") visible.push(tab.id);
    }
    if (visible.length === 1) return visible[0];
  }

  close() { this.ws.close(); }
}
