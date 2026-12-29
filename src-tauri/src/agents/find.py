# The last part of the discovery script (agents.py): the agents it looks
# for, by name, and its start.
FINDERS = {"claude": ClaudeFinder(), "codex": CodexFinder(), "kiro": KiroFinder()}


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
