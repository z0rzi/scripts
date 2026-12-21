// The API keys, from the environment or the sops-decrypted shell secrets.

import fs from "fs";

// From nixos-config's modules/shared/secrets.nix. Read here because a global
// shortcut doesn't run through an interactive shell.
export const SHELL_ENV = "/run/secrets/shell-env";

/** Undefined when `name` is neither in the environment nor in SHELL_ENV. */
export function secret(name: string): string | undefined {
  return process.env[name] ?? readEnvFile(SHELL_ENV)[name];
}

function readEnvFile(path: string): Record<string, string> {
  if (!fs.existsSync(path)) return {};
  const vars: Record<string, string> = {};
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match) vars[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return vars;
}
