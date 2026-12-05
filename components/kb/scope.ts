"use client";
// The active chat's knowledge-base scope (Conversation.kb): which collections
// answers come from, and the Lookup/Deep profile. Scoping a brand-new chat
// creates the conversation so the choice sticks before the first message.
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/lib/store/chat-store";
import type { Conversation } from "@/lib/types";

const EMPTY: string[] = [];

export function useActiveKbScope(): { conversationId: string | null; collectionIds: string[]; profile: "lookup" | "deep" } {
  return useChatStore(
    useShallow((s) => {
      const c = s.activeId ? s.conversations[s.activeId] : undefined;
      return {
        conversationId: c?.id ?? null,
        collectionIds: c?.kb?.collectionIds ?? EMPTY,
        profile: c?.kb?.profile ?? "lookup",
      };
    }),
  );
}

function activeChatId(): string {
  const s = useChatStore.getState();
  const c = s.activeId ? s.conversations[s.activeId] : undefined;
  if (c && (c.kind ?? "chat") === "chat") return c.id;
  return s.createConversation("chat");
}

function currentKb(id: string): NonNullable<Conversation["kb"]> {
  return useChatStore.getState().conversations[id]?.kb ?? { collectionIds: [], profile: "lookup" };
}

export function setChatCollections(ids: string[]) {
  const id = activeChatId();
  const kb = currentKb(id);
  useChatStore.getState().setConversationKb(id, { ...kb, collectionIds: ids });
}

export function toggleChatCollection(collectionId: string) {
  const id = activeChatId();
  const kb = currentKb(id);
  const ids = kb.collectionIds.includes(collectionId) ? kb.collectionIds.filter((x) => x !== collectionId) : [...kb.collectionIds, collectionId];
  useChatStore.getState().setConversationKb(id, { ...kb, collectionIds: ids });
}

export function setChatProfile(profile: "lookup" | "deep") {
  const s = useChatStore.getState();
  const id = s.activeId;
  if (!id) return;
  const kb = currentKb(id);
  if (!kb.collectionIds.length) return;
  s.setConversationKb(id, { ...kb, profile });
}
