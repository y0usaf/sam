# sam

Isolated 1:1 clone of Tern's built-in Carly assistant: native Tern `chat = true` floating block (`plugin/host.luau`, `plugin/sam.css`), full window Luau VM tool bridge (`plugin/window.luau` with `loadstring`, coroutine `await`/`await_all`, all `cx.*` namespaces, durable scheduler, and heartbeat), and Bun `omp --mode rpc` host (`bin/sam-host`) with native `set_host_tools` and jailed workspace memory under `~/.config/tern/sam`.

## Run & Verify

```sh
nix build --no-link
nix flake check
```
