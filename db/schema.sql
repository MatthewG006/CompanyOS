CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  description TEXT,
  health TEXT NOT NULL DEFAULT 'healthy',
  stage TEXT NOT NULL DEFAULT 'active',
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS project_memories (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Shared project memory',
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  department TEXT NOT NULL,
  reports_to UUID REFERENCES agents(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'agnostic',
  status TEXT NOT NULL DEFAULT 'idle',
  description TEXT,
  mission TEXT,
  allowed_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  prohibited_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  escalation_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  success_metrics JSONB NOT NULL DEFAULT '[]'::jsonb,
  memory_scope JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE agents ADD COLUMN IF NOT EXISTS reports_to UUID REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS mission TEXT;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS allowed_actions JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS prohibited_actions JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS escalation_rules JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS success_metrics JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS memory_scope JSONB NOT NULL DEFAULT '[]'::jsonb;
UPDATE agents SET mission=description WHERE mission IS NULL;
UPDATE agents SET memory_scope='["project","tasks","systems"]'::jsonb WHERE memory_scope='[]'::jsonb;
UPDATE agents SET allowed_actions='["request_task_creation"]'::jsonb WHERE allowed_actions='[]'::jsonb;
UPDATE agents SET allowed_actions=allowed_actions || '["request_task_status_change"]'::jsonb
  WHERE allowed_actions ? 'request_task_creation' AND NOT (allowed_actions ? 'request_task_status_change');
-- Sales email outreach: lead replies and owner-directed prospect outreach
-- both send through owner-approved send_email proposals. The permission and
-- the sales memory scope are what let Sales runs propose them; recording and
-- dispatch still re-check lead eligibility and opt-outs on their own.
UPDATE agents SET allowed_actions=allowed_actions || '["request_email_outreach"]'::jsonb
  WHERE LOWER(name)='sales' AND NOT (allowed_actions ? 'request_email_outreach');
UPDATE agents SET memory_scope=memory_scope || '["sales"]'::jsonb
  WHERE LOWER(name)='sales' AND NOT (memory_scope ? 'sales');
-- Sales text drafts: a qualified prospect with a phone number but no
-- public email gets a copy-only text draft proposal. Approving one only
-- keeps the draft on record; nothing is ever sent to a phone number.
UPDATE agents SET allowed_actions=allowed_actions || '["request_text_draft"]'::jsonb
  WHERE LOWER(name)='sales' AND NOT (allowed_actions ? 'request_text_draft');

WITH reporting(child_name,parent_name) AS (VALUES
  ('COO','CEO'),('CTO','CEO'),('Engineer','CTO'),('QA','CTO'),('DevOps','CTO'),
  ('Sales','COO'),('Marketing','COO'),('Support','COO'),('Finance','CEO'),('Research','CEO')
), matched AS (
  SELECT child.id AS child_id,parent.id AS parent_id
  FROM reporting r JOIN agents child ON LOWER(child.name)=LOWER(r.child_name)
  JOIN agents parent ON LOWER(parent.name)=LOWER(r.parent_name)
)
UPDATE agents child SET reports_to=matched.parent_id
FROM matched WHERE child.id=matched.child_id AND child.reports_to IS NULL;

UPDATE agents manager SET allowed_actions=manager.allowed_actions || '["request_task_delegation"]'::jsonb
WHERE manager.allowed_actions ? 'request_task_creation'
  AND NOT (manager.allowed_actions ? 'request_task_delegation')
  AND EXISTS (SELECT 1 FROM agents child WHERE child.reports_to=manager.id);

CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'todo',
  due_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS capabilities JSONB NOT NULL DEFAULT '{"reasoning":true}'::jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS constraints JSONB NOT NULL DEFAULT '{"dataSensitivity":"internal"}'::jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS preferred_providers JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS fallback_providers JSONB NOT NULL DEFAULT '[]'::jsonb;


CREATE TABLE IF NOT EXISTS events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  title TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  requested_by TEXT NOT NULL,
  action TEXT NOT NULL,
  risk_level TEXT NOT NULL DEFAULT 'high',
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  action_type TEXT,
  proposal_index INTEGER,
  payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ
);

ALTER TABLE approvals ADD COLUMN IF NOT EXISTS agent_id UUID REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS action_type TEXT;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS proposal_index INTEGER;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS payload JSONB;

CREATE TABLE IF NOT EXISTS financial_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
  metric_date DATE NOT NULL,
  revenue_cents BIGINT NOT NULL DEFAULT 0,
  expenses_cents BIGINT NOT NULL DEFAULT 0,
  ai_cost_cents BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(company_id, metric_date)
);

