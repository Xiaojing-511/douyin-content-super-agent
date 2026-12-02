/**
 * 页面和本机接口之间的对话请求。
 *
 * 发送使用 POST，所以不能用浏览器自带的 EventSource（它只能 GET）。
 * 这里用 fetch 读响应流，再交给 ServerSentEventBuffer 拆事件。
 * 「停止生成」先请求服务端停下这一轮，原来的 POST 继续读到 done。
 * 这样已经展示的半截回复会入库，页面不会把看到的字清掉。
 * 停止请求没有对上当前这一轮时，才退回中止这次 fetch。
 * trace 事件只打到控制台，用来看检索和模型请求，不进入聊天记录。
 * status 和 tool 交给页面，收成这一轮的过程条。
 */

import { clientLogger } from "@/components/clientLogger";
import { ServerSentEventBuffer } from "@/lib/conversation/parse-server-sent-events";
import type {
  ApprovalCard,
  ConversationHistory,
  ExportLink,
  MessageDeltaData,
  StreamDoneData,
  StreamErrorData,
  StreamFileData,
  StreamImagesData,
  StreamStatusData,
  StreamToolData,
  StreamTraceData,
  UnsplashImage,
} from "@/lib/conversation/types";

export class ConversationRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationRequestError";
  }
}

/** 用户点击停止，或这次 fetch 的 signal 已被中止。不是连接故障。 */
export class ConversationCancelledError extends Error {
  constructor() {
    super("已停止生成");
    this.name = "ConversationCancelledError";
  }
}

export async function loadConversationHistory(): Promise<ConversationHistory> {
  clientLogger.info("开始请求历史接口", { 路径: "/api/chat/messages" });
  const response = await fetch("/api/chat/messages");
  if (!response.ok) {
    clientLogger.error("历史接口没有返回对话", { 状态码: response.status });
    throw new ConversationRequestError("暂时读不到已保存的对话");
  }
  const history = (await response.json()) as ConversationHistory;
  clientLogger.info("历史接口已返回", {
    条数: history.messages.length,
    待确认: history.pending?.approval.action ?? "无",
  });
  return { messages: history.messages, pending: history.pending ?? null };
}

/** 让服务端停下当前这一轮。返回 false 表示这一轮已经结束，或停止请求没有送到。 */
export async function requestStopGeneration(): Promise<boolean> {
  clientLogger.info("开始请求停止接口", { 路径: "/api/chat/runs/stop" });
  try {
    const response = await fetch("/api/chat/runs/stop", { method: "POST" });
    if (!response.ok) {
      clientLogger.error("停止接口没有成功", { 状态码: response.status });
      return false;
    }
    const body = (await response.json()) as { stopped?: boolean };
    const stopped = body.stopped === true;
    clientLogger.info("停止接口已返回", { 已停下: stopped });
    return stopped;
  } catch {
    clientLogger.error("停止接口没有送到");
    return false;
  }
}

export interface StreamHandlers {
  onDelta: (deltaText: string) => void;
  onStatus: (status: StreamStatusData) => void;
  onTool: (tool: StreamToolData) => void;
  onFile: (file: ExportLink) => void;
  onImages: (images: UnsplashImage[]) => void;
  onInterrupt: (approval: ApprovalCard) => void;
  onDone: (doneData: StreamDoneData) => void;
  onStreamError: (message: string) => void;
}

export async function streamReply(
  content: string,
  handlers: StreamHandlers,
  signal: AbortSignal,
  isStopRequested: () => boolean = () => false,
  webSearch = false,
): Promise<void> {
  clientLogger.info("开始请求对话接口", { 路径: "/api/chat/runs", 内容: content });
  const response = await openEventStream(
    "/api/chat/runs",
    { content, webSearch },
    signal,
  );
  await readEventStream(response, handlers, signal, isStopRequested);
}

export async function streamResume(
  interruptId: string,
  approved: boolean,
  handlers: StreamHandlers,
  signal: AbortSignal,
  isStopRequested: () => boolean = () => false,
): Promise<void> {
  clientLogger.info("开始请求确认接口", { 路径: "/api/chat/runs/resume", 允许: approved });
  const response = await openEventStream(
    "/api/chat/runs/resume",
    { interruptId, resume: { approved } },
    signal,
  );
  await readEventStream(response, handlers, signal, isStopRequested);
}

async function openEventStream(path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error: unknown) {
    if (isAbortError(error)) {
      throw new ConversationCancelledError();
    }
    clientLogger.error("连不上对话接口");
    throw new ConversationRequestError("连不上顾问服务。请确认应用已启动。");
  }

  if (!response.ok || !response.body) {
    let detail = "";
    try {
      detail = (await response.text()).slice(0, 300);
    } catch {
      detail = "";
    }
    clientLogger.error("对话接口没有开始回复", { 状态码: response.status, 响应: detail });
    const message = readErrorDetail(detail);
    if (message) {
      throw new ConversationRequestError(message);
    }
    throw new ConversationRequestError("顾问服务没有开始回复。");
  }

  clientLogger.info("对话接口已连接，开始读取事件流", { 状态码: response.status });
  return response;
}

