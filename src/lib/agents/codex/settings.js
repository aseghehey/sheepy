// Codex's common settings, in its config.toml (lib/agentSettings.js).

export const format = "toml";

// The model's choices are the ones Codex lists (lib/offers.ts modelsFor).
export const fields = [
  { key: "model", label: "Default model", help: "What new sessions start with", options: [] },
  { key: "model_reasoning_effort", label: "Reasoning effort", help: "How hard it thinks by default",
    options: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map((x) => ({ value: x, label: x })) },
  { key: "approval_policy", label: "Approvals", help: "When Codex asks before running something",
    options: [
      { value: "untrusted", label: "Ask unless trusted" },
      { value: "on-request", label: "When it asks" },
      { value: "on-failure", label: "When something fails" },
      { value: "never", label: "Never ask" },
    ] },
  { key: "sandbox_mode", label: "Sandbox", help: "What Codex's commands may touch",
    options: [
      { value: "read-only", label: "Read only" },
      { value: "workspace-write", label: "Its folder" },
      { value: "danger-full-access", label: "Everything" },
    ] },
];
