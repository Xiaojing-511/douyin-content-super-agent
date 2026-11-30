import "server-only";

import { interrupt } from "@langchain/langgraph";
import { z } from "zod";

/**
 * 会改动外部状态的工具，在动手前调用 askApproval。
 * interrupt 把图停在这一行，检查点记下当前 thread_id 的状态。
 * 恢复时 Command 里的 resume 成为这里的返回值，节点会从头再执行，所以副作用必须写在返回之后。
 * 一个工具一次执行只调用一次，并且不要放进 try/catch。
 */

export const approvalDecisionSchema = z.object({
  approved: z.boolean(),
});

export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export const approvalRequestSchema = z.object({
  action: z.string().min(1).max(40),
  title: z.string().min(1).max(80),
  summary: z.string().min(1).max(200),
  fields: z
    .array(
      z.object({
        label: z.string().min(1).max(40),
        value: z.string().min(1).max(6000),
      }),
    )
    .min(1)
    .max(8),
});

export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

export function askApproval(request: ApprovalRequest): ApprovalDecision {
  const payload = approvalRequestSchema.parse(request);
  return interrupt(payload, { responseSchema: approvalDecisionSchema });
}
