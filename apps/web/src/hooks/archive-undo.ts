import { toast } from "@cockpit-context/ui/components/sileo";

/**
 * How long the "User archived" toast (and its Undo) stays up. Longer than a
 * plain success toast: the admin has to notice it and reach the button.
 */
export const ARCHIVE_UNDO_TOAST_MS = 8_000;

/** Undo lifts the ban for that archive revision. */
export function announceArchivedWithUndo({
  message,
  undoLabel,
  onUndo,
}: {
  message: string;
  undoLabel: string;
  onUndo: () => void;
}): string {
  // Single-shot guard + immediate dismiss so double-clicking Undo before the
  // exiting transition completes cannot fire a duplicate unarchive request.
  let triggered = false;
  let toastId = "";
  toastId = toast.success(message, {
    duration: ARCHIVE_UNDO_TOAST_MS,
    action: {
      label: undoLabel,
      onClick: () => {
        if (triggered) return;
        triggered = true;
        if (toastId) toast.dismiss?.(toastId);
        onUndo();
      },
    },
  });
  return toastId;
}
