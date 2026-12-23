import sys
SOURCE = sys.argv.pop(1)
exec(compile(SOURCE, "sheepy_agent.py", "exec"), {"__name__": "__main__", "__builtins__": __builtins__, "SOURCE": SOURCE})
