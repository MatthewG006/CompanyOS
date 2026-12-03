import { query } from "@/lib/db";

export type LeadReplySentiment = "positive" | "negative" | "neutral";

// Deterministic keyword classification of a lead's reply, run over the
// subject + snippet the Gmail sync already collects. Negative patterns are
// checked first so "not interested" never reads as interest. This is a
// routing signal for the owner, not a promise about the sender's intent:
// every reply, whatever the verdict, surfaces as a high-priority attention
// item and stops the follow-up clock (see handleLeadReply).
const NEGATIVE_REPLY =
  /\b(not interested|no thanks|no thank you|not looking|don't need|do not need|no need|not at this time|already have (a|an|someone|one)|we're good|we are good|too expensive|can't afford|cannot afford|unsubscribe|stop emailing|remove me|opt[\s-]?out)\b/i;
const POSITIVE_REPLY =
  /\b(interested|yes|yeah|sure|let's talk|lets talk|schedule|book a call|set up a call|hire you|work with you|move forward|get started|sounds good|looks good|send (me |us )?(the )?(proposal|quote|contract)|when can (we|you) start|i'd like|we'd like|we would like|i would like)\b/i;

export function classifyLeadReply(text: string): LeadReplySentiment {
  if (NEGATIVE_REPLY.test(text)) return "negative";
  if (POSITIVE_REPLY.test(text)) return "positive";
  return "neutral";
}

/**
 * Handle one synced Gmail message that may be a reply to a sent outreach
 * email. A reply is matched the same way opt-outs already are: the message
 * sits on the thread of a sent outbound email and comes from that contact.
 *
 * On a match with an active lead this:
 * - clears the lead's follow_up_at and cancels its open follow-up
 *   reminders, so the tick never drafts a nudge to someone who answered;
 * - raises a high-priority 'lead_reply' attention item naming the verdict
 *   (YES / NO / plain reply) with the snippet as the description;
 * - records a 'lead_reply_received' event, idempotent per Gmail message,
 *   so the 30-day resync window never double-reports a reply.
 *
 * The lead's stage is deliberately NOT changed: won/lost stays the owner's
 * call on the Sales page.
 */
export async function handleLeadReply(input: {
  gmailMessageId: string;
  threadId: string | null;
  senderEmail: string;
  subject: string;
  snippet: string;
  occurredAt: string | null;
}): Promise<{ matched: boolean; sentiment?: LeadReplySentiment; followUpCleared?: boolean }> {
  if (!input.threadId || !input.senderEmail) return { matched: false };
  const sent = await query<{ contact_id: string }>(
    `SELECT om.contact_id FROM outbound_messages om JOIN contacts c ON c.id=om.contact_id
     WHERE om.channel='email' AND om.status='sent' AND om.provider_thread_id=$1 AND LOWER(c.email)=LOWER($2) LIMIT 1`,
    [input.threadId, input.senderEmail],
  );
  const contactId = sent.rows[0]?.contact_id;
  if (!contactId) return { matched: false };

  const sentiment = classifyLeadReply(`${input.subject} ${input.snippet}`);
  const occurred = input.occurredAt ? new Date(input.occurredAt) : new Date();

  const leadResult = await query<{
    id: string;
    project_id: string;
    opportunity_title: string;
    follow_up_at: string | null;
  }>(
    `SELECT id, project_id, opportunity_title, follow_up_at::text FROM sales_leads
     WHERE contact_id=$1 AND stage IN ('new','qualified','proposal')
     ORDER BY updated_at DESC LIMIT 1`,
    [contactId],
  );
  const lead = leadResult.rows[0];

  let followUpCleared = false;
  if (lead?.follow_up_at) {
    await query("UPDATE sales_leads SET follow_up_at=NULL, updated_at=NOW() WHERE id=$1", [lead.id]);
    followUpCleared = true;
  }
  if (lead) {
    await query(
      "UPDATE sales_followup_reminders SET status='cancelled' WHERE sales_lead_id=$1 AND status='open'",
      [lead.id],
    );
  }

  const recordResult = await query<{ id: string }>(
    "SELECT id FROM external_records WHERE provider='google-gmail' AND record_type='email' AND external_id=$1 LIMIT 1",
    [input.gmailMessageId],
  );
  const recordId = recordResult.rows[0]?.id;

  const label =
    sentiment === "positive"
      ? `Lead replied YES: ${lead?.opportunity_title ?? "a lead"}`
      : sentiment === "negative"
        ? `Lead replied NO: ${lead?.opportunity_title ?? "a lead"}`
        : `Lead replied: ${lead?.opportunity_title ?? "a lead"}`;
  if (recordId) {
    await query(
      `INSERT INTO attention_items (external_record_id,source,attention_type,priority,title,description,status,due_at,project_id,contact_id,updated_at)
       VALUES ($1,'google-gmail','lead_reply','high',$2,$3,'open',$4,$5,$6,NOW())
       ON CONFLICT (external_record_id,attention_type) DO UPDATE SET
         priority=EXCLUDED.priority,title=EXCLUDED.title,description=EXCLUDED.description,
         due_at=EXCLUDED.due_at,project_id=EXCLUDED.project_id,contact_id=EXCLUDED.contact_id,updated_at=NOW()`,
      [
        recordId,
        label.slice(0, 300),
        `${input.snippet.slice(0, 400)}${followUpCleared ? " — Scheduled follow-up cancelled." : ""}`,
        occurred,
        lead?.project_id ?? null,
        contactId,
      ],
    );
  }
  await query(
    `INSERT INTO events (source,event_type,title,severity,project_id,payload,idempotency_key)
     VALUES ('sales-pipeline','lead_reply_received',$1,$2,$3,$4::jsonb,$5)
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
    [
      label,
      sentiment === "negative" ? "warning" : "info",
      lead?.project_id ?? null,
      JSON.stringify({
        lead_id: lead?.id ?? null,
        contact_id: contactId,
        sentiment,
        gmail_message_id: input.gmailMessageId,
        follow_up_cleared: followUpCleared,
      }),
      `lead-reply:${input.gmailMessageId}`,
    ],
  );
  return { matched: true, sentiment, followUpCleared };
}
