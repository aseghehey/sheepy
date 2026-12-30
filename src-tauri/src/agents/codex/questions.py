# Codex's own questions, read and answered: pure functions over what
# app-server says (CodexRunner, in run.py, asks and answers them).

# Codex's own questions (its request_user_input_async tool): not a request
# but a message of its turn, an agentMessage item with `questions` (each a
# title and maybe options), which it goes on working past (codex-rs/core/src/
# tools/handlers/request_user_input_async.rs at 0.180). Its terminal folds
# them away until Shift+Left. The answer is a message of the person's,
# REPLY_START, a JSON list of {answer, question, questionItemId}, REPLY_END
# (context-fragments/src/answered_question.rs), sent into the turn that runs.
# A question's id is JSON's [ASYNC_ASK, its item's id, its place]
# (tui/src/bottom_pane/async_questions/state.rs).
ASYNC_ASK = "request_user_input_async"
REPLY_START = "<send_user_message_question_reply>"
REPLY_END = "</send_user_message_question_reply>"
# How much of a question an answer repeats, in UTF-8 bytes, as Codex's.
REPLY_QUESTION_BYTES = 512


def codex_questions(item):
    """Codex's own questions in an agentMessage item, as its
    item/tool/requestUserInput asks them (so they're answered the same
    way); [] for a message that asks none."""
    asked = item.get("questions") if item.get("type") == "agentMessage" else None
    if not isinstance(asked, list):
        return []
    out = []
    for place, q in enumerate(asked):
        if not isinstance(q, dict) or not str(q.get("title") or "").strip():
            continue
        options = [{"label": str(o), "description": ""} for o in q.get("options") or [] if str(o).strip()]
        out.append({"id": json.dumps([ASYNC_ASK, item.get("id"), place], separators=(",", ":")),
                    "header": "", "question": q["title"], "options": options or None})
    return out


def reply_question(question):
    """A question as an answer repeats it: its first REPLY_QUESTION_BYTES, on one line."""
    cut = str(question).encode("utf-8")[:REPLY_QUESTION_BYTES].decode("utf-8", "ignore")
    return cut.replace("\n", " ").replace("\r", " ")


def codex_reply(answers):
    """The person's message answering Codex's own questions: `answers` is
    [(question, answer)], each question as codex_questions gives it. The
    question and its id have $ and @ escaped, as Codex's own clients do, so
    Codex doesn't take them as a skill or a mention."""
    def inert(value):
        return json.dumps(value, ensure_ascii=False).replace("$", "\\u0024").replace("@", "\\u0040")
    entries = ['{"answer":%s,"question":%s,"questionItemId":%s}' % (json.dumps(answer, ensure_ascii=False),
               inert(reply_question(q["question"])), inert(q["id"])) for q, answer in answers]
    return "%s\n[%s]\n%s" % (REPLY_START, ",".join(entries), REPLY_END)


def codex_replies(text):
    """What a message of the person's answers, as [{answer, question,
    questionItemId}]; None for one that isn't such an answer."""
    text = str(text or "").strip()
    if not (text.startswith(REPLY_START) and text.endswith(REPLY_END)):
        return None
    try:
        entries = json.loads(text[len(REPLY_START):-len(REPLY_END)])
    except ValueError:
        return None
    entries = entries if isinstance(entries, list) else [entries]
    return [e for e in entries if isinstance(e, dict)] or None


def message_text(item):
    """The words of a userMessage item."""
    return "\n".join(c.get("text") or "" for c in item.get("content") or [] if isinstance(c, dict) and c.get("type") == "text")


def own_questions_open(turns):
    """Codex's own questions in a thread's turns (thread/resume's) that are
    still open, as {item id: questions}: asked since the person last wrote
    in their own words, and not answered since. Codex's terminal drops them
    at their turn's end, but a move between Sheepy's chat and a terminal
    ends the turn, so they're kept until the person goes on. A thread
    kept in Codex's older log format gets new ids for its messages when
    resumed (item-1, …: app-server-protocol/src/protocol/thread_history.rs),
    so an answer counts for a question it names by id or by its words."""
    open_ = collections.OrderedDict()
    for turn in turns or []:
        for item in (turn or {}).get("items") or []:
            if not isinstance(item, dict):
                continue
            questions = codex_questions(item)
            if questions:
                open_[item.get("id")] = questions
            elif item.get("type") == "userMessage":
                replies = codex_replies(message_text(item))
                if replies is None:
                    open_.clear()
                    continue
                ids = {r.get("questionItemId") for r in replies}
                words = {reply_question(r.get("question") or "") for r in replies}
                for key in list(open_):
                    open_[key] = [q for q in open_[key] if q["id"] not in ids and reply_question(q["question"]) not in words]
                    if not open_[key]:
                        del open_[key]
    return open_
