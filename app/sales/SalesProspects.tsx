"use client";

import { useCallback, useEffect, useState } from "react";
import { AdminTokenField, useAdminToken } from "@/components/AdminToken";
import type { SalesProspectRow } from "@/lib/types";

export function SalesProspects() {
  const [prospects, setProspects] = useState<SalesProspectRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState("");
  const [authRequired, setAuthRequired] = useState(false);
  const { token } = useAdminToken();

  const refresh = useCallback(async () => {
    const response = await fetch("/api/sales/prospects", {
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      cache: "no-store",
    });
    const body = await response.json();
    if (!response.ok) {
      if (response.status === 401) setAuthRequired(true);
      throw new Error(body.error ?? "Could not load prospects.");
    }
    setProspects((body.prospects ?? []) as SalesProspectRow[]);
    setLoaded(true);
  }, [token]);

  useEffect(() => {
    void refresh().catch((error: unknown) => {
      setMessage(error instanceof Error ? error.message : "Could not load prospects.");
      setLoaded(true);
    });
  }, [refresh]);

  return (
    <div>
      <h2>Prospects</h2>
      <p className="muted">Researched and qualified by the Sales agent from public sources. Qualified prospects move through your approvals — this list tracks where each one stands.</p>
      {authRequired ? <AdminTokenField /> : null}
      {loaded && prospects.length === 0 ? <div className="empty-state">No researched prospects yet.</div> : null}
      <div className="list-stack">
        {prospects.map((prospect) => (
          <div className="approval-item" key={prospect.business_name}>
            <div className="approval-main">
              <div>
                <strong>{prospect.business_name}</strong>
                <div className="muted">{prospect.location} · {prospect.verdict} · {prospect.status}{prospect.researched_at ? ` · researched ${prospect.researched_at.slice(0, 10)}` : ""}</div>
                {prospect.contact_channel ? <div>{prospect.contact_channel}</div> : null}
                {prospect.first_contact_angle ? <div><strong>First-contact angle:</strong> {prospect.first_contact_angle}</div> : null}
                {prospect.observed_need ? <div className="muted">{prospect.observed_need}</div> : null}
                {prospect.evidence ? <div className="muted">{prospect.evidence}</div> : null}
              </div>
            </div>
          </div>
        ))}
      </div>
      {message ? <div className="inline-message">{message}</div> : null}
    </div>
  );
}
