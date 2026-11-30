import "server-only";

import { TavilySearch, type TavilySearchResponse } from "@langchain/tavily";
import type { RunnableConfig } from "@langchain/core/runnables";

import { config } from "@/lib/config";
import { logStep, previewText } from "@/lib/logging";

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export type WebSearchOutcome =
  | { ok: true; results: WebSearchHit[] }
  | { ok: false; reason: string };

const RESULT_LIMIT = 3;
const SEARCH_TIMEOUT_MS = 12_000;

/**
 * 用 LangChain 的 TavilySearch 做网页搜索。
 * 没配密钥、超时或接口失败时返回原因，不把这一轮对话打成失败。
 * 用户停止时仍然抛出取消，让图停下来。
 * 请求和保留下来的条目会写入终端日志。DEBUG 才打印完整响应。
 */
export async function searchWeb(
  query: string,
  runConfig?: RunnableConfig,
): Promise<WebSearchOutcome> {
  const cleanedQuery = query.replace(/\s+/g, " ").trim();
  if (!cleanedQuery) {
    logStep("检索问句是空的，跳过 Tavily 搜索");
    return { ok: false, reason: "检索问句是空的。" };
  }
  if (!config.tavilyApiKey) {
    logStep("没有配置 TAVILY_API_KEY，跳过 Tavily 搜索");
    return {
      ok: false,
      reason:
        "没有配置 TAVILY_API_KEY，这一轮不能联网。请直接根据已有资料回答，不要编造出处。",
    };
  }

  const content = Array.from(cleanedQuery).slice(0, 200).join("");
  const search = new TavilySearch({
    maxResults: RESULT_LIMIT,
    tavilyApiKey: config.tavilyApiKey,
    topic: "general",
    searchDepth: "basic",
    includeAnswer: false,
    includeRawContent: false,
    includeImages: true,
  });
  logStep(
    "开始请求 Tavily 搜索",
    {
      问句字数: Array.from(content).length,
      预览: previewText(content, 40),
      网页条数: RESULT_LIMIT,
      超时毫秒: SEARCH_TIMEOUT_MS,
    },
    { 问句: content, 网页条数: RESULT_LIMIT, 深度: "basic" },
  );

  const startedAt = Date.now();
  let payload: TavilySearchResponse | { error: string };
  try {
    payload = await invokeSearch(search, content, runConfig);
  } catch (error: unknown) {
    const elapsed = Date.now() - startedAt;
    if (runConfig?.signal?.aborted) {
      logStep("Tavily 搜索已取消", { 耗时毫秒: elapsed });
      throw new DOMException("模型回复已取消", "AbortError");
    }
    const timedOut = isTimeoutError(error);
    logStep(timedOut ? "Tavily 搜索超时" : "Tavily 搜索没有连上", {
      耗时毫秒: elapsed,
      超时毫秒: SEARCH_TIMEOUT_MS,
      原因:
        error instanceof Error ? previewText(error.message, 80) : "网络错误",
    });
    return {
      ok: false,
      reason: timedOut ? "联网搜索超时。" : "联网搜索没有连上。",
    };
  }

  const elapsed = Date.now() - startedAt;
  if (isSearchError(payload)) {
    if (payload.error.startsWith("No search results found")) {
      logStep("Tavily 搜索完成", {
        保留条数: 0,
        耗时毫秒: elapsed,
        标题: "无",
      });
      return { ok: true, results: [] };
    }
    const reason = failureReason(payload.error);
    logStep(
      "Tavily 搜索没有完成",
      { 耗时毫秒: elapsed, 原因: previewText(reason, 80) },
      { 耗时毫秒: elapsed, 响应: payload },
    );
    return { ok: false, reason };
  }

  const results = readHits(payload);
  logStep(
    "Tavily 搜索完成",
    {
      保留条数: results.length,
      耗时毫秒: elapsed,
      标题:
        previewText(results.map((hit) => hit.title).join(" | "), 80) || "无",
    },
    {
      结果: results.map((hit) => ({
        标题: hit.title,
        链接: hit.url,
        摘录: hit.snippet,
      })),
    },
  );
  return { ok: true, results };
}

async function invokeSearch(
  search: TavilySearch,
  query: string,
  runConfig: RunnableConfig | undefined,
): Promise<TavilySearchResponse | { error: string }> {
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  const signals = runConfig?.signal ? [timeout, runConfig.signal] : [timeout];
  const combined = AbortSignal.any(signals);
  const pending = search.invoke(
    { query },
    {
      callbacks: runConfig?.callbacks,
      tags: runConfig?.tags,
      metadata: runConfig?.metadata,
      signal: combined,
    },
  );

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      combined.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = () => {
      finish(() => reject(combined.reason));
    };
    if (combined.aborted) {
      finish(() => reject(combined.reason));
      return;
    }
    combined.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        finish(() => {
          if (combined.aborted) {
            reject(combined.reason);
            return;
          }
          resolve(value);
        });
      },
      (error: unknown) => {
        finish(() => reject(error));
      },
    );
  });
}

function isSearchError(
  payload: TavilySearchResponse | { error: string },
): payload is { error: string } {
  return (
    "error" in payload &&
    typeof payload.error === "string" &&
    !("results" in payload && Array.isArray(payload.results))
  );
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function failureReason(errorMessage: string): string {
  if (/API key|401|403|Unauthorized|Forbidden/i.test(errorMessage)) {
    return "Tavily 密钥无效，这一轮不能联网。请直接根据已有资料回答，不要编造出处。";
  }
  const detail = clip(errorMessage, 80);
  return detail ? `联网搜索没有完成：${detail}` : "联网搜索没有完成。";
}

function readHits(payload: TavilySearchResponse): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  for (const item of payload.results) {
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (!url.startsWith("https://") && !url.startsWith("http://")) {
      continue;
    }
    hits.push({
      title: clip(
        typeof item.title === "string" && item.title.trim() ? item.title : url,
        80,
      ),
      url,
      snippet: clip(typeof item.content === "string" ? item.content : "", 320),
    });
    if (hits.length >= RESULT_LIMIT) {
      break;
    }
  }
  return hits;
}

function clip(value: string, characterLimit: number): string {
  const cleaned = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const characters = Array.from(cleaned);
  if (characters.length <= characterLimit) {
    return cleaned;
  }
  return `${characters.slice(0, characterLimit).join("")}…`;
}
