import type { AttachmentInput, Message, MessageInput, WorkspaceStore } from "../workspace/project-store.ts";

export function postMessage(store: WorkspaceStore, input: MessageInput): Message {
  return store.sendMessage(input);
}

export function visibleMessages(store: WorkspaceStore, viewerRoleId: string): Message[] {
  return store.listMessages(viewerRoleId);
}

export function attachText(name: string, text: string): AttachmentInput {
  return { name, mime: "text/plain", bytes: new TextEncoder().encode(text) };
}
