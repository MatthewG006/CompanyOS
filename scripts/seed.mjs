import nextEnv from "@next/env";

const { loadEnvConfig } = nextEnv;
import pg from "pg";

loadEnvConfig(process.cwd());

const { Client } = pg;
const connectionString = process.env.DATABASE_URL ?? "postgres://companyos:companyos_dev_password@localhost:5432/companyos";

const client = new Client({ connectionString });
await client.connect();

await client.query("TRUNCATE sync_runs, attention_items, meetings, contacts, external_records, integration_secrets, agent_runs, command_runs, integration_connections, system_checks, financial_metrics, approvals, events, tasks, agents, projects, companies RESTART IDENTITY CASCADE;");

const companies = [
  ["Sky Mountain Cloud", "sky-mountain-cloud", "Private cloud storage and file services."],
  ["Plenty of Plants", "plenty-of-plants", "Plant-collecting game and PWA."],
  ["Sky Mountain Graphics", "sky-mountain-graphics", "Graphic design and web services."],
];

const companyIds = {};
for (const [name, slug, description] of companies) {
  const result = await client.query(
    "INSERT INTO companies (name, slug, description) VALUES ($1,$2,$3) RETURNING id",
    [name, slug, description]
  );
  companyIds[slug] = result.rows[0].id;
}

const projects = [
  [companyIds["sky-mountain-cloud"], "Sky Mountain Cloud", "sky-mountain-cloud", "Nextcloud service, billing, onboarding and infrastructure.", "healthy", "active", 35],
  [companyIds["plenty-of-plants"], "Plenty of Plants", "plenty-of-plants", "Game, Firebase, analytics and nursery partnerships.", "building", "active", 30],
  [companyIds["sky-mountain-graphics"], "Sky Mountain Graphics", "sky-mountain-graphics", "Graphic design, web design and local-business services.", "active", "active", 20],
];

const projectIds = {};
for (const row of projects) {
  const result = await client.query(
    "INSERT INTO projects (company_id,name,slug,description,health,stage,progress) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
    row
  );
  projectIds[row[2]] = result.rows[0].id;
}

const agents = [
  ["CEO", "Chief Executive", "Executive", "agnostic", "idle", "Company goals, priorities and owner briefing."],
  ["COO", "Operations Manager", "Operations", "agnostic", "working", "Turns goals into workflows and escalations."],
  ["CTO", "Technology Lead", "Technology", "agnostic", "working", "Architecture, technical priorities and engineering routing."],
  ["Engineer", "Software Engineer", "Engineering", "agnostic", "idle", "Implementation, debugging and maintenance."],
  ["QA", "Quality & Security", "Engineering", "agnostic", "idle", "Testing, regression and security review."],
  ["DevOps", "Site Reliability", "Infrastructure", "agnostic", "working", "Monitoring, deployments, backups and incidents."],
  ["Sales", "Sales Manager", "Sales", "agnostic", "idle", "Prospecting, qualification and follow-up."],
  ["Marketing", "Marketing Manager", "Marketing", "agnostic", "idle", "Campaigns, content, partnerships and analytics."],
  ["Support", "Customer Success", "Customer", "agnostic", "idle", "Customer communication, onboarding and issue routing."],
  ["Finance", "Finance & Operations", "Finance", "agnostic", "idle", "Revenue, expenses, AI budget and operating metrics."],
  ["Research", "Research Analyst", "Intelligence", "agnostic", "idle", "Market, competitor and product research."],
];
const agentIds = {};
for (const row of agents) {
  const allowedActions = [
    "request_task_creation",
    "request_task_status_change",
    // Image generation is granted to every agent (image-generation bridge
    // pack): any role may propose a prompt for a post or website visual;
    // the owner approves before the worker generates anything.
    "request_image_generation",
    "request_improvement_proposal",
    ...(row[0] === "Finance" ? ["request_financial_entry"] : []),
    ...(row[0] === "Sales" ? ["request_sales_lead", "request_email_outreach", "request_text_draft"] : []),
    ...(["Engineer", "Designer", "Graphics", "Marketing"].includes(row[0]) ? ["request_wordpress_publish"] : []),
    ...(["Engineer", "Designer", "Graphics", "Marketing"].includes(row[0]) ? ["request_wordpress_manage"] : []),
    ...(row[0] === "Marketing" ? ["request_content_item", "request_content_schedule"] : []),
    ...(row[0] === "DevOps" ? ["request_proxmox_manage"] : []),
  ];
  const result = await client.query(
    "INSERT INTO agents (name,role,department,provider,status,description,allowed_actions,memory_scope) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb) RETURNING id",
    [...row, JSON.stringify(allowedActions), JSON.stringify(row[0] === "Sales" ? ["project", "tasks", "systems", "sales"] : row[0] === "Marketing" ? ["project", "tasks", "systems", "content"] : ["project", "tasks", "systems"])]
  );
  agentIds[row[0]] = result.rows[0].id;
}

