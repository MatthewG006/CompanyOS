import type { GeneratedImage } from "./generated-images";

export type { GeneratedImage };

export type Project = {
  id: string;
  company_name: string;
  name: string;
  slug: string;
  description: string | null;
  health: string;
  stage: string;
  progress: number;
  task_count?: number;
  open_task_count?: number;
};

export type Agent = {
  id: string;
  name: string;
  role: string;
  department: string;
  reports_to?: string | null;
  manager_name?: string | null;
  provider: string;
  status: string;
  description: string | null;
  mission?: string | null;
  allowed_actions?: string[];
  prohibited_actions?: string[];
  escalation_rules?: string[];
  success_metrics?: string[];
  memory_scope?: string[];
  open_task_count?: number;
  completed_task_count?: number;
  completed_runs_30d?: number;
  failed_runs_30d?: number;
  run_success_rate_30d?: number | null;
  last_activity_at?: string | null;
};

export type Task = {
  id: string;
  project_name: string | null;
  project_slug?: string | null;
  agent_name: string | null;
  title: string;
  priority: string;
  status: string;
  due_at?: string | null;
};

export type EventItem = {
  id: string;
  source: string;
  event_type?: string;
  title: string;
  severity: string;
  created_at: string;
  project_name?: string | null;
};

export type Approval = {
  id: string;
  project_name: string | null;
  requested_by: string;
  action: string;
  risk_level: string;
  reason: string | null;
  status: string;
  action_type?: string | null;
  payload?: Record<string, unknown> | null;
  created_at?: string;
};

export type FinancialSnapshot = {
  revenue_cents: number;
  expenses_cents: number;
  ai_cost_cents: number;
  profit_cents: number;
};

export type SystemCheck = {
  id: string;
  project_name?: string | null;
  system_name: string;
  status: string;
  latency_ms: number | null;
  details: string | null;
  checked_at: string;
};

export type IntegrationConnection = {
  id: string;
  name: string;
  provider: string;
  kind: string;
  status: string;
  mode: string;
  last_sync_at: string | null;
  last_error: string | null;
  description: string | null;
};

export type ExternalRecord = {
  id: string;
  provider: string;
  record_type: string;
  external_id: string;
  title: string;
  url: string | null;
  status: string | null;
  owner: string | null;
  occurred_at: string | null;
  last_seen_at: string;
};

export type SyncRun = {
  id: string;
  integration_name: string;
  status: string;
  records_seen: number;
  records_written: number;
  error: string | null;
  started_at: string;
  completed_at: string | null;
};

export type ExternalSummary = {
  total: number;
  by_provider: Array<{ provider: string; count: number }>;
  by_type: Array<{ record_type: string; count: number }>;
};


export type Contact = {
  id: string;
  name: string | null;
  email: string | null;
  organization: string | null;
  source: string;
  project_name?: string | null;
  status: string;
  last_contact_at: string | null;
};

export type Meeting = {
  id: string;
  provider: string;
  external_id: string;
  title: string;
  url: string | null;
  status: string;
  organizer: string | null;
  start_at: string | null;
  end_at: string | null;
  location: string | null;
  project_name?: string | null;
};

export type AttentionItem = {
  id: string;
  source: string;
  attention_type: string;
  priority: string;
  title: string;
  description: string | null;
  status: string;
  due_at: string | null;
  project_name?: string | null;
  contact_name?: string | null;
};

export type BrandKit = {
  project_id: string;
  project_name?: string;
  website_url: string;
  logo_url: string;
  colors: string[];
  fonts: string[];
  phone: string;
  service_area: string;
  services: string[];
  instagram_username: string;
  tagline: string;
  source: string;
  updated_at?: string | null;
};

export type ContentItem = {
  id: string;
  project_id?: string;
  project_name?: string;
  type: "post" | "reel" | "story" | "article";
  title: string;
  caption: string;
  image_prompt: string;
  image_url: string;
  image_options: string[];
  status: "draft" | "in_review" | "approved" | "scheduled" | "published";
  scheduled_for: string | null;
  published_url: string;
  created_by: string;
  created_at?: string;
  updated_at?: string;
};

export type SalesLeadRow = {
  id: string;
  project_id?: string;
  project_name?: string;
  opportunity_title: string;
  stage: "new" | "qualified" | "proposal" | "won" | "lost";
  estimated_value_cents: string | number;
  created_at: string;
  first_contacted_at: string | null;
};

export type SalesProspectRow = {
  business_name: string;
  location: string;
  contact_channel: string;
  email: string | null;
  phone: string | null;
  observed_need: string;
  source: string;
  researched_at: string | null;
  verdict: string;
  service_fit: string;
  likely_need: string;
  decision_maker_access: string;
  timing: string;
  evidence: string;
  first_contact_angle: string;
  status: string;
  project_name: string | null;
};

export type LeadOutcome = {
  id: string;
  lead_id: string;
  project_name?: string;
  opportunity_title?: string;
  outcome: "contacted" | "visit" | "quote" | "won" | "lost";
  note?: string;
  created_at: string;
};

export type DashboardData = {
  source: "database" | "demo";
  generated_at: string;
  projects: Project[];
  agents: Agent[];
  tasks: Task[];
  events: EventItem[];
  approvals: Approval[];
  generated_images: GeneratedImage[];
  system_checks: SystemCheck[];
  integrations: IntegrationConnection[];
  finance: FinancialSnapshot;
  external_records: ExternalRecord[];
  external_summary: ExternalSummary;
  sync_runs: SyncRun[];
  contacts: Contact[];
  meetings: Meeting[];
  attention_items: AttentionItem[];
};
