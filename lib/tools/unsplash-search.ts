import "server-only";

import { z } from "zod";
import type { RunnableConfig } from "@langchain/core/runnables";

import { config } from "@/lib/config";
import type { UnsplashImage } from "@/lib/conversation/types";
import { logStep, previewText } from "@/lib/logging";

const RESULT_LIMIT = 6;
const SEARCH_TIMEOUT_MS = 12_000;

const searchResponseSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      description: z.string().nullable().optional(),
      alt_description: z.string().nullable().optional(),
      blur_hash: z.string().nullable().optional(),
      urls: z.object({
        regular: z.string().url(),
        small: z.string().url(),
      }),
      user: z.object({
        name: z.string(),
        links: z.object({ html: z.string().url() }),
      }),
      links: z.object({ html: z.string().url() }),
    }),
  ),
});

export type UnsplashSearchOutcome =
  | { ok: true; results: UnsplashImage[] }
  | { ok: false; reason: string };

/** 搜索 Unsplash 图片。图片 URL 保持为 Unsplash CDN 地址，供前端直接热链展示。 */
export async function searchUnsplash(
  query: string,
  runConfig?: RunnableConfig,
): Promise<UnsplashSearchOutcome> {
  const cleanedQuery = query.replace(/\s+/g, " ").trim();
  if (!cleanedQuery) {
    return { ok: false, reason: "搜索词不能为空。" };
  }
  if (!config.unsplashAccessKey) {
    logStep("没有配置 UNSPLASH_ACCESS_KEY，跳过 Unsplash 图片搜索");
    return { ok: false, reason: "没有配置 UNSPLASH_ACCESS_KEY，这一轮不能搜索图片。" };
  }

  const searchTerm = Array.from(cleanedQuery).slice(0, 160).join("");
  const url = new URL("https://api.unsplash.com/search/photos");
  url.searchParams.set("query", searchTerm);
  url.searchParams.set("page", "1");
  url.searchParams.set("per_page", String(RESULT_LIMIT));
  url.searchParams.set("order_by", "relevant");
  url.searchParams.set("orientation", "portrait");
  url.searchParams.set("content_filter", "high");

  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  const signal = runConfig?.signal ? AbortSignal.any([timeout, runConfig.signal]) : timeout;
  const startedAt = Date.now();
  logStep("开始请求 Unsplash 图片搜索", {
    搜索词: previewText(searchTerm, 80),
    返回上限: RESULT_LIMIT,
    超时毫秒: SEARCH_TIMEOUT_MS,
  });

  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Client-ID ${config.unsplashAccessKey}`,
        "Accept-Version": "v1",
      },
      cache: "no-store",
      signal,
    });

    if (!response.ok) {
      const reason =
        response.status === 401 || response.status === 403
          ? "Unsplash Access Key 无效或没有权限。"
          : response.status === 429
            ? "Unsplash 搜索次数已达到当前限额，请稍后再试。"
            : `Unsplash 图片搜索失败（HTTP ${response.status}）。`;
      logStep("Unsplash 图片搜索没有完成", {
        状态码: response.status,
        剩余请求数: response.headers.get("X-Ratelimit-Remaining") ?? "未知",
        耗时毫秒: Date.now() - startedAt,
      });
      return { ok: false, reason };
    }

    const parsed = searchResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      logStep("Unsplash 图片搜索响应格式无效", { 耗时毫秒: Date.now() - startedAt });
      return { ok: false, reason: "Unsplash 返回了无法识别的图片结果。" };
    }

    const results = parsed.data.results.map((photo): UnsplashImage => ({
      id: photo.id,
      imageUrl: photo.urls.regular,
      thumbnailUrl: photo.urls.small,
      altDescription: photo.alt_description?.trim() || photo.description?.trim() || "Unsplash 配图",
      photographerName: photo.user.name,
      photographerProfileUrl: addReferralParameters(photo.user.links.html),
      photoPageUrl: addReferralParameters(photo.links.html),
      blurHash: photo.blur_hash ?? null,
    }));

    logStep("Unsplash 图片搜索完成", {
      返回张数: results.length,
      剩余请求数: response.headers.get("X-Ratelimit-Remaining") ?? "未知",
      耗时毫秒: Date.now() - startedAt,
    });
    return { ok: true, results };
  } catch (error: unknown) {
    if (runConfig?.signal?.aborted) {
      throw new DOMException("图片搜索已取消", "AbortError");
    }
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    logStep(timedOut ? "Unsplash 图片搜索超时" : "Unsplash 图片搜索连接失败", {
      耗时毫秒: Date.now() - startedAt,
    });
    return {
      ok: false,
      reason: timedOut ? "Unsplash 图片搜索超时。" : "暂时连不上 Unsplash 图片搜索。",
    };
  }
}

function addReferralParameters(value: string): string {
  const url = new URL(value);
  if (url.hostname !== "unsplash.com" && !url.hostname.endsWith(".unsplash.com")) {
    throw new Error("Unsplash 返回了无效的署名链接");
  }
  url.protocol = "https:";
  url.searchParams.set("utm_source", "douyin_content_super_agent");
  url.searchParams.set("utm_medium", "referral");
  return url.toString();
}
