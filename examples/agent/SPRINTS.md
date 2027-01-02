# `examples/agent` Sprints

- [x] Author `examples/agent/SPEC.md` and `SPRINTS.md`
- [x] Create `examples/agent/spl.toml` and implement `src/tools.spl` (typed tools: `calculate`, `save_note`, `get_note`, `get_time_ms`)
- [x] Implement `src/agent.spl` (`run_agent` tool loop + `summarize_report` Structured Output via `chat_as[AgentReport]`)
- [x] Implement `src/main.spl` (live `OPENAI_API_KEY` mode + offline `with_effects` demo fallback + unit tests) and `README.md`
- [x] Update `examples/README.md` and verify `spl check`, `spl check --target wasm-gc`, `spl audit`, and `spl run`
