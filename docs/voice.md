# English dictation model shortlist

Research checked 2026-12-10. For an editable composer, the useful metric is how long one person waits after stopping a recording. Batch throughput (audio seconds processed per wall second) and word error rate (WER, lower is better) answer different questions. A datacenter throughput claim is not a latency measurement on a Fleet machine.

| Candidate | Runtime and footprint | Published evidence | Licence |
| --- | --- | --- | --- |
| [Cohere Transcribe 2 Nano](https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf) (December) | 450M parameters. Q4_K_M is 335 MB; Q8_0 is 528 MB. [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) has native Apple Metal, CUDA and CPU paths for the same file. | 1.59% LibriSpeech test-clean WER for either quant on CUDA. The conversion card lists 18.93x real time on Ryzen 4750U CPU. Not measured on M1 Pro. | Apache-2.0 |
| [Cohere Transcribe 2](https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf) (December) | 2B; Q8_0 is 2.35 GB, F16 is 4.34 GB. Same C++ runtime; also Transformers and vLLM on NVIDIA. | 1.37% LibriSpeech test-clean WER at Q8_0. [Vendor benchmark](https://huggingface.co/CohereLabs/cohere-transcribe-2.0) reports 4,310x on an H100 with vLLM, 128 concurrent long recordings. Not single-stream 3090 speed. | Apache-2.0 |
| [Fluid Speech Pro](https://huggingface.co/FluidVoice-Labs/fluid-speech-pro) (late October) | 630M parameters, about 1.26 GB of 16-bit weights before runtime overhead. Transformers 5.22+, with CPU and Apple Silicon support in addition to NVIDIA. | 6.06% average WER on the nine-set Open ASR Leaderboard; approximately 3,700x batched GPU throughput. The noisy URGENT set alone is 9.83%. Not comparable to LibriSpeech clean. | CC BY 4.0 |
| [Groq Whisper Large V3 Turbo](https://console.groq.com/docs/speech-to-text) | Hosted; no model download. $0.04 per audio hour at listed price. | Network transfer and request overhead matter for short clips. Measure via the browser, not the model's decoder throughput. | Hosted service; [upstream weights](https://huggingface.co/openai/whisper-large-v3-turbo) MIT |

**Fleet recommendations:** Start maverick (16 GB unified memory) and CPU-only machines with Nano Q8_0. It is small, and the conversion retains test-clean accuracy relative to F16. Start p620 (RTX 3090, 24 GiB VRAM) with Transcribe 2 Q8_0 for the lower same-corpus WER and ample space for activations. Use an explicit English language hint: the [Nano model card](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) reports that auto language detection increases errors on sub-three-second utterances. Model file size is not peak RAM.

**Runtime smoke tests:** A ten-second synthetic English WAV ("Fleet is ready. Please review the settings and record a short message. The quick brown fox jumps over the lazy dog.") transcribed verbatim on both Groq Large V3 Turbo and maverick's M1 Pro. One direct Groq HTTPS request took 0.785 s. A fresh local transcribe.cpp v0.6.0 Python process with Nano Q8_0, Metal and `language="en"` took 7.244 s including ffmpeg conversion, model loading and Metal pipeline compilation. Neither is a browser latency measurement.

**Microphone access:** Browsers treat plain `http://<machine>:4200` as an insecure context, so the microphone is blocked. Open Fleet on localhost or through an HTTPS address. Fleet accepts voice setting writes and recordings only from its own page origin. For another HTTPS reverse proxy, set the exact page origin when starting Fleet, for example `FLEET_VOICE_ORIGIN=https://fleet.example.com`. For `bun run dev:web`, set the exact Vite page origin, for example `FLEET_VOICE_ORIGIN=http://localhost:5173` (use the port Vite printed if it fell back to another one); a loopback HTTP origin is accepted only for loopback requests whose page origin matches.

## Browser results

Chromium on p620 sent the same ten-second synthetic English clip three times to each recommended model. Every transcript matched the expected words and appeared in the editable draft without sending a message. Times include browser upload, the SSH hop for maverick, ffmpeg, process and model startup, decoding and insertion. The first trial is the first request after the download, not a cold machine boot. Every trial starts a fresh transcription process. The backend named in each row comes from the direct measurements below, not from the browser check.

| Machine and model | First | Repeat 1 | Repeat 2 |
| --- | ---: | ---: | ---: |
| p620 (Fleet server local), RTX 3090, Transcribe 2 Q8_0 CUDA | 4.00 s | 4.17 s | 4.83 s |
| maverick (over SSH), M1 Pro, Transcribe 2 Nano Q8_0 Metal | 1.50 s | 0.65 s | 0.74 s |

A separate CUDA phase measurement identified the RTX 3090, took 3.48 s to load and copy 2,242 MiB of weights to the GPU, and 0.45 s to create a session and decode. Model load dominated, not ffmpeg (0.04 s) or single-clip inference. The first Metal run before kernel caches had been exercised was slower (7.24 s direct; an earlier browser run was 8.80 s compared with repeats of 1.28 s and 0.79 s). These are single synthetic clip results, not accuracy benchmarks or guarantees for conversational speech.

## Live dictation

On a phone, hold down the microphone in chat. Speak when **Release to send** appears, then let go to send the transcribed text as a chat message. On desktop, click the microphone to start. **Stop recording** keeps the transcript in the editable draft. **Send dictated message** finishes recording and sends the final transcript. Sending this way leaves any earlier draft or attachments in place. Cancelling does not send anything.

In **Settings > Voice**, select a finished-clip provider, or choose **Local · Live**, select **maverick**, then **Download** and **Make active** for Nemotron Streaming 0.6B. The live option shows an evolving preview in the message box. Fleet only sends the final text, never the audio or a partial preview.

Live dictation uses the 160 ms INT8 [Nemotron model](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models) with sherpa-onnx on the selected machine. The browser sends mono PCM over a same-origin WebSocket. Reverse proxies must forward WebSocket upgrades at `/api/voice/stream`. The selected machine needs `uv`, `curl`, `perl`, `tar`, and `shasum`; live dictation does not use `ffmpeg`. The first download is 464 MB. Fleet starts the recognizer before capturing audio, then streams for up to two minutes and does not store the audio.

In three unpaced decoder trials (two 6.625 s clips and one 16.715 s clip), maverick's four-thread CPU runtime used 0.31-0.35 seconds per second of audio, excluding 1.25-1.44 s of startup. The same setup on p620 CPU used 0.56-0.60 seconds per second of audio; the RTX 3090 was not used. The 80 ms Nemotron variant had less headroom (0.60-0.76 on maverick, over 1.0 on p620). The 160 ms variant had one extra word on the short PCM fixture in the direct test and matched the longer clip after ignoring punctuation and spacing. In the paced browser run it transcribed the short clip as expected. This is a small latency and accuracy check, not a general speech benchmark. Maverick is the recommended host because it kept up comfortably without requiring CUDA or an SSH hop when Fleet is running there.

To rerun the live browser check, extract `test_wavs/0.wav` from the [160 ms archive](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemotron-speech-streaming-en-0.6b-160ms-int8-2026-04-25.tar.bz2), then run:

```sh
bun run build:web
FLEET_VOICE_WAV=/path/to/0.wav bun e2e/voice-stream.ts
```

This opt-in check needs `openssl`, Chrome, and Playwright WebKit. It checks desktop Stop and Send and mobile hold-and-release over a local HTTPS reverse proxy with a paced audio fixture and real inference. Chromium uses input-protocol touch gestures for the phone test; desktop WebKit uses an iPhone-sized viewport and a pointer-event adapter for the hold gesture. It downloads the model into a temporary Fleet home. Set `FLEET_VOICE_REMOTE=maverick` to exercise SSH or `FLEET_STREAM_BROWSERS=chrome-desktop,chrome-phone` to run just the Chrome checks. Screenshots and the desktop recording go to `artifacts/voice-stream/`.

## Run the finished-clip browser check

Install `uv`, `curl`, `ffmpeg` and `perl` (Fleet uses it for a destination lock that serializes runtime setup, model transfer and deletion across SSH disconnects) on the local and SSH machines. Fleet creates a Python 3.12 environment under each machine's Fleet home (`voice/`, one directory per Fleet machine ID) on the first download. Internet access to Hugging Face and the runtime distribution is needed for setup. Browser recordings are POSTed to Fleet; the local provider pipes them to the selected machine without creating an audio file there. The hosted provider sends the recording to Groq. The mic stops after two minutes.

Generate the fixture on macOS with the system Samantha voice, then place the WAV in `artifacts/voice/sample.wav` on the test runner, or point `FLEET_VOICE_WAV` to it:

```sh
mkdir -p artifacts/voice
say -v Samantha -r 145 -o artifacts/voice/sample.aiff 'Fleet is ready. Please review the settings and record a short message. The quick brown fox jumps over the lazy dog.'
ffmpeg -i artifacts/voice/sample.aiff -af apad -t 10 -ar 48000 -ac 1 artifacts/voice/sample.wav
bun run build:web
bun e2e/run-e2e.ts --voice-only
```

Run it from a Linux machine with Chromium, which supplies the fake microphone from the WAV. The check observes the recommended model, the host and the transcript; it does not observe which device decoded the audio, so the CUDA and Metal labels above come from the separate direct measurements. The opt-in check uses fresh Fleet homes, downloads and activates both models, tests the microphone and Settings transcript, checks insecure-origin guidance, proves cancellation and model deletion, and captures screens and timings. It defaults to the Metal SSH host `maverick`; override the SSH target with `FLEET_VOICE_REMOTE`. The expected recommendation comes from the known hardware, not the host alias: p620 expects Transcribe 2 and maverick expects Transcribe 2 Nano. For any other machine set `FLEET_VOICE_REMOTE_MODEL` (SSH target) or `FLEET_VOICE_LOCAL_MODEL` (Fleet server) to `full` for a Linux x86_64 machine whose NVIDIA driver reports CUDA 12 or newer and whose selected GPU has at least 8 GB VRAM (Fleet uses an exact GPU UUID from `CUDA_VISIBLE_DEVICES` when set, and the only GPU on a single-GPU machine; for a numeric device or an unset variable on a multi-GPU machine the mapping to physical cards is ambiguous, so Fleet uses the smallest GPU and does not name a card; an empty mask means no GPU), or `nano` otherwise. Fixture models are matched by exact hostname or first DNS label (`p620`, `maverick`).
