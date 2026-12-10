import { z } from "zod";
import type { FleetRuntime } from "../harness/runtime.ts";
import { resolveRemotePathExpr, runOnHost, shellQuote } from "../runner/hosts.ts";

const models = {
  nano: { name: "Transcribe 2 Nano", slug: "cohere-transcribe-2.0-nano", bytes: 527797280 },
  full: { name: "Transcribe 2", slug: "cohere-transcribe-2.0", bytes: 2352361856 },
};
const ids = ["nano", "full"] as const;
type Model = typeof ids[number];
const changeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("configure"), provider: z.enum(["groq", "local"]).optional(), host: z.string().optional() }),
  z.object({ action: z.enum(["download", "delete", "activate"]), host: z.string(), model: z.enum(ids) }),
  z.object({ action: z.literal("key"), key: z.string().trim().max(512) }),
]);
export type VoiceChange = z.infer<typeof changeSchema>;
const keyName = "GROQ_API_KEY";
const cudaWheel = "https://github.com/handy-computer/transcribe.cpp/releases/download/v0.6.0/transcribe_cpp_native_cu12-0.6.0-py3-none-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl";
const maxAudioBytes = 25_000_000;
const audioExtensions = { "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/wav": "wav" };
const cudaAvailable = 'test "$(uname -s):$(uname -m)" = Linux:x86_64 && nvidia-smi -L >/dev/null 2>&1';
const decode = `import array, subprocess, sys, transcribe_cpp as t
pcm = subprocess.run(['ffmpeg','-v','error','-protocol_whitelist','pipe','-i','pipe:0','-t','120','-ar','16000','-ac','1','-f','f32le','pipe:1'], stdout=subprocess.PIPE, check=True).stdout
with t.Model(sys.argv[1], backend=sys.argv[2]) as model, model.session() as session:
    print(session.run(array.array('f', pcm), language='en').text)`;

type Download = { model: Model; error?: string };

