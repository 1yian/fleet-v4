import { z } from "zod";
import type { FleetRuntime } from "../harness/runtime.ts";
import { voiceDestination as dest, voiceHome, type HostConfig } from "../config/schema.ts";
import { resolveRemotePathExpr, runOnHost, shellQuote } from "../runner/hosts.ts";

const models = {
  nano: { name: "Transcribe 2 Nano", slug: "cohere-transcribe-2.0-nano", bytes: 527797280 },
  full: { name: "Transcribe 2", slug: "cohere-transcribe-2.0", bytes: 2352361856 },
};
const ids = ["nano", "full"] as const;
type Model = typeof ids[number];
const changeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("provider"), provider: z.enum(["groq", "local"]) }),
  z.object({ action: z.literal("machine"), host: z.string().min(1) }),
  z.object({ action: z.enum(["download", "delete", "activate", "discard"]), host: z.string(), destination: z.string(), model: z.enum(ids) }),
  z.object({ action: z.literal("repair"), host: z.string(), destination: z.string() }),
  z.object({ action: z.literal("key"), key: z.string() }),
]);
export type VoiceChange = z.infer<typeof changeSchema>;
const cudaWheel = "https://github.com/handy-computer/transcribe.cpp/releases/download/v0.6.0/transcribe_cpp_native_cu12-0.6.0-py3-none-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl";
const maxAudioBytes = 25_000_000;
const audioExtensions: Record<string, string> = {
  "audio/webm": "webm", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/ogg": "ogg", "audio/opus": "ogg",
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3", "audio/flac": "flac",
};
const groqApiBase = () => (process.env.FLEET_GROQ_API_BASE || "https://api.groq.com/openai/v1").replace(/\/+$/u, "");
const gpuFn = 'fleet_gpu() { command -v nvidia-smi >/dev/null 2>&1 || return 0; if [ -n "${CUDA_VISIBLE_DEVICES+x}" ] && [ -z "$CUDA_VISIBLE_DEVICES" ]; then return 0; fi; rows="$(nvidia-smi --query-gpu=index,uuid,name,memory.total --format=csv,noheader,nounits 2>/dev/null || true)"; [ -n "$rows" ] || return 0; first="${CUDA_VISIBLE_DEVICES-}"; first="${first%%,*}"; echo "$rows" | { count=0; picked=0; bestname=""; bestmem=""; while IFS= read -r l; do rest="${l#*, }"; uuid="${rest%%, *}"; rest="${rest#*, }"; mem="${rest##*, }"; name="${rest%, *}"; case "$mem" in ""|*[!0-9]*) continue ;; esac; count=$((count+1)); pick=1; case "$first" in ""|*[!0-9]*) if [ -n "$first" ]; then [ "$uuid" = "$first" ] || pick=0; fi ;; esac; if [ "$pick" = 1 ]; then picked=$((picked+1)); if [ -z "$bestmem" ] || [ "$mem" -lt "$bestmem" ]; then bestname="$name"; bestmem="$mem"; fi; fi; done; case "$first" in ""|*[!0-9]*) ;; *) [ "$first" -lt "$count" ] || picked=0 ;; esac; if [ "$picked" -eq 1 ]; then echo "$bestname, $bestmem"; elif [ "$picked" -gt 1 ]; then echo "Smallest of $picked GPUs, $bestmem"; fi; }; return 0; }';
const cudaAvailable = 'test "$(uname -s):$(uname -m)" = Linux:x86_64 && test "$(nvidia-smi 2>/dev/null | sed -n "s/.*CUDA Version: *\\([0-9]*\\).*/\\1/p" | head -1)" -ge 12 2>/dev/null && test -n "$(fleet_gpu)"';
const decode = `import array, subprocess, sys, transcribe_cpp as t
pcm = subprocess.run(['ffmpeg','-v','error','-protocol_whitelist','pipe','-i','pipe:0','-t','120','-ar','16000','-ac','1','-f','f32le','pipe:1'], stdout=subprocess.PIPE, check=True).stdout
with t.Model(sys.argv[1], backend=sys.argv[2]) as model, model.session() as session:
    print(session.run(array.array('f', pcm), language='en').text)`;

