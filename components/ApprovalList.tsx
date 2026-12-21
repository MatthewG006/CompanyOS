"use client";

import { useEffect, useState } from "react";
import { AdminTokenField, useAdminToken } from "./AdminToken";
import type { Approval } from "@/lib/types";
import { StatusDot } from "./StatusDot";
import { approvalPreviewImages } from "@/lib/approval-preview";
import { normalizeEmailSignature } from "@/lib/email-signature";

// biome-ignore lint/performance/noImgElement: approval image URLs live on arbitrary hosts; next/image needs pre-registered hosts
const PreviewImage = ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} loading="lazy" />;

export function ApprovalList({ initial }: { initial: Approval[] }) {
  const [items, setItems] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const { token: adminToken, setToken: setAdminToken } = useAdminToken();

  // The Overview polls every 30s and passes fresh approvals in as `initial`.
  // Sync to them so new approvals appear without a manual reload. Skip the
  // sync while a decision is in flight: a poll that started before the
  // approve/reject committed could otherwise resurrect the item just decided.
  useEffect(() => {
    if (busy !== null) return;
    setItems(initial);
  }, [initial, busy]);

  async function decide(id: string, status: "approved" | "rejected") {
    setBusy(id);
    setMessage(null);
    try {
      const response = await fetch("/api/approvals", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}) },
        body: JSON.stringify({ id, status }),
      });
      const payload = await response.json();
      if (!response.ok) {
        if (response.status === 401) setAuthRequired(true);
        throw new Error(payload.error ?? "Unable to update approval.");
      }
      setItems((current) => current.filter((item) => item.id !== id));
      setMessage(payload.text_draft_id ? "Saved. Nothing was sent — copy the text and send it from your own phone if you choose." : payload.outbound_message_id ? "Approved. The exact email draft was added to the outbound queue." : payload.support_case_id ? "Approved. The Support case and linked task were updated." : payload.financial_transaction_id ? "Approved. The sales income was added to the Finance ledger." : payload.sales_lead_id ? "Approved. The lead was added to the Sales pipeline." : payload.affected_task_id ? "Approved. The task record was updated." : `Approval ${status}.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to update approval.");
    } finally {
      setBusy(null);
    }
  }

  async function copyDraft(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
    } catch {
      setCopiedId(null);
    }
  }

  return (
    <div>
      {authRequired ? <AdminTokenField /> : null}
      {items.length === 0 ? <div className="empty-state">Nothing is waiting for owner approval.</div> : null}
      <div className="list-stack">
        {items.map((item) => (
          <div className="approval-item" key={item.id}>
            <div className="approval-main">
              <StatusDot status="pending" />
              <div>
                <strong>{item.action}</strong>
                <div className="muted">{item.project_name ?? "Company"} · {item.requested_by} · {item.risk_level} risk</div>
                {item.reason ? <div className="approval-reason">{item.reason}</div> : null}
                {(item.action_type === "schedule_content_item" || item.action_type === "generate_image" || item.action_type === "create_content_item") && item.payload ? (() => { const previews = item.action_type === "schedule_content_item" ? approvalPreviewImages(item.payload).slice(0, 1) : approvalPreviewImages(item.payload); const caption = String(item.payload.caption || item.payload.content_caption || ""); return <div className="approval-image-preview">{item.payload.content_title ? <div><strong>{String(item.payload.content_title)}</strong></div> : null}{item.action_type === "schedule_content_item" && item.payload.scheduled_at ? <div className="muted">Scheduled for {String(item.payload.scheduled_at)}</div> : null}{previews.length ? <div className="approval-image-grid">{previews.map((url) => <a key={url} href={url} target="_blank" rel="noreferrer"><PreviewImage src={url} alt="Generated image awaiting approval" /></a>)}</div> : <div className="muted">No generated image yet — approving this only queues generation. The actual image will appear on the scheduling approval before anything publishes.</div>}{caption ? <pre>{caption}</pre> : null}{item.action_type === "generate_image" && item.payload.prompt ? <pre>{String(item.payload.prompt)}</pre> : null}</div>; })() : null}
                {item.action_type === "propose_improvement" && item.payload ? <div className="approval-email-preview"><div><strong>Area:</strong> {String(item.payload.area ?? "")} · <strong>Effort:</strong> {String(item.payload.effort ?? "")}</div><div><strong>Problem:</strong> {String(item.payload.problem ?? "")}</div><div><strong>Evidence:</strong> {String(item.payload.evidence ?? "")}</div><div><strong>Expected impact:</strong> {String(item.payload.expected_impact ?? "")}</div><div><strong>Next step if approved:</strong> {String(item.payload.next_step ?? "")}</div></div> : null}
                {item.action_type === "send_email" && item.payload ? <div className="approval-email-preview"><div><strong>To:</strong> {String(item.payload.to ?? "")}</div><div><strong>Subject:</strong> {String(item.payload.subject ?? "")}</div><pre>{normalizeEmailSignature(String(item.payload.body ?? ""))}</pre></div> : null}
                {item.action_type === "draft_text_message" && item.payload ? <div className="approval-email-preview"><div><strong>Text draft for:</strong> {String(item.payload?.business_name ?? "")} · {String(item.payload?.phone ?? "")}</div><pre>{String(item.payload?.body ?? "")}</pre><button type="button" onClick={() => copyDraft(item.id, String(item.payload?.body ?? ""))}>{copiedId === item.id ? "Copied" : "Copy text"}</button><div className="muted">Copy only — nothing is sent to this number.</div></div> : null}
              </div>
            </div>
            <div className="approval-actions">
              <button type="button" onClick={() => decide(item.id, "approved")} disabled={busy === item.id}>{item.action_type === "send_email" ? "Approve + send email" : item.action_type === "create_task" || item.action_type === "delegate_task" ? "Approve + create task" : item.action_type === "set_task_status" ? "Approve + update task" : item.action_type === "record_income" ? "Approve + record income" : item.action_type === "create_sales_lead" ? "Approve + add lead" : item.action_type === "draft_text_message" ? "Approve + save draft" : item.action_type === "schedule_content_item" ? "Approve + schedule post" : item.action_type === "generate_image" ? "Approve + generate image" : "Approve"}</button>
              <button type="button" className="danger" onClick={() => decide(item.id, "rejected")} disabled={busy === item.id}>Reject</button>
            </div>
          </div>
        ))}
      </div>
      {message ? <div className="inline-message">{message}</div> : null}
    </div>
  );
}
