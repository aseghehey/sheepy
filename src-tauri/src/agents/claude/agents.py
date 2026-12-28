# Claude Code's agents, and the handoff that switches a conversation from one
# to another (part of the discovery script: agents.py, whose `claude-agents`
# and `handoff` run them).
#
# Claude Code's agents (`claude --agent <name>`), as Claude Code finds them
# for a session in a folder: it has no command that lists them, so they're
# read from their files, read-only. What Claude Code 2.1 does, as tried in a
# home of its own (`claude --agent <none> -p`, which lists the ones it has,
# and the `agents` of its stream-json initialize answer):
#   - yours: ~/.claude/agents/**/*.md, a name and a description in the
#     frontmatter (a file without either isn't an agent), its subfolders not
#     part of its name;
#   - the folder's: <folder>/.claude/agents/**/*.md, and each folder above it
#     (the nearest first), the same way; one of these goes before one of
#     yours with the same name;
#   - each enabled plugin's (settings.json `enabledPlugins`, the folder's own
#     settings after yours): <plugin>/agents/**/*.md, named
#     "<plugin>:<subfolders>:<name>", its name the frontmatter's or the
#     file's, its description optional. A plugin from a marketplace that's a
#     folder (`claude plugin marketplace add <folder>`) runs from that folder,
#     not from its copy in installed_plugins.json; any other from its copy.
#   - two files with one name in the same place: the later (by path) counts;
#   - symbolic links followed; a file that can't be read, or whose
#     frontmatter doesn't end, is passed over.
# The frontmatter is read as Claude Code reads it, forgivingly: `key: value`
# lines, quoted or not, block scalars (| and >), other keys and lists
# passed over.
CLAUDE_HOME = "~/.claude"
# A name Sheepy passes to `claude --agent` (lib.rs valid_agent_name,
# sheepy_agent.py AGENT_NAME): a plugin's own, then a name, each letters,
# digits, ".", "_" or "-", starting with a letter or digit. Claude Code takes
# names with spaces or slashes too; those are listed as skipped.
AGENT_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}\Z")
# How much of each file is read (the frontmatter is at its start), how deep
# folders are looked into, how many files each place may have, how long a
# description is kept, and how long the whole look may take before it stops
# with what it has (partial).
AGENT_FILE_BYTES = 64 * 1024
AGENT_DEPTH = 6
AGENT_FILES = 400
AGENT_DESCRIPTION = 300
AGENT_SECONDS = 8


def frontmatter(text):
    """The top-level `key: value`s of a markdown file's frontmatter (between a
    first line `---` and the next), as strings; None when it has none, or it
    doesn't end."""
    if text.startswith("\ufeff"):
        text = text[1:]
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    if not lines or lines[0].strip() != "---":
        return None
    try:
        end = next(i for i in range(1, len(lines)) if lines[i].strip() in ("---", "..."))
    except StopIteration:
        return None
    body, out, i = lines[1:end], {}, 0
    while i < len(body):
        m = re.match(r"([A-Za-z_][\w-]*)\s*:(?:\s+(.*?))?\s*\Z", body[i])
        i += 1
        if not m:
            continue
        key, value = m.group(1), m.group(2) or ""
        # The lines that go on with it: indented ones (and blank ones between).
        more = []
        while i < len(body) and (not body[i].strip() or body[i][:1] in (" ", "\t")):
            more.append(body[i])
            i += 1
        while more and not more[-1].strip():
            more.pop()
        out[key] = scalar(value, more)
    return out


def scalar(value, more):
    """A YAML scalar as Claude Code's agents write them: a block (| keeps the
    lines, > folds them), quoted ('' and "" with escapes), or plain (its
    lines folded with spaces). A list or a mapping (a value on the lines
    below) is None."""
    if value[:1] in ("|", ">"):
        lines = [l.strip() for l in more]
        return ("\n" if value[0] == "|" else " ").join(lines).strip()
    if value[:1] == '"':
        whole = " ".join([value] + [l.strip() for l in more])
        end = whole.rfind('"')
        try:
            return json.loads(whole[:end + 1]) if end > 0 else whole[1:]
        except ValueError:
            return whole[1:end] if end > 0 else whole[1:]
    if value[:1] == "'":
        whole = " ".join([value] + [l.strip() for l in more])
        end = whole.rfind("'")
        return (whole[1:end] if end > 0 else whole[1:]).replace("''", "'")
    lines = [l.strip() for l in more if not l.strip().startswith("#")]
    if not value and (not lines or lines[0].startswith("- ") or lines[0] == "-" or re.match(r"[\w-]+\s*:(\s|\Z)", lines[0])):
        return None
    # A comment ends a plain line (" #"); a "#" inside a word doesn't.
    return " ".join(re.sub(r"(^|\s)#.*\Z", "", l).strip() for l in [value] + lines if l).strip()


