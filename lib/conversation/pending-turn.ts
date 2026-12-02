import "server-only";

import { eq } from "drizzle-orm";

import { readPendingApproval } from "@/lib/graph/advisor";
import { parseProcess } from "@/lib/conversation/process";
import type { ExportLink, PendingTurn, ProcessStep, UnsplashImage } from "@/lib/conversation/types";
import { getDatabase } from "@/lib/db/client";
import { pendingTurns } from "@/lib/db/schema";

/**
 * 确认卡本身在 LangGraph 检查点里。
 * 这张表只补上页面已经看到的用户原文、正文、过程条和文件。
 * 检查点里已经没有 interrupt 时，把残留行删掉。
 */

export async function savePendingTurn(input: {
  threadId: string;
  userText: string;
  assistantText: string;
  process: ProcessStep[] | null;
  files: ExportLink[];
  images: UnsplashImage[];
}): Promise<void> {
  const database = getDatabase();
  await database
    .insert(pendingTurns)
    .values({
      threadId: input.threadId,
      userText: input.userText,
      assistantText: input.assistantText,
      process: input.process,
      files: input.files,
      images: input.images,
    })
    .onConflictDoUpdate({
      target: pendingTurns.threadId,
      set: {
        userText: input.userText,
        assistantText: input.assistantText,
        process: input.process,
        files: input.files,
        images: input.images,
        updatedAt: new Date(),
      },
    });
}

export async function deletePendingTurn(threadId: string): Promise<void> {
  const database = getDatabase();
  await database.delete(pendingTurns).where(eq(pendingTurns.threadId, threadId));
}

/** 有待确认的 interrupt 时返回页面要画的这一轮。没有则返回 null。 */
export async function readVisiblePending(threadId: string): Promise<PendingTurn | null> {
  const approval = await readPendingApproval(threadId);
  if (!approval) {
    await deletePendingTurn(threadId);
    return null;
  }
  const database = getDatabase();
  const rows = await database.select().from(pendingTurns).where(eq(pendingTurns.threadId, threadId)).limit(1);
  const row = rows[0];
  return {
    userText: row?.userText || approval.userText,
    assistantText: row?.assistantText ?? "",
    process: row ? parseProcess(row.process) : null,
    files: parseFiles(row?.files),
    images: parseUnsplashImages(row?.images),
    approval: approval.approval,
  };
}

function parseUnsplashImages(value: unknown): UnsplashImage[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is UnsplashImage => {
    if (typeof item !== "object" || item === null) {
      return false;
    }
    const image = item as Partial<UnsplashImage>;
    return (
      typeof image.id === "string" &&
      typeof image.imageUrl === "string" &&
      image.imageUrl.startsWith("https://images.unsplash.com/") &&
      typeof image.thumbnailUrl === "string" &&
      image.thumbnailUrl.startsWith("https://images.unsplash.com/") &&
      typeof image.altDescription === "string" &&
      typeof image.photographerName === "string" &&
      typeof image.photographerProfileUrl === "string" &&
      typeof image.photoPageUrl === "string" &&
      (image.blurHash === null || typeof image.blurHash === "string")
    );
  });
}

function parseFiles(value: unknown): ExportLink[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const files: ExportLink[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const fileId = (item as { fileId?: unknown }).fileId;
    const title = (item as { title?: unknown }).title;
    if (typeof fileId === "string" && typeof title === "string") {
      files.push({ fileId, title });
    }
  }
  return files;
}
