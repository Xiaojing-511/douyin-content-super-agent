import { bigint, index, jsonb, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";

import type { ExportLink, ProcessStep, UnsplashImage } from "@/lib/conversation/types";

/**
 * 业务表有两张。knowledge_chunks 用 pgvector 的距离运算符查询，由灌库命令建表，不放在这里。
 *
 * 消息表按浏览器票上的 thread_id 分开。每个浏览器一段对话，不建会话列表。
 * 同一轮的用户消息和助手消息在一个事务里插入。排序以自增 id 为准。
 * process 只出现在助手行，给页面画过程条。下一轮提示不读这一列。
 *
 * pending_turns 只在图停在 interrupt 时存在。确认卡的内容以检查点为准，这张表记下页面已经看到的正文和过程。
 */
export const conversationMessages = pgTable(
  "conversation_messages",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    threadId: varchar("thread_id", { length: 64 }).notNull(),
    role: varchar("role", { length: 16 }).notNull(),
    content: text("content").notNull(),
    process: jsonb("process").$type<ProcessStep[] | null>(),
    images: jsonb("images").$type<UnsplashImage[] | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("ix_conversation_messages_thread_id_id").on(table.threadId, table.id)],
);

export const pendingTurns = pgTable("pending_turns", {
  threadId: varchar("thread_id", { length: 64 }).primaryKey(),
  userText: text("user_text").notNull(),
  assistantText: text("assistant_text").notNull(),
  process: jsonb("process").$type<ProcessStep[] | null>(),
  files: jsonb("files").$type<ExportLink[] | null>(),
  images: jsonb("images").$type<UnsplashImage[] | null>(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
