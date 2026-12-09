/**
 * "New": where the messages the user marked unread begin. Drawn between two
 * message rows (never inside one), in red so it is not taken for the grey
 * reply and request separators.
 */
export function UnreadDivider() {
  return (
    <div
      data-unread-divider
      role="separator"
      aria-label="New messages"
      className="flex items-center gap-2 px-5 py-1"
    >
      <span className="h-px flex-1 bg-error/70" />
      <span className="shrink-0 text-[0.786rem] font-semibold uppercase tracking-wide text-error-bright">New</span>
    </div>
  );
}
