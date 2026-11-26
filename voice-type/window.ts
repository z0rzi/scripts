// Resizing the shortcut's floating window, through niri.

import { $ } from "bun";

/**
 * Grows the focused window to `size`, in pixels, and gives a function putting
 * its size back. Errors are ignored: nothing is put back then.
 */
export async function growWindow(size: { width: number; height: number }): Promise<() => Promise<void>> {
  try {
    const window = JSON.parse(await $`niri msg --json focused-window`.quiet().text());
    const id = String(window.id);
    const [width, height] = window.layout.window_size;
    const resize = async (w: number, h: number) => {
      await $`niri msg action set-window-width --id ${id} ${w}`.nothrow().quiet();
      await $`niri msg action set-window-height --id ${id} ${h}`.nothrow().quiet();
    };
    await resize(size.width, size.height);
    return () => resize(width, height);
  } catch {
    return async () => {};
  }
}
