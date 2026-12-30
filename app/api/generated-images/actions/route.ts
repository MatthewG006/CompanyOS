import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { queueTaskExecution } from "@/lib/ai/queue-task-run";
import { apiError, apiErrorFrom, databaseUnavailable } from "@/lib/api-errors";
import { databaseAvailable, query, transaction } from "@/lib/db";
import {
  authorizedGeneratedImageRequest,
  captionScheduleInstructions,
  generatedImageDraftTitle,
  generatedImageKey,
  handledContentItemId,
  hiddenGeneratedImageKeys,
  isAttachableContentStatus,
  mergeImageOptions,
  nextOpenCadenceSlot,
  parseGeneratedImageAction,
  retryGenerationSpec,
  type GeneratedImageLedgerEvent,
} from "@/lib/generated-image-actions";
import {
  generatedImagesFromRun,
  type GeneratedImage,
  type GeneratedImageRunRow,
} from "@/lib/generated-images";

export const dynamic = "force-dynamic";

// Owner actions on the Overview "Generated images" gallery: create a
// Planner draft from a card, attach it to an existing Planner post,
// retry a failed generation, dismiss/restore a card. State lives in the
// events ledger (lib/generated-image-actions.ts) — no schema change,
// the image file is never deleted, and nothing here schedules or posts:
// a created/attached image still goes through Planner review and the
// schedule_content_item approval before anything publishes.
//
// Every action re-derives the card from its agent_run server-side; the
// request body only names the run/index (and the target), never the
// image URL or prompt that gets written.

function authorized(request: Request) {
  return authorizedGeneratedImageRequest(request.headers, process.env);
}

function denied() {
  return apiError("Unauthorized.", 401);
}

type RunRow = GeneratedImageRunRow & {
  agent_id: string | null;
  project_id: string | null;
  task_id: string | null;
};

async function loadRun(client: PoolClient, runId: string): Promise<RunRow | null> {
  // FOR UPDATE OF r serializes concurrent actions on the same card
  // (double-clicks, two tabs) so dedupe checks below cannot race.
  const result = await client.query<RunRow>(
    `SELECT r.id,r.agent_id,r.task_id,r.status,r.error,r.input,r.result,
       r.created_at::text,r.completed_at::text,
       t.project_id,p.name AS project_name,a.name AS agent_name,t.title AS task_title
     FROM agent_runs r
     LEFT JOIN tasks t ON t.id=r.task_id
     LEFT JOIN projects p ON p.id=t.project_id
     LEFT JOIN agents a ON a.id=r.agent_id
     WHERE r.id=$1
     FOR UPDATE OF r`,
    [runId],
  );
  return result.rows[0] ?? null;
}

async function ledgerEvents(client: PoolClient, imageKey: string) {
  const result = await client.query<GeneratedImageLedgerEvent>(
    `SELECT event_type,payload FROM events
     WHERE event_type IN ('generated_image_dismissed','generated_image_restored','generated_image_handled')
       AND payload->>'image_key'=$1
     ORDER BY created_at ASC, id ASC`,
    [imageKey],
  );
  return result.rows;
}

async function recordEvent(
  client: PoolClient,
  args: {
    eventType: string;
    title: string;
    projectId: string | null;
    payload: Record<string, unknown>;
  },
) {
  await client.query(
    `INSERT INTO events (source,event_type,title,severity,project_id,payload)
     VALUES ('generated-images',$1,$2,'info',$3,$4::jsonb)`,
    [args.eventType, args.title, args.projectId, JSON.stringify(args.payload)],
  );
}

/** GET: gallery action state — hidden card keys, businesses, attachable
 *  Planner posts, and which project each recent generation belongs to. */
