"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AdminTokenField, useAdminToken } from "@/components/AdminToken";
import { generatedImageDownloadName } from "@/lib/generated-image-actions";
import type { GeneratedImage } from "@/lib/generated-images";

function formatWhen(value: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
}

function statusLabel(image: GeneratedImage) {
  if (image.image_url) return "Generated";
  if (image.status === "failed") return "Generation failed";
  if (image.status === "completed") return "No preview available";
  if (image.status === "running") return "Generating…";
  return "Queued";
}

function cardTitle(image: GeneratedImage) {
  const fromTask = (image.task_title ?? "").replace(/^Generate image:\s*/i, "").trim();
  const title = fromTask || image.prompt;
  return title.length > 110 ? `${title.slice(0, 110).trimEnd()}…` : title || "Generated image";
}

// biome-ignore lint/performance/noImgElement: generated image URLs live on arbitrary hosts; next/image needs pre-registered hosts
const PreviewImage = ({ src, alt }: { src: string; alt: string }) => (
  <img src={src} alt={alt} loading="lazy" />
);

type ProjectOption = { id: string; name: string };
type AttachTarget = {
  id: string;
  project_id: string;
  project_name: string;
  type: string;
  title: string;
  status: string;
  scheduled_for: string | null;
  has_image: boolean;
  image_option_count: number;
};
type ActionState = {
  dismissed_keys: string[];
  handled_keys: string[];
  projects: ProjectOption[];
  targets: AttachTarget[];
  run_projects: Record<string, string | null>;
};

const actionRowStyle = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6,
  marginTop: 8,
} as const;
const panelStyle = {
  display: "grid",
  gap: 8,
  marginTop: 8,
  paddingTop: 8,
  borderTop: "1px solid var(--border)",
} as const;

/** Approved generations with no Planner post attached, with owner
 *  actions: create a Planner draft, attach to an existing post, retry a
 *  failure, dismiss/restore, copy or download. Nothing here schedules
 *  or posts — created/attached images still go through Planner review
 *  and the schedule approval before anything publishes. */