export function voiceService(runtime: FleetRuntime) {
  const downloads = new Map<string, Download>(), locks = new Map<string, Promise<unknown>>();
  const exclusive = <T>(host: string, task: () => Promise<T>) => {
    const result = (locks.get(host) ?? Promise.resolve()).then(task);
    locks.set(host, result.catch(() => {}));
    return result;
  };
  const cfg = () => runtime.configStore.get().voice;
  const machine = (id: string) => {
    const host = id ? runtime.configStore.get().hosts.find(v => v.id === id && v.enabled) : runtime.configStore.getLocalHost();
    if (!host?.enabled) throw Error("Select an available machine in Settings > Voice.");
    return host;
  };
  const run = async (id: string, command: string, stdin?: Blob, timeoutMs = 12_000) => {
    const host = machine(id), root = resolveRemotePathExpr(`${host.fleetHome || "~/.fleet-v4"}/voice/${host.id}`);
    const result = await runOnHost(host, `set -eu; export PATH="$PATH:$HOME/.local/bin:$HOME/.nix-profile/bin:/opt/homebrew/bin"; root=${root}; ${command}`, { timeoutMs, stdin });
    if (!result.ok) throw Error(runtime.scrubber.scrubText(result.stderr.trim().split("\n").slice(-3).join(" ").slice(-450)) || `Voice command failed on ${host.label}.`);
    return result.stdout.trim();
  };
  const route = () => {
    const settings = cfg();
    if (settings.provider === "groq") return "groq";
    const host = settings.host ? runtime.configStore.get().hosts.find(v => v.id === settings.host) : runtime.configStore.getLocalHost();
    return encodeURIComponent(JSON.stringify(["local", settings.host || host?.id, host?.enabled, host?.sshTarget, host?.fleetHome, host && settings.active[host.id]]));
  };
  async function status() {
    const current = route(), settings = cfg(), host = settings.host || runtime.configStore.getLocalHost().id;
    const job = downloads.get(host);
    let error: string | undefined;
    const info = settings.provider === "local" ? await run(host, `uname -s; case "$(uname -s)" in Darwin) sysctl -n machdep.cpu.brand_string hw.memsize ;; *) awk -F ': *' '/^model name/ { print $2; found=1; exit } END {if (!found) print "Linux CPU"}' /proc/cpuinfo; awk '/MemTotal/{printf "%.0f\\n",$2*1024}' /proc/meminfo ;; esac; nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>/dev/null | head -1; echo MARK; for m in nano full; do if test -f "$root/$m.gguf"; then echo ready; elif test -f "$root/$m.part"; then wc -c < "$root/$m.part"; else echo 0; fi; done`).catch(e => { error = String(e.message ?? e); return ""; }) : "";
    const [hardware, files] = info.split("MARK\n"), [os, chip, ram, gpu] = (hardware ?? "").trim().split("\n");
    const vram = Number(gpu?.split(",").at(-1)), gpuName = gpu?.replace(/,\s*\d+$/u, "");
    const recommended = !os ? undefined : vram >= 8192 ? "full" : "nano";
    return {
      route: current, provider: settings.provider, host, active: settings.active[host],
      keyConfigured: !!runtime.secretStore.getService(keyName),
      hardware: os ? `${os === "Darwin" ? "macOS" : os} · ${chip} · ${Math.round(Number(ram) / 2 ** 30)} GB RAM${gpuName ? ` · ${gpuName} · ${Math.round(vram / 1024)} GB VRAM` : ""}` : undefined,
      recommended, reason: recommended === "full" ? "Your GPU has room for the more accurate 2B model." : "The smaller model uses less memory for quick dictation.",
      models: ids.map((id, index) => {
        const file = files?.split("\n")[index]?.trim();
        return { id, name: models[id].name, bytes: models[id].bytes, downloaded: file === "ready", progress: Math.min(99, Math.floor(Number(file) / models[id].bytes * 100)) || 0, downloading: job?.model === id && !job.error };
      }), error: error ?? job?.error,
    };
  }
  async function change(body: unknown) {
    const b = changeSchema.parse(body), settings = cfg();
    if (b.action === "key") {
      runtime.secretStore.setService(keyName, b.key);
      return;
    }
    if (b.action === "configure") {
      const host = b.host === undefined ? settings.host : machine(b.host).id;
      runtime.configStore.update({ voice: { ...settings, provider: b.provider ?? settings.provider, host } });
      return;
    }
    const host = machine(b.host).id, id = b.model;
    await exclusive(host, async () => {
      if (downloads.has(host) && !downloads.get(host)?.error) throw Error("Wait for the model download to finish.");
      if (b.action === "download") {
        const m = models[id], url = `https://huggingface.co/handy-computer/${m.slug}-gguf/resolve/main/${m.slug}-Q8_0.gguf`;
        const job: Download = { model: id };
        downloads.set(host, job);
        void run(host, `mkdir -p "$root"; cd "$root"; test ! -f ${id}.gguf || exit 0; command -v ffmpeg >/dev/null || { echo 'Install ffmpeg on this machine first.' >&2; exit 1; }; command -v uv >/dev/null || { echo 'Install uv on this machine first.' >&2; exit 1; }; uv venv --allow-existing --python 3.12 env; set -- transcribe-cpp==0.6.0; if ${cudaAvailable}; then set -- "$@" ${shellQuote(cudaWheel)}; fi; uv pip install --python env/bin/python "$@"; curl -fLsS --connect-timeout 15 --speed-limit 1024 --speed-time 30 --retry 2 -o ${id}.part ${shellQuote(url)}; test "$(wc -c < ${id}.part | tr -d ' ')" = ${m.bytes} || { echo 'The model file size did not match. Try downloading again.' >&2; exit 1; }; mv ${id}.part ${id}.gguf`, undefined, 1_800_000).then(() => downloads.delete(host), e => { job.error = String(e.message ?? e); });
      } else if (b.action === "activate") {
        await run(host, `test -f "$root/${id}.gguf" || { echo 'Download the model first.' >&2; exit 1; }`);
        const latest = cfg();
        runtime.configStore.update({ voice: { ...latest, active: { ...latest.active, [host]: id } } });
      } else {
        await run(host, `rm -f "$root/${id}.gguf" "$root/${id}.part"`);
        const latest = cfg(), active = { ...latest.active };
        if (active[host] === id) delete active[host];
        runtime.configStore.update({ voice: { ...latest, active } });
        downloads.delete(host);
      }
    });
  }
  async function transcribe(req: Request) {
    const type = req.headers.get("content-type")?.split(";")[0] ?? "";
    const extension = audioExtensions[type as keyof typeof audioExtensions];
    if (!Object.hasOwn(audioExtensions, type)) throw Error("Unsupported recording format. Try a different browser.");
    if (Number(req.headers.get("content-length")) > maxAudioBytes) throw Error("Record a clip smaller than 25 MB.");
    const audio = await req.blob();
    if (!audio.size || audio.size > maxAudioBytes) throw Error("Record a non-empty clip smaller than 25 MB.");
    if (req.headers.get("x-voice-route") !== route()) throw Error("Voice settings changed. Refresh and record again.");
    const settings = cfg();
    let text: string;
    if (settings.provider === "groq") {
      const key = runtime.secretStore.getService(keyName);
      if (!key) throw Error("Add a Groq API key in Settings > Voice.");
      const data = new FormData();
      data.set("model", "whisper-large-v3-turbo");
      data.set("language", "en");
      data.set("file", audio, `clip.${extension}`);
      const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: data, signal: AbortSignal.timeout(90_000) });
      if (!response.ok) throw Error(response.status === 401 ? "Groq rejected the API key. Update it in Settings > Voice." : `Groq transcription failed (${response.status}). Try again.`);
      text = z.object({ text: z.string() }).parse(await response.json()).text;
    } else {
      const host = machine(settings.host).id, id = settings.active[host];
      if (!id) throw Error("Download and activate a local model in Settings > Voice.");
      text = await run(host, `cd "$root"; backend=auto; if ${cudaAvailable}; then backend=cuda; fi; exec env/bin/python -c ${shellQuote(decode)} ${id}.gguf "$backend"`, audio, 110_000);
    }
    if (!text.trim()) throw Error("No speech detected. Try recording again.");
    return { text: text.trim() };
  }
  return { status, route, change, transcribe };
}
export type VoiceStatus = Awaited<ReturnType<ReturnType<typeof voiceService>["status"]>>;
