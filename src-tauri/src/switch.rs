//! Switching a Claude Code session to another of its agents (`claude
//! --agent`): the work behind lib.rs's `switch_agent` command, which says
//! what a switch is. A fresh session starts as the new agent, handed the
//! conversation so far, and only then does this one end.

use super::*;

/// The switch `switch_agent` asks for: `address`'s session, whose helper is
/// `key`, to the agent `agent_name` (none, or only spaces: Claude Code on
/// its own). The new session's address.
pub(crate) async fn switch_to(
    address: &str,
    key: &str,
    agent_name: Option<String>,
) -> Result<String, String> {
    let to = agent_name
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty());
    if let Some(a) = &to
        && !agentd::valid_agent_name(a)
    {
        return Err(format!(
            "not an agent's name: {}",
            a.chars().take(80).collect::<String>()
        ));
    }
    let machine = hc::machine_of(address);
    let t = helpers_terminal(address, key).await?;
    if t["labels"][agentd::AGENT_LABEL].as_str() != Some(Agent::Claude.id()) {
        return Err("only Claude Code has agents".into());
    }
    let states = agentd::states(machine).await?;
    let h = states
        .iter()
        .find(|s| s["key"].as_str() == Some(key))
        .ok_or("Sheepy couldn't read what its chat is doing, so nothing was changed: try again.")?;
    if let Some(why) = switch_refused(h) {
        return Err(why.into());
    }
    let was = h["agent_name"]
        .as_str()
        .filter(|a| agentd::valid_agent_name(a))
        .map(String::from);
    if was == to {
        return Err(match &to {
            Some(a) => format!("It runs as {a} already."),
            None => "It runs as Claude Code on its own already.".into(),
        });
    }
    let session = h["session"].as_str().filter(|s| valid_session_id(s));
    // Nothing else moves or switches it meanwhile.
    let _moving = match session {
        Some(s) => Some(Moving::start(machine, s)?),
        None => None,
    };
    let text = match (session, h["log"].as_str()) {
        (Some(s), Some(log)) => {
            if !log.ends_with(&format!("/{s}.jsonl")) {
                return Err(
                    "Sheepy couldn't tell where its conversation is, so nothing was changed."
                        .into(),
                );
            }
            let said = logs::handoff(
                machine,
                log,
                s,
                (was.as_deref().unwrap_or(""), to.as_deref().unwrap_or("")),
            )
            .await
            .map_err(|e| {
                format!(
                    "Sheepy couldn't read the conversation to pass on, so nothing was changed: {e}"
                )
            })?;
            (said["messages"].as_u64().unwrap_or(0) > 0)
                .then(|| said["text"].as_str().map(String::from))
                .flatten()
        }
        // Nothing said yet: nothing to pass on.
        _ => None,
    };
    let ran = settings_of(Some(h), Agent::Claude, &[], None);
    // On the model and effort it has, as the agent asked for.
    let with = RunsWith {
        model: ran.model,
        effort: ran.effort,
        agent_name: to.clone(),
        ..RunsWith::default()
    };
    let cwd = t
        .pointer("/foreground/cwd")
        .or(t.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let label = |k: &str| t["labels"][k].as_str();
    let group = label(GROUP_LABEL).map(String::from);
    let title = label(TITLE_LABEL)
        .map(String::from)
        .or_else(|| t["title"].as_str().map(String::from));
    let (new, new_key) = start_helper(
        machine,
        &cwd,
        group.as_deref(),
        Agent::Claude,
        "",
        title.as_deref(),
        Start::Fresh,
        None,
        &with,
    )
    .await?;
    let started = async {
        ready(&mut timing::Clock::new(), machine, &new_key, &new).await?;
        if let Some(text) = &text {
            agentd::command(
                machine,
                &new_key,
                &serde_json::json!({ "c": "send", "text": text }),
            )
            .await
            .map_err(|e| format!("couldn't pass the conversation on: {e}"))?;
        }
        Ok::<(), String>(())
    };
    if let Err(e) = started.await {
        log::warn!("{new}: {e}");
        if let Err(x) = remove_terminal(&new).await {
            log::warn!("{new} may still run: {x}");
        }
        return Err(format!("{e} This session goes on as it was."));
    }
    // This one ends now: its agent first, as it would itself, then its
    // terminal, archived as switched.
    if let Err(e) = agentd::stop(machine, key).await {
        log::info!("{address}: its helper didn't stop ({e}); closing it");
    }
    let why = match &to {
        Some(a) => format!("switched to the {a} agent"),
        None => "switched to Claude Code on its own".into(),
    };
    if let Err(e) = person::close_here_as(address, &why).await {
        log::warn!("{address} switched to {new}, but didn't close: {e}");
    }
    log::info!(
        "switched {address} ({}) to {new} ({})",
        was.as_deref().unwrap_or("no agent"),
        to.as_deref().unwrap_or("no agent")
    );
    Ok(new)
}

/// Why a session can't switch agents now, as its helper's state `h` says:
/// None while it's idle, with nothing asked, queued or running in the
/// background (what it does would be cut off, and isn't in what's passed
/// on).
fn switch_refused(h: &Value) -> Option<&'static str> {
    let any = |field: &str| h[field].as_array().is_some_and(|a| !a.is_empty());
    match h["state"].as_str() {
        Some("working") => Some(SWITCH_WORKING),
        Some("waiting") => Some(SWITCH_WAITING),
        Some("starting") => Some("It's still starting: switch once it's ready."),
        Some("idle") if any("asks") => Some(SWITCH_WAITING),
        Some("idle") if h["queued"].as_u64().unwrap_or(0) > 0 => {
            Some("Messages to it are still waiting: switch once it has answered them.")
        }
        Some("idle") if any("background") => {
            Some("Something it started still runs in the background: switch once that's finished.")
        }
        Some("idle") => None,
        _ => Some("It isn't running, so there's nothing to switch."),
    }
}

const SWITCH_WORKING: &str = "It's working, so it can't switch now: switching passes on what's been said, and what it's doing would be cut off. Switch once it's finished.";
const SWITCH_WAITING: &str =
    "It's waiting on your answer, so it can't switch now. Answer it, then switch.";

#[cfg(test)]
mod tests;