const reporting = [
  ["COO", "CEO"], ["CTO", "CEO"], ["Engineer", "CTO"], ["QA", "CTO"], ["DevOps", "CTO"],
  ["Sales", "COO"], ["Marketing", "COO"], ["Support", "COO"], ["Finance", "CEO"], ["Research", "CEO"],
];
for (const [agentName, managerName] of reporting) {
  await client.query("UPDATE agents child SET reports_to=manager.id FROM agents manager WHERE child.name=$1 AND manager.name=$2", [agentName, managerName]);
}
await client.query(`UPDATE agents manager SET allowed_actions=manager.allowed_actions || '["request_task_delegation"]'::jsonb
  WHERE manager.allowed_actions ? 'request_task_creation' AND EXISTS (SELECT 1 FROM agents child WHERE child.reports_to=manager.id)`);

// Agent playbooks + schedules (scheduler pack) — mirror db/schema.sql,
// which carries the same texts for production upgrades.
await client.query(
  "UPDATE agents SET playbook=$1 WHERE id=$2",
  ["Keep a rolling two weeks of social posts drafted for each business, written from that project's brand kit (voice, colors, services, service area) and its content calendar. Creatives show client businesses receiving the design services or the finished collateral — never the studio making the work, and no mountain imagery anywhere except the business's own logo, small, in a corner or centered at the top. Draft through content-item and image proposals only: nothing publishes without the owner's approval; once approved and scheduled, CompanyOS publishes to Facebook and Instagram at the scheduled time, and approved scheduled items for Sky Mountain Graphics and Sky Mountain Cloud also publish to Pinterest as Pins (Plenty of Plants has no Pinterest account). Write captions that double as Pin descriptions: open with a keyword-rich first line naming the service and place, keep the useful detail in the caption body, and prefer portrait-friendly images when proposing creatives. When the calendar is already covered two weeks out, say so in the run summary instead of proposing duplicates.", agentIds.Marketing]
);
await client.query(
  "UPDATE agents SET playbook=$1 WHERE id=$2",
  ["Standing weekly duty: verify the Sky Mountain Graphics WordPress site is intact. Check the seven key pages (Home, About, Contact, Graphic Design, HOA Websites, Marketing Plan, Tired of AI) are published and complete — full length in line with their known size, H1 and key sections present — that each page's Betheme SEO title and meta description fields are set, and that the Google Analytics and Meta Pixel snippets each appear exactly once. Report findings in the run summary. Any fix goes through a proposal, and a publish payload must always be the complete page: never propose a partial-page publish, a fragment, or a page built from an excerpt.", agentIds.Engineer]
);
const schedules = [
  [projectIds["sky-mountain-graphics"], agentIds.Marketing, "Draft Sky Mountain Graphics social posts for the coming week", "Work the Marketing playbook: check the content planner for Sky Mountain Graphics and draft the posts (captions and image prompts, via proposals) needed to keep the next two weeks covered. The owner approves before anything is scheduled or published.", "[1,3,5]", "09:00"],
  [projectIds["sky-mountain-graphics"], agentIds.Marketing, "Weekly marketing improvement research", "Self-improvement research (marketing): analyze the Company Brain context you are given. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: content formats that earn engagement; local search and Google Business Profile; lead magnet and email list growth; landing page conversion; review and reputation building. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task.", "[2]", "10:00"],
  [projectIds["sky-mountain-graphics"], agentIds.Research, "Weekly research and improvement scan", "Self-improvement research (research): analyze the Company Brain context you are given, covering Sky Mountain Graphics, Sky Mountain Cloud, and Plenty of Plants. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: competitor offers in the local market; new channels for the three businesses; pricing benchmarks; customer objections and how to answer them; partnerships and directories. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task.", "[3]", "10:00"],
  [projectIds["sky-mountain-graphics"], agentIds.Sales, "Weekly sales improvement research", "Self-improvement research (sales): analyze the Company Brain context you are given. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: offer packaging and pricing clarity; follow-up cadence and reply handling; referral partner channels; qualification criteria and pipeline hygiene; first-contact angles that earn replies. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task. Never contact anyone as part of this research.", "[4]", "10:00"],
  [projectIds["sky-mountain-graphics"], agentIds.CEO, "Weekly operations improvement review", "Self-improvement research (operations): analyze the Company Brain context you are given. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: weekly owner time sinks to automate; approval queue bottlenecks; recurring work that should be a schedule; metrics the owner should see weekly; handoffs between agents that drop work. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task.", "[5]", "10:00"],
  [projectIds["sky-mountain-graphics"], agentIds.Engineer, "Weekly Sky Mountain Graphics WordPress health check", "Work the Engineer playbook: verify the seven key pages of the Sky Mountain Graphics WordPress site are published and complete, their Betheme SEO title and meta description fields are set, and the Google Analytics and Meta Pixel snippets each appear exactly once. Report findings in the summary; propose any fix only as a complete-page payload.", "[1]", "08:00"],
];
for (const row of schedules) {
  await client.query(
    "INSERT INTO task_schedules (project_id,agent_id,title,instructions,days_of_week,time_of_day) VALUES ($1,$2,$3,$4,$5::jsonb,$6)",
    row
  );
}

