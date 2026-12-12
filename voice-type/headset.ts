// Dictating into a Bluetooth headset's own mic. Opening it makes WirePlumber
// switch the headset from A2DP (good sound, no mic) to its headset profile, and
// back about 4 s after it closes. Each switch replaces the headset's sink, and
// WirePlumber pauses the players whose sink goes away, without ever resuming
// them: resumeMedia does, once the headset is back in A2DP.
//
// Run by resumeMedia: bun headset.ts <headset address> <player>...

import { $ } from "bun";

// Long enough for another dictation started before the switch back.
const GIVE_UP_MS = 5 * 60_000;
const POLL_MS = 250;

type Node = { name: string; properties: Record<string, string | undefined> };

async function nodes(kind: "sinks" | "sources"): Promise<Node[]> {
  try {
    return await $`pactl -f json list ${kind}`.quiet().json();
  } catch {
    return [];
  }
}

/** The Bluetooth address of the default mic or output, null when it isn't Bluetooth. */
export async function bluetoothAddress(kind: "sink" | "source"): Promise<string | null> {
  const [name, all] = await Promise.all([$`pactl get-default-${kind}`.nothrow().quiet().text(), nodes(`${kind}s`)]);
  return all.find((node) => node.name === name.trim())?.properties["api.bluez5.address"] ?? null;
}

/** The media players playing now, as playerctl names them. */
export async function playingPlayers(): Promise<string[]> {
  const statuses = await $`playerctl -a status --format ${"{{status}} {{playerInstance}}"}`.nothrow().quiet().text();
  return statuses.split("\n").flatMap((line) => (line.startsWith("Playing ") ? [line.slice("Playing ".length)] : []));
}

/**
 * Has `players` play again once the headset at `address` is back in A2DP: any
 * earlier, the switch back would pause them again. In a systemd unit of its
 * own, to outlive the floating window and the shortcut's unit.
 */
export async function resumeMedia(address: string, players: string[]) {
  if (!players.length) return;
  await $`systemd-run --user --collect --quiet --setenv=PATH=${process.env.PATH ?? ""} -- ${process.execPath} ${import.meta.path} ${address} ${players}`
    .nothrow()
    .quiet();
}

if (import.meta.main) {
  const [address, ...players] = process.argv.slice(2);
  const giveUp = Date.now() + GIVE_UP_MS;
  while (Date.now() < giveUp) {
    // No sink at all in the middle of a switch, or once disconnected.
    const sink = (await nodes("sinks")).find((node) => node.properties["api.bluez5.address"] === address);
    if (sink?.properties["api.bluez5.profile"]?.startsWith("a2dp")) {
      for (const player of players) await $`playerctl -p ${player} play`.nothrow().quiet();
      break;
    }
    await Bun.sleep(POLL_MS);
  }
}
