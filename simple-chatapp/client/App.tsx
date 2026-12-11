import { useState, useEffect, useCallback, useRef } from "react";
import useWebSocket, { ReadyState } from "react-use-websocket";
import { ChatList } from "./components/ChatList";
import { ChatWindow } from "./components/ChatWindow";
import type { TimelineItem } from "../server/types";
import { addItem, sortItems, isForChat } from "./timeline";

interface Chat {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

// Use relative URLs - Vite will proxy to the backend
const API_BASE = "/api";
const WS_URL = `ws://${window.location.hostname}:3001/ws`;

export default function App() {
  const [chats, setChats] = useState<Chat[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<TimelineItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  // The WebSocket handler outlives renders; it reads the current chat from here.
  const selectedChatIdRef = useRef<string | null>(null);

  // Handle WebSocket messages
  const handleWSMessage = useCallback((message: any) => {
    if (message.type === "connected") {
      console.log("Connected to server");
      return;
    }
    // We stay subscribed to chats opened earlier; show only the current one.
    if (!isForChat(message, selectedChatIdRef.current)) return;

    if (message.type === "history") {
      setMessages(sortItems(message.messages || []));
      return;
    }

    // Everything else is a timeline row, stamped and identified by the server.
    setMessages((prev) => addItem(prev, message as TimelineItem));

    if (message.type === "result") {
      setIsLoading(false);
      // Refresh chat list to get updated titles
      fetchChats();
    } else if (message.type === "error") {
      console.error("Server error:", message.error);
      setIsLoading(false);
    }
  }, []);

  // onMessage sees every message; lastJsonMessage would drop all but the last
  // when several arrive between renders.
  const { sendJsonMessage, readyState } = useWebSocket(WS_URL, {
    onMessage: (event) => {
      try {
        handleWSMessage(JSON.parse(event.data));
      } catch (error) {
        console.error("Bad WebSocket message:", error);
      }
    },
    shouldReconnect: () => true,
    reconnectAttempts: 10,
    reconnectInterval: 3000,
  });

  const isConnected = readyState === ReadyState.OPEN;

  // Fetch all chats
  const fetchChats = async () => {
    try {
      const res = await fetch(`${API_BASE}/chats`);
      const data = await res.json();
      setChats(data);
    } catch (error) {
      console.error("Failed to fetch chats:", error);
    }
  };

  // Create new chat
  const createChat = async () => {
    try {
      const res = await fetch(`${API_BASE}/chats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const chat = await res.json();
      setChats((prev) => [chat, ...prev]);
      selectChat(chat.id);
    } catch (error) {
      console.error("Failed to create chat:", error);
    }
  };

  // Delete chat
  const deleteChat = async (chatId: string) => {
    try {
      await fetch(`${API_BASE}/chats/${chatId}`, { method: "DELETE" });
      setChats((prev) => prev.filter((c) => c.id !== chatId));
      if (selectedChatId === chatId) {
        selectedChatIdRef.current = null;
        setSelectedChatId(null);
        setMessages([]);
      }
    } catch (error) {
      console.error("Failed to delete chat:", error);
    }
  };

  // Select a chat
  const selectChat = (chatId: string) => {
    selectedChatIdRef.current = chatId;
    setSelectedChatId(chatId);
    setMessages([]);
    setIsLoading(false);

    // Subscribe to chat via WebSocket
    sendJsonMessage({ type: "subscribe", chatId });
  };

  // Send a message
  const handleSendMessage = (content: string) => {
    if (!selectedChatId || !isConnected) return;

    // The message appears when the server echoes it, with the server's time.
    setIsLoading(true);

    // Send via WebSocket
    sendJsonMessage({
      type: "chat",
      content,
      chatId: selectedChatId,
    });
  };

  // Initial fetch
  useEffect(() => {
    fetchChats();
  }, []);

  return (
    <div className="flex h-screen">
      {/* Sidebar */}
      <div className="w-64 shrink-0">
        <ChatList
          chats={chats}
          selectedChatId={selectedChatId}
          onSelectChat={selectChat}
          onNewChat={createChat}
          onDeleteChat={deleteChat}
        />
      </div>

      {/* Main chat area */}
      <ChatWindow
        chatId={selectedChatId}
        messages={messages}
        isConnected={isConnected}
        isLoading={isLoading}
        onSendMessage={handleSendMessage}
      />
    </div>
  );
}
