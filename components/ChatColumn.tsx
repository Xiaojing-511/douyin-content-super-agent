"use client";

import { Composer } from "@/components/Composer";
import { MessageList } from "@/components/MessageList";
import type { SendOutcome } from "@/components/useSingleConversation";
import type { VisibleMessage } from "@/lib/conversation/types";

interface ChatColumnProps {
  messages: VisibleMessage[];
  errorMessage: string;
  isLoadingHistory: boolean;
  isStreaming: boolean;
  awaitingApproval: boolean;
  onSend: (content: string, options: { webSearch: boolean }) => Promise<SendOutcome>;
  onResolveApproval: (approved: boolean) => void;
  onStop: () => void;
}

export function ChatColumn({
  messages,
  errorMessage,
  isLoadingHistory,
  isStreaming,
  awaitingApproval,
  onSend,
  onResolveApproval,
  onStop,
}: ChatColumnProps) {
  return (
    <main className="chat-column">
      <header className="chat-header">
        <img className="site-logo" src="/cat-logo.png" alt="" width={36} height={36} />
        <h1>关系认知顾问</h1>
      </header>
      <section className="chat-scroll" aria-live="polite">
        <MessageList
          messages={messages}
          isLoadingHistory={isLoadingHistory}
          hasConnectionError={errorMessage.length > 0}
          approvalDisabled={isStreaming}
          onResolveApproval={onResolveApproval}
        />
      </section>
      <Composer
        isStreaming={isStreaming}
        awaitingApproval={awaitingApproval}
        errorMessage={errorMessage}
        onSend={onSend}
        onStop={onStop}
      />
    </main>
  );
}
