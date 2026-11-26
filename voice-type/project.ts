// The project being dictated about, when the shortcut is pressed outside a terminal.

import { $ } from "bun";

/**
 * The directory of the active pane of the tmux client flagged focused, or null
 * when none is (no terminal had the focus). Terminals run tmux with
 * focus-events on; niri's terminal.sh in nixos-config asks the same.
 */
export async function focusedPaneDir(): Promise<string | null> {
  const out = await $`tmux list-clients -f ${"#{m:*focused*,#{client_flags}}"} -F ${"#{pane_current_path}"}`
    .nothrow()
    .quiet()
    .text();
  return out.split("\n")[0] || null;
}
