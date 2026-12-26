# The last part of the helper (sheepy_agent.py): the agents it runs, by the
# name Sheepy starts them with, and its start.
RUNNERS = {"claude": ClaudeRunner, "codex": CodexRunner}


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
