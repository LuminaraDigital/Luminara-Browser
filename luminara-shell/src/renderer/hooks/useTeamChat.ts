import { useRef, useState } from "react";
import type { BotMode, ChatMessage } from "../../shared/types";

function makeId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`;
}

export function useTeamChat(spaceId: string) {
  const [chatByBot, setChatByBot] = useState<Record<string, ChatMessage[]>>({});
  const [loadingByBot, setLoadingByBot] = useState<Record<string, boolean>>({});
  const [errorByBot, setErrorByBot] = useState<Record<string, string>>({});
  const activeReqByBot = useRef<Record<string, string | null>>({});
  const chatRef = useRef<Record<string, ChatMessage[]>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  chatRef.current = chatByBot;

  const sendMessage = async (opts: {
    botId: string;
    spaceId: string;
    activeTabId: string | null;
    sourceTabIds?: string[];
    mode: BotMode;
    prompt: string;
  }) => {
    const botId = `${opts.spaceId}/${opts.botId}`;
    if (loadingByBot[botId]) return;

    const reqId = makeId("req");
    activeReqByBot.current[botId] = reqId;
    setErrorByBot((prev) => ({ ...prev, [botId]: "" }));
    setLoadingByBot((prev) => ({ ...prev, [botId]: true }));

    const historySnapshot = (chatRef.current[botId] ?? []).slice(-6).map((x) => ({
      role: (x.role === "user" ? "user" : "assistant") as "user" | "assistant",
      content: x.content
    }));

    const userMsg: ChatMessage = {
      id: makeId("usr"),
      botId: opts.botId,
      role: "user",
      authorName: "You",
      content: opts.prompt,
      createdAt: Date.now()
    };
    setChatByBot((m) => ({ ...m, [botId]: [...(m[botId] ?? []), userMsg] }));

    try {
      const reply = await window.luminaraShell.sendBotMessage({
        requestId: reqId,
        botId: opts.botId,
        spaceId: opts.spaceId,
        activeTabId: opts.activeTabId,
        sourceTabIds: opts.sourceTabIds,
        mode: opts.mode,
        prompt: opts.prompt,
        history: historySnapshot
      });
      if (activeReqByBot.current[botId] !== reqId) return;
      setChatByBot((m) => ({ ...m, [botId]: [...(m[botId] ?? []), reply] }));
    } catch {
      if (activeReqByBot.current[botId] !== reqId) return;
      setErrorByBot((prev) => ({
        ...prev,
        [botId]: "Could not complete the request. Check AI Setup or try again."
      }));
    } finally {
      if (activeReqByBot.current[botId] === reqId) {
        activeReqByBot.current[botId] = null;
        setLoadingByBot((prev) => ({ ...prev, [botId]: false }));
      }
    }
  };

  const abort = (botId: string) => {
    const reqId = activeReqByBot.current[`${spaceId}/${botId}`];
    if (reqId) {
      void window.luminaraShell.abortBotMessage(reqId);
    }
  };

  const purgeSpace = (targetSpaceId: string) => {
    const prefix = `${targetSpaceId}/`;
    const drop = <T,>(rec: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(rec).filter(([k]) => !k.startsWith(prefix)));
    for (const [key, reqId] of Object.entries(activeReqByBot.current)) {
      if (key.startsWith(prefix)) {
        delete activeReqByBot.current[key];
        if (reqId) void window.luminaraShell.abortBotMessage(reqId).catch(() => undefined);
      }
    }
    setChatByBot(drop);
    setLoadingByBot(drop);
    setErrorByBot(drop);
    setDrafts(drop);
  };

  const isBotLoading = (botId: string): boolean => Boolean(loadingByBot[`${spaceId}/${botId}`]);
  const getBotError = (botId: string): string => errorByBot[`${spaceId}/${botId}`] ?? "";

  const getDraft = (botId: string) => drafts[`${spaceId}/${botId}`] ?? "";
  const setDraft = (botId: string, text: string) => setDrafts(prev => ({ ...prev, [`${spaceId}/${botId}`]: text }));
  return { chatByBot, isBotLoading, getBotError, sendMessage, abort, purgeSpace, getDraft, setDraft };
}