async function readEventStream(
  response: Response,
  handlers: StreamHandlers,
  signal: AbortSignal,
  isStopRequested: () => boolean,
): Promise<void> {
  const eventBuffer = new ServerSentEventBuffer();
  const textDecoder = new TextDecoder();
  const reader = response.body!.getReader();
  let sawDone = false;
  let sawError = false;
  let sawInterrupt = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      const textChunk = textDecoder.decode(value, { stream: true });
      for (const serverEvent of eventBuffer.consume(textChunk)) {
        if (serverEvent.eventName === "done") {
          sawDone = true;
        }
        if (serverEvent.eventName === "error") {
          sawError = true;
        }
        if (serverEvent.eventName === "interrupt") {
          sawInterrupt = true;
        }
        dispatchServerEvent(serverEvent.eventName, serverEvent.data, handlers);
      }
    }
  } catch (error: unknown) {
    if (sawDone || sawInterrupt) {
      return;
    }
    if (isAbortError(error) || signal.aborted || isStopRequested()) {
      throw new ConversationCancelledError();
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 读取已经因中止失败时，再释放锁可能抛错。这个错误不能盖住「已停止生成」。
    }
  }

  if (sawDone || sawError || sawInterrupt) {
    return;
  }
  if (signal.aborted || isStopRequested()) {
    throw new ConversationCancelledError();
  }
  clientLogger.error("连接在结束前断开了");
  throw new ConversationRequestError("这一轮没有保存。连接在结束前断开了。");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function readErrorDetail(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { detail?: unknown };
    return typeof parsed.detail === "string" && parsed.detail.length > 0 ? parsed.detail : null;
  } catch {
    return null;
  }
}

function dispatchServerEvent(eventName: string, data: unknown, handlers: StreamHandlers): void {
  if (eventName === "trace") {
    const traceData = data as StreamTraceData;
    const step = typeof traceData?.step === "string" ? traceData.step : "服务端步骤";
    clientLogger.info(step, traceData?.detail);
    return;
  }
  if (eventName === "status") {
    const statusData = data as StreamStatusData;
    if (
      typeof statusData?.id === "string" &&
      typeof statusData.state === "string" &&
      typeof statusData.title === "string"
    ) {
      handlers.onStatus({
        id: statusData.id,
        state: statusData.state,
        title: statusData.title,
        detail: typeof statusData.detail === "string" ? statusData.detail : "",
      });
    }
    return;
  }
  if (eventName === "tool") {
    const toolData = data as StreamToolData;
    if (typeof toolData?.phase === "string" && typeof toolData.name === "string") {
      const id = typeof toolData.id === "string" && toolData.id.length > 0 ? toolData.id : toolData.name;
      handlers.onTool({
        id,
        phase: toolData.phase,
        name: toolData.name,
        detail: typeof toolData.detail === "string" ? toolData.detail : "",
      });
    }
    return;
  }
  if (eventName === "file.saved") {
    const fileData = data as StreamFileData;
    if (typeof fileData?.fileId === "string" && typeof fileData.title === "string") {
      handlers.onFile({ fileId: fileData.fileId, title: fileData.title });
    }
    return;
  }
  if (eventName === "image.results") {
    const imageData = data as StreamImagesData;
    if (Array.isArray(imageData?.images)) {
      const images = imageData.images.filter(isUnsplashImage);
      if (images.length > 0) {
        handlers.onImages(images);
      }
    }
    return;
  }
  if (eventName === "interrupt") {
    const approval = readApprovalCard(data);
    if (approval) {
      clientLogger.info("收到确认请求", { 动作: approval.action, 标题: approval.title });
      handlers.onInterrupt(approval);
    }
    return;
  }
  if (eventName === "message.delta") {
    const deltaData = data as MessageDeltaData;
    handlers.onDelta(deltaData.delta);
    return;
  }
  if (eventName === "done") {
    const doneData = data as StreamDoneData;
    clientLogger.info("收到结束事件");
    handlers.onDone(doneData);
    return;
  }
  if (eventName === "error") {
    const errorData = data as StreamErrorData;
    clientLogger.error("收到错误事件", { 原因: errorData.message });
    handlers.onStreamError(errorData.message);
  }
}

function isUnsplashImage(value: unknown): value is UnsplashImage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const image = value as Partial<UnsplashImage>;
  return (
    typeof image.id === "string" &&
    typeof image.imageUrl === "string" &&
    image.imageUrl.startsWith("https://images.unsplash.com/") &&
    typeof image.thumbnailUrl === "string" &&
    image.thumbnailUrl.startsWith("https://images.unsplash.com/") &&
    typeof image.altDescription === "string" &&
    typeof image.photographerName === "string" &&
    typeof image.photographerProfileUrl === "string" &&
    typeof image.photoPageUrl === "string"
  );
}

function readApprovalCard(data: unknown): ApprovalCard | null {
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const record = data as {
    id?: unknown;
    action?: unknown;
    title?: unknown;
    summary?: unknown;
    fields?: unknown;
  };
  if (
    typeof record.id !== "string" ||
    typeof record.action !== "string" ||
    typeof record.title !== "string" ||
    typeof record.summary !== "string" ||
    !Array.isArray(record.fields)
  ) {
    return null;
  }
  const fields: ApprovalCard["fields"] = [];
  for (const field of record.fields) {
    if (typeof field !== "object" || field === null) {
      return null;
    }
    const label = (field as { label?: unknown }).label;
    const value = (field as { value?: unknown }).value;
    if (typeof label !== "string" || typeof value !== "string") {
      return null;
    }
    fields.push({ label, value });
  }
  if (fields.length === 0) {
    return null;
  }
  return { id: record.id, action: record.action, title: record.title, summary: record.summary, fields };
}