export function GeneratedImages({ images }: { images: GeneratedImage[] }) {
  const { token: adminToken } = useAdminToken();
  const [state, setState] = useState<ActionState | null>(null);
  const [stateError, setStateError] = useState("");
  const [showDismissed, setShowDismissed] = useState(false);
  const [busyKey, setBusyKey] = useState("");
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [openPanel, setOpenPanel] = useState<Record<string, "create" | "attach" | "">>({});
  const [draftTitles, setDraftTitles] = useState<Record<string, string>>({});
  const [draftCaptions, setDraftCaptions] = useState<Record<string, string>>({});
  const [draftTypes, setDraftTypes] = useState<Record<string, string>>({});
  const [draftAutoSchedule, setDraftAutoSchedule] = useState<Record<string, boolean>>({});
  const [draftProjects, setDraftProjects] = useState<Record<string, string>>({});
  const [attachTargets, setAttachTargets] = useState<Record<string, string>>({});
  const [retryQueued, setRetryQueued] = useState<Record<string, boolean>>({});
  const [lastDismissed, setLastDismissed] = useState<GeneratedImage | null>(null);

  const headers = useMemo(
    () => ({
      "Content-Type": "application/json",
      ...(adminToken
        ? { Authorization: `Bearer ${adminToken}`, "x-companyos-admin-token": adminToken }
        : {}),
    }),
    [adminToken],
  );

  const loadState = useCallback(async () => {
    try {
      const response = await fetch("/api/generated-images/actions", {
        cache: "no-store",
        headers,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "Could not load image actions.");
      setState(data as ActionState);
      setStateError("");
    } catch (error) {
      setStateError(error instanceof Error ? error.message : "Could not load image actions.");
    }
  }, [headers]);

  useEffect(() => {
    void loadState();
    const timer = window.setInterval(() => void loadState(), 30_000);
    return () => window.clearInterval(timer);
  }, [loadState]);

  const dismissed = useMemo(() => new Set(state?.dismissed_keys ?? []), [state]);
  const handled = useMemo(() => new Set(state?.handled_keys ?? []), [state]);
  const visible = images.filter(
    (image) => !handled.has(image.id) && (showDismissed || !dismissed.has(image.id)),
  );
  const dismissedCount = images.filter(
    (image) => dismissed.has(image.id) && !handled.has(image.id),
  ).length;

  const setMessage = (key: string, message: string) =>
    setMessages((current) => ({ ...current, [key]: message }));

  async function act(image: GeneratedImage, payload: Record<string, unknown>) {
    const index = Number(image.id.slice(image.run_id.length + 1)) || 0;
    setBusyKey(image.id);
    try {
      const response = await fetch("/api/generated-images/actions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          run_id: image.run_id,
          image_index: index,
          image_url: image.image_url,
          ...payload,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "That action did not go through.");
      await loadState();
      return data as Record<string, unknown>;
    } finally {
      setBusyKey("");
    }
  }

  async function runAction(
    image: GeneratedImage,
    payload: Record<string, unknown>,
    onSuccess: (data: Record<string, unknown>) => string,
  ) {
    setMessage(image.id, "");
    try {
      const data = await act(image, payload);
      setMessage(image.id, onSuccess(data));
    } catch (error) {
      setMessage(image.id, error instanceof Error ? error.message : "That action did not go through.");
    }
  }

  async function copyUrl(image: GeneratedImage) {
    if (!image.image_url) return;
    try {
      await navigator.clipboard.writeText(image.image_url);
      setMessage(image.id, "Image URL copied.");
    } catch {
      setMessage(image.id, `Copy this URL: ${image.image_url}`);
    }
  }

  async function download(image: GeneratedImage) {
    if (!image.image_url) return;
    try {
      const response = await fetch(image.image_url);
      if (!response.ok) throw new Error("download failed");
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = generatedImageDownloadName(image.image_url);
      link.click();
      URL.revokeObjectURL(objectUrl);
      setMessage(image.id, "Download started.");
    } catch {
      // Cross-origin hosts may refuse the fetch; opening full size lets
      // the owner save it from the browser instead.
      window.open(image.image_url, "_blank", "noreferrer");
      setMessage(image.id, "Opened full size — save it from there.");
    }
  }

  if (!images.length) return null;
  if (!visible.length && !lastDismissed) return null;

  return (
    <section className="panel section-gap generated-images">
      <div className="panel-head">
        <h2>Generated images</h2>
        <span>{visible.length} not attached</span>
      </div>
      <p className="panel-copy">
        Approved generations that are not attached to a Planner post. Nothing here is scheduled or
        posted — create a draft or attach an image to a post, then review and schedule it in
        Planner as usual. Dismissing only hides the card; the image file stays put.
      </p>
      {stateError ? (
        <div style={panelStyle}>
          <p className="generated-image-error">{stateError}</p>
          <AdminTokenField />
        </div>
      ) : null}
      {lastDismissed ? (
        <p className="inline-message" role="status">
          Dismissed “{cardTitle(lastDismissed)}”.{" "}
          <button
            type="button"
            className="refresh-button"
            disabled={busyKey !== ""}
            onClick={() =>
              void runAction(lastDismissed, { action: "restore" }, () => {
                setLastDismissed(null);
                return "Restored to the gallery.";
              })
            }
          >
            Undo dismiss
          </button>
        </p>
      ) : null}
      {dismissedCount ? (
        <p className="inline-message">
          <button
            type="button"
            className="refresh-button"
            onClick={() => setShowDismissed((current) => !current)}
          >
            {showDismissed ? "Hide dismissed" : `Show dismissed (${dismissedCount})`}
          </button>
        </p>
      ) : null}
      <div className="generated-image-grid">
        {visible.map((image) => {
          const isDismissed = dismissed.has(image.id);
          const runProjectId = state?.run_projects[image.run_id] ?? null;
          const targets = (state?.targets ?? []).filter(
            (target) => !runProjectId || target.project_id === runProjectId,
          );
          const busy = busyKey === image.id;
          const panel = openPanel[image.id] ?? "";
          return (
            <article className="generated-image-card" key={image.id}>
              {image.image_url ? (
                <a href={image.image_url} target="_blank" rel="noreferrer">
                  <PreviewImage src={image.image_url} alt={cardTitle(image)} />
                </a>
              ) : (
                <div className="generated-image-placeholder">{statusLabel(image)}</div>
              )}
              <div className="generated-image-body">
                <div className="generated-image-badges">
                  <span>Not attached</span>
                  <span>Not scheduled</span>
                  <span>{statusLabel(image)}</span>
                  {isDismissed ? <span>Dismissed</span> : null}
                </div>
                <strong>{cardTitle(image)}</strong>
                <div className="muted">
                  {image.project_name ?? "Company"}
                  {image.agent_name ? ` · ${image.agent_name}` : ""} · {image.purpose} ·{" "}
                  {formatWhen(image.completed_at ?? image.created_at)}
                </div>
                {image.error ? <div className="generated-image-error">{image.error}</div> : null}
                {image.prompt ? (
                  <details>
                    <summary>Prompt</summary>
                    <p>{image.prompt}</p>
                  </details>
                ) : null}

                {isDismissed ? (
                  <div style={actionRowStyle}>
                    <button
                      type="button"
                      className="refresh-button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(image, { action: "restore" }, () => "Restored to the gallery.")
                      }
                    >
                      Restore
                    </button>
                  </div>
                ) : (
                  <div style={actionRowStyle}>
                    {image.image_url ? (
                      <>
                        <button
                          type="button"
                          className="refresh-button"
                          disabled={busy}
                          onClick={() =>
                            setOpenPanel((current) => ({
                              ...current,
                              [image.id]: panel === "create" ? "" : "create",
                            }))
                          }
                        >
                          Create Planner draft
                        </button>
                        <button
                          type="button"
                          className="refresh-button"
                          disabled={busy}
                          onClick={() =>
                            setOpenPanel((current) => ({
                              ...current,
                              [image.id]: panel === "attach" ? "" : "attach",
                            }))
                          }
                        >
                          Attach to post
                        </button>
                        <button
                          type="button"
                          className="refresh-button"
                          disabled={busy}
                          onClick={() => void copyUrl(image)}
                        >
                          Copy URL
                        </button>
                        <button
                          type="button"
                          className="refresh-button"
                          disabled={busy}
                          onClick={() => void download(image)}
                        >
                          Download
                        </button>
                      </>
                    ) : null}
                    {image.status === "failed" && !image.image_url ? (
                      <button
                        type="button"
                        className="refresh-button"
                        disabled={busy || retryQueued[image.id]}
                        onClick={() =>
                          void runAction(image, { action: "retry" }, (data) => {
                            setRetryQueued((current) => ({ ...current, [image.id]: true }));
                            return data.already_queued
                              ? "A retry is already queued for this prompt."
                              : "Retry queued with the same prompt. Your click was the approval — no extra approval card. The new image will appear here when it finishes.";
                          })
                        }
                      >
                        {retryQueued[image.id] ? "Retry queued" : "Retry generation"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="refresh-button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(image, { action: "dismiss" }, () => {
                          setLastDismissed(image);
                          return "Dismissed. The image file was not deleted.";
                        })
                      }
                    >
                      Dismiss
                    </button>
                  </div>
                )}

                {panel === "create" && image.image_url && !isDismissed ? (
                  <div style={panelStyle}>
                    {!runProjectId ? (
                      <label className="router-field">
                        Business
                        <select
                          value={draftProjects[image.id] ?? ""}
                          onChange={(event) =>
                            setDraftProjects((current) => ({
                              ...current,
                              [image.id]: event.target.value,
                            }))
                          }
                        >
                          <option value="">Choose a business…</option>
                          {(state?.projects ?? []).map((project) => (
                            <option key={project.id} value={project.id}>
                              {project.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    <label className="router-field">
                      Draft title
                      <input
                        value={draftTitles[image.id] ?? cardTitle(image)}
                        maxLength={160}
                        onChange={(event) =>
                          setDraftTitles((current) => ({
                            ...current,
                            [image.id]: event.target.value,
                          }))
                        }
                      />
                    </label>
                    <label className="router-field">
                      Caption (optional)
                      <textarea
                        value={draftCaptions[image.id] ?? ""}
                        maxLength={2200}
                        rows={3}
                        onChange={(event) =>
                          setDraftCaptions((current) => ({
                            ...current,
                            [image.id]: event.target.value,
                          }))
                        }
                      />
                    </label>
                    <label className="router-field">
                      Type
                      <select
                        value={draftTypes[image.id] ?? "post"}
                        onChange={(event) =>
                          setDraftTypes((current) => ({
                            ...current,
                            [image.id]: event.target.value,
                          }))
                        }
                      >
                        <option value="post">Post</option>
                        <option value="reel">Reel</option>
                        <option value="story">Story</option>
                      </select>
                    </label>
                    <label className="router-field">
                      <span>
                        <input
                          type="checkbox"
                          checked={draftAutoSchedule[image.id] ?? true}
                          onChange={(event) =>
                            setDraftAutoSchedule((current) => ({
                              ...current,
                              [image.id]: event.target.checked,
                            }))
                          }
                        />{" "}
                        Auto caption + schedule proposal
                      </span>
                      <span className="muted">
                        Marketing drafts the caption and proposes the next open cadence slot.
                        Nothing schedules or posts until you approve the exact image, caption,
                        and time.
                      </span>
                    </label>
                    <button
                      type="button"
                      className="refresh-button"
                      disabled={busy || (!runProjectId && !draftProjects[image.id])}
                      onClick={() =>
                        void runAction(
                          image,
                          {
                            action: "create_draft",
                            project_id: runProjectId ?? draftProjects[image.id],
                            content_type: draftTypes[image.id] ?? "post",
                            title: draftTitles[image.id] ?? cardTitle(image),
                            caption: draftCaptions[image.id] ?? "",
                            auto_caption_schedule: draftAutoSchedule[image.id] ?? true,
                          },
                          (data) => {
                            if (data.already_created) {
                              return "That draft was already created — find it in Planner.";
                            }
                            const auto = data.auto_caption_schedule as
                              | { queued?: boolean; proposed_scheduled_at?: string; reason?: string }
                              | undefined;
                            if (auto?.queued && auto.proposed_scheduled_at) {
                              return `Planner draft created. Marketing is drafting the caption and will file a schedule approval for ${formatWhen(auto.proposed_scheduled_at)} — approve the exact image, caption, and time there before anything posts.`;
                            }
                            if (auto && !auto.queued) {
                              return `Planner draft created with this image as its approved visual. Auto caption/schedule was not queued: ${auto.reason ?? "not available for this business."} Review and schedule it in Planner when ready.`;
                            }
                            return "Planner draft created with this image as its approved visual. Review and schedule it in Planner when ready.";
                          },
                        )
                      }
                    >
                      {busy ? "Creating…" : "Create draft"}
                    </button>
                  </div>
                ) : null}

                {panel === "attach" && image.image_url && !isDismissed ? (
                  <div style={panelStyle}>
                    {targets.length ? (
                      <>
                        <label className="router-field">
                          Planner post
                          <select
                            value={attachTargets[image.id] ?? ""}
                            onChange={(event) =>
                              setAttachTargets((current) => ({
                                ...current,
                                [image.id]: event.target.value,
                              }))
                            }
                          >
                            <option value="">Choose a post…</option>
                            {targets.map((target) => (
                              <option key={target.id} value={target.id}>
                                {target.title} · {target.project_name} ·{" "}
                                {target.status.replace("_", " ")}
                                {target.scheduled_for ? ` · ${target.scheduled_for}` : ""}
                                {target.has_image ? " · has image" : ""}
                              </option>
                            ))}
                          </select>
                        </label>
                        <p className="muted">
                          The image joins that post's design-studio variations. It becomes the
                          chosen image only if the post has none yet — an already-approved visual
                          is never replaced.
                        </p>
                        <button
                          type="button"
                          className="refresh-button"
                          disabled={busy || !attachTargets[image.id]}
                          onClick={() =>
                            void runAction(
                              image,
                              { action: "attach", content_item_id: attachTargets[image.id] },
                              (data) =>
                                data.became_chosen_image
                                  ? `Attached to “${String(data.content_title)}” as its chosen image. Review and schedule it in Planner.`
                                  : `Attached to “${String(data.content_title)}” as a design-studio variation. Approve it in Planner to make it the chosen image.`,
                            )
                          }
                        >
                          {busy ? "Attaching…" : "Attach image"}
                        </button>
                      </>
                    ) : (
                      <p className="muted">
                        No draft, in-review, or approved Planner posts
                        {runProjectId ? " for this business" : ""} yet. Create a draft from this
                        image instead.
                      </p>
                    )}
                  </div>
                ) : null}

                {messages[image.id] ? (
                  <p className="inline-message" role="status">
                    {messages[image.id]}{" "}
                    {messages[image.id].includes("Planner") ? (
                      <a href="/planner" className="mini-link">
                        Open Planner
                      </a>
                    ) : null}
                  </p>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
