/** 页面和接口共用的字段。访客编号只留在服务端 Cookie 里，不出现在这些字段中。 */

export type ConversationRole = "user" | "assistant";

/** 助手气泡上的一步。running 只在生成过程中出现，不写入 process 列。 */
export type ProcessStepState = "running" | "done" | "failed" | "stopped";

export interface ProcessStep {
  id: string;
  state: ProcessStepState;
  title: string;
  detail: string;
}

export interface ConversationMessage {
  id: number;
  role: ConversationRole;
  content: string;
  createdAt: string;
  /** 用户消息始终是 null。助手消息没有可展示的步骤时也是 null。 */
  process: ProcessStep[] | null;
  /** 这一条助手回复检索到的 Unsplash 配图。 */
  images?: UnsplashImage[] | null;
}

export interface ConversationHistory {
  messages: ConversationMessage[];
  /** 图停在确认上时才有。没有待确认操作时是 null。 */
  pending: PendingTurn | null;
}

/** 给人看的确认卡。id 来自检查点里的 interrupt，恢复时原样送回。 */
export interface ApprovalCard {
  id: string;
  action: string;
  title: string;
  summary: string;
  fields: ApprovalField[];
}

export interface ApprovalField {
  label: string;
  value: string;
}

/** 停在确认时，页面上已经出现、但还没写入消息表的这一轮。 */
export interface PendingTurn {
  userText: string;
  assistantText: string;
  process: ProcessStep[] | null;
  files: ExportLink[];
  images: UnsplashImage[];
  approval: ApprovalCard;
}

export interface MessageDeltaData {
  delta: string;
}

export interface StreamDoneData {
  ok: string;
}

export interface StreamErrorData {
  message: string;
}

/** 服务端调试步骤。只出现在浏览器控制台，不进入聊天记录。 */
export interface StreamTraceData {
  step: string;
  detail?: unknown;
}

export interface StreamToolData {
  id: string;
  phase: string;
  name: string;
  detail: string;
}

export interface StreamStatusData {
  id: string;
  state: string;
  title: string;
  detail: string;
}

export interface StreamFileData {
  fileId: string;
  title: string;
  bytes: string;
}

export interface UnsplashImage {
  id: string;
  imageUrl: string;
  thumbnailUrl: string;
  altDescription: string;
  photographerName: string;
  photographerProfileUrl: string;
  photoPageUrl: string;
  blurHash: string | null;
}

export interface StreamImagesData {
  images: UnsplashImage[];
}

export interface ExportLink {
  fileId: string;
  title: string;
}

export interface VisibleMessage {
  localKey: string;
  role: ConversationRole;
  content: string;
  /** 正在生成的那一条。历史里的消息没有这个标记，过程条默认收起。 */
  live?: boolean;
  process?: ProcessStep[];
  exports?: ExportLink[];
  images?: UnsplashImage[];
  /** 这一轮停在确认上。只有还没落库的助手气泡会带。 */
  approval?: ApprovalCard;
}
