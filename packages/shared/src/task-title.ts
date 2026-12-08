export const DEFAULT_TASK_TITLE = "New task";

export function taskTitleFromMessage(content: string) {
  const normalized = content.trim().replace(/\s+/g, " ");
  if (!normalized) return DEFAULT_TASK_TITLE;
  return normalized.length > 48 ? `${normalized.slice(0, 45)}...` : normalized;
}
