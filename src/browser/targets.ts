import type { TargetInfo } from "./cdp.ts";

export interface TargetScope {
  owns(id: string): boolean;
  created(id: string): void;
  follow(id: string): void;
}

type Command = { method: string; sessionId?: string; params?: { targetId?: string; sessionId?: string; flatten?: boolean; waitForDebuggerOnStart?: boolean } };
type Event = { method: string; sessionId?: string; params: { targetId?: string; targetInfo?: TargetInfo; sessionId?: string } };

export class TargetFilter {
  private readonly sessions = new Set<string>();
  private readonly children = new Set<string>();
  private readonly hidden = new Map<string, Event>();

  constructor(private readonly scope: TargetScope, private readonly page: boolean) {}

  owns(id: string) { return this.scope.owns(id) || this.children.has(id); }

  allows({ method, sessionId, params }: Command) {
    if (sessionId !== undefined && !this.sessions.has(sessionId)) return false;
    const scoped = this.page || sessionId !== undefined;
    const target = params?.targetId;
    switch (method) {
      case "Browser.getVersion":
      case "Target.getTargets":
      case "Target.setDiscoverTargets":
      case "Target.createTarget": return true;
      case "Browser.getWindowForTarget":
      case "Target.getTargetInfo": return target === undefined ? scoped : this.owns(target);
      case "Target.attachToTarget": return !!target && this.owns(target) && params.flatten === true;
      case "Target.detachFromTarget": return !!params?.sessionId && this.sessions.has(params.sessionId);
      case "Target.closeTarget":
      case "Target.activateTarget": return !!target && this.scope.owns(target);
      case "Target.setAutoAttach": return scoped && params?.flatten === true && !params.waitForDebuggerOnStart;
      case "Network.clearBrowserCache":
      case "Network.clearBrowserCookies":
      case "Page.setDownloadBehavior": return false;
      default: return scoped && /^(?:Runtime|Page|DOM|DOMSnapshot|DOMStorage|CSS|Input|Emulation|Network|Fetch|Accessibility|Log|Console|Debugger|Performance|Overlay|Security|Audits|Schema)\./u.test(method);
    }
  }

  reveal(id: string) {
    const event = this.hidden.get(id);
    this.hidden.delete(id);
    return event;
  }

  accepts(event: Event) {
    const { method, sessionId, params } = event;
    if (sessionId !== undefined && !this.sessions.has(sessionId)) return false;
    const scoped = this.page || sessionId !== undefined;
    if (!method.startsWith("Target.")) return scoped;
    const info = params.targetInfo;
    const id = info?.targetId ?? params.targetId;
    if (method === "Target.detachedFromTarget") return !!params.sessionId && this.sessions.delete(params.sessionId);
    if (!id) return false;
    if (info?.type === "iframe" && info.parentFrameId && this.owns(info.parentFrameId)) this.children.add(id);
    if (method === "Target.attachedToTarget" && params.sessionId) {
      if (scoped && (info?.type === "iframe" || info?.type === "worker")) this.children.add(id);
      if (!this.owns(id)) return false;
      this.sessions.add(params.sessionId);
      return true;
    }
    if (method === "Target.targetDestroyed") {
      this.hidden.delete(id);
      return this.children.delete(id) || this.scope.owns(id);
    }
    if (this.owns(id)) return true;
    if (method === "Target.targetCreated" && info?.type === "page") this.hidden.set(id, event);
    return false;
  }
}
