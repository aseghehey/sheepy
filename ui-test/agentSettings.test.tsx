// Agent settings: the common ones as dropdowns, and the whole file.
import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { AgentSettings } from "../src/components/AgentSettings";
import { handlers, callsOf } from "./tauri";

function serve(files: Record<string, string>) {
  handlers.agent_settings_read = ({ machine, agent }: any) => {
    const key = `${machine ?? ""}:${agent}`;
    return { path: agent === "codex" ? "/h/.codex/config.toml" : "/h/.claude/settings.json", text: files[key] ?? "", exists: key in files };
  };
  handlers.agent_settings_write = ({ machine, agent, text }: any) => { files[`${machine ?? ""}:${agent}`] = text; return "saved"; };
  handlers.agent_models = () => ({ models: [{ slug: "default", name: "Default", efforts: ["high"] }, { slug: "openai.gpt-5.6-sol", name: "GPT-5.6 Sol", efforts: ["high"] }] });
}

describe("agent settings", () => {
  it("show Claude Code's common settings, including values they don't list, and save a change", async () => {
    const files: Record<string, string> = { ":claude": '{\n  "model": "opus",\n  "permissions": { "defaultMode": "auto", "allow": ["Bash(ls)"] }\n}\n' };
    serve(files);
    render(<AgentSettings machines={[null, "devhost"]} onClose={() => {}} />);
    const model = await screen.findByLabelText("Default model") as HTMLSelectElement;
    expect(model.value).toBe("opus");
    await waitFor(() => expect([...model.options].map((o) => o.value)).toContain("openai.gpt-5.6-sol"));
    expect([...model.options].map((o) => o.value), "the list's own Default isn't a second one").not.toContain("default");
    const mode = screen.getByLabelText("Permission mode") as HTMLSelectElement;
    expect(mode.value).toBe("auto");
    fireEvent.change(mode, { target: { value: "plan" } });
    expect(await screen.findByText(/Permission mode saved/)).toBeTruthy();
    const saved = JSON.parse(files[":claude"]);
    expect(saved.permissions).toEqual({ defaultMode: "plan", allow: ["Bash(ls)"] });
    expect(saved.model).toBe("opus");
  });

  it("edit Codex's config on another machine, keeping its comments and sections", async () => {
    const files: Record<string, string> = { "devhost:codex": '# mine\nmodel = "openai.gpt-5.6-sol"\n\n[model_providers.x]\nname = "x"\n' };
    serve(files);
    render(<AgentSettings machines={[null, "devhost"]} onClose={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Host"), { target: { value: "devhost" } });
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "codex" } });
    const sandbox = await screen.findByLabelText("Sandbox") as HTMLSelectElement;
    await waitFor(() => expect((screen.getByLabelText("Default model") as HTMLSelectElement).value).toBe("openai.gpt-5.6-sol"));
    fireEvent.change(sandbox, { target: { value: "workspace-write" } });
    await screen.findByText(/Sandbox saved/);
    expect(files["devhost:codex"]).toBe('# mine\nmodel = "openai.gpt-5.6-sol"\nsandbox_mode = "workspace-write"\n\n[model_providers.x]\nname = "x"\n');
    expect(callsOf("agent_settings_write")[0]).toMatchObject({ machine: "devhost", agent: "codex" });
  });

  it("edit the whole file, and show why a save was refused", async () => {
    const files: Record<string, string> = { ":claude": '{"model": "opus"}\n' };
    serve(files);
    handlers.agent_settings_write = () => { throw "not valid JSON: trailing comma at line 1 column 18"; };
    render(<AgentSettings machines={[null]} onClose={() => {}} />);
    fireEvent.click(await screen.findByText("Edit file…"));
    const box = screen.getByLabelText("Edit /h/.claude/settings.json") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '{"model": "opus",}' } });
    fireEvent.click(screen.getByText("Save"));
    expect(await screen.findByText(/not valid JSON/)).toBeTruthy();
    expect(files[":claude"]).toBe('{"model": "opus"}\n');
  });

  it("a file that doesn't parse can only be fixed as a file", async () => {
    serve({ ":claude": '{"model": ' });
    render(<AgentSettings machines={[null]} onClose={() => {}} />);
    expect(await screen.findByText(/doesn't parse/)).toBeTruthy();
    expect((screen.getByLabelText("Default model") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText("Edit file…")).toBeTruthy();
  });
});
