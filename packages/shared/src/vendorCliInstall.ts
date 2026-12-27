/**
 * The vendors' own install scripts for the CLIs T3 Code can set up on first run. The server runs
 * these and the clients show them, so both read this one table. None needs Node or sudo.
 */
const VENDOR_CLI_INSTALLERS = {
  claudeAgent: {
    binary: "claude",
    triage: { id: "claude", stateDirEnv: "CLAUDE_CONFIG_DIR", defaultStateDir: ".claude" },
    label: "Claude Code",
    vendor: "Anthropic",
    windowsDirectory: ({ profile }: InstallDirectories) => `${profile}\\.local\\bin`,
    posix: "curl -fsSL https://claude.ai/install.sh | bash",
    windows: "irm https://claude.ai/install.ps1 | iex",
  },
  codex: {
    binary: "codex",
    triage: { id: "codex", stateDirEnv: "CODEX_HOME", defaultStateDir: ".codex" },
    label: "Codex",
    vendor: "OpenAI",
    windowsDirectory: ({ localAppData }: InstallDirectories) =>
      `${localAppData}\\Programs\\OpenAI\\Codex\\bin`,
    // CODEX_NON_INTERACTIVE skips the script's "Start Codex now?" prompt.
    posix: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
    windows: "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
  },
  antigravity: {
    binary: "agy",
    triage: {
      id: "antigravity",
      stateDirEnv: "GEMINI_HOME",
      defaultStateDir: ".gemini",
      promptArgs: ["--prompt-interactive"],
    },
    label: "Antigravity",
    vendor: "Google",
    windowsDirectory: ({ localAppData }: InstallDirectories) => `${localAppData}\\agy\\bin`,
    posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    windows: "irm https://antigravity.google/cli/install.ps1 | iex",
  },
  muse: {
    binary: "muse",
    triage: { id: "muse", stateDirEnv: "XDG_STATE_HOME", defaultStateDir: ".local/state" },
    label: "Muse Code",
    vendor: "Meta",
    installDirectoryEnv: "MUSE_INSTALL_DIR",
    posix: "curl -fsSL https://dev.meta.ai/install.sh | bash",
    windows: "irm https://dev.meta.ai/install.ps1 | iex",
    windowsDirectory: ({ localAppData }: InstallDirectories) => `${localAppData}\\Programs\\muse`,
  },
  opencode: {
    binary: "opencode",
    triage: {
      id: "opencode",
      stateDirEnv: "XDG_DATA_HOME",
      defaultStateDir: ".local/share",
      promptArgs: ["--prompt"],
    },
    label: "OpenCode",
    vendor: "OpenCode",
    posix: "curl -fsSL https://opencode.ai/v2/install | bash",
    posixDirectory: ".opencode/bin",
    windows: null,
    windowsDirectory: () => null,
  },
} as const;

export type VendorCliInstallDriver = keyof typeof VENDOR_CLI_INSTALLERS;

export function isVendorCliInstallDriver(driver: string): driver is VendorCliInstallDriver {
  return Object.hasOwn(VENDOR_CLI_INSTALLERS, driver);
}

export const vendorCliInstallDrivers =
  Object.keys(VENDOR_CLI_INSTALLERS).filter(isVendorCliInstallDriver);

export function vendorCliInstaller(driver: string) {
  return isVendorCliInstallDriver(driver) ? VENDOR_CLI_INSTALLERS[driver] : undefined;
}

export function vendorCliInstallCommand(
  driver: string,
  platform: "darwin" | "linux" | "windows" | "unknown",
): string | null {
  const commands = vendorCliInstaller(driver);
  return (platform === "windows" ? commands?.windows : commands?.posix) ?? null;
}

export function vendorCliBinary(driver: VendorCliInstallDriver): string {
  return VENDOR_CLI_INSTALLERS[driver].binary;
}

/**
 * Where each script puts its CLI, given the env the script runs with. None of them changes the
 * PATH of a process that is already running, so the server appends these to the PATH it gives
 * providers.
 */
interface InstallDirectories {
  readonly profile: string;
  readonly localAppData: string;
}

function vendorCliInstallDirectory(
  driver: VendorCliInstallDriver,
  input: {
    readonly platform: NodeJS.Platform;
    readonly home: string;
    readonly env: NodeJS.ProcessEnv;
  },
): string | null {
  const windows = input.platform === "win32";
  const read = (name: string) =>
    (windows
      ? Object.entries(input.env).findLast(([key]) => key.toUpperCase() === name)?.[1]
      : input.env[name]
    )?.trim() || undefined;
  const installer = VENDOR_CLI_INSTALLERS[driver];
  if ("installDirectoryEnv" in installer) {
    const override = read(installer.installDirectoryEnv);
    if (override !== undefined) return override;
  }
  if (!windows) {
    const directory = "posixDirectory" in installer ? installer.posixDirectory : ".local/bin";
    return `${read("HOME") ?? input.home}/${directory}`;
  }
  const profile = read("USERPROFILE") ?? input.home;
  const localAppData = read("LOCALAPPDATA") ?? `${profile}\\AppData\\Local`;
  return installer.windowsDirectory({ profile, localAppData });
}

export function vendorCliInstallDirectories(input: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}): ReadonlyArray<string> {
  return [
    ...new Set(
      vendorCliInstallDrivers.flatMap((driver) => vendorCliInstallDirectory(driver, input) ?? []),
    ),
  ];
}
