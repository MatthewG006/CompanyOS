"use client";

import { useState } from "react";
import type { IntegrationConnection } from "@/lib/types";
import { StatusDot } from "./StatusDot";

// Pinterest has one OAuth connection per business; the card name
// carries which account it is.
const PINTEREST_SLUGS: Record<string, string> = {
  "Pinterest — Sky Mountain Graphics": "sky-mountain-graphics",
  "Pinterest — Sky Mountain Cloud": "sky-mountain-cloud",
};

const GOOGLE_INTEGRATIONS = ["Gmail", "Google Calendar"];

// An errored Google connection (e.g. invalid_grant after the refresh token
// is revoked) can never recover by syncing — it needs the OAuth flow again.
export function googleNeedsReconnect(item: Pick<IntegrationConnection, "name" | "status" | "last_error">) {
  return GOOGLE_INTEGRATIONS.includes(item.name)
    && (item.status === "error" || /invalid_grant/i.test(item.last_error ?? ""));
}

export function IntegrationManager({ integrations }: { integrations: IntegrationConnection[] }) {
  const [items, setItems] = useState(integrations);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");

  async function disconnectPinterest(name: string) {
    const slug = PINTEREST_SLUGS[name];
    if (!slug) return;
    setBusy(name);
    setMessage("");
    try {
      const response = await fetch("/api/integrations/pinterest/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: slug }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Disconnect failed.");
      setMessage(`${name} disconnected.`);
      setItems((current) => current.map((item) => item.name === name
        ? { ...item, status: "planned", last_error: null }
        : item));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Disconnect failed.");
    } finally {
      setBusy(null);
    }
  }

  async function sync(integration = "all") {
    setBusy(integration);
    setMessage("");
    try {
      const response = await fetch("/api/integrations/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ integration }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Sync failed.");
      const failed = result.results?.filter((item: { status: string }) => item.status === "failed") ?? [];
      setMessage(failed.length ? `Completed with ${failed.length} integration error(s).` : "Sync completed.");
      const next = await fetch("/api/integrations", { cache: "no-store" });
      if (next.ok) {
        const body = await next.json() as { integrations: IntegrationConnection[] };
        setItems(body.integrations);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Sync failed.");
    } finally {
      setBusy(null);
    }
  }

  return <div className="integration-manager">
    <div className="integration-toolbar">
      <div>
        <strong>Local integration control</strong>
        <span>Connect or sync only the integrations you have configured. Secrets stay server-side.</span>
      </div>
      <button type="button" className="refresh-button" onClick={() => sync("all")} disabled={busy !== null}>{busy ? "Syncing…" : "Sync configured"}</button>
    </div>
    {message ? <div className="inline-message">{message}</div> : null}
    <div className="connection-grid">
      {items.map((item) => {
        const needsReconnect = googleNeedsReconnect(item);
        return <div className="connection-card integration-card" key={item.id}>
        <StatusDot status={item.status} />
        <div className="integration-main"><strong>{item.name}</strong><span>{item.status.replaceAll("_", " ")} · {item.mode}</span>{item.last_error ? <em>{item.last_error}</em> : null}{item.last_sync_at ? <small>Last sync {new Date(item.last_sync_at).toLocaleString()}</small> : null}</div>
        <div className="integration-actions">
          {GOOGLE_INTEGRATIONS.includes(item.name) && item.status === "chat_connected" ? <a className="refresh-button" href="/api/integrations/google/start">Connect Google</a> : null}
          {needsReconnect ? <a className="refresh-button" href="/api/integrations/google/start">Reconnect Google</a> : null}
          {PINTEREST_SLUGS[item.name] ? <a className="refresh-button" href={`/api/integrations/pinterest/start?project=${PINTEREST_SLUGS[item.name]}`}>{item.status === "configured" ? "Reconnect Pinterest" : "Connect Pinterest"}</a> : null}
          {PINTEREST_SLUGS[item.name] && item.status !== "planned" ? <button type="button" className="refresh-button" onClick={() => disconnectPinterest(item.name)} disabled={busy !== null}>Disconnect</button> : null}
          {["Gmail", "Google Calendar", "GitHub", "Proxmox", "Nextcloud"].includes(item.name) && item.status !== "chat_connected" ? <button type="button" className="refresh-button" onClick={() => sync(item.name)} disabled={busy !== null || needsReconnect} title={needsReconnect ? "Reconnect Google first — sync cannot recover an expired or revoked token" : undefined}>Sync</button> : null}
        </div>
      </div>;
      })}
    </div>
  </div>;
}