const runtimeWant = `${gpuFn}; want="transcribe-cpp==0.6.0 $(if ${cudaAvailable}; then echo cuda; else echo cpu; fi)"`;

const runtimeReady = `test -x "$root/env/bin/python" && test "$(cat "$root/env/.voice-setup" 2>/dev/null)" = "$want"`;

const inventory = `for m in nano full; do if test -f "$root/$m.gguf"; then echo ready; elif n=$(wc -c < "$root/$m.part" 2>/dev/null); then echo $n; else echo -; fi; done`;

const lockCmd = (mode: "EX" | "SH", seconds: number, busy: string) => `command -v perl >/dev/null || { echo 'Install perl on this machine first.' >&2; exit 1; }; perl -e 'use Fcntl qw(:flock); $^F = 255; open(F, ">>", shift) or die "lock: $!"; my $ok = 0; for (1 .. ${seconds * 10}) { if (flock(F, LOCK_${mode} | LOCK_NB)) { $ok = 1; last } select(undef, undef, undef, 0.1) } $ok or do { print STDERR "${busy}\\n"; exit 75 }; exec @ARGV or die "exec: $!"'`;
const under = (lock: string, mode: "EX" | "SH", seconds: number, busy: string, command: string) => `${lockCmd(mode, seconds, busy)} ${lock} /bin/sh -c ${shellQuote(command)}`;
const transferBusy = "This model is busy on the machine. Wait for the other transfer to finish.";

const install = `${runtimeWant}; ${runtimeReady} || { command -v uv >/dev/null || { echo 'Install uv on this machine first.' >&2; exit 1; }; rm -f env/.voice-setup; uv venv --allow-existing --python 3.12 env; set -- transcribe-cpp==0.6.0; if ${cudaAvailable}; then set -- "$@" ${shellQuote(cudaWheel)}; fi; uv pip install --python env/bin/python "$@"; echo "$want" > env/.voice-setup; }`;

type Download = { model?: Model; dest: string; error?: string };

