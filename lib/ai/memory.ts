import { query } from "@/lib/db";
import type { AgentMemory } from "@/lib/ai/router";

const supportedScopes = new Set(["project", "tasks", "systems", "sales", "support", "content"]);

export async function loadAgentMemory(projectId: string | null, requestedScopes: unknown, taskId: string | null = null): Promise<AgentMemory> {
  if (!projectId) return {};
  const scopes = new Set(Array.isArray(requestedScopes)
    ? requestedScopes.filter((scope): scope is string => typeof scope === "string" && supportedScopes.has(scope))
    : []);
  const memory: AgentMemory = {};

  if (scopes.has("project")) {
    const result = await query(`SELECT LEFT(c.name,120) AS company,LEFT(p.name,160) AS name,LEFT(p.description,1000) AS description,p.health,p.stage,p.progress
      FROM projects p JOIN companies c ON c.id=p.company_id WHERE p.id=$1`, [projectId]);
    if (result.rows[0]) memory.project = result.rows[0];

    const ownerMemory = await query(`SELECT LEFT(title,120) AS title,LEFT(content,5000) AS content
      FROM project_memories WHERE project_id=$1`, [projectId]);
    if (ownerMemory.rows[0]) memory.owner_managed_project_memory = ownerMemory.rows[0];

    // The brand kit is project-scope identity (colors, fonts, services,
    // Instagram handle): content and design work should sound like the
    // business. Tolerate a missing table on an unmigrated database.
    try {
      const brandKit = await query(`SELECT LEFT(website_url,300) AS website_url,LEFT(logo_url,500) AS logo_url,colors,fonts,
          LEFT(phone,40) AS phone,LEFT(service_area,200) AS service_area,services,
          LEFT(instagram_username,60) AS instagram_username,LEFT(tagline,160) AS tagline
        FROM brand_kits WHERE project_id=$1`, [projectId]);
      if (brandKit.rows[0]) memory.brand_kit = brandKit.rows[0];
    } catch {
      // brand_kits not migrated yet on this database; memory still loads.
    }

    // Improvement history (learning loop): prior proposals with the
    // owner's verdict, so agents dedupe and learn what gets approved.
    try {
      const history = await query<{ title: string; area: string; status: string; created_at: string }>(
        `SELECT LEFT(COALESCE(payload->>'title',action),160) AS title,
                COALESCE(payload->>'area','') AS area, status,
                created_at::date::text AS created_at
           FROM approvals
          WHERE project_id=$1 AND action_type='propose_improvement'
          ORDER BY created_at DESC LIMIT 20`, [projectId]);
      if (history.rows.length) memory.improvement_history = history.rows;
    } catch {
      // approvals payload not migrated yet; memory still loads.
    }

    // Research feed: weekly outside-evidence briefs ingested as events
    // (source research-feed). Latest 4, body bounded, newest first.
    try {
      const briefs = await query<{ title: string; area: string; topic: string; brief_date: string; body: string; sources: unknown }>(
        `SELECT LEFT(title,160) AS title,
                COALESCE(payload->>'area','') AS area,
                LEFT(COALESCE(payload->>'topic',''),160) AS topic,
                COALESCE(payload->>'brief_date',created_at::date::text) AS brief_date,
                LEFT(COALESCE(payload->>'body',''),3500) AS body,
                payload->'sources' AS sources
           FROM events
          WHERE project_id=$1 AND source='research-feed' AND event_type='research_brief'
          ORDER BY created_at DESC LIMIT 4`, [projectId]);
      if (briefs.rows.length) memory.research_briefs = briefs.rows;
    } catch {
      // events table not migrated yet; memory still loads.
    }
  }

  if (scopes.has("tasks")) {
    const result = await query(`SELECT LEFT(t.title,300) AS title,t.priority,t.status,LEFT(a.name,100) AS assigned_agent
      FROM tasks t LEFT JOIN agents a ON a.id=t.agent_id WHERE t.project_id=$1
      ORDER BY t.updated_at DESC LIMIT 8`, [projectId]);
    memory.tasks = result.rows;
  }

  if (scopes.has("systems")) {
    const result = await query(`SELECT LEFT(system_name,120) AS system_name,status,latency_ms,checked_at::text
      FROM system_checks WHERE project_id=$1 ORDER BY checked_at DESC LIMIT 5`, [projectId]);
    memory.systems = result.rows;
  }

  if (scopes.has("sales")) {
    const result = await query<{ opportunity_title: string; stage: string; contact_name: string | null; contact_email: string; organization: string | null }>(`SELECT LEFT(l.opportunity_title,160) AS opportunity_title,l.stage,
        LEFT(c.name,120) AS contact_name,LEFT(c.email,254) AS contact_email,LEFT(c.organization,120) AS organization
      FROM sales_leads l JOIN contacts c ON c.id=l.contact_id
      WHERE l.project_id=$1 AND l.stage IN ('new','qualified','proposal') AND c.email IS NOT NULL
      ORDER BY l.updated_at DESC LIMIT 10`, [projectId]);
    memory.sales_opportunities = result.rows;
  }

  if (scopes.has("content")) {
    const result = await query<{ content_item_id: string; type: string; title: string; caption: string; status: string; image_url: string; image_options: string[]; scheduled_for: string | null; image_prompt: string }>(`SELECT ci.id AS content_item_id,ci.type,LEFT(ci.title,160) AS title,LEFT(ci.caption,600) AS caption,ci.status,ci.image_url,ci.image_options,ci.scheduled_for::text,LEFT(ci.image_prompt,300) AS image_prompt
      FROM content_items ci WHERE ci.project_id=$1 AND ci.status<>'published'
      ORDER BY ci.updated_at DESC LIMIT 10`, [projectId]);
    memory.content_items = result.rows;

    // Recent image history so Marketing stops re-proposing the same
    // scene: generate_image prompts live only in approvals.payload
    // (proposals never write image_prompt onto the content item), and
    // planner items carry their own image_prompt. Union both sources,
    // newest first, regardless of published status. Tolerate a missing
    // approvals payload column on an unmigrated database.
    try {
      const history = await query<{ prompt: string; status: string; created_at: string }>(`
        SELECT LEFT(prompt,240) AS prompt,status,created_at::date::text AS created_at FROM (
          SELECT payload->>'prompt' AS prompt,status,created_at
            FROM approvals
           WHERE project_id=$1 AND action_type='generate_image'
             AND COALESCE(payload->>'prompt','')<>''
          UNION ALL
          SELECT image_prompt AS prompt,status,updated_at AS created_at
            FROM content_items
           WHERE project_id=$1 AND image_prompt<>''
        ) recent
        ORDER BY created_at DESC LIMIT 30`, [projectId]);
      // Collapse near-duplicates (same opening) so repeats already in
      // the history do not crowd distinct concepts out of the list.
      const seen = new Set<string>();
      memory.recent_image_history = history.rows.filter((row) => {
        const key = row.prompt.toLowerCase().replace(/[^a-z0-9 ]/g, "").slice(0, 60);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 15);
    } catch {
      // approvals payload not migrated yet; content memory still loads.
    }
  }

  if (scopes.has("support") && taskId) {
    const result = await query<{ case_id: string; title: string; description: string; priority: string; status: string; contact_name: string | null; organization: string | null }>(
      `SELECT sc.id AS case_id,LEFT(sc.title,180) AS title,LEFT(sc.description,3000) AS description,sc.priority,sc.status,
        LEFT(c.name,120) AS contact_name,LEFT(c.organization,120) AS organization
       FROM support_cases sc JOIN tasks t ON t.id=sc.task_id LEFT JOIN contacts c ON c.id=sc.contact_id
       WHERE sc.task_id=$1 AND sc.project_id=$2 LIMIT 1`, [taskId, projectId],
    );
    if (result.rows[0]) memory.support_case = result.rows[0];
  }

  return memory;
}
