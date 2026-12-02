// What setting Sheepy up still needs, from what your computer has. Plain
// functions, tested in test/setup.test.js.

/**
 * @typedef {{ herdr_core: { installed: boolean, version: string | null },
 *   encontra: { installed: boolean, path: string | null },
 *   claude: string | null, codex: string | null, arch: string }} SetupStatus
 */

/**
 * { install, ready, unsupported, show }: what the Set up button installs
 * (herdr-core first: it runs everything), whether Sheepy can be used (a core
 * and at least one agent), whether this computer can't run the helpers' builds,
 * and whether the setup screen should open by itself (no core, or no agent).
 * @param {SetupStatus | null | undefined} s
 */
export function setupNeeds(s) {
  if (!s) return { install: [], ready: false, unsupported: false, show: false };
  const install = [];
  if (!s.herdr_core?.installed) install.push("herdr-core");
  if (!s.encontra?.installed) install.push("encontra");
  const agent = Boolean(s.claude || s.codex);
  return {
    install,
    ready: Boolean(s.herdr_core?.installed) && agent,
    unsupported: Boolean(s.arch) && s.arch !== "aarch64",
    show: !s.herdr_core?.installed || !agent,
  };
}