def one_line(text, n=AGENT_DESCRIPTION):
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[:n - 1].rstrip() + "…"


class AgentLook:
    """One look for a folder's agents: what's found and passed over, its files
    counted per place and its time kept, so no folder holds it up."""

    def __init__(self):
        self.until = time.monotonic() + patience(AGENT_SECONDS)
        self.skipped = []
        self.partial = False

    def skip(self, path, why):
        self.skipped.append({"path": path, "why": why})

    def late(self):
        if time.monotonic() > self.until:
            self.partial = True
        return self.partial

    def files(self, root):
        """The .md files under `root`, with the folders between, by path;
        links followed, each folder once."""
        found, seen = [], set()

        def walk(folder, parts):
            if len(parts) > AGENT_DEPTH or len(found) >= AGENT_FILES or self.late():
                if len(found) >= AGENT_FILES or len(parts) > AGENT_DEPTH:
                    self.partial = True
                return
            try:
                real = os.path.realpath(folder)
                if real in seen:
                    return
                seen.add(real)
                names = sorted(os.listdir(folder))
            except OSError as e:
                if parts:
                    self.skip(folder, "can't be read (%s)" % (e.strerror or e))
                return
            for name in names:
                path = os.path.join(folder, name)
                if name.startswith("."):
                    continue
                if os.path.isdir(path):
                    walk(path, parts + [name])
                elif name.endswith(".md"):
                    if len(found) >= AGENT_FILES:
                        self.partial = True
                        return
                    found.append((path, parts))
        walk(root, [])
        return found

    def read(self, path, bare):
        """The frontmatter of `path`, or None (passed over, saying why). `bare`:
        a file without one counts, with none ({}), as a plugin's does."""
        try:
            with open(path, "rb") as f:
                text = f.read(AGENT_FILE_BYTES).decode("utf-8", "replace")
        except OSError as e:
            self.skip(path, "can't be read (%s)" % (e.strerror or e))
            return None
        fm = frontmatter(text)
        if fm is None and not bare:
            self.skip(path, "has no frontmatter")
        return {} if fm is None and bare else fm

    def place(self, root, source, plugin=None):
        """The agents in `root` for `source` ("user", "project", "plugin"), by
        name, a later file's over an earlier one's."""
        out = {}
        for path, parts in self.files(root):
            fm = self.read(path, plugin is not None)
            if fm is None:
                continue
            name = fm.get("name") if isinstance(fm.get("name"), str) else None
            description = fm.get("description") if isinstance(fm.get("description"), str) else None
            if plugin is not None:
                name = ":".join([plugin] + parts + [(name or os.path.basename(path)[:-3]).strip()])
            elif not name or not name.strip():
                self.skip(path, "has no name")
                continue
            elif not description or not description.strip():
                self.skip(path, "has no description")
                continue
            name = name.strip()
            if not AGENT_NAME.match(name):
                self.skip(path, "its name (%s) isn't one Sheepy starts" % one_line(name, 80))
                continue
            if name in out:
                self.skip(out[name]["path"], "another file, %s, names the same agent" % path)
            out[name] = {"name": name, "description": one_line(description), "source": source,
                         "plugin": plugin, "path": path}
        return out


def project_folders(folder):
    """`folder` and each folder above it, nearest first; the home folder's own
    .claude is yours, not a project's."""
    home = os.path.realpath(os.path.expanduser("~"))
    here = os.path.abspath(os.path.expanduser(folder or "~"))
    out = []
    while True:
        if os.path.realpath(here) != home:
            out.append(here)
        up = os.path.dirname(here)
        if up == here:
            return out
        here = up


def enabled_plugins(folder):
    """The plugins enabled for a session in `folder`: "<plugin>@<marketplace>"
    keys, as settings.json's `enabledPlugins` says, the folder's own settings
    (.claude/settings.json, then settings.local.json) after yours."""
    on = {}
    folder = os.path.abspath(os.path.expanduser(folder or "~"))
    for path in (CLAUDE_HOME + "/settings.json", os.path.join(folder, ".claude", "settings.json"),
                 os.path.join(folder, ".claude", "settings.local.json")):
        said = read_json(path).get("enabledPlugins")
        if isinstance(said, dict):
            on.update({k: v for k, v in said.items() if isinstance(k, str)})
    return [k for k, v in on.items() if v is True]


