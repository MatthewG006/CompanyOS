import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("lead replies are classified deterministically, negative before positive", () => {
  const replies = read("../lib/workflows/lead-replies.ts");
  assert.match(replies, /export function classifyLeadReply/);
  assert.match(replies, /not interested/);
  assert.match(replies, /unsubscribe/);
  // "not interested" contains "interested": the negative check must run
  // first or every polite no would read as a yes.
  const fn = replies.slice(replies.indexOf("export function classifyLeadReply"));
  assert.ok(fn.indexOf("NEGATIVE_REPLY.test") < fn.indexOf("POSITIVE_REPLY.test"));
  assert.ok(fn.indexOf("NEGATIVE_REPLY.test") !== -1 && fn.indexOf("POSITIVE_REPLY.test") !== -1);
});

test("a reply is matched to outreach by sent thread and sender, like opt-outs", () => {
  const replies = read("../lib/workflows/lead-replies.ts");
  assert.match(replies, /om\.channel='email' AND om\.status='sent' AND om\.provider_thread_id=\$1 AND LOWER\(c\.email\)=LOWER\(\$2\)/);
  const google = read("../lib/integrations/google.ts");
  assert.match(google, /handleLeadReply\(\{/);
  assert.match(google, /threadId: message\.threadId \?\? null/);
  assert.match(google, /senderEmail: sender/);
});

test("a matched reply stops the lead's follow-up and cancels open reminders", () => {
  const replies = read("../lib/workflows/lead-replies.ts");
  assert.match(replies, /stage IN \('new','qualified','proposal'\)/);
  assert.match(replies, /UPDATE sales_leads SET follow_up_at=NULL/);
  assert.match(replies, /UPDATE sales_followup_reminders SET status='cancelled' WHERE sales_lead_id=\$1 AND status='open'/);
  // The stage itself is the owner's call: the handler must not move it.
  assert.doesNotMatch(replies, /UPDATE sales_leads SET stage/);
});

test("a matched reply raises a high-priority lead_reply attention item and an idempotent event", () => {
  const replies = read("../lib/workflows/lead-replies.ts");
  assert.match(replies, /'lead_reply','high'/);
  assert.match(replies, /Lead replied YES:/);
  assert.match(replies, /Lead replied NO:/);
  assert.match(replies, /lead_reply_received/);
  assert.match(replies, /lead-reply:\$\{input\.gmailMessageId\}/);
  assert.match(replies, /ON CONFLICT \(idempotency_key\) WHERE idempotency_key IS NOT NULL DO NOTHING/);
  assert.match(replies, /Scheduled follow-up cancelled\./);
});

test("the tick keeps Gmail fresh, throttled, before the follow-up sweep", () => {
  const sync = read("../lib/integrations/sync.ts");
  assert.match(sync, /export async function syncGmailIfStale\(maxAgeMinutes = 15\)/);
  assert.match(sync, /googleEmailSendReady/);
  assert.match(sync, /runTrackedSync\("Gmail", syncGmail\)/);
  const tick = read("../app/api/schedules/tick/route.ts");
  assert.match(tick, /syncGmailIfStale/);
  assert.match(tick, /gmail_sync_error/);
  // Sync first: a reply seen in this tick must be able to cancel the
  // follow-up the same tick's sweep would otherwise create.
  assert.ok(tick.indexOf("syncGmailIfStale()") < tick.indexOf("dispatchDueSalesFollowups()"));
});
