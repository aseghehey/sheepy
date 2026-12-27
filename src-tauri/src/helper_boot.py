import sys
n = int(sys.argv.pop(1))
SOURCE = "".join(sys.argv.pop(1) for _ in range(n))
exec(compile(SOURCE, "sheepy_agent.py", "exec"), {"__name__": "__main__", "__builtins__": __builtins__, "SOURCE": SOURCE})