def plugin_folder(key, installed, markets):
    """Where plugin `key` ("<plugin>@<marketplace>") runs from: its
    marketplace's folder for a marketplace that's a folder, else its copy."""
    plugin, _, market = key.partition("@")
    source = ((markets.get(market) or {}).get("source") or {}) if isinstance(markets.get(market), dict) else {}
    if isinstance(source, dict) and source.get("source") == "directory" and isinstance(source.get("path"), str):
        listing = read_json(os.path.join(source["path"], ".claude-plugin", "marketplace.json"))
        for p in listing.get("plugins") or []:
            if isinstance(p, dict) and p.get("name") == plugin and isinstance(p.get("source"), str):
                return os.path.normpath(os.path.join(source["path"], p["source"]))
    for copy in (installed.get(key) or []) if isinstance(installed.get(key), list) else []:
        if isinstance(copy, dict) and isinstance(copy.get("installPath"), str) and os.path.isdir(copy["installPath"]):
            return copy["installPath"]
    return None


def claude_agents(folder):
    """Claude Code's agents for a session in `folder`: yours, the folder's (and
    those above it), and the enabled plugins', each once, as Claude Code
    would choose between two of one name; and the files passed over, why."""
    look = AgentLook()
    chosen = {}

    def keep(found):
        for name, a in found.items():
            if name in chosen:
                look.skip(a["path"], "%s agent of the same name counts" % ("the project's" if chosen[name]["source"] == "project" else "another"))
            else:
                chosen[name] = a

    for here in project_folders(folder):
        if look.late():
            break
        root = os.path.join(here, ".claude", "agents")
        if os.path.isdir(root):
            keep(look.place(root, "project"))
    if not look.late():
        keep(look.place(os.path.expanduser(CLAUDE_HOME + "/agents"), "user"))
    installed = read_json(CLAUDE_HOME + "/plugins/installed_plugins.json").get("plugins") or {}
    markets = read_json(CLAUDE_HOME + "/plugins/known_marketplaces.json")
    for key in sorted(enabled_plugins(folder)):
        if look.late():
            break
        where = plugin_folder(key, installed if isinstance(installed, dict) else {}, markets)
        if not where:
            continue
        name = read_json(os.path.join(where, ".claude-plugin", "plugin.json")).get("name")
        name = name if isinstance(name, str) and name.strip() else key.partition("@")[0]
        if os.path.isdir(os.path.join(where, "agents")):
            keep(look.place(os.path.join(where, "agents"), "plugin", name.strip()))
    order = {"project": 0, "user": 1, "plugin": 2}
    agents = sorted(chosen.values(), key=lambda a: (order[a["source"]], a["plugin"] or "", a["name"].lower()))
    return {"agents": agents, "skipped": look.skipped, "partial": look.partial}


# --- A Claude Code agent switched mid-conversation: the handoff -----------
#
# Claude Code can't switch a conversation's agent: `claude --resume <id>
# --agent <other>` (and --fork-session) keeps the system prompt the
# conversation began with but takes the other agent's tools, so it runs as
# neither. Sheepy switches by handing off instead (lib.rs `switch_agent`):
# a new conversation as the new agent, whose first message is this one so
# far, made here from its log. The marker on its first line lets the window
# show the earlier messages above it (src/lib/parse.js).

HANDOFF_CHARS = 60_000
HANDOFF_TOOL = 160
HANDOFF_ID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\Z")
# What Claude Code logs as the person's that isn't what they said.
HANDOFF_NOISE = ("<command-", "<local-command-", "Caveat: The messages below were generated", "<bash-", "<task-notification")


def tool_line(name, inp):
    """One line for a tool call: its name and what it was given that says
    most (a command, a file, a pattern, an address, a task)."""
    inp = inp if isinstance(inp, dict) else {}
    what = ""
    for k in ("command", "file_path", "notebook_path", "pattern", "url", "query", "path", "description", "prompt", "skill"):
        v = inp.get(k)
        if isinstance(v, str) and v.strip():
            what = v.strip().splitlines()[0]
            break
    line = "%s: %s" % (name, what) if what else str(name)
    return line if len(line) <= HANDOFF_TOOL else line[:HANDOFF_TOOL - 1] + "\u2026"


