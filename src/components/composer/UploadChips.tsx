import { AlertCircle, Check, Paperclip, RefreshCw, X } from "lucide-react";
import { autoRegister } from "../../extensions/registry";
import { formatFileSize, type UploadEntry } from "../../lib/uploads";
import { Spinner } from "../ui";

export interface UploadChipsProps {
  uploads: UploadEntry[];
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
}

export function UploadChips({ uploads, onRetry, onRemove }: UploadChipsProps) {
  if (uploads.length === 0) return null;
  return (
    <div
      data-oc-composer-uploads
      className="mb-1.5 flex flex-wrap items-stretch gap-1.5 border-b border-[color:var(--border-weak-base)] pb-1.5"
    >
      {uploads.map((upload) => {
        const pct = Math.round(upload.progress * 100);
        return (
          <div
            key={upload.id}
            data-oc-composer-upload
            data-status={upload.status}
            className="flex min-w-0 max-w-full flex-1 basis-56 flex-col gap-1 rounded-lg border border-[color:var(--border-weak-base)] bg-[color:var(--surface-inset-base)] px-2 py-1.5 text-[11px] text-[color:var(--text-weak)] sm:flex-none sm:basis-auto sm:max-w-[22rem]"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {upload.status === "uploading" ? (
                <Spinner className="size-3 shrink-0" />
              ) : upload.status === "done" ? (
                <Check className="size-3 shrink-0 text-[color:var(--surface-success-strong)]" />
              ) : (
                <AlertCircle className="size-3 shrink-0 text-[color:var(--surface-critical-strong)]" />
              )}
              <Paperclip className="size-3 shrink-0 text-[color:var(--text-weaker)]" />
              <span
                data-oc-upload-name
                className="min-w-0 flex-1 truncate font-medium text-[color:var(--text-strong)]"
                title={upload.name}
              >
                {upload.name}
              </span>
              <span className="shrink-0 text-[10px] tabular-nums text-[color:var(--text-weaker)]">
                {formatFileSize(upload.size)}
              </span>
              {upload.status === "error" && (
                <button
                  type="button"
                  data-oc-upload-retry
                  title="Retry upload"
                  aria-label={`Retry uploading ${upload.name}`}
                  onClick={() => onRetry(upload.id)}
                  className="flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[color:var(--text-interactive-base)] transition-colors hover:bg-[color:var(--surface-base-hover)]"
                >
                  <RefreshCw className="size-3" />
                  Retry
                </button>
              )}
              <button
                type="button"
                data-oc-upload-remove
                title="Remove upload"
                aria-label={`Remove ${upload.name}`}
                onClick={() => onRemove(upload.id)}
                className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-[color:var(--text-weaker)] transition-colors hover:bg-[color:var(--surface-base-hover)] hover:text-[color:var(--text-strong)]"
              >
                <X className="size-3" />
              </button>
            </div>
            {upload.status === "uploading" && (
              <div className="flex items-center gap-1.5">
                <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[color:var(--surface-base-hover)]">
                  <div
                    data-oc-upload-progress
                    className="h-full rounded-full bg-[color:var(--surface-brand-base)] transition-[width] duration-150"
                    style={{ width: `${Math.max(pct, 4)}%` }}
                  />
                </div>
                <span
                  data-oc-upload-percent
                  className="w-8 shrink-0 text-right text-[10px] tabular-nums text-[color:var(--text-weaker)]"
                >
                  {pct}%
                </span>
              </div>
            )}
            {upload.status === "error" && (
              <div
                data-oc-upload-error
                className="min-w-0 break-words text-[10px] text-[color:var(--surface-critical-strong)]"
              >
                {upload.error ?? "upload failed"}
              </div>
            )}
            {upload.status === "done" && upload.path && (
              <div
                data-oc-upload-path
                className="min-w-0 truncate font-mono text-[10px] text-[color:var(--text-weaker)]"
                title={upload.path}
              >
                {upload.path}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

autoRegister({
  "composer.uploads": (p) => (
    <UploadChips
      uploads={(p as unknown as { uploads: UploadEntry[] }).uploads}
      onRetry={(p as unknown as { onRetry: (id: string) => void }).onRetry}
      onRemove={(p as unknown as { onRemove: (id: string) => void }).onRemove}
    />
  ),
});
