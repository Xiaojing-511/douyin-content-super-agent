import { isInvalidResume } from "@langchain/langgraph";

import { approvalDecisionSchema } from "@/lib/graph/approval";
import { iterAdvisorResume } from "@/lib/graph/advisor";
import { beginActiveChatRun, endActiveChatRun } from "@/lib/conversation/active-run";
import { deletePendingTurn, readVisiblePending, savePendingTurn } from "@/lib/conversation/pending-turn";
import { markWaitingForApproval, processToStore, stepFromTool, upsertProcessStep } from "@/lib/conversation/process";
import { appendCompletedTurn } from "@/lib/conversation/repository";
import {
  encodeDeltaEvent,
  encodeDoneEvent,
  encodeErrorEvent,
  encodeFileSavedEvent,
  encodeInterruptEvent,
  encodeImagesEvent,
  encodeStatusEvent,
  encodeToolEvent,
  encodeTraceEvent,
} from "@/lib/conversation/sse";
import { openVisitor, withVisitorCookie } from "@/lib/conversation/visitor";
import type { ExportLink, ProcessStep, UnsplashImage } from "@/lib/conversation/types";
import { ensureConversationSchema } from "@/lib/db/client";
import { exportMarkerLine } from "@/lib/exports/marker";
import { KnowledgeRetrievalError } from "@/lib/knowledge/errors";
import { logError, logStep, redactSecrets, type LogDetails } from "@/lib/logging";