def handoff_items(log, session):
    """What was said in conversation `session`, from its log, in order:
    ("you", text), ("agent", text) and ("tool", line). Only its own lines:
    not another conversation's (a log can hold a fork's parent's), not a
    sub-agent's, not Claude Code's own notes."""
    items = []
    with open(log, "rb") as f:
        for raw in f:
            try:
                d = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(d, dict) or d.get("sessionId", session) != session:
                continue
            if d.get("isSidechain") or d.get("isMeta") or d.get("isVisibleInTranscriptOnly"):
                continue
            m = d.get("message") if isinstance(d.get("message"), dict) else {}
            c = m.get("content")
            if d.get("type") == "user":
                if d.get("isCompactSummary"):
                    if isinstance(c, str) and c.strip():
                        items.append(("summary", c.strip()))
                    continue
                texts = [c] if isinstance(c, str) else [b.get("text") for b in c if isinstance(b, dict) and b.get("type") == "text"] if isinstance(c, list) else []
                images = sum(1 for b in c if isinstance(b, dict) and b.get("type") == "image") if isinstance(c, list) else 0
                text = "\n".join(t for t in texts if isinstance(t, str)).strip()
                if text.startswith(HANDOFF_NOISE):
                    continue
                # An earlier handoff's: as it was passed on, not its wrapping.
                if text.startswith("<sheepy-handoff "):
                    inner = text.split("\n", 1)[1] if "\n" in text else ""
                    text = inner.split("</sheepy-handoff>", 1)[0].strip()
                    if text:
                        items.append(("earlier", text))
                    continue
                if images:
                    text = (text + "\n" if text else "") + ("[an image]" if images == 1 else "[%d images]" % images)
                if text:
                    items.append(("you", text))
            elif d.get("type") == "assistant" and isinstance(c, list):
                for b in c:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "text" and isinstance(b.get("text"), str) and b["text"].strip():
                        items.append(("agent", b["text"].strip()))
                    elif b.get("type") == "tool_use":
                        items.append(("tool", tool_line(b.get("name") or "a tool", b.get("input"))))
    return items


def handoff(log, session, was, to="", cap=HANDOFF_CHARS):
    """The first message of the conversation that takes over `session` (its
    log `log`, run as agent `was`, "" for none) as agent `to` ("": none):
    its marker (both agents in it, for the window), a word on what
    it is, and the conversation, the most recent part when it's longer than
    `cap` characters, saying what was left out. {"text", "messages",
    "left_out", "end"}: `end` the log's size as read, where its earlier
    messages end for the window."""
    if not HANDOFF_ID.match(session or ""):
        raise ValueError("not a conversation's id")
    if any(a and not AGENT_NAME.match(a) for a in (was, to)):
        raise ValueError("not an agent's name")
    end = os.path.getsize(log)
    items = handoff_items(log, session)
    who = "Claude (as %s)" % was if was else "Claude"
    def said(kind, text):
        if kind == "tool":
            return "- " + text
        if kind == "summary":
            return "(A summary of what came before, when Claude Code compacted it:)\n" + text
        if kind == "earlier":
            return "(Passed on to it from a conversation before that:)\n" + text
        return "%s:\n%s" % ("You" if kind == "you" else who, text)
    blocks, size, left = [], 0, 0
    for i in range(len(items) - 1, -1, -1):
        b = said(*items[i])
        if size + len(b) + 2 > cap:
            left = i + 1
            break
        blocks.append(b)
        size += len(b) + 2
    blocks.reverse()
    kept = len(blocks)
    head = ("You're taking over a conversation in this folder from an earlier Claude Code session%s. "
            "Sheepy, the app it runs in, passed it on: what was said, in order, each tool call on one line "
            "(their results aren't here; look again where you need them)." % (" that ran as the %s agent" % was if was else ""))
    if left:
        gone = sum(len(said(*it)) + 2 for it in items[:left])
        head += " The first %d of its %d parts (%d characters) were left out to keep this short." % (left, len(items), gone)
    if not items:
        head += " It had nothing in it yet."
    text = '<sheepy-handoff from="%s" was="%s" to="%s" end="%d">\n%s\n\n%s\n</sheepy-handoff>\n%s' % (
        session, was or "", to or "", end, head, "\n\n".join(blocks),
        "That's the conversation so far. Don't act on it yet: say in a line that you have it, and wait for my next message.")
    return {"text": text, "messages": kept, "left_out": left, "end": end}
