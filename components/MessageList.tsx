"use client";

import { useEffect, useRef, useState } from "react";

import { hasVisibleProcess, processHeadline, WRITE_STEP_ID } from "@/lib/conversation/process";
import { dedupeExportLinks, splitExportMarkers } from "@/lib/exports/marker";
import type { ExportLink, ProcessStep, VisibleMessage } from "@/lib/conversation/types";

interface MessageListProps {
  messages: VisibleMessage[];
  isLoadingHistory: boolean;
  hasConnectionError: boolean;
  approvalDisabled: boolean;
  onResolveApproval: (approved: boolean) => void;
}

export function MessageList({
  messages,
  isLoadingHistory,
  hasConnectionError,
  approvalDisabled,
  onResolveApproval,
}: MessageListProps) {
  const bottomMarkerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomMarkerRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  if (isLoadingHistory) {
    return <p className="history-status">正在读取这一段对话</p>;
  }

  if (messages.length === 0 && !hasConnectionError) {
    return (
      <p className="empty-hint">
        描述一个相处里的具体画面。例如：冲突之后为什么会一直想这件事。
      </p>
    );
  }

  return (
    <div className="message-list">
      {messages.map((message) =>
        message.role === "user" ? (
          <div key={message.localKey} className="user-row">
            <p className="user-bubble">{message.content}</p>
          </div>
        ) : (
          <AssistantMessage
            key={message.localKey}
            message={message}
            approvalDisabled={approvalDisabled}
            onResolveApproval={onResolveApproval}
          />
        ),
      )}
      <div ref={bottomMarkerRef} />
    </div>
  );
}

function AssistantMessage({
  message,
  approvalDisabled,
  onResolveApproval,
}: {
  message: VisibleMessage;
  approvalDisabled: boolean;
  onResolveApproval: (approved: boolean) => void;
}) {
  const parsed = splitExportMarkers(message.content);
  const files = dedupeExportLinks([...(message.exports ?? []), ...parsed.files]);
  return (
    <div className="assistant-row">
      <img className="assistant-avatar" src="/cat-logo.png" alt="" width={32} height={32} />
      <div className="assistant-block">
        <ProcessDisclosure steps={message.process} live={message.live === true} />
        {parsed.body ? <p className="assistant-text">{parsed.body}</p> : null}
        {message.images?.length ? (
          <section className="unsplash-results" aria-label="Unsplash 配图">
            <p className="unsplash-heading">相关配图</p>
            <div className="unsplash-grid">
              {message.images.map((image) => (
                <figure key={image.id} className="unsplash-card">
                  <a href={image.photoPageUrl} target="_blank" rel="noreferrer">
                    <img
                      className="unsplash-photo"
                      src={image.imageUrl}
                      alt={image.altDescription}
                      loading="lazy"
                    />
                  </a>
                  <figcaption>
                    <span className="unsplash-description">{image.altDescription}</span>
                    <span>
                      摄影：
                      <a href={image.photographerProfileUrl} target="_blank" rel="noreferrer">
                        {image.photographerName}
                      </a>
                      {" · "}
                      <a href={image.photoPageUrl} target="_blank" rel="noreferrer">
                        Unsplash
                      </a>
                    </span>
                  </figcaption>
                </figure>
              ))}
            </div>
          </section>
        ) : null}
        {message.approval ? (
          <ApprovalCardView
            approval={message.approval}
            disabled={approvalDisabled}
            onResolve={onResolveApproval}
          />
        ) : null}
        {files.map((file) => (
          <ExportLinkView key={file.fileId} file={file} />
        ))}
      </div>
    </div>
  );
}

function ProcessDisclosure({ steps, live }: { steps: ProcessStep[] | undefined; live: boolean }) {
  const [open, setOpen] = useState(live);
  const userChose = useRef(false);

  useEffect(() => {
    if (!userChose.current) {
      setOpen(live);
    }
  }, [live]);

  if (!hasVisibleProcess(steps)) {
    return null;
  }

  const list = (steps ?? []).filter((step) => live || step.id !== WRITE_STEP_ID);
  const headline = processHeadline(list, live);

  return (
    <div className="process">
      <button
        type="button"
        className="process-toggle"
        aria-expanded={open}
        onClick={() => {
          userChose.current = true;
          setOpen((current) => !current);
        }}
      >
        <span className="process-chevron" aria-hidden="true">
          {open ? "⌄" : "›"}
        </span>
        {open ? "收起过程" : headline}
      </button>
      {open ? (
        <ul className="process-list">
          {list.map((step) => (
            <li key={step.id} className={step.state === "running" ? "process-running" : undefined}>
              <span className="process-mark" aria-hidden="true">
                {markFor(step)}
              </span>
              <span>
                {step.state === "running" && step.detail ? step.title : lineText(step)}
                {step.state === "running" && step.detail ? <span className="process-detail">{step.detail}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function lineText(step: ProcessStep): string {
  if (step.id === WRITE_STEP_ID || !step.detail) {
    return step.title;
  }
  return `${step.title} · ${step.detail}`;
}

function markFor(step: ProcessStep): string {
  if (step.state === "running") {
    return "●";
  }
  if (step.state === "failed") {
    return "!";
  }
  if (step.state === "stopped") {
    return "–";
  }
  return "✓";
}

function ApprovalCardView({
  approval,
  disabled,
  onResolve,
}: {
  approval: NonNullable<VisibleMessage["approval"]>;
  disabled: boolean;
  onResolve: (approved: boolean) => void;
}) {
  return (
    <section className="approval-card" aria-label={approval.title}>
      <p className="approval-title">{approval.title}</p>
      {approval.summary ? <p className="approval-summary">{approval.summary}</p> : null}
      {approval.fields.map((field) =>
        Array.from(field.value).length > 80 ? (
          <pre key={field.label} className="approval-preview">
            {field.value}
          </pre>
        ) : (
          <p key={field.label} className="approval-field">
            <span>{field.label}</span>
            {field.value}
          </p>
        ),
      )}
      <div className="approval-actions">
        <button type="button" disabled={disabled} onClick={() => onResolve(true)}>
          允许
        </button>
        <button type="button" className="approval-cancel" disabled={disabled} onClick={() => onResolve(false)}>
          取消
        </button>
      </div>
    </section>
  );
}

function ExportLinkView({ file }: { file: ExportLink }) {
  return (
    <a className="export-link" href={`/api/exports/${file.fileId}`} download={`${file.title}.pdf`}>
      下载 PDF：{file.title}
    </a>
  );
}