/**
 * 用户对当前 interrupt 作出允许或取消。
 * 用同一个 thread_id 从检查点继续，不再写入新的用户消息。
 * 图再次停在 interrupt 时，这次响应同样以 interrupt 结束，不落库。
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STREAM_RESPONSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

type PersistResult = "saved" | "empty" | "failed";

export async function POST(request: Request) {
  const visitor = openVisitor(request);
  const threadId = visitor.threadId;
  const decision = await readResumeRequest(request);
  if (decision instanceof Response) {
    return withVisitorCookie(decision, visitor);
  }

  let pending;
  try {
    await ensureConversationSchema();
    pending = await readVisiblePending(threadId);
  } catch (error: unknown) {
    logError("确认状态没有读到", {
      会话: threadId,
      原因: error instanceof Error ? error.message : "未知错误",
    });
    return withVisitorCookie(
      Response.json({ detail: "暂时不能继续。请确认数据库已启动。" }, { status: 503 }),
      visitor,
    );
  }
  if (!pending || pending.approval.id !== decision.interruptId) {
    logStep("没有对上待确认的操作", { 会话: threadId });
    return withVisitorCookie(Response.json({ detail: "没有待确认的操作" }, { status: 409 }), visitor);
  }

  const encoder = new TextEncoder();
  const stopController = new AbortController();
  const stopThisRun = () => stopController.abort();
  if (!beginActiveChatRun(threadId, stopThisRun)) {
    logStep("上一轮还在生成", { 会话: threadId });
    return withVisitorCookie(Response.json({ detail: "上一轮还在生成" }, { status: 409 }), visitor);
  }
  const stopWhenRequestEnds = () => stopController.abort();
  request.signal.addEventListener("abort", stopWhenRequestEnds);
  if (request.signal.aborted) {
    stopWhenRequestEnds();
  }

  const userText = pending.userText;
  const approved = decision.approved;

  const stream = new ReadableStream({
    async start(controller) {
      const assistantParts: string[] = pending.assistantText ? [pending.assistantText] : [];
      const savedFiles: ExportLink[] = [...pending.files];
      const savedImages: UnsplashImage[] = [...pending.images];
      let processSteps: ProcessStep[] = pending.process ? [...pending.process] : [];
      let exportMarkersAdded = false;
      let finished = false;
      let persistTask: Promise<PersistResult> | null = null;

      const appendExportMarkers = (): void => {
        if (exportMarkersAdded || savedFiles.length === 0 || assistantParts.join("").length === 0) {
          return;
        }
        exportMarkersAdded = true;
        for (const file of savedFiles) {
          const delta = exportMarkerLine(file);
          assistantParts.push(delta);
          enqueue(controller, encoder.encode(encodeDeltaEvent(delta)));
        }
      };

      const pushTrace = (step: string, summary?: LogDetails, detail?: unknown): void => {
        logStep(step, summary, detail);
        const payload = detail === undefined ? (summary ?? null) : detail;
        enqueue(controller, encoder.encode(redactSecrets(encodeTraceEvent(step, payload))));
      };

      pushTrace("收到确认", {
        会话: threadId,
        动作: pending.approval.action,
        允许: approved,
      });

      const persistVisibleTurn = (): Promise<PersistResult> => {
        if (persistTask) {
          return persistTask;
        }
        persistTask = (async () => {
          appendExportMarkers();
          const assistantText =
            assistantParts.join("") || (savedImages.length > 0 ? "找到以下 Unsplash 配图。" : "");
          if (!userText || !assistantText) {
            return "empty";
          }
          try {
            await appendCompletedTurn(
              threadId,
              userText,
              assistantText,
              processToStore(processSteps, stopController.signal.aborted),
              savedImages,
            );
            await deletePendingTurn(threadId);
            return "saved";
          } catch (error: unknown) {
            logError("确认后的这一轮没有写入数据库", {
              会话: threadId,
              原因: error instanceof Error ? error.message : "未知错误",
            });
            return "failed";
          }
        })();
        return persistTask;
      };

      const rememberPause = async (): Promise<void> => {
        processSteps = markWaitingForApproval(processSteps);
        await savePendingTurn({
          threadId,
          userText,
          assistantText: assistantParts.join(""),
          process: processToStore(processSteps, false),
          files: savedFiles,
          images: savedImages,
        });
      };

      const finishAborted = async (): Promise<void> => {
        if (finished) {
          return;
        }
        finished = true;
        try {
          const stillWaiting = await readVisiblePending(threadId);
          if (stillWaiting) {
            await savePendingTurn({
              threadId,
              userText,
              assistantText: assistantParts.join(""),
              process: processToStore(processSteps, true),
              files: savedFiles,
              images: savedImages,
            });
          } else {
            await persistVisibleTurn();
          }
        } catch (error: unknown) {
          logError("停止后没有收好这一轮", {
            会话: threadId,
            原因: error instanceof Error ? error.message : "未知错误",
          });
        }
        if (!request.signal.aborted) {
          enqueue(controller, encoder.encode(encodeDoneEvent()));
        }
        closeQuietly(controller);
      };

      try {
        for await (const event of iterAdvisorResume({
          threadId,
          resume: { approved },
          signal: stopController.signal,
        })) {
          if (stopController.signal.aborted) {
            break;
          }
          if (event.type === "trace") {
            enqueue(controller, encoder.encode(redactSecrets(encodeTraceEvent(event.step, event.detail))));
            continue;
          }
          if (event.type === "status") {
            processSteps = upsertProcessStep(processSteps, event.step);
            enqueue(
              controller,
              encoder.encode(encodeStatusEvent(event.step.id, event.step.state, event.step.title, event.step.detail)),
            );
            continue;
          }
          if (event.type === "tool") {
            processSteps = upsertProcessStep(processSteps, stepFromTool(event));
            enqueue(controller, encoder.encode(encodeToolEvent(event.id, event.phase, event.name, event.detail)));
            continue;
          }
          if (event.type === "file") {
            savedFiles.push({ fileId: event.fileId, title: event.title });
            enqueue(controller, encoder.encode(encodeFileSavedEvent(event.fileId, event.title, event.bytes)));
            continue;
          }
          if (event.type === "images") {
            for (const image of event.images) {
              if (!savedImages.some((existing) => existing.id === image.id)) {
                savedImages.push(image);
              }
            }
            enqueue(controller, encoder.encode(encodeImagesEvent(event.images)));
            continue;
          }
          if (event.type === "interrupt") {
            await rememberPause();
            pushTrace("等待用户确认", { 动作: event.approval.action, 标题: event.approval.title });
            finished = true;
            enqueue(controller, encoder.encode(encodeInterruptEvent(event.approval)));
            closeQuietly(controller);
            return;
          }
          assistantParts.push(event.delta);
          enqueue(controller, encoder.encode(encodeDeltaEvent(event.delta)));
        }

        if (stopController.signal.aborted) {
          await finishAborted();
          return;
        }

        finished = true;
        const result = await persistVisibleTurn();
        if (result === "saved") {
          pushTrace("确认后的这一轮已完成", { 会话: threadId });
          if (!request.signal.aborted) {
            enqueue(controller, encoder.encode(encodeDoneEvent()));
          }
        } else if (result === "failed") {
          enqueue(controller, encoder.encode(encodeErrorEvent("这一轮没有保存。请确认数据库已启动，然后重试。")));
        } else {
          enqueue(controller, encoder.encode(encodeErrorEvent("这一轮没有保存。模型没有返回内容。")));
        }
        closeQuietly(controller);
      } catch (error: unknown) {
        if (finished) {
          closeQuietly(controller);
          return;
        }
        if (stopController.signal.aborted || isAbortError(error)) {
          await finishAborted();
          return;
        }
        if (isInvalidResume(error)) {
          enqueue(controller, encoder.encode(encodeErrorEvent("确认没有被接受，请再选一次。")));
          closeQuietly(controller);
          return;
        }
        const reason = error instanceof Error ? error.message : "未知错误";
        logError("确认后继续失败", { 会话: threadId, 原因: reason });
        const knowledgeError = error instanceof KnowledgeRetrievalError ? error : null;
        enqueue(
          controller,
          encoder.encode(
            encodeErrorEvent(
              knowledgeError
                ? "这一轮没有保存。知识库检索失败。"
                : "这一轮没有保存。模型没有完成回复，请再确认一次。",
            ),
          ),
        );
        closeQuietly(controller);
      } finally {
        endActiveChatRun(threadId, stopThisRun);
        request.signal.removeEventListener("abort", stopWhenRequestEnds);
      }
    },
    cancel() {
      stopThisRun();
    },
  });

  const headers = new Headers(STREAM_RESPONSE_HEADERS);
  if (visitor.setCookie) {
    headers.append("Set-Cookie", visitor.setCookie);
  }
  return new Response(stream, { headers });
}

async function readResumeRequest(
  request: Request,
): Promise<{ interruptId: string; approved: boolean } | Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ detail: "没有待确认的操作" }, { status: 422 });
  }
  const interruptId =
    typeof body === "object" && body !== null && "interruptId" in body
      ? (body as { interruptId: unknown }).interruptId
      : undefined;
  const resume =
    typeof body === "object" && body !== null && "resume" in body
      ? (body as { resume: unknown }).resume
      : undefined;
  if (typeof interruptId !== "string" || interruptId.length === 0) {
    return Response.json({ detail: "没有待确认的操作" }, { status: 422 });
  }
  const parsed = approvalDecisionSchema.safeParse(resume);
  if (!parsed.success) {
    return Response.json({ detail: "确认没有被接受，请再选一次。" }, { status: 422 });
  }
  return { interruptId, approved: parsed.data.approved };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function enqueue(controller: ReadableStreamDefaultController<Uint8Array>, bytes: Uint8Array): boolean {
  try {
    controller.enqueue(bytes);
    return true;
  } catch {
    return false;
  }
}

function closeQuietly(controller: ReadableStreamDefaultController<Uint8Array>): void {
  try {
    controller.close();
  } catch {
    // 客户端已经断开时，关闭流会再次抛出。
  }
}