export function voiceService(runtime: FleetRuntime) {
  const frame = `@@fleet-voice-${crypto.randomUUID()}@@`;
  const downloads = new Map<string, Download>(), locks = new Map<string, Promise<unknown>>();
  let revision = Date.now();
  const bump = () => { revision++; runtime.bus.publish("config.updated", { kind: "voice" }); };
  const exclusive = <T>(host: string, task: () => Promise<T>) => {
    const result = (locks.get(host) ?? Promise.resolve()).then(task);
    locks.set(host, result.catch(() => {}));
    return result;
  };
  const cfg = () => runtime.configStore.get().voice;
  const unavailable = "Select an available machine in Settings > Voice.";
  const machine = (id: string) => {
    const host = runtime.configStore.voiceHosts().find(v => v.id === id && v.enabled);
    if (!host) throw Error(unavailable);
    return host;
  };
  const run = async (host: HostConfig | undefined, command: string, stdin?: Blob, timeoutMs = 12_000) => {
    if (!host) throw Error(unavailable);
    const root = resolveRemotePathExpr(`${voiceHome(host)}/voice/${Buffer.from(host.id).toString("hex")}`);
    const result = await runOnHost(host, `set -eu; export PATH="$PATH:$HOME/.local/bin:$HOME/.nix-profile/bin:/opt/homebrew/bin"; root=${root}; case "$root" in /*) ;; *) root="$(pwd)/$root" ;; esac; export root; printf '%s\\n' ${shellQuote(frame)}; ${command}`, { timeoutMs, stdin });
    if (!result.ok) throw Error(runtime.scrubber.scrubText(result.stderr.trim().split("\n").slice(-3).join(" ").slice(-450)) || `Voice command failed on ${host.label}.`);
    const at = result.stdout.lastIndexOf(frame);
    if (at < 0) throw Error(`Voice command on ${host.label} returned no framed output.`);
    return result.stdout.slice(at + frame.length).trim();
  };
  const snapshot = () => {
    const config = runtime.configStore.get(), saved = config.voice, hosts = runtime.configStore.voiceHosts(config.hosts);
    const found = saved.host ? hosts.find(v => v.id === saved.host) : hosts.find(v => !v.sshTarget);
    const host = found?.enabled ? found : undefined, id = found?.id ?? saved.host;
    const destination = host && dest(host), selection = saved.active[id];
    const model = selection && selection.destination === destination ? selection.model : undefined;
    return { provider: saved.provider, id, host, hosts, model, route: saved.provider === "groq" ? `groq:${runtime.secretStore.getGroqKeyRevision()}` : encodeURIComponent(JSON.stringify([id, destination, model])) };
  };
  async function status() {
    const snap = snapshot(), host = snap.host;
    const running = host && downloads.get(host.id), job = running && running.dest === dest(host) ? running : undefined;
    let error: string | undefined;
    const busyScript = job?.model && !job.error ? `echo BUSY; wc -c < "$root/${job.model}.part" 2>/dev/null || echo -` : "echo BUSY";
    const info = snap.provider === "local" ? await run(host, `uname -s; ${runtimeWant}; if ${cudaAvailable}; then echo cuda; else echo cpu; fi; if ${runtimeReady}; then echo current; elif test -e "$root/env/bin/python" || test -f "$root/env/.voice-setup"; then echo stale; else echo none; fi; case "$(uname -s)" in Darwin) sysctl -n machdep.cpu.brand_string hw.memsize ;; *) awk -F ': *' '/^model name/ { print $2; found=1; exit } END {if (!found) print "Linux CPU"}' /proc/cpuinfo; awk '/MemTotal/{printf "%.0f\\n",$2*1024}' /proc/meminfo ;; esac; fleet_gpu; echo MARK; if ! test -d "$root"; then echo -; echo -; elif command -v perl >/dev/null; then perl -e 'use Fcntl qw(:flock); $^F = 255; open(F, ">>", shift) or die "lock: $!"; my ($b, $n) = @ARGV; exec "/bin/sh", "-c", (flock(F, LOCK_SH | LOCK_NB) ? $n : $b) or die "exec: $!"' "$root/lock" ${shellQuote(busyScript)} ${shellQuote(inventory)}; else echo 'Install perl on this machine first.' >&2; exit 1; fi`).catch(e => { error = String(e.message ?? e); return ""; }) : "";
    const [hardware, rest = ""] = info.split("MARK\n"), restLines = rest.split("\n"), busy = restLines[0]?.trim() === "BUSY", files = busy ? "" : rest, tracked = busy ? (restLines[1] ?? "").trim() : "", [os, backend, runtimeState, chip, ram, gpu] = (hardware ?? "").trim().split("\n");
    const setup = runtimeState === "stale" ? "stale" : runtimeState === "current" ? "current" : "none", vram = Number(gpu?.split(",").at(-1)), gpuName = gpu?.replace(/,\s*\d+$/u, "");
    const jobReady = !!job?.error && !!os && !busy && (job.model ? files.split("\n")[ids.indexOf(job.model)]?.trim() === "ready" : setup === "current");
    if (jobReady && host && downloads.get(host.id) === job) downloads.delete(host.id);
    const shown = jobReady ? undefined : job;
    const recommended = !os ? undefined : backend === "cuda" && vram >= 8192 ? "full" : "nano";
    return {
      route: snap.route, provider: snap.provider, observed: !!os, setup, busy, host: snap.id, destination: host ? dest(host) : "", active: snap.model,
      hosts: snap.hosts.filter(v => v.enabled).map(({ id, label }) => ({ id, label })),
      keyConfigured: !!runtime.secretStore.getGroqKey(),
      hardware: os ? `${os === "Darwin" ? "macOS" : os} · ${chip} · ${Math.round(Number(ram) / 2 ** 30)} GB RAM${gpuName ? ` · ${gpuName} · ${Math.round(vram / 1024)} GB VRAM` : ""}` : undefined,
      recommended, reason: recommended === "full" ? "Your GPU has room for the more accurate 2B model." : "The smaller model uses less memory for quick dictation.",
      models: ids.map((id, index) => {
        const file = busy ? (job?.model === id ? tracked : undefined) : files.split("\n")[index]?.trim();
        return { id, name: models[id].name, bytes: models[id].bytes, known: !!os && !busy, downloaded: file === "ready", partial: /^\d+$/u.test(file ?? ""), progress: Math.min(99, Math.floor(Number(file) / models[id].bytes * 100)) || 0, downloading: shown?.model === id && !shown.error };
      }), error: error ?? shown?.error,
    };
  }
  async function change(body: unknown) {
    const b = changeSchema.parse(body), saved = cfg();
    if (b.action === "key") { runtime.secretStore.setGroqKey(b.key === "" ? undefined : b.key.trim()); bump(); }
    else if (b.action === "provider") { runtime.configStore.update({ voice: { ...saved, provider: b.provider } }); bump(); }
    else if (b.action === "machine") { runtime.configStore.update({ voice: { ...saved, host: machine(b.host).id } }); bump(); }
    else {
      const key = b.destination, slot = b.host;
      const current = () => { const now = machine(b.host); if (dest(now) !== key) throw Error("This machine changed. Reopen Voice settings and try again."); return now; };
      current();
      await exclusive(slot, async () => {
        const host = current();
        const running = downloads.get(slot);
        if (running && !running.error) throw Error(running.dest === key ? "Wait for the model download to finish." : "Wait for the download on this machine's previous location to finish.");
        if (b.action === "repair") {
          const job: Download = { dest: key };
          downloads.set(slot, job);
          bump();
          const body = `set -eu; cd "$root"; ${under('"$root/use.lock"', "EX", 120, "A recording is using the voice runtime. Try again.", `set -eu; cd "$root"; ${install}`)}`;
          void run(host, `mkdir -p "$root"; ${under('"$root/lock"', "EX", 5, transferBusy, body)}`, undefined, 1_800_000).then(() => { if (downloads.get(slot) === job) downloads.delete(slot); bump(); }, e => { job.error = String(e.message ?? e); bump(); });
          return;
        }
        const id = b.model;
        if (b.action === "download") {
          const m = models[id], url = `https://huggingface.co/handy-computer/${m.slug}-gguf/resolve/main/${m.slug}-Q8_0.gguf`;
          const job: Download = { model: id, dest: key };
          downloads.set(slot, job);
          bump();
          const body = `set -eu; cd "$root"; command -v ffmpeg >/dev/null || { echo 'Install ffmpeg on this machine first.' >&2; exit 1; }; ${under('"$root/use.lock"', "EX", 120, "A recording is using the voice runtime. Try the download again.", `set -eu; cd "$root"; ${install}`)}; test ! -f ${id}.gguf || exit 0; curl -fLsS --connect-timeout 15 --speed-limit 1024 --speed-time 30 --retry 2 -o ${id}.part ${shellQuote(url)}; test "$(wc -c < ${id}.part | tr -d ' ')" = ${m.bytes} || { echo 'The model file size did not match. Try downloading again.' >&2; exit 1; }; mv ${id}.part ${id}.gguf`;
          void run(host, `mkdir -p "$root"; ${under('"$root/lock"', "EX", 5, transferBusy, body)}`, undefined, 1_800_000).then(() => { if (downloads.get(slot) === job) downloads.delete(slot); bump(); }, e => { job.error = String(e.message ?? e); bump(); });
        } else if (b.action === "discard") {
          await run(host, `mkdir -p "$root"; ${under('"$root/lock"', "EX", 3, transferBusy, `rm -f "$root/${id}.part"`)}`);
          downloads.delete(slot);
          bump();
        } else if (b.action === "activate") {
          await run(host, `test -f "$root/${id}.gguf" || { echo 'Download the model first.' >&2; exit 1; }`);
          current();
          const latest = cfg();
          runtime.configStore.update({ voice: { ...latest, active: { ...latest.active, [host.id]: { model: id, destination: key } } } });
          bump();
        } else {
          const latest = cfg();
          const selection = latest.active[host.id];
          const wasActive = selection?.destination === key && selection.model === id;
          if (wasActive) {
            const active = { ...latest.active };
            delete active[host.id];
            runtime.configStore.update({ voice: { ...latest, active } });
          }
          try {
            await run(host, `mkdir -p "$root"; ${under('"$root/lock"', "EX", 3, transferBusy, under('"$root/use.lock"', "EX", 3, "A recording is using this model. Try deleting again.", `rm -f "$root/${id}.gguf" "$root/${id}.part"`))}`);
            downloads.delete(slot);
          } catch (e) {
            if (wasActive) throw Error(`Fleet cleared the active model selection, but could not finish deleting the model: ${(e as Error).message}`);
            throw e;
          } finally {
            bump();
          }
        }
      });
    }
  }
  async function transcribeAudio(audio: Blob, contentType: string) {
    const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const extension = Object.hasOwn(audioExtensions, type) ? audioExtensions[type] : undefined;
    if (!extension) throw Error("Unsupported recording format. Try a different browser.");
    if (!audio.size || audio.size > maxAudioBytes) throw Error("Record a non-empty clip smaller than 25 MB.");
    const snap = snapshot();
    let text: string;
    if (snap.provider === "groq") {
      const key = runtime.secretStore.getGroqKey();
      if (!key) throw Error("Add a Groq API key in Settings > Voice.");
      const data = new FormData();
      data.set("model", "whisper-large-v3-turbo");
      data.set("language", "en");
      data.set("file", new File([audio], `clip.${extension}`, { type }));
      const response = await fetch(`${groqApiBase()}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: data, signal: AbortSignal.timeout(90_000) });
      if (!response.ok) throw Error(response.status === 401 ? "Groq rejected the API key. Update it in Settings > Voice." : `Groq transcription failed (${response.status}). Try again.`);
      text = z.object({ text: z.string() }).parse(await response.json()).text;
    } else {
      if (!snap.model) throw Error("Download and activate a local model in Settings > Voice.");
      text = await run(snap.host, under('"$root/use.lock"', "SH", 30, "The voice runtime is being updated. Try recording again.", `cd "$root"; test -x env/bin/python && test -s env/.voice-setup || { echo 'The voice runtime is not ready. Use Update runtime in Settings > Voice.' >&2; exit 1; }; ${gpuFn}; backend=auto; if ${cudaAvailable} && grep -q " cuda$" env/.voice-setup 2>/dev/null; then backend=cuda; fi; exec env/bin/python -c ${shellQuote(decode)} ${snap.model}.gguf "$backend"`), audio, 110_000);
    }
    if (!text.trim()) throw Error("No speech detected. Try recording again.");
    return { text: text.trim() };
  }
  async function transcribe(req: Request) {
    const type = req.headers.get("content-type")?.split(";")[0] ?? "";
    if (!Object.hasOwn(audioExtensions, type)) throw Error("Unsupported recording format. Try a different browser.");
    if (Number(req.headers.get("content-length")) > maxAudioBytes) throw Error("Record a clip smaller than 25 MB.");
    const audio = await req.blob();
    if (!audio.size || audio.size > maxAudioBytes) throw Error("Record a non-empty clip smaller than 25 MB.");
    const snap = snapshot();
    if (req.headers.get("x-voice-route") !== snap.route) throw Error("Voice settings changed. Refresh and record again.");
    return transcribeAudio(audio, type);
  }
  return { status, route: () => snapshot().route, revision: () => revision, change, transcribe, transcribeAudio };
}
export type VoiceStatus = Awaited<ReturnType<ReturnType<typeof voiceService>["status"]>>;
