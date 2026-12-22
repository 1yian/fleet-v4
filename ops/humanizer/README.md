# Humanizer on p620

First Mate, interactive session forks and workers submit a draft through Fleet's existing authenticated CLI. The Fleet daemon finds `p620` via `tailscale status --json` and sends just the rewrite prompt to llama.cpp on its Tailscale IPv4 address, port 8193. No public listener or cloud fallback. The CPU-only build leaves the GPU free for other models. The single slot has 8,192 tokens for the prompt and output combined.

## First install

From the Fleet checkout on p620 (Linux x86-64, Tailscale signed in, user systemd with lingering enabled):

```sh
set -eu
unit=$PWD/ops/humanizer/fleet-humanizer.service
mkdir -p ~/.config/systemd/user ~/.local/share/fleet-humanizer
cd ~/.local/share/fleet-humanizer
curl -fL --retry 3 -o llama.tar.gz https://github.com/ggml-org/llama.cpp/releases/download/b13597/llama-b13597-bin-ubuntu-x64.tar.gz
echo '293962eee48528f6db337469c03056ab02c59c910e8951a18ba9022d304470d5  llama.tar.gz' | sha256sum -c -
tar xzf llama.tar.gz --strip-components=1
curl -fL --retry 3 -O https://huggingface.co/jialinyyzz/humanizer/resolve/2e57b6528a4070c33f3e09ca24e3325a84272f68/humanizer-12b-Q8_0.gguf
echo '8d7a457b56de6530eaaf0151ccfa7550a4b20dab979737e259da9c63e960e0b0  humanizer-12b-Q8_0.gguf' | sha256sum -c -
install -m644 "$unit" ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now fleet-humanizer.service
curl -fsS --retry 8 --retry-connrefused "http://$(tailscale ip -4):8193/health"
```

The [stock model](https://huggingface.co/jialinyyzz/humanizer/tree/2e57b6528a4070c33f3e09ca24e3325a84272f68) and [prompt_format.json](../../prompts/humanizer/prompt_format.json) come from the same Apache-2.0 release. Fleet uses text completion with the original English instruction for both English and Chinese. It accepts only complete, nonempty EOS-terminated rewrites. If a draft is too long, split it at paragraph breaks and review the pieces together.

## Check

Run `bun e2e/humanize.ts --live` from the checkout on a machine that sees p620 on Tailscale. It uses a temporary Fleet home, ephemeral loopback server and synthetic drafts. The live check prints up to three samples per draft if any checked details are missing. Inspect both rewrites for tone and factual drift. No message is sent.
