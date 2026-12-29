// Claude Code's common settings, in its settings.json (lib/agentSettings.js).

import { MODEL_CHOICES, OUTPUT_STYLES } from "../../models.js";

export const format = "json";

export const fields = [
  { key: "model", label: "Default model", help: "What new sessions start with",
    options: MODEL_CHOICES.filter((m) => m.id !== "default").map((m) => ({ value: m.id, label: m.label })) },
  { key: "permissions.defaultMode", label: "Permission mode", help: "What Claude may do without asking",
    options: [
      { value: "default", label: "Ask first" },
      { value: "acceptEdits", label: "Accept edits" },
      { value: "plan", label: "Plan only" },
      { value: "bypassPermissions", label: "Never ask" },
    ] },
  { key: "outputStyle", label: "Output style", help: "How Claude writes its replies",
    options: OUTPUT_STYLES.map((o) => ({ value: o, label: o })) },
];
