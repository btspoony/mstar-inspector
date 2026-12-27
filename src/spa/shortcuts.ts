function isEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const editable = target.getAttribute("contenteditable");
  return (
    (target as HTMLElement).isContentEditable === true ||
    (editable !== null && editable !== "false") ||
    target.closest('[contenteditable]:not([contenteditable="false"])') !== null
  );
}

export function isShortcutSuppressed(target: EventTarget | null): boolean {
  if (isEditingTarget(target) || isEditingTarget(document.activeElement)) return true;
  return document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="sheet-content"]') !== null;
}
