import { NextResponse } from "next/server";
import { apiErrorFrom, databaseUnavailable } from "@/lib/api-errors";
import { databaseAvailable, transaction } from "@/lib/db";
import { getApprovalsData } from "@/lib/data";
import { getAgentTool } from "@/lib/ai/tool-registry";
import { nextSendWindowStart } from "@/lib/workflows/send-window";

export const dynamic = "force-dynamic";

function authorized(request: Request) {
  if (process.env.NODE_ENV === "production" && request.headers.get("x-companyos-owner-authenticated") === "true") return true;
  const expected = process.env.COMPANYOS_ADMIN_TOKEN;
  if (!expected) return process.env.NODE_ENV !== "production";
  return request.headers.get("authorization") === `Bearer ${expected}` || request.headers.get("x-companyos-admin-token") === expected;
}

function denied() {
  return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
}

export async function GET(request: Request) {
  if (!authorized(request)) return denied();
  const data = await getApprovalsData();
  return NextResponse.json({ approvals: data.approvals, source: data.source });
}

export async function PATCH(request: Request) {
  if (!authorized(request)) return denied();
  if (!(await databaseAvailable())) {
    return databaseUnavailable();
  }

  try {
    const body = await request.json();
    const id = typeof body?.id === "string" ? body.id : "";
    const status = body?.status === "approved" || body?.status === "rejected" ? body.status : "";
    if (!id || !status) return NextResponse.json({ error: "id and status=approved|rejected are required." }, { status: 400 });

    const decision = await transaction(async (client) => {
      const pending = await client.query<{ id: string; action: string; project_id: string | null; agent_id: string | null; agent_run_id: string | null; action_type: string | null; payload: unknown }>(
        `SELECT id,action,project_id,agent_id,agent_run_id,action_type,payload FROM approvals WHERE id=$1 AND status='pending' FOR UPDATE`, [id],
      );
      const approval = pending.rows[0];
      if (!approval) return null;

      let affectedEntityId: string | null = null;
      let emailScheduledFor: string | null = null;
      let emailFirstTouch: boolean | null = null;
      const tool = getAgentTool(approval.action_type);
      if (status === "approved" && approval.action_type && !tool) return { unsupported: true as const };
      if (status === "approved" && tool) {
        const permissions = approval.agent_id
          ? await client.query<{ allowed_actions: unknown }>("SELECT allowed_actions FROM agents WHERE id=$1", [approval.agent_id])
          : { rows: [] as Array<{ allowed_actions: unknown }> };
        if (!Array.isArray(permissions.rows[0]?.allowed_actions) || !permissions.rows[0].allowed_actions.includes(tool.permission)) {
          return { forbidden: true as const };
        }
        if (approval.action_type === "send_email") {
          // Send-window hold: approved email waits for the next weekday
          // 8 AM-noon ET window (Wed/Thu for a first touch) instead of
          // dispatching at approval time. next_attempt_at carries the
          // hold; the tick dispatcher only claims due rows.
          const prior = await client.query<{ first_touch: boolean }>(
            `SELECT NOT EXISTS (
               SELECT 1 FROM outbound_messages prior
               JOIN outbound_messages current ON current.approval_id=$1
               WHERE prior.contact_id=current.contact_id
                 AND prior.project_id=current.project_id
                 AND prior.id<>current.id
                 AND prior.status IN ('queued','sending','sent')
             ) AS first_touch`, [id],
          );
          emailFirstTouch = prior.rows[0]?.first_touch ?? false;
          const scheduledFor = nextSendWindowStart(new Date(), emailFirstTouch);
          emailScheduledFor = scheduledFor.toISOString();
          const queued = await client.query<{ id: string }>(
            `UPDATE outbound_messages SET status='queued',updated_at=NOW(),next_attempt_at=$2
             WHERE approval_id=$1 AND status='awaiting_approval' RETURNING id`, [id, emailScheduledFor],
          );
          if (!queued.rows[0]) return { unsupported: true as const };
          affectedEntityId = queued.rows[0].id;
        } else {
          affectedEntityId = await tool.execute(client, approval.project_id, approval.agent_id, approval.payload, approval.agent_run_id ?? "");
        }
      }

      await client.query("UPDATE approvals SET status=$2,decided_at=NOW() WHERE id=$1", [id, status]);
      if (approval.action_type === "send_email" && status === "rejected") {
        await client.query("UPDATE outbound_messages SET status='rejected' WHERE approval_id=$1 AND status='awaiting_approval'", [id]);
      }
      await client.query(
        `INSERT INTO events (project_id,source,event_type,title,severity,payload)
         VALUES ($1,'command-center','approval',$2,$3,$4::jsonb)`,
        [approval.project_id, `Approval ${status}: ${approval.action}`, status === "approved" ? "info" : "warning", JSON.stringify({ approval_id: id, status, affected_task_id: ["record_income", "create_sales_lead", "send_email", "update_support_case"].includes(approval.action_type ?? "") ? null : affectedEntityId, financial_transaction_id: approval.action_type === "record_income" ? affectedEntityId : null, sales_lead_id: approval.action_type === "create_sales_lead" ? affectedEntityId : null, support_case_id: approval.action_type === "update_support_case" ? affectedEntityId : null, outbound_message_id: approval.action_type === "send_email" && status === "approved" ? affectedEntityId : null, email_scheduled_for: emailScheduledFor, email_first_touch: emailFirstTouch })],
      );
      return { affectedEntityId, actionType: approval.action_type, emailScheduledFor, emailFirstTouch };
    });

    if (!decision) return NextResponse.json({ error: "Pending approval not found." }, { status: 404 });
    if ("forbidden" in decision) return NextResponse.json({ error: "The agent is no longer permitted to request this action." }, { status: 403 });
    if ("unsupported" in decision) return NextResponse.json({ error: "No registered handler exists for this approval action." }, { status: 409 });
    return NextResponse.json({ ok: true, id, status, ...(decision.actionType === "record_income" ? { financial_transaction_id: decision.affectedEntityId } : decision.actionType === "create_sales_lead" ? { sales_lead_id: decision.affectedEntityId } : decision.actionType === "update_support_case" ? { support_case_id: decision.affectedEntityId } : decision.actionType === "send_email" ? { outbound_message_id: decision.affectedEntityId, delivery_status: "queued", scheduled_for: decision.emailScheduledFor, first_touch: decision.emailFirstTouch } : decision.actionType === "draft_text_message" ? { text_draft_id: decision.affectedEntityId } : { affected_task_id: decision.affectedEntityId }) });
  } catch (error) {
    return apiErrorFrom(error, "Invalid request.", 400);
  }
}
