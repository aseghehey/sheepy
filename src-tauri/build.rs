// The commands the window may call, declared so the capability file can
// allow each one by name (src-tauri/capabilities/default.json). A command
// added to lib.rs's generate_handler! has to be added here and allowed
// there too, or the window can't call it.
const COMMANDS: &[&str] = &[
    "terminals",
    "terminal",
    "send",
    "keys",
    "interrupt",
    "screen",
    "asks",
    "locate",
    "subagents",
    "page",
    "search",
    "follow",
    "unfollow",
    "machines",
    "machine_add",
    "machine_login",
    "discover",
    "codex_tasks",
    "agent_command",
    "agent_states",
    "agent_events",
    "agent_to_terminal",
    "agent_from_terminal",
    "agent_clean",
    "agent_restart",
    "terminal_open",
    "terminal_input",
    "terminal_resize",
    "terminal_close",
    "take_over",
    "end_outside",
    "models",
    "list_dirs",
    "save_snapshot",
    "resume",
    "machine_stats",
    "set_group",
    "new_session",
    "ssh_hosts",
    "close_session",
    "log_dir",
    "restart",
    "newer_installed",
    "refresh_now",
    "restart_session",
    "codex_models",
    "setup_status",
    "setup_install",
    "ensure_encontra",
    "prewarm",
    "update_check",
    "update_install",
    "agent_settings_read",
    "agent_settings_write",
    "read_file",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run the Tauri build script");
}