export async function GET(request: Request) {
  if (!authorized(request)) return denied();
  if (!(await databaseAvailable())) return databaseUnavailable();
  try {
    const [ledger, projects, targets, runs] = await Promise.all([
      query<GeneratedImageLedgerEvent>(
        `SELECT event_type,payload FROM events
         WHERE event_type IN ('generated_image_dismissed','generated_image_restored','generated_image_handled')
         ORDER BY created_at DESC, id DESC LIMIT 1000`,
      ),
      query<{ id: string; name: string }>("SELECT id,name FROM projects ORDER BY name"),
      query<{
        id: string;
        project_id: string;
        project_name: string;
        type: string;
        title: string;
        status: string;
        scheduled_for: string | null;
        image_url: string;
        image_options: unknown;
      }>(
        `SELECT ci.id,ci.project_id,p.name AS project_name,ci.type,ci.title,ci.status,
           ci.scheduled_for::text,ci.image_url,ci.image_options
         FROM content_items ci JOIN projects p ON p.id=ci.project_id
         WHERE ci.status IN ('draft','in_review','approved')
         ORDER BY ci.scheduled_for NULLS LAST, ci.updated_at DESC LIMIT 80`,
      ),
      query<{ id: string; project_id: string | null }>(
        `SELECT r.id,t.project_id FROM agent_runs r LEFT JOIN tasks t ON t.id=r.task_id
         WHERE r.input ? 'image_generation' OR r.result ? 'image_generation'
         ORDER BY COALESCE(r.completed_at,r.created_at) DESC LIMIT 60`,
      ),
    ]);
    const hidden = hiddenGeneratedImageKeys([...ledger.rows].reverse());
    return NextResponse.json(
      {
        ok: true,
        dismissed_keys: [...hidden.dismissed],
        handled_keys: [...hidden.handled],
        projects: projects.rows,
        targets: targets.rows.map((target) => ({
          id: target.id,
          project_id: target.project_id,
          project_name: target.project_name,
          type: target.type,
          title: target.title,
          status: target.status,
          scheduled_for: target.scheduled_for,
          has_image: target.image_url !== "",
          image_option_count: Array.isArray(target.image_options)
            ? target.image_options.length
            : 0,
        })),
        run_projects: Object.fromEntries(runs.rows.map((run) => [run.id, run.project_id])),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return apiErrorFrom(error, "Could not load generated-image actions.");
  }
}

type ActionOutcome =
  | { status: number; body: Record<string, unknown> }
  | { status: 200; body: Record<string, unknown> };

const fail = (status: number, error: string): ActionOutcome => ({ status, body: { error } });
const ok = (body: Record<string, unknown>): ActionOutcome => ({
  status: 200,
  body: { ok: true, ...body },
});

export async function POST(request: Request) {
  if (!authorized(request)) return denied();
  if (!(await databaseAvailable())) return databaseUnavailable();
  try {
    const parsed = parseGeneratedImageAction(await request.json().catch(() => null));
    if (!parsed) return apiError("That generated-image action is not valid.", 400);
    const imageKey = generatedImageKey(parsed.runId, parsed.imageIndex);

    const outcome = await transaction(async (client): Promise<ActionOutcome> => {
      const run = await loadRun(client, parsed.runId);
      if (!run) return fail(404, "That generation no longer exists.");
      const entries = generatedImagesFromRun(run);
      const entry: GeneratedImage | undefined = entries[parsed.imageIndex];
      if (!entry) {
        return fail(
          409,
          "That image is already attached to a Planner post, so it is managed in Planner's design studio.",
        );
      }
      if (parsed.imageUrl && entry.image_url && parsed.imageUrl !== entry.image_url) {
        return fail(409, "That card changed since it loaded. Refresh and try again.");
      }

      const events = await ledgerEvents(client, imageKey);
      const hidden = hiddenGeneratedImageKeys(events);
      const alreadyHandled = events
        .map(handledContentItemId)
        .filter((id): id is string => id !== null);

      if (parsed.action === "dismiss") {
        if (hidden.handled.has(imageKey)) {
          return ok({ action: "dismiss", image_key: imageKey, already_handled: true });
        }
        if (!hidden.dismissed.has(imageKey)) {
          await recordEvent(client, {
            eventType: "generated_image_dismissed",
            title: "Owner dismissed a generated image from the gallery",
            projectId: run.project_id,
            payload: { image_key: imageKey, run_id: run.id, image_url: entry.image_url },
          });
        }
        return ok({ action: "dismiss", image_key: imageKey });
      }

      if (parsed.action === "restore") {
        if (hidden.handled.has(imageKey)) {
          return fail(409, "That image already became a Planner post; it stays in Planner.");
        }
        if (hidden.dismissed.has(imageKey)) {
          await recordEvent(client, {
            eventType: "generated_image_restored",
            title: "Owner restored a dismissed generated image",
            projectId: run.project_id,
            payload: { image_key: imageKey, run_id: run.id, image_url: entry.image_url },
          });
        }
        return ok({ action: "restore", image_key: imageKey });
      }

      if (parsed.action === "retry") {
        if (run.status !== "failed" || entry.image_url) {
          return fail(409, "Only a failed generation can be retried.");
        }
        const spec = retryGenerationSpec(run.input, run.result);
        if (!spec) return fail(409, "That failed run has no generation prompt to retry.");
        if (!run.agent_id) return fail(409, "That generation's agent no longer exists.");
        // Dedupe: one active retry per failed run. The owner's click is
        // the approval — the prompt is the one already approved once —
        // so no second approval card is created.
        const active = await client.query<{ id: string }>(
          `SELECT id FROM agent_runs
           WHERE input->>'retry_of_run_id'=$1
             AND status IN ('queued','running','awaiting_external')
           LIMIT 1`,
          [run.id],
        );
        if (active.rows[0]) {
          return ok({
            action: "retry",
            image_key: imageKey,
            already_queued: true,
            retry_run_id: active.rows[0].id,
          });
        }
        const title = `Generate image: ${spec.prompt}`.slice(0, 200);
        const task = await client.query<{ id: string }>(
          `INSERT INTO tasks (project_id,agent_id,title,priority,status)
           VALUES ($1,$2,$3,'normal','todo') RETURNING id`,
          [run.project_id, run.agent_id, title],
        );
        const queued = await queueTaskExecution(client, {
          projectId: run.project_id,
          agentId: run.agent_id,
          taskId: task.rows[0].id,
          title,
          priority: "normal",
          source: "owner_retry_image_generation",
          inputExtras: {
            retry_of_run_id: run.id,
            image_generation: {
              prompt: spec.prompt,
              count: spec.count,
              purpose: spec.purpose,
              content_item_id: null,
              requested_by_run_id: run.id,
            },
          },
        });
        if (!queued) return fail(409, "That generation's agent no longer exists.");
        await recordEvent(client, {
          eventType: "generated_image_retry_queued",
          title: "Owner retried a failed image generation",
          projectId: run.project_id,
          payload: {
            image_key: imageKey,
            run_id: run.id,
            retry_task_id: task.rows[0].id,
            count: spec.count,
            purpose: spec.purpose,
          },
        });
        return ok({ action: "retry", image_key: imageKey, retry_task_id: task.rows[0].id });
      }

      // create_draft / attach both need the finished image.
      if (!entry.image_url) {
        return fail(409, "That generation has no finished image yet.");
      }
      const imageUrl = entry.image_url;

      if (parsed.action === "create_draft") {
        // Double-click / retry dedupe: one draft per card.
        if (alreadyHandled.length) {
          return ok({
            action: "create_draft",
            image_key: imageKey,
            content_item_id: alreadyHandled[0],
            already_created: true,
            planner_url: "/planner",
          });
        }
        const projectId = run.project_id ?? parsed.projectId;
        if (!projectId) return fail(400, "Choose which business this draft belongs to.");
        if (run.project_id && parsed.projectId && parsed.projectId !== run.project_id) {
          return fail(400, "That image belongs to a different business.");
        }
        const project = await client.query<{ id: string; name: string }>(
          "SELECT id,name FROM projects WHERE id=$1",
          [projectId],
        );
        if (!project.rows[0]) return fail(404, "Project not found.");
        const title =
          parsed.title || generatedImageDraftTitle(entry.task_title, entry.prompt);
        // image_url + image_options both carry the chosen image, so
        // Planner's design studio shows it as the approved visual and
        // the later schedule approval can name this exact image.
        const created = await client.query<{ id: string }>(
          `INSERT INTO content_items
             (project_id,type,title,caption,image_prompt,image_url,image_options,status,created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'draft','owner') RETURNING id`,
          [
            projectId,
            parsed.contentType,
            title,
            parsed.caption,
            entry.prompt.slice(0, 500),
            imageUrl,
            JSON.stringify([imageUrl]),
          ],
        );
        const contentItemId = created.rows[0].id;
        await recordEvent(client, {
          eventType: "generated_image_handled",
          title: "Owner created a Planner draft from a generated image",
          projectId,
          payload: {
            image_key: imageKey,
            run_id: run.id,
            image_url: imageUrl,
            content_item_id: contentItemId,
            via: "create_draft",
          },
        });
        // Auto caption + schedule: queue Marketing to write the caption
        // and file ONE schedule_content_item approval for the next open
        // cadence slot. Nothing schedules or posts here — the owner
        // approves the exact image + caption + time on that card.
        let autoCaptionSchedule: Record<string, unknown> | null = null;
        if (parsed.autoCaptionSchedule) {
          const projectName = project.rows[0].name;
          const marketing = await client.query<{ id: string }>(
            "SELECT id FROM agents WHERE lower(name)='marketing' LIMIT 1",
          );
          const takenRows = await client.query<{ scheduled_at: string }>(
            `SELECT scheduled_at::text AS scheduled_at FROM content_items
              WHERE project_id=$1 AND status='scheduled' AND scheduled_at IS NOT NULL
             UNION ALL
             SELECT payload->>'scheduled_at' FROM approvals
              WHERE project_id=$1 AND action_type='schedule_content_item'
                AND status='pending' AND payload->>'scheduled_at' IS NOT NULL`,
            [projectId],
          );
          const proposedScheduledAt = nextOpenCadenceSlot(
            projectName,
            new Date(),
            takenRows.rows.map((row) => new Date(row.scheduled_at)),
          );
          if (!marketing.rows[0] || !proposedScheduledAt) {
            autoCaptionSchedule = {
              queued: false,
              reason: !marketing.rows[0]
                ? "No Marketing agent exists to draft the caption."
                : `${projectName} has no posting cadence, so no slot was proposed.`,
            };
          } else {
            const taskTitle = `Caption and schedule proposal: ${title}`.slice(0, 200);
            const task = await client.query<{ id: string }>(
              `INSERT INTO tasks (project_id,agent_id,title,priority,status)
               VALUES ($1,$2,$3,'normal','todo') RETURNING id`,
              [projectId, marketing.rows[0].id, taskTitle],
            );
            const queued = await queueTaskExecution(client, {
              projectId,
              agentId: marketing.rows[0].id,
              taskId: task.rows[0].id,
              title: taskTitle,
              priority: "normal",
              source: "owner_generated_image_caption_schedule",
              instructions: captionScheduleInstructions({
                projectName,
                contentItemId,
                title,
                imageUrl,
                imagePrompt: entry.prompt,
                ownerCaption: parsed.caption,
                proposedScheduledAt,
              }),
              instructionsHeading: "Owner request (generated image sent to Planner):",
              inputExtras: {
                generated_image_caption_schedule: {
                  content_item_id: contentItemId,
                  image_url: imageUrl,
                  proposed_scheduled_at: proposedScheduledAt,
                  image_key: imageKey,
                },
              },
            });
            if (queued) {
              await recordEvent(client, {
                eventType: "generated_image_caption_schedule_queued",
                title: "Owner queued Marketing caption + schedule proposal for a generated image",
                projectId,
                payload: {
                  image_key: imageKey,
                  run_id: run.id,
                  content_item_id: contentItemId,
                  task_id: task.rows[0].id,
                  proposed_scheduled_at: proposedScheduledAt,
                },
              });
              autoCaptionSchedule = {
                queued: true,
                task_id: task.rows[0].id,
                proposed_scheduled_at: proposedScheduledAt,
              };
            } else {
              autoCaptionSchedule = {
                queued: false,
                reason: "The Marketing agent no longer exists.",
              };
            }
          }
        }
        return ok({
          action: "create_draft",
          image_key: imageKey,
          content_item_id: contentItemId,
          planner_url: "/planner",
          ...(autoCaptionSchedule ? { auto_caption_schedule: autoCaptionSchedule } : {}),
        });
      }

      // attach
      const targetId = parsed.contentItemId as string;
      const target = await client.query<{
        id: string;
        project_id: string;
        title: string;
        status: string;
        image_url: string;
        image_options: unknown;
      }>(
        `SELECT id,project_id,title,status,image_url,image_options
         FROM content_items WHERE id=$1 FOR UPDATE`,
        [targetId],
      );
      const item = target.rows[0];
      if (!item) return fail(404, "That Planner post no longer exists.");
      if (run.project_id && item.project_id !== run.project_id) {
        return fail(400, "That Planner post belongs to a different business than the image.");
      }
      if (!isAttachableContentStatus(item.status)) {
        return fail(
          409,
          "That post is already scheduled or published, so its approved image is locked. Attach to a draft instead.",
        );
      }
      const merged = mergeImageOptions(item.image_options, imageUrl);
      if (merged.full) {
        return fail(
          409,
          "That post already has 6 design-studio variations. Remove one in Planner before attaching another.",
        );
      }
      // Never replace an already-approved visual: the image joins the
      // design-studio options, and only becomes the chosen image when
      // the post has none yet. The owner can approve it in Planner.
      const nextImageUrl = item.image_url || imageUrl;
      await client.query(
        `UPDATE content_items SET image_url=$2,image_options=$3::jsonb,updated_at=NOW()
         WHERE id=$1`,
        [item.id, nextImageUrl, JSON.stringify(merged.options)],
      );
      if (!alreadyHandled.includes(item.id)) {
        await recordEvent(client, {
          eventType: "generated_image_handled",
          title: "Owner attached a generated image to a Planner post",
          projectId: item.project_id,
          payload: {
            image_key: imageKey,
            run_id: run.id,
            image_url: imageUrl,
            content_item_id: item.id,
            via: "attach",
            became_chosen_image: nextImageUrl === imageUrl && item.image_url === "",
          },
        });
      }
      return ok({
        action: "attach",
        image_key: imageKey,
        content_item_id: item.id,
        content_title: item.title,
        became_chosen_image: nextImageUrl === imageUrl && item.image_url === "",
        planner_url: "/planner",
      });
    });

    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (error) {
    return apiErrorFrom(error, "Could not complete that generated-image action.", 400);
  }
}
