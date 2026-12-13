# Stable and dynamic provider return shapes (Python)

All host calls return awaitable JSON-compatible values (`dict`, `list`, primitives). Supply arguments as keyword arguments or dicts; do not pass callback functions or assume attribute access on returned dicts.

| Call | Resolves to |
|------|-------------|
| `await memory.recall(...)` | `{"total": int, "hits": [...], "next": {"ref": "memory.recall", "args": {...}} \| None, "coverage": {...}, "error": ...}` |
| `await memory.expand(...)` | `{"session": ..., "entries": [...], "next": ..., "error": ...}` |
| `await memory.outline(...)` | `{"session": ..., "entries": [...], "total": ..., "coverage": ..., "error": ...}` |
| `await memory.sessions(...)` | `{"sessions": [...], "scope": ..., "error": ...}`; slice `result.get("sessions") or []` |
| `await memory.observe(...)` / `await memory.observations(...)` | Persist or query structured cross-session observations / corrections |
| `await state.get()` / `transition(...)` / `history(...)` / `verify(...)` / `complexity(...)` / `goal(...)` / `checkGoal(...)` | State head, transitions, certificates (`verify(binding={"commit": sha})`), and goals |
| `await schema.status()` / `hypothesize(...)` / `verify(...)` / `commit(...)` / `abort(...)` | Schema verification transactions and certificates |
| `await components.list()` / `describe(...)` / `plan(...)` / `apply(...)` / `reconcile()` / `status(...)` / `graph()` / `reload(...)` | Extension component state, dependency graph, and reconciliation |
| `await compact.request(...)` / `status()` / `pressure()` / `carry(...)` / `fold(...)` / `cancel()` | Host compaction intent, pressure bands, carry-forward focus, and `<acp>` range folds |
| `await cache.status(...)` / `hold(...)` / `release(...)` | Prompt-cache observations and opt-in leases |
| `await thinking.status()` / `set(...)` / `reset()` | Host reasoning-effort control |
| `await decisions.raise(...)` / `wait(...)` / `list(...)` / `answer(...)` / `escalate(...)` / `cancel(...)` | Durable mesh approvals/questions |
| `await programs.save(...)` / `list(...)` / `get(...)` / `run(...)` | Content-addressed saved programs (`scope="project"\|"global"`, default `"project"`) |
| `await tools.call(ref="jev.evaluate"\|"jev.run"\|"jev.spawn"\|"jev.status"\|"jev.wait"\|"jev.join"\|"jev.advise"\|"jev.stop", args={...})` | Typed Jev judgments and isolated Jev run envelopes |

## Notes and dynamic providers

- `mcp.<sanitized_server>.<sanitized_tool>(...)` returns `{ "text": str, "content": [...], "structuredContent": ... }` or server-defined dicts. Use `await mcp["$search"](query=...)` (`await tools.call(ref="mcp.$search", args={"query": ...})`) for offline cached search without connecting servers. See `<skill-dir>/mcp.md`.
- `extensions.<tool>(...)` returns dicts containing `"text"`, `"content"`, `"details"`, `"isError"`, and `"source"`. Discover dynamic refs via `await tools.search(query=..., limit=...)` and inspect `inputSchema` / `outputSchema` with `await tools.describe(ref=...)`.
- Check `"error"` on `memory.*` results before accessing `"hits"`, `"entries"`, or `"sessions"`. Follow pointers with `await tools.call(hit["follow"])` and paginate with `await tools.call(result["next"])`.

```python
hits = await tools.search(query="list_issues", limit=1)
spec = await tools.describe(ref=hits[0]["ref"]) if hits else None
return spec.get("inputSchema") if spec else None
```
