import "server-only";

import { asc, eq } from "drizzle-orm";

import { getDatabase } from "@/lib/db/client";
import { conversationMessages } from "@/lib/db/schema";
import { logInfo, previewText } from "@/lib/logging";
import { parseProcess } from "@/lib/conversation/process";
import type { ConversationMessage, ConversationRole, ProcessStep, UnsplashImage } from "@/lib/conversation/types";

/**
 * 把一轮里的用户原文和助手正文放进同一个事务。
 * 助手正文可以是模型写完的全文，也可以是中止时页面上已经出现的半截。
 * 一个字都还没有推到页面上就中止的，不要调用。那样不会留下只有用户消息的半轮。
 * process 只写在助手行。读历史时把它带回页面，送进模型的仍是 content。
 */

const USER_ROLE = "user";
const ASSISTANT_ROLE = "assistant";

export async function listMessages(threadId: string): Promise<ConversationMessage[]> {
  const database = getDatabase();
  const records = await database
    .select()
    .from(conversationMessages)
    .where(eq(conversationMessages.threadId, threadId))
    .orderBy(asc(conversationMessages.id));

  logInfo("数据库已返回历史消息", {
    会话: threadId,
    条数: records.length,
  });

  return records.map((record) => ({
    id: record.id,
    role: conversationRole(record.role),
    content: record.content,
    createdAt: record.createdAt.toISOString(),
    process: record.role === ASSISTANT_ROLE ? parseProcess(record.process) : null,
    images: record.role === ASSISTANT_ROLE ? parseUnsplashImages(record.images) : null,
  }));
}

export async function appendCompletedTurn(
  threadId: string,
  userText: string,
  assistantText: string,
  process: ProcessStep[] | null,
  images: UnsplashImage[] = [],
): Promise<void> {
  if (!userText || !assistantText) {
    throw new Error("完成的一轮必须同时包含用户原文和助手全文");
  }

  const database = getDatabase();
  await database.transaction(async (transaction) => {
    await transaction.insert(conversationMessages).values([
      { threadId, role: USER_ROLE, content: userText, process: null, images: null },
      { threadId, role: ASSISTANT_ROLE, content: assistantText, process, images },
    ]);
  });

  logInfo("数据库已写入本轮对话", {
    会话: threadId,
    用户预览: previewText(userText),
    回复字数: Array.from(assistantText).length,
    过程步数: process?.length ?? 0,
  });
}

function parseUnsplashImages(value: unknown): UnsplashImage[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const images = value.filter(isUnsplashImage);
  return images.length > 0 ? images : null;
}

function isUnsplashImage(value: unknown): value is UnsplashImage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const item = value as Partial<UnsplashImage>;
  return (
    typeof item.id === "string" &&
    typeof item.imageUrl === "string" &&
    item.imageUrl.startsWith("https://images.unsplash.com/") &&
    typeof item.thumbnailUrl === "string" &&
    item.thumbnailUrl.startsWith("https://images.unsplash.com/") &&
    typeof item.altDescription === "string" &&
    typeof item.photographerName === "string" &&
    typeof item.photographerProfileUrl === "string" &&
    typeof item.photoPageUrl === "string" &&
    (item.blurHash === null || typeof item.blurHash === "string")
  );
}

function conversationRole(role: string): ConversationRole {
  if (role === USER_ROLE || role === ASSISTANT_ROLE) {
    return role;
  }
  throw new Error(`未知的消息角色: ${role}`);
}
