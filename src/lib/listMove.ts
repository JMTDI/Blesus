// Keyboard movement through the message list. The list handles it, since only it
// knows which rows are on screen and in what order.

export const LIST_MOVE = "blesus:list-move";

export interface ListMove {
  action: "next" | "previous" | "first" | "last" | "open" | "selectNext" | "selectPrevious" | "back";
  /** The key is being held down. */
  repeat: boolean;
}

/** True if the list used the key. */
export function moveInList(action: ListMove["action"], repeat = false): boolean {
  const detail: ListMove = { action, repeat };
  return !window.dispatchEvent(new CustomEvent(LIST_MOVE, { detail, cancelable: true }));
}
