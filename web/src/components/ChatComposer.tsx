import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ComposerPrimitive, type AssistantRuntime } from "@assistant-ui/react";
import { ArrowUp } from "lucide-react";
import type { useComposerDraft } from "../composerDrafts.ts";
import { AttachmentChips, AttachmentPicker } from "./Attachments.tsx";
import { VoiceMic, type VoiceMicHandle, type VoicePhase } from "./VoiceMic.tsx";

const sendButtonStyle = "fleet-press grid size-[44px] sm:size-9 shrink-0 place-items-center rounded-full bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-25 disabled:cursor-not-allowed cursor-pointer";

export function ChatComposer({ composer, runtime, label, busy, notice, submit, sendVoice }: {
  composer: ReturnType<typeof useComposerDraft>; runtime: AssistantRuntime; label: string; busy: boolean; notice?: string;
  submit: (text: string) => void; sendVoice: (text: string) => void;
}) {
  const { draft, setDraft, restoreCursor } = composer;
  const [voice, setVoice] = useState<VoicePhase>("idle"), voiceMic = useRef<VoiceMicHandle>(null);
  const [preview, setPreview] = useState("");
  const textarea = useRef<HTMLTextAreaElement>(null), adoptedPreview = useRef(false), composing = useRef(false), latestPreview = useRef("");
  const selection = useRef<[number, number] | undefined>(undefined);
  const attachTextarea = useCallback((input: HTMLTextAreaElement | null) => { textarea.current = input; restoreCursor(input); }, [restoreCursor]);
  const onPhase = useCallback((phase: VoicePhase) => {
    if (phase === "opening") adoptedPreview.current = false;
    setVoice(phase);
  }, []);
  const onPreview = useCallback((text: string) => {
    latestPreview.current = text;
    if (composing.current || (adoptedPreview.current && text)) return;
    const input = textarea.current;
    if (input && document.activeElement === input) selection.current = [input.selectionStart, input.selectionEnd];
    setPreview(text);
  }, []);
  const suffix = preview ? (draft.text && !/\s$/u.test(draft.text) ? " " : "") + preview : "";
  const inputText = draft.text + suffix;
  const dictating = voice !== "idle", voiceSend = voice === "recording", trimmed = draft.text.trim(), filesOnly = !trimmed && !!draft.files?.length;
  const canSend = voiceSend || (!dictating && (!!trimmed || filesOnly));
  const stopping = busy && !canSend;
  useLayoutEffect(() => {
    const input = runtime.thread.composer;
    if (input.getState().text !== inputText) input.setText(inputText);
  }, [runtime, inputText]);
  useLayoutEffect(() => {
    if (selection.current && document.activeElement === textarea.current) textarea.current?.setSelectionRange(...selection.current);
    selection.current = undefined;
  }, [preview]);
  const submitSpecial = () => {
    if (voiceSend) voiceMic.current?.send();
    else if (filesOnly && !dictating) submit("");
  };
  const sendIcon = <ArrowUp aria-hidden="true" className="h-4.5 w-4.5" />;
  const stopIcon = <span aria-hidden="true" className="h-3 w-3 rounded-[2px] bg-current" />;
  return <ComposerPrimitive.Root onSubmit={(e) => {
    if (voiceSend || filesOnly || dictating || draft.uploading) {
      e.preventDefault();
      if (voiceSend || !draft.uploading) submitSpecial();
    }
  }} className="fleet-composer fleet-field-shell mx-auto w-full max-w-[var(--chat-max-w)]">
    {notice && <p role="alert" className="px-1 text-[12.5px] text-[var(--danger)]">{notice}</p>}
    <AttachmentChips files={draft.files} remove={composer.remove} />
    <ComposerPrimitive.Input ref={attachTextarea} value={inputText}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; onPreview(latestPreview.current); }}
      onChange={(e) => {
        const next = e.target.value;
        if (!suffix || next.endsWith(suffix)) setDraft(suffix ? next.slice(0, -suffix.length) : next);
        else { adoptedPreview.current = true; setPreview(""); setDraft(next); }
      }}
      addAttachmentOnPaste={false} cancelOnEscape={false} minRows={1} maxRows={8} aria-label={label} placeholder={label + "..."}
      className="block w-full min-w-0 resize-none bg-transparent px-1 py-0.5 text-[length:var(--chat-type)] leading-[26px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none max-h-[220px]" />
    <div className="flex items-center justify-between gap-2 pt-0.5">
      <AttachmentPicker composer={composer} />
      <div className="ml-auto"><VoiceMic onText={(text) => { if (!adoptedPreview.current) composer.appendTranscript(text); }} onPreview={onPreview} onPhase={onPhase} sendControl={voiceMic} onSendText={sendVoice} /></div>
      {voiceSend && busy && <ComposerPrimitive.Cancel aria-label="Stop reply" title="Stop reply (Esc)" className="fleet-press grid size-11 sm:size-9 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer">{stopIcon}</ComposerPrimitive.Cancel>}
      {stopping ? <ComposerPrimitive.Cancel aria-label="Stop" aria-keyshortcuts="Escape" title="Stop (Esc)" className={sendButtonStyle}>{stopIcon}</ComposerPrimitive.Cancel>
        : voiceSend || filesOnly ? <button type="submit" disabled={!voiceSend && (dictating || !!draft.uploading)} aria-label={voiceSend ? "Send dictated message" : "Send message"} aria-keyshortcuts="Enter" title={voiceSend ? "Stop recording and send (Enter)" : "Send message (Enter)"} className={sendButtonStyle}>{sendIcon}</button>
        : <ComposerPrimitive.Send disabled={!canSend || !!draft.uploading} aria-label="Send message" aria-keyshortcuts="Enter" title={busy ? "Steer after the current step (Enter) · Stop (Esc)" : "Send message (Enter)"} className={sendButtonStyle}>{sendIcon}</ComposerPrimitive.Send>}
    </div>
  </ComposerPrimitive.Root>;
}