CREATE TABLE IF NOT EXISTS financial_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  transaction_date DATE NOT NULL DEFAULT CURRENT_DATE,
  direction TEXT NOT NULL CHECK (direction IN ('income','expense')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  category TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded','void')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_financial_transactions_date_status ON financial_transactions(transaction_date DESC,status);
CREATE INDEX IF NOT EXISTS idx_financial_transactions_project ON financial_transactions(project_id,transaction_date DESC);

CREATE TABLE IF NOT EXISTS financial_import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  file_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('review','completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS financial_import_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES financial_import_batches(id) ON DELETE CASCADE,
  row_number INTEGER NOT NULL,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  transaction_date DATE NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('income','expense')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  category TEXT NOT NULL DEFAULT 'other',
  description TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','duplicate','recorded','rejected')),
  duplicate_note TEXT,
  transaction_id UUID REFERENCES financial_transactions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(batch_id,row_number)
);
CREATE INDEX IF NOT EXISTS idx_financial_import_batches_created ON financial_import_batches(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_financial_import_rows_batch_status ON financial_import_rows(batch_id,status,row_number);
CREATE INDEX IF NOT EXISTS idx_financial_import_rows_fingerprint ON financial_import_rows(fingerprint,status);
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS source_import_row_id UUID REFERENCES financial_import_rows(id) ON DELETE SET NULL;
ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS source_fingerprint TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_financial_transactions_import_row ON financial_transactions(source_import_row_id) WHERE source_import_row_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_financial_transactions_fingerprint ON financial_transactions(source_fingerprint) WHERE source_fingerprint IS NOT NULL;
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_financial_entry"]'::jsonb
WHERE LOWER(name)='finance' AND NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_financial_entry');

CREATE TABLE IF NOT EXISTS system_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
  system_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  latency_ms INTEGER,
  details TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS integration_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned',
  mode TEXT NOT NULL DEFAULT 'local',
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS command_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  command TEXT NOT NULL,
  route TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  response TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'agnostic',
  model TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  summary TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS input JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS result JSONB;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS error TEXT;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS retry_of_run_id UUID REFERENCES agent_runs(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_retry_once ON agent_runs(retry_of_run_id) WHERE retry_of_run_id IS NOT NULL;
-- Automatic retries (lib/ai/run-retry.ts) are held back until this time;
-- NULL means the run can be claimed immediately. Both claim queries (the
-- worker route and the worker script's database mode) honor it.
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS agent_run_id UUID REFERENCES agent_runs(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_approval_proposal ON approvals(agent_run_id,proposal_index)
  WHERE agent_run_id IS NOT NULL AND proposal_index IS NOT NULL;

CREATE TABLE IF NOT EXISTS integration_secrets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  records_seen INTEGER NOT NULL DEFAULT 0,
  records_written INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS external_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  record_type TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT,
  status TEXT,
  owner TEXT,
  occurred_at TIMESTAMPTZ,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(provider, record_type, external_id)
);

UPDATE integration_connections SET name='Firebase / Analytics' WHERE name='Firebase';

INSERT INTO integration_connections (name,provider,kind,status,mode,description) VALUES
  ('Gmail','google','communications','chat_connected','external','ChatGPT Gmail access is separate; local CompanyOS OAuth is ready when Google credentials are configured.'),
  ('Google Calendar','google','scheduling','chat_connected','external','ChatGPT Calendar access is separate; local CompanyOS OAuth is ready when Google credentials are configured.'),
  ('GitHub','github','engineering','planned','local','Configure GITHUB_TOKEN for repository and optional issue/PR collection.'),
  ('Proxmox','proxmox','infrastructure','planned','local','Configure a Proxmox API token for node health collection.'),
  ('Nextcloud','nextcloud','storage','planned','local','Configure NEXTCLOUD_URL for Sky Mountain Cloud health checks.'),
  ('Firebase / Analytics','firebase','analytics','planned','webhook','Forward approved Firebase analytics through n8n or the signed CompanyOS event endpoint.'),
  ('n8n','n8n','automation','planned','webhook','Send signed events into CompanyOS from n8n workflows.')
ON CONFLICT (name) DO UPDATE SET provider=EXCLUDED.provider,kind=EXCLUDED.kind,description=EXCLUDED.description,updated_at=NOW();

-- Pinterest: one OAuth connection per business (Graphics + Cloud;
-- Plenty of Plants has no Pinterest account). DO NOTHING on conflict
-- so a re-migration never clobbers the live connection status or the
-- connected-username description the OAuth callback writes. Tokens
-- live encrypted in integration_secrets, never here.
INSERT INTO integration_connections (name,provider,kind,status,mode,description) VALUES
  ('Pinterest — Sky Mountain Graphics','pinterest','social','planned','local','Connect Pinterest to publish approved scheduled posts as Pins.'),
  ('Pinterest — Sky Mountain Cloud','pinterest','social','planned','local','Connect Pinterest to publish approved scheduled posts as Pins.')
ON CONFLICT (name) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_projects_company_id ON projects(company_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_due_at ON tasks(due_at);
ALTER TABLE events ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_idempotency_unique ON events(idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_idempotency ON events(idempotency_key);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
CREATE INDEX IF NOT EXISTS idx_system_checks_checked_at ON system_checks(checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_command_runs_created_at ON command_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_created_at ON agent_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sync_runs_started_at ON sync_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_external_records_occurred_at ON external_records(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_external_records_provider_type ON external_records(provider, record_type);
CREATE TABLE IF NOT EXISTS contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_key TEXT UNIQUE NOT NULL,
  name TEXT,
  email TEXT,
  organization TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_contact_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS phone TEXT;

CREATE TABLE IF NOT EXISTS meetings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed',
  organizer TEXT,
  start_at TIMESTAMPTZ,
  end_at TIMESTAMPTZ,
  location TEXT,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(provider, external_id)
);

CREATE TABLE IF NOT EXISTS attention_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_record_id UUID REFERENCES external_records(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  attention_type TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  due_at TIMESTAMPTZ,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(external_record_id, attention_type)
);

CREATE INDEX IF NOT EXISTS idx_contacts_project ON contacts(project_id);
CREATE INDEX IF NOT EXISTS idx_contacts_email ON contacts(email);
CREATE INDEX IF NOT EXISTS idx_contacts_last_contact ON contacts(last_contact_at DESC);
CREATE TABLE IF NOT EXISTS sales_leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  opportunity_title TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'new' CHECK (stage IN ('new','qualified','proposal','won','lost')),
  estimated_value_cents BIGINT NOT NULL DEFAULT 0 CHECK (estimated_value_cents >= 0),
  follow_up_at TIMESTAMPTZ,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sales_leads_project_stage ON sales_leads(project_id,stage,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_leads_follow_up ON sales_leads(follow_up_at) WHERE follow_up_at IS NOT NULL;
ALTER TABLE sales_leads ADD COLUMN IF NOT EXISTS source_attention_item_id UUID REFERENCES attention_items(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_leads_source_attention ON sales_leads(source_attention_item_id) WHERE source_attention_item_id IS NOT NULL;
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_sales_lead"]'::jsonb
WHERE LOWER(name)='sales' AND NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_sales_lead');

-- Allow engineer and graphics agents to propose publishing to WordPress
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_wordpress_publish"]'::jsonb
WHERE LOWER(name) IN ('engineer', 'designer', 'graphics', 'marketing') AND NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_wordpress_publish');

-- Allow the same website agents to propose full WordPress site management
-- (WordPress full-access pack): pages, media uploads, menus, and the
-- rebuild-critical site settings. This is a separate permission from
-- request_wordpress_publish on purpose — settings and structure changes
-- carry a higher blast radius than a draft post, so the owner grants
-- rebuild capability deliberately. Every action still needs approval.
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_wordpress_manage"]'::jsonb
WHERE LOWER(name) IN ('engineer', 'designer', 'graphics', 'marketing') AND NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_wordpress_manage');

-- Allow Marketing to propose content planner items (Lead Desk Phase 2)
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_content_item"]'::jsonb
WHERE LOWER(name)='marketing' AND NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_content_item');

-- Allow Marketing — and only Marketing — to propose scheduling its own
-- content items: once an item has generated images, the agent proposes the
-- finished post (exact image, caption, date and time) and the owner
-- approves it before the item is marked scheduled in the planner. The
-- content memory scope is what lets Marketing runs see the planner items
-- and the image options waiting on them.
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_content_schedule"]'::jsonb
WHERE LOWER(name)='marketing' AND NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_content_schedule');
UPDATE agents SET memory_scope=memory_scope || '["content"]'::jsonb
  WHERE LOWER(name)='marketing' AND NOT (memory_scope ? 'content');

-- Allow DevOps — and only DevOps — to propose Proxmox LXC management
-- (Proxmox agent-access pack): start, shutdown, stop, reboot, snapshot,
-- and config resize. This is a separate permission from the read-only
-- Proxmox status sync on purpose — container power and config changes
-- carry a higher blast radius, so the owner grants them deliberately.
-- Every action still needs owner approval, and the tool enforces a fixed
-- action allowlist: destructive operations do not exist in the tool.
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_proxmox_manage"]'::jsonb
WHERE LOWER(name)='devops' AND NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_proxmox_manage');
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_worker_repair"]'::jsonb
WHERE LOWER(name)='devops' AND NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_worker_repair');

-- Allow every agent to propose image generation (image-generation bridge
-- pack): the agent proposes an image prompt, the owner approves it, and a
-- queued run on the Codex worker generates the variations with the
-- imagegen skill. Unlike the role-scoped grants above this one is
-- deliberately universal — any role may need a visual for a website or a
-- social post — and the surface is propose-only: generated images land
-- as design-studio options or run-result URLs for the owner to pick
-- from, so nothing generated is ever published by the tool itself.
UPDATE agents SET allowed_actions=COALESCE(allowed_actions,'[]'::jsonb) || '["request_image_generation"]'::jsonb
WHERE NOT (COALESCE(allowed_actions,'[]'::jsonb) ? 'request_image_generation');

-- Lead Desk Phase 3: outcome log + first-response timing per lead. Outcomes
-- are the one-tap result reports (contacted / visit / quote / won / lost);
-- first_contacted_at powers the Results first-response KPI.
ALTER TABLE sales_leads ADD COLUMN IF NOT EXISTS first_contacted_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS lead_outcomes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id UUID NOT NULL REFERENCES sales_leads(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('contacted','visit','quote','won','lost')),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_lead_outcomes_lead ON lead_outcomes(lead_id, created_at DESC);

CREATE TABLE IF NOT EXISTS contact_channel_preferences (
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('email','whatsapp')),
  status TEXT NOT NULL CHECK (status IN ('opted_in','opted_out')),
  evidence TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(contact_id,channel)
);

CREATE TABLE IF NOT EXISTS outbound_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id UUID NOT NULL UNIQUE REFERENCES approvals(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email','whatsapp')),
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'awaiting_approval',
  provider_message_id TEXT,
  provider_thread_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sending_started_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  last_error TEXT
);
ALTER TABLE outbound_messages ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE outbound_messages ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbound_messages ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE outbound_messages ADD COLUMN IF NOT EXISTS sending_started_at TIMESTAMPTZ;
ALTER TABLE outbound_messages DROP CONSTRAINT IF EXISTS outbound_messages_status_check;
ALTER TABLE outbound_messages ADD CONSTRAINT outbound_messages_status_check CHECK (status IN ('awaiting_approval','queued','sending','sent','rejected','failed'));
CREATE INDEX IF NOT EXISTS idx_outbound_messages_contact ON outbound_messages(contact_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbound_messages_thread ON outbound_messages(provider_thread_id) WHERE provider_thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_outbound_messages_queue ON outbound_messages(status,next_attempt_at,created_at) WHERE status IN ('queued','sending');

CREATE TABLE IF NOT EXISTS sales_followup_reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sales_lead_id UUID NOT NULL REFERENCES sales_leads(id) ON DELETE CASCADE,
  scheduled_for TIMESTAMPTZ NOT NULL,
  task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','superseded','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE(sales_lead_id,scheduled_for)
);
CREATE INDEX IF NOT EXISTS idx_sales_followup_open ON sales_followup_reminders(status,scheduled_for) WHERE status='open';

CREATE TABLE IF NOT EXISTS customer_onboardings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sales_lead_id UUID NOT NULL UNIQUE REFERENCES sales_leads(id) ON DELETE CASCADE,
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS onboarding_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  onboarding_id UUID NOT NULL REFERENCES customer_onboardings(id) ON DELETE CASCADE,
  task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','in_progress','blocked','done')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE(onboarding_id,position)
);

CREATE TABLE IF NOT EXISTS support_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','waiting','resolved','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_support_cases_project_status ON support_cases(project_id,status,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_cases_contact ON support_cases(contact_id);
CREATE INDEX IF NOT EXISTS idx_customer_onboardings_status ON customer_onboardings(status,updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_meetings_start ON meetings(start_at);
CREATE INDEX IF NOT EXISTS idx_meetings_project ON meetings(project_id);
CREATE INDEX IF NOT EXISTS idx_attention_status_due ON attention_items(status, due_at);
CREATE INDEX IF NOT EXISTS idx_attention_project ON attention_items(project_id);
CREATE INDEX IF NOT EXISTS idx_attention_priority ON attention_items(priority, created_at DESC);

ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS source_attention_item_id UUID REFERENCES attention_items(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_financial_transactions_source_attention ON financial_transactions(source_attention_item_id) WHERE source_attention_item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS workflow_dispatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_key TEXT NOT NULL,
  attention_item_id UUID NOT NULL REFERENCES attention_items(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  agent_run_id UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(attention_item_id, workflow_key)
);

CREATE INDEX IF NOT EXISTS idx_workflow_dispatches_created ON workflow_dispatches(created_at DESC);

CREATE TABLE IF NOT EXISTS runtime_heartbeats (
  service_name TEXT PRIMARY KEY,
  instance_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'online',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One brand kit per project: the identity the agency departments design and
-- write with (Lead Desk model). Read automatically from the business website
-- where possible; the owner reviews and saves. Joins the bounded project
-- memory scope agents receive.
CREATE TABLE IF NOT EXISTS brand_kits (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  website_url TEXT NOT NULL DEFAULT '',
  logo_url TEXT NOT NULL DEFAULT '',
  colors JSONB NOT NULL DEFAULT '[]'::jsonb,
  fonts JSONB NOT NULL DEFAULT '[]'::jsonb,
  phone TEXT NOT NULL DEFAULT '',
  service_area TEXT NOT NULL DEFAULT '',
  services JSONB NOT NULL DEFAULT '[]'::jsonb,
  instagram_username TEXT NOT NULL DEFAULT '',
  tagline TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Content planner + design studio items (Lead Desk model): agents propose
-- content through approvals, the owner approves and schedules the week, and
-- approved items publish to the business's Instagram via its brand kit.
CREATE TABLE IF NOT EXISTS content_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'post' CHECK (type IN ('post','reel','story','article')),
  title TEXT NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  image_prompt TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  image_options JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','approved','scheduled','published')),
  scheduled_for DATE,
  published_url TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'owner',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_content_items_project_week ON content_items(project_id, scheduled_for);

-- Marketing self-scheduling: an item's planner date (scheduled_for) says
-- which day a post belongs to; scheduled_at carries the exact time the
-- owner approved for it to go out.
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;

-- Carousel posts: ordered slide URLs (2+ = carousel on FB/IG, dispatched
-- as multi-image, never degraded to the single static in image_url).
-- caption_instagram carries the Instagram caption variant (UTMs differ
-- per channel); empty falls back to caption.
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS image_urls JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS caption_instagram TEXT NOT NULL DEFAULT '';

-- Existing synced attention is baseline data. Do not create a backlog of agent work on upgrade.
INSERT INTO workflow_dispatches (workflow_key, attention_item_id, project_id, status)
SELECT 'gmail_attention_to_agent_task_v1', ai.id, ai.project_id, 'existing_at_enablement'
FROM attention_items ai
WHERE ai.source='google-gmail' AND ai.attention_type='email_follow_up'
ON CONFLICT (attention_item_id, workflow_key) DO NOTHING;

-- Agent playbooks + task schedules (scheduler pack). A playbook is the
-- owner's standing brief for a role: it rides into every task prompt the
-- agent receives (lib/ai/router.ts buildTaskPrompt), so the agent knows
-- its standing job without the owner re-typing it into every command.
-- A schedule is a standing order that turns into a normal task on its
-- cadence via POST /api/schedules/tick — the task then executes, retries
-- and proposes approvals exactly like a CommandBar task. Nothing a
-- schedule creates publishes or acts without owner approval.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS playbook TEXT;

-- Seed playbooks only where the owner has not written one yet; an owner
-- edit in the Agents console is never overwritten by a re-migration.
-- (scripts/seed.mjs mirrors these texts for fresh dev databases.)
UPDATE agents SET playbook='Keep a rolling two weeks of social posts drafted for each business, written from that project''s brand kit (voice, colors, services, service area) and its content calendar. Creatives show client businesses receiving the design services or the finished collateral — never the studio making the work, and no mountain imagery anywhere except the business''s own logo, small, in a corner or centered at the top. Draft through content-item and image proposals only: nothing publishes without the owner''s approval; once approved and scheduled, CompanyOS publishes to Facebook and Instagram at the scheduled time, and approved scheduled items for Sky Mountain Graphics and Sky Mountain Cloud also publish to Pinterest as Pins (Plenty of Plants has no Pinterest account). Write captions that double as Pin descriptions: open with a keyword-rich first line naming the service and place, keep the useful detail in the caption body, and prefer portrait-friendly images when proposing creatives. When the calendar is already covered two weeks out, say so in the run summary instead of proposing duplicates.'
WHERE LOWER(name)='marketing' AND playbook IS NULL;
-- Pinterest channel note for an already-written Marketing playbook
-- (the seed above only fills a NULL playbook). Idempotent: appends
-- once, never overwrites owner edits.
UPDATE agents SET playbook=playbook || ' Approved scheduled items for Sky Mountain Graphics and Sky Mountain Cloud also publish to Pinterest as Pins (Plenty of Plants has no Pinterest account), so write captions that double as Pin descriptions: open with a keyword-rich first line naming the service and place, keep the useful detail in the caption body, and prefer portrait-friendly images when proposing creatives.'
WHERE LOWER(name)='marketing' AND playbook IS NOT NULL AND playbook NOT LIKE '%Pinterest%';
UPDATE agents SET playbook='Standing weekly duty: verify the Sky Mountain Graphics WordPress site is intact. Check the seven key pages (Home, About, Contact, Graphic Design, HOA Websites, Marketing Plan, Tired of AI) are published and complete — full length in line with their known size, H1 and key sections present — that each page''s Betheme SEO title and meta description fields are set, and that the Google Analytics and Meta Pixel snippets each appear exactly once. Report findings in the run summary. Any fix goes through a proposal, and a publish payload must always be the complete page: never propose a partial-page publish, a fragment, or a page built from an excerpt.'
WHERE LOWER(name)='engineer' AND playbook IS NULL;

CREATE TABLE IF NOT EXISTS task_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  instructions TEXT,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','critical')),
  days_of_week JSONB NOT NULL DEFAULT '[]'::jsonb,
  time_of_day TEXT NOT NULL DEFAULT '09:00',
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_task_schedules_due ON task_schedules(enabled,next_run_at);
-- Which schedule created a task, so a tick never duplicates a schedule
-- whose previous task is still open.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS schedule_id UUID REFERENCES task_schedules(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_schedule_open ON tasks(schedule_id,status) WHERE schedule_id IS NOT NULL;

-- Seed schedules start with next_run_at NULL: the first tick computes
-- the first real slot instead of firing immediately at migration time.
-- (scripts/seed.mjs mirrors these rows for fresh dev databases.)
INSERT INTO task_schedules (project_id, agent_id, title, instructions, priority, days_of_week, time_of_day, timezone, enabled)
SELECT p.id, a.id,
  'Draft Sky Mountain Graphics social posts for the coming week',
  'Work the Marketing playbook: check the content planner for Sky Mountain Graphics and draft the posts (captions and image prompts, via proposals) needed to keep the next two weeks covered. The owner approves before anything is scheduled or published.',
  'normal', '[1,3,5]'::jsonb, '09:00', 'America/New_York', TRUE
FROM projects p, agents a
WHERE p.slug='sky-mountain-graphics' AND LOWER(a.name)='marketing'
  AND NOT EXISTS (SELECT 1 FROM task_schedules s WHERE s.agent_id=a.id AND s.project_id=p.id AND s.title='Draft Sky Mountain Graphics social posts for the coming week');

INSERT INTO task_schedules (project_id, agent_id, title, instructions, priority, days_of_week, time_of_day, timezone, enabled)
SELECT p.id, a.id,
  'Weekly Sky Mountain Graphics WordPress health check',
  'Work the Engineer playbook: verify the seven key pages of the Sky Mountain Graphics WordPress site are published and complete, their Betheme SEO title and meta description fields are set, and the Google Analytics and Meta Pixel snippets each appear exactly once. Report findings in the summary; propose any fix only as a complete-page payload.',
  'normal', '[1]'::jsonb, '08:00', 'America/New_York', TRUE
FROM projects p, agents a
WHERE p.slug='sky-mountain-graphics' AND LOWER(a.name)='engineer'
  AND NOT EXISTS (SELECT 1 FROM task_schedules s WHERE s.agent_id=a.id AND s.project_id=p.id AND s.title='Weekly Sky Mountain Graphics WordPress health check');

-- Command planner (planner pack). A plain-English owner command that
-- the rule-based router would act on bare — or not understand at all —
-- can instead be expanded by the planner (Llama on the knowledge
-- service) into a plan of fully specified tasks. The plan is stored
-- here and creates NOTHING until the owner approves it with the
-- explicit decision phrases; approving creates the tasks in order
-- through the CommandBar's creation path. Lifecycle: planning (job
-- running) -> pending (validated plan awaiting the owner) -> approved
-- / rejected, with superseded (replaced by a newer plan) and invalid
-- (model output failed validation) as audit-only end states.
CREATE TABLE IF NOT EXISTS command_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  command TEXT NOT NULL,
  job_id TEXT,
  plan JSONB,
  status TEXT NOT NULL DEFAULT 'planning' CHECK (status IN ('planning','pending','approved','rejected','superseded','invalid')),
  created_task_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_command_plans_pending ON command_plans(status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_command_plans_job ON command_plans(job_id);

-- Self-improvement loop (improvement pack). Agents research from
-- Company Brain context (Codex runs with network disabled, so no live
-- browsing; outside facts are flagged as research gaps for the owner)
-- and propose structured improvements. Proposals are approvals; only
-- an approved proposal creates a follow-up task. No new table: the
-- approvals rows carry the proposal and the owner's verdict, which
-- the memory loader feeds back as improvement history (dedupe +
-- learning). Manual apply like every schema change; no RLS needed.
UPDATE agents SET allowed_actions=allowed_actions || '["request_improvement_proposal"]'::jsonb
WHERE NOT (allowed_actions ? 'request_improvement_proposal');

INSERT INTO task_schedules (project_id, agent_id, title, instructions, priority, days_of_week, time_of_day, timezone, enabled)
SELECT p.id, a.id, 'Weekly marketing improvement research', 'Self-improvement research (marketing): analyze the Company Brain context you are given. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: content formats that earn engagement; local search and Google Business Profile; lead magnet and email list growth; landing page conversion; review and reputation building. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task.', 'normal', '[2]'::jsonb, '10:00', 'America/New_York', TRUE
FROM projects p, agents a
WHERE p.slug='sky-mountain-graphics' AND LOWER(a.name)='marketing'
  AND NOT EXISTS (SELECT 1 FROM task_schedules s WHERE s.agent_id=a.id AND s.project_id=p.id AND s.title='Weekly marketing improvement research');

INSERT INTO task_schedules (project_id, agent_id, title, instructions, priority, days_of_week, time_of_day, timezone, enabled)
SELECT p.id, a.id, 'Weekly research and improvement scan', 'Self-improvement research (research): analyze the Company Brain context you are given, covering Sky Mountain Graphics, Sky Mountain Cloud, and Plenty of Plants. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: competitor offers in the local market; new channels for the three businesses; pricing benchmarks; customer objections and how to answer them; partnerships and directories. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task.', 'normal', '[3]'::jsonb, '10:00', 'America/New_York', TRUE
FROM projects p, agents a
WHERE p.slug='sky-mountain-graphics' AND LOWER(a.name)='research'
  AND NOT EXISTS (SELECT 1 FROM task_schedules s WHERE s.agent_id=a.id AND s.project_id=p.id AND s.title='Weekly research and improvement scan');

INSERT INTO task_schedules (project_id, agent_id, title, instructions, priority, days_of_week, time_of_day, timezone, enabled)
SELECT p.id, a.id, 'Weekly sales improvement research', 'Self-improvement research (sales): analyze the Company Brain context you are given. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: offer packaging and pricing clarity; follow-up cadence and reply handling; referral partner channels; qualification criteria and pipeline hygiene; first-contact angles that earn replies. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task. Never contact anyone as part of this research.', 'normal', '[4]'::jsonb, '10:00', 'America/New_York', TRUE
FROM projects p, agents a
WHERE p.slug='sky-mountain-graphics' AND LOWER(a.name)='sales'
  AND NOT EXISTS (SELECT 1 FROM task_schedules s WHERE s.agent_id=a.id AND s.project_id=p.id AND s.title='Weekly sales improvement research');

INSERT INTO task_schedules (project_id, agent_id, title, instructions, priority, days_of_week, time_of_day, timezone, enabled)
SELECT p.id, a.id, 'Weekly operations improvement review', 'Self-improvement research (operations): analyze the Company Brain context you are given. You have NO live web access, so base every claim on that context and flag any outside fact you would need as a research gap for the owner instead of inventing it. Use research_briefs in context as your outside evidence, cite the brief date and source in evidence, and flag anything still missing as a research gap. Rotating topics, in order: weekly owner time sinks to automate; approval queue bottlenecks; recurring work that should be a schedule; metrics the owner should see weekly; handoffs between agents that drop work. Pick the first topic not covered by your recent improvement history in context. Propose at most TWO improvements via propose_improvement (title, area, problem, evidence from context, expected_impact, effort small|medium|large, next_step). Never repeat a pending, approved, or recently rejected idea from your improvement history. If nothing credible emerges, propose nothing and say why in the summary. The owner approves before anything changes; an approved proposal becomes a follow-up task.', 'normal', '[5]'::jsonb, '10:00', 'America/New_York', TRUE
FROM projects p, agents a
WHERE p.slug='sky-mountain-graphics' AND LOWER(a.name)='ceo'
  AND NOT EXISTS (SELECT 1 FROM task_schedules s WHERE s.agent_id=a.id AND s.project_id=p.id AND s.title='Weekly operations improvement review');