const tasks = [
  [projectIds["sky-mountain-cloud"], agentIds.DevOps, "Define CompanyOS health-check integration for Nextcloud", "high", "todo"],
  [projectIds["sky-mountain-cloud"], agentIds.Engineer, "Document free vs premium account provisioning", "normal", "todo"],
  [projectIds["plenty-of-plants"], agentIds.Research, "Create first retention-analysis experiment brief", "normal", "in_progress"],
  [projectIds["sky-mountain-graphics"], agentIds.Sales, "Build local-business prospecting workflow", "high", "in_progress"],
  [projectIds["sky-mountain-graphics"], agentIds.Engineer, "Develop Sky Mountain Graphics website landing page and service showcase", "high", "todo"],
  [projectIds["sky-mountain-graphics"], agentIds.Engineer, "Setup client website design intake form and portfolio gallery", "normal", "todo"],
  [projectIds["sky-mountain-graphics"], agentIds.Marketing, "Draft web design service offerings and branding package copy", "normal", "todo"],
];
for (const row of tasks) {
  await client.query(
    "INSERT INTO tasks (project_id,agent_id,title,priority,status) VALUES ($1,$2,$3,$4,$5)",
    row
  );
}

const events = [
  [companyIds["sky-mountain-cloud"], projectIds["sky-mountain-cloud"], "system", "health_check", "Sky Mountain Cloud health check passed", "info"],
  [companyIds["sky-mountain-graphics"], projectIds["sky-mountain-graphics"], "sales", "lead", "Prospecting workflow needs attention", "warning"],
  [companyIds["plenty-of-plants"], projectIds["plenty-of-plants"], "analytics", "experiment", "Retention experiment brief started", "info"],
];
for (const row of events) {
  await client.query(
    "INSERT INTO events (company_id,project_id,source,event_type,title,severity) VALUES ($1,$2,$3,$4,$5,$6)",
    row
  );
}

await client.query(
  "INSERT INTO approvals (project_id,requested_by,action,risk_level,reason) VALUES ($1,$2,$3,$4,$5)",
  [projectIds["sky-mountain-cloud"], "DevOps", "Connect production monitoring endpoint", "medium", "Required before autonomous health-check workflows can run.\n"]
);

for (const [slug, projectId] of Object.entries(projectIds)) {
  await client.query(
    "INSERT INTO system_checks (project_id,system_name,status,latency_ms,details) VALUES ($1,$2,$3,$4,$5)",
    [projectId, slug === "sky-mountain-cloud" ? "Nextcloud" : "Application", slug === "plenty-of-plants" ? "warning" : "healthy", slug === "sky-mountain-cloud" ? 88 : 142, "Starter seeded state"]
  );
}

for (const companyId of Object.values(companyIds)) {
  await client.query(
    "INSERT INTO financial_metrics (company_id,metric_date,revenue_cents,expenses_cents,ai_cost_cents) VALUES ($1,CURRENT_DATE,0,0,0)",
    [companyId]
  );
}

const integrations = [
  ["Gmail", "google", "communications", "chat_connected", "external", "ChatGPT Gmail access is separate; local CompanyOS OAuth is ready when Google credentials are configured."],
  ["Google Calendar", "google", "scheduling", "chat_connected", "external", "ChatGPT Calendar access is separate; local CompanyOS OAuth is ready when Google credentials are configured."],
  ["GitHub", "github", "engineering", "planned", "local", "Connect when GitHub access is configured for CompanyOS."],
  ["Proxmox", "proxmox", "infrastructure", "planned", "local", "Configure a Proxmox API token for node health collection."],
  ["Nextcloud", "nextcloud", "storage", "planned", "local", "Configure NEXTCLOUD_URL for Sky Mountain Cloud health checks."],
  ["Firebase / Analytics", "firebase", "analytics", "planned", "webhook", "Forward approved Firebase analytics through n8n or the signed CompanyOS event endpoint."],
  ["n8n", "n8n", "automation", "planned", "webhook", "Send signed events into CompanyOS from n8n workflows."],
  ["Pinterest — Sky Mountain Graphics", "pinterest", "social", "planned", "local", "Connect Pinterest to publish approved scheduled posts as Pins."],
  ["Pinterest — Sky Mountain Cloud", "pinterest", "social", "planned", "local", "Connect Pinterest to publish approved scheduled posts as Pins."],
];
for (const row of integrations) {
  await client.query(
    "INSERT INTO integration_connections (name,provider,kind,status,mode,description) VALUES ($1,$2,$3,$4,$5,$6)",
    row
  );
}

console.log("CompanyOS seed complete.");
await client.end();
