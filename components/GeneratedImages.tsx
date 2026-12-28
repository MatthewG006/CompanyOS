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

/** Approved generations with no Planner post attached. These images are
 *  review-only here: nothing in this section is scheduled or posted. */
export function GeneratedImages({ images }: { images: GeneratedImage[] }) {
  if (!images.length) return null;
  return (
    <section className="panel section-gap generated-images">
      <div className="panel-head">
        <h2>Generated images</h2>
        <span>{images.length} not attached</span>
      </div>
      <p className="panel-copy">
        Approved generations that are not attached to a Planner post. Nothing here is scheduled or
        posted — click an image to open it full size.
      </p>
      <div className="generated-image-grid">
        {images.map((image) => (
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
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
