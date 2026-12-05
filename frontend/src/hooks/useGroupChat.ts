import { useCallback, useEffect, useRef, useState } from "react";
import { io, Socket } from "socket.io-client";
import {
  buildInviteLink,
  getGroupChat,
  getGroupMessages,
  postGroupMessage, 
  type GroupChat,
  type GroupMember,
  type GroupMessage,
} from "../lib/groupchat";
import { mergeGroupMessages } from "../lib/mergeGroupMessages";
import { BACKEND_URL } from "../lib/config";

const SOCKET_URL = BACKEND_URL;
export interface UseGroupChatReturn {
  chat: GroupChat | null;
  messages: GroupMessage[];
  loading: boolean;
  sending: boolean;
  agentThinking: boolean;
  error: string | null;
  connected: boolean;
  sendMessage: (content: string) => void;
  copyInviteLink: () => Promise<void>;
  inviteCopied: boolean;
    socket: Socket | null; 

}

export function useGroupChat(
  groupChatId: string | null,
  token: string | null,
  currentUserId: string | null
): UseGroupChatReturn {
  const [socket, setSocket] = useState<Socket | null>(null); 

  const [chat, setChat] = useState<GroupChat | null>(null);
  const [messages, setMessages] = useState<GroupMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [agentThinking, setAgentThinking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;

  useEffect(() => {
    setChat(null);
    setMessages([]);
    setSending(false);
    setAgentThinking(false);
  }, [groupChatId]);

  // ── Fetch initial chat data ──────────────────────────────────
  useEffect(() => {
    if (!groupChatId || !token) {
      setChat(null);
      setMessages([]);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    Promise.all([
      getGroupChat(token, groupChatId),
      getGroupMessages(token, groupChatId),
    ])
      .then(([groupData, messagesData]) => {
        if (cancelled) return;
        setChat(groupData);

        setMessages((prev) => mergeGroupMessages(prev, messagesData));
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [groupChatId, token]);

  // ── Socket.IO connection ─────────────────────────────────────
  useEffect(() => {
    if (!groupChatId || !token) return;

    const socket = io(SOCKET_URL, {
      auth: { token },
      transports: ["websocket", "polling"],
    });

    socketRef.current = socket;
    setSocket(socket);
    let closed = false;

    socket.on("connect", () => {
      const connectionId = socket.id;
      socket.timeout(5000).emit(
        "join-group",
        groupChatId,
        async (err: Error | null, result?: { ok: boolean; error?: string }) => {
          if (closed || !socket.connected || socket.id !== connectionId) return;
          if (err || !result?.ok) {
            setError(result?.error || "Could not join live chat");
            return;
          }

          setConnected(true);
          setError(null);
          try {
            // Subscribe first, then catch up. Merge any events received during the fetch.
            const history = await getGroupMessages(token, groupChatId);
            if (!closed && socket.connected && socket.id === connectionId) {
              setMessages((prev) => mergeGroupMessages(prev, history));
            }
          } catch (error) {
            if (!closed && socket.connected && socket.id === connectionId) {
              setError(error instanceof Error ? error.message : "Could not refresh chat history");
            }
          }
        }
      );
    });

    socket.on("disconnect", () => {
      setConnected(false);
    });

    const handleMessage = (msg: GroupMessage) => {
      setMessages((prev) => mergeGroupMessages(prev, [msg]));

      if (msg.senderType === "AGENT") {
        setAgentThinking(false);
      } else if (
        msg.senderType === "USER" &&
        msg.userId === currentUserIdRef.current
      ) {
        setSending(false);
      }
    };

    socket.on("new-message", handleMessage);
    socket.on("group_message", handleMessage);

    socket.on("member_joined", ({ member }: { member: GroupMember }) => {
      setChat((prev) => {
        if (!prev) return prev;
        if (prev.members.some((m) => m.id === member.id)) return prev;
        return { ...prev, members: [...prev.members, member] };
      });
    });

    socket.on("agent_thinking", () => {
      setAgentThinking(true);
    });

    socket.on("connect_error", (err) => {
      setError(`Socket error: ${err.message}`);
      setConnected(false);
    });

    return () => {
      closed = true;
      socket.emit("leave-group", groupChatId);
      socket.disconnect();
      socketRef.current = null;
      setSocket(null);
      setConnected(false);
    };
  }, [groupChatId, token]);

  // ── Send message ─────────────────────────────────────────────
  const sendMessage = useCallback(
    async (content: string) => {
      if (!groupChatId || !token || !content.trim()) return;

      const tempId = crypto.randomUUID();
    const socketId = socketRef.current?.id; 

      // Build optimistic message with tempId stored for reconciliation
      const optimisticMsg: GroupMessage & { tempId: string } = {
        id: tempId, 
        tempId,
        pending: true,
        content: content.trim(),
        sources: null,
        groupChatId,
        senderType: "USER",
        userId: currentUserIdRef.current,
        agentId: null,
        createdAt: new Date().toISOString(),
        user: {
          id: currentUserIdRef.current!,
          name: "You",
          email: "",
          provider: "",
        },
        agent: null,
      };
// Inside sendMessage, right after creating optimisticMsg:
      setMessages((prev) => [...prev, optimisticMsg]);
      setSending(true);

      try {
        const { messageId } = await postGroupMessage(token, groupChatId, content.trim(), tempId, socketId);
        if (messageId) {
          setMessages((prev) => {
            const optimistic = prev.find((message) => message.id === tempId);
            if (!optimistic) return prev;
            const others = prev.filter((message) => message.id !== tempId);
            return mergeGroupMessages(others, [{ ...optimistic, id: messageId }]);
          });
        }
        // Fallback: if socket event is delayed/missed, clear sending after 3s
        setTimeout(() => setSending(false), 3000);
      } catch (err: any) {
        setError(err.message || "Failed to send message");
        // Remove optimistic message on failure
        setMessages((prev) =>
          prev.filter((m) => m.id !== tempId)
        );
        setSending(false);
      }
    },
    [groupChatId, token]
  );

  // ── Copy invite link ─────────────────────────────────────────
  const copyInviteLink = useCallback(async () => {
    if (!chat?.id) return;

    const link = buildInviteLink(chat.id);

    try {
      await navigator.clipboard.writeText(link);
      setInviteCopied(true);
      setTimeout(() => setInviteCopied(false), 2000);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = link;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      setInviteCopied(true);
      setTimeout(() => setInviteCopied(false), 2000);
    }
  }, [chat]);

  return {
    chat,
    messages,
    loading,
    sending,
    agentThinking,
    error,
    connected,
    sendMessage,
    copyInviteLink,
    inviteCopied,
       socket,

  };
}